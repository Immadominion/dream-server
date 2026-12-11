import { beforeEach, describe, expect, it } from "vitest";
import { buildCopyEvent } from "../engine/notification-events.js";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { createIntelRoutes, isSolanaAddress } from "../routes/intel.js";
import type { RawChainTx } from "./chain-scan.js";
import type { CgCoinMarket, CgDerivativesExchange } from "./coingecko.js";
import { TraderIndexer } from "./indexer.js";
import { pushCheckLine } from "./market-intel.js";
import type { PhoenixLiveMarket, PhoenixMarketInfo } from "./phoenix-api.js";
import { ReadLineService } from "./read-lines.js";
import { TraderIndex } from "./store.js";
import type { MarketResponse, TradersResponse, WalletResponse } from "./types.js";
import { SeekerChecker } from "./seeker.js";
import { FakeChain, FakeCoinGecko, FakePhoenix, FakeTokenRpc, fixture, META, NOW, SEEKER } from "./__fixtures__/load.js";

const noModel = new ReadLineService({ available: false, write: async () => null });
const SOL_MARKET = fixture<PhoenixMarketInfo[]>("phoenix-markets.json").find((m) => m.symbol === "SOL")!;
const now = () => NOW;

/** The recorded SGT holder's token accounts, served for `wallet` too. */
function seekerFor(wallets: string[]) {
    const accounts = { ...SEEKER.accounts };
    for (const w of wallets) {
        accounts[w] = SEEKER.accounts[SEEKER.holder]!.map((a) => {
            const copy = structuredClone(a) as any;
            copy.account.data.parsed.info.owner = w;
            return copy;
        });
    }
    return new SeekerChecker(new FakeTokenRpc({ ...SEEKER, accounts }));
}

function setup(seekerWallets: string[] = []) {
    const cg = new FakeCoinGecko();
    const phoenix = new FakePhoenix();
    const index = new TraderIndex();
    const seeker = seekerFor(seekerWallets);
    const app = createIntelRoutes({ coingecko: cg, phoenix, reads: noModel, index, now, seeker });
    return { cg, phoenix, index, app, seeker };
}

beforeEach(() => resetRateLimits());

describe("GET /market/:symbol", () => {
    it("builds the SOL long check from the recorded upstream numbers", async () => {
        const { app } = setup();
        const res = await app.request("/market/SOL?side=long&sizeUsd=20&leverage=5");
        expect(res.status).toBe(200);
        const body = (await res.json()) as MarketResponse;

        const coin = fixture<CgCoinMarket>("cg-coin-solana.json");
        const live = fixture<PhoenixLiveMarket>("phoenix-live-SOL.json");
        const phx = fixture<CgDerivativesExchange>("cg-derivatives-phoenix.json").tickers!.find((t) => t.base === "SOL")!;

        expect(body.symbol).toBe("SOL");
        expect(body.coinGeckoId).toBe("solana");
        expect(body.price).toBeCloseTo(coin.current_price!, 4);
        expect(body.change24hPct).toBeCloseTo(coin.price_change_percentage_24h_in_currency!, 2);
        expect(body.phoenix.fundingRatePctPerHour).toBeCloseTo(live.funding, 6);
        expect(body.phoenix.openInterestUsd).toBe(Math.round(phx.open_interest_usd!));
        expect(body.phoenix.markVsIndexPct).toBeCloseTo(((phx.last! - phx.index!) / phx.index!) * 100, 3);
        // $20 at 5x = $100 notional; hourly percent × 24.
        expect(body.forYou.fundingCostPerDayUsd).toBeCloseTo(100 * (live.funding / 100) * 24, 4);
        expect(body.otherVenues.map((v) => v.venue)).toEqual(["Hyperliquid", "Pacifica", "GMX Solana"]);
        expect(body.otherVenues.find((v) => v.venue === "GMX Solana")!.fundingRatePctPerHour).toBeNull();
        expect(body.read).toHaveLength(2);
        expect(body.attribution).toBe("Data by CoinGecko API");
        expect(body.updatedAt).toBe(new Date(NOW).toISOString());
    });

    it("prices a BTC short as receiving funding when longs pay", async () => {
        const { app } = setup();
        const body = (await (await app.request("/market/btc-perp?side=short&sizeUsd=20&leverage=5")).json()) as MarketResponse;
        const live = fixture<PhoenixLiveMarket>("phoenix-live-BTC.json");
        expect(body.symbol).toBe("BTC");
        expect(Math.sign(body.forYou.fundingCostPerDayUsd!)).toBe(-Math.sign(live.funding));
        expect(body.forYou.suggestedStopPct).toBeGreaterThan(0);
    });

    it("falls back to Phoenix candles for markets without a CoinGecko coin", async () => {
        const { app, cg } = setup();
        const body = (await (await app.request("/market/AAPL?side=long&sizeUsd=50&leverage=2")).json()) as MarketResponse;
        expect(body.coinGeckoId).toBeNull();
        expect(body.otherVenues).toEqual([]);
        expect(body.volatility7dPct).not.toBeNull();
        expect(cg.calls.some((c) => c.startsWith("coin:"))).toBe(false);
    });

    it("validates the symbol, side and leverage", async () => {
        const { app } = setup();
        expect((await app.request("/market/NOPE")).status).toBe(404);
        expect((await app.request("/market/SOL?side=up")).status).toBe(400);
        expect((await app.request("/market/SOL?leverage=0")).status).toBe(400);
        const tooHigh = await app.request(`/market/SOL?leverage=${SOL_MARKET.leverageTiers[0]!.maxLeverage + 1}`);
        expect(tooHigh.status).toBe(400);
    });
});

describe("GET /wallet/:address", () => {
    it("reports a wallet with spot history and no perps account", async () => {
        const { app } = setup();
        const body = (await (await app.request(`/wallet/${META.spot}`)).json()) as WalletResponse;
        expect(body.phoenix.found).toBe(false);
        expect(body.phoenix.pnl7dUsd).toBeNull();
        expect(body.spot.found).toBe(true);
        expect(body.spot.trades30d).toBeGreaterThan(0);
        expect(body.spot.best.length).toBeGreaterThan(0);
        expect(body.spot.best.every((t) => t.realizedPnlUsd > 0)).toBe(true);
        expect(body.spot.worst.every((t) => t.realizedPnlUsd < 0)).toBe(true);
        expect(body.read).toHaveLength(3);
        expect(body.kind).toBe("unknown");
        expect(body.seeker).toBe(false);
    });

    it("flags a wallet that holds a Seeker Genesis Token", async () => {
        const { app } = setup();
        const body = (await (await app.request(`/wallet/${SEEKER.holder}`)).json()) as WalletResponse;
        expect(body.seeker).toBe(true);
        expect(body.phoenix.found).toBe(false);
        const former = (await (await app.request(`/wallet/${SEEKER.formerHolder}`)).json()) as WalletResponse;
        expect(former.seeker).toBe(false);
    });

    it("calls the market maker a bot", async () => {
        const { app } = setup();
        const body = (await (await app.request(`/wallet/${META.mm}`)).json()) as WalletResponse;
        expect(body.phoenix.found).toBe(true);
        expect(body.kind).toBe("bot");
        expect(body.kindReasons.length).toBeGreaterThan(0);
        expect(body.phoenix.openPositions.length).toBeLessThanOrEqual(10);
    });

    it("rejects anything that is not a 32-byte base58 address", async () => {
        const { app } = setup();
        expect((await app.request("/wallet/not-an-address")).status).toBe(400);
        expect((await app.request("/wallet/0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl")).status).toBe(400);
        expect(isSolanaAddress(META.person)).toBe(true);
        expect(isSolanaAddress("11111111111111111111111111111111")).toBe(true);
        expect(isSolanaAddress("1111")).toBe(false);
    });
});

describe("indexer → GET /traders", () => {
    it("discovers signers on chain, scores them and hides bots by default", async () => {
        const { app, index, phoenix, cg, seeker } = setup([META.person]);
        const txs = fixture<RawChainTx[]>("chain-sol-txs.json");
        const chain = new FakeChain({ [SOL_MARKET.marketPubkey]: txs });
        const indexer = new TraderIndexer({
            index,
            phoenix,
            chain,
            coingecko: cg,
            loadBroadcasters: async () => new Map([[META.person, "Ex Trader"]]),
            seeker,
            marketsPerCycle: 3,
            pagesPerMarket: 1,
            enrichPerCycle: 50,
            enrichTtlMs: 60_000,
            now,
        });
        const report = await indexer.runCycle();
        expect(report.orderTxs).toBeGreaterThan(0);
        expect(chain.calls.some((c) => c.address === SOL_MARKET.marketPubkey)).toBe(true);
        expect(index.state.cursors[SOL_MARKET.marketPubkey]).toBe(Math.max(...txs.map((t) => t.slot)));
        expect(index.get(META.mm)?.kind).toBe("bot");

        const body = (await (await app.request("/traders?sort=pnl7d&limit=50")).json()) as TradersResponse;
        expect(body.attribution).toBe("Data by CoinGecko API");
        expect(body.traders.some((t) => t.address === META.mm)).toBe(false);
        const person = body.traders.find((t) => t.address === META.person)!;
        expect(person.source).toBe("broadcaster");
        expect(person.label).toBe("Ex Trader");
        expect(person.kind).toBe("person");
        expect(person.seeker).toBe(true);
        expect(report.seekerChecked).toBeGreaterThan(0);

        const seekersOnly = (await (await app.request("/traders?seeker=true&includeBots=true")).json()) as TradersResponse;
        expect(seekersOnly.traders.map((t) => t.address)).toEqual([META.person]);

        const withBots = (await (await app.request("/traders?includeBots=true")).json()) as TradersResponse;
        expect(withBots.traders.some((t) => t.address === META.mm)).toBe(true);
        const pnl = withBots.traders.map((t) => t.pnl7dUsd).filter((p): p is number => p !== null);
        expect(pnl).toEqual([...pnl].sort((a, b) => b - a));

        // A second cycle reads only newer slots.
        await indexer.runCycle();
        const solCalls = chain.calls.filter((c) => c.address === SOL_MARKET.marketPubkey);
        expect(solCalls).toHaveLength(2);
        expect(solCalls[1]!.afterSlot).toBe(index.state.cursors[SOL_MARKET.marketPubkey]);
    });

    it("validates sort and limit", async () => {
        const { app } = setup();
        expect((await app.request("/traders?sort=best")).status).toBe(400);
        expect((await app.request("/traders?limit=0")).status).toBe(400);
    });
});

describe("leader-opened push", () => {
    const base = {
        followerWallet: META.spot,
        leaderWallet: META.person,
        market: "SOL",
        leaderSide: "long" as const,
        notionalUsdc: 20,
        txSignature: "sig1",
    };

    it("carries the copy-sheet prefill as strings and the check line", async () => {
        const { app } = setup();
        const market = (await (await app.request("/market/SOL?side=long&sizeUsd=20&leverage=5")).json()) as MarketResponse;
        const checkLine = pushCheckLine(market, { side: "long", sizeUsd: 20, leverage: 5 });
        expect(checkLine).toMatch(/^Check: funding \$0\.\d+\/day, longs not crowded, stop \d+\.\d%\.$/);

        const row = buildCopyEvent({ ...base, changeType: "opened", leaderLeverage: 5, checkLine, leaderLabel: "Ex Trader" });
        expect(row.payload).toMatchObject({ route: "copy", leader: META.person, symbol: "SOL", side: "long", leverage: "5", label: "Ex Trader", checkLine });
        expect(row.body).toContain("Ex Trader opened SOL long at 5x.");
        expect(row.body).toContain(checkLine!);
    });

    it("does not route closes to the copy sheet", () => {
        const row = buildCopyEvent({ ...base, changeType: "closed", notionalUsdc: 0 });
        expect(row.payload.route).toBeUndefined();
        expect(row.payload.leaderWallet).toBe(META.person);
    });
});

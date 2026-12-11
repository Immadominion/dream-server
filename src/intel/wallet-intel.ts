/**
 * GET /v1/intel/wallet/:address — the report card.
 *
 * Perps record from Phoenix (state, PnL, fills), spot record from CoinGecko's
 * on-chain wallet endpoints, person/bot call with reasons, three read lines.
 */

import { classifyTrader } from "./classify.js";
import type { CgWalletPnl, CgWalletTrades, CoinGeckoApi } from "./coingecko.js";
import type { PhoenixApi } from "./phoenix-api.js";
import type { ReadLineService } from "./read-lines.js";
import type { SeekerApi } from "./seeker.js";
import { round } from "./scoring.js";
import type { TraderIndex } from "./store.js";
import { loadTraderProfile, type TraderProfile } from "./trader-profile.js";
import { TtlCache } from "./http.js";
import { logger } from "../logger.js";
import { ATTRIBUTION, type PhoenixRecord, type SpotRecord, type SpotToken, type WalletResponse } from "./types.js";

const log = logger.child({ module: "intel-wallet" });

/** Stablecoins carry pricing noise, not trading skill, in realized PnL. */
const STABLES = new Set(["USDC", "USDT", "PYUSD", "USDS", "USDG", "USD1", "FDUSD", "DAI", "USDE", "USDH", "UXD", "EURC"]);

const num = (v: unknown): number | null => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

export function summarizeSpot(pnl: CgWalletPnl | null, trades: CgWalletTrades | null): SpotRecord {
    const a = pnl?.data?.attributes;
    const tokens = (a?.token_stats ?? [])
        .filter((t) => (t.network ?? "solana") === "solana" && !STABLES.has((t.symbol ?? "").toUpperCase()))
        .map((t) => ({ symbol: t.symbol, realizedPnlUsd: num(t.realized_pnl_usd) }))
        .filter((t): t is SpotToken => t.realizedPnlUsd !== null && t.realizedPnlUsd !== 0 && !!t.symbol);
    // Dust under half a cent would round to "$0" in a best or worst list.
    const best = tokens
        .filter((t) => t.realizedPnlUsd >= 0.005)
        .sort((x, y) => y.realizedPnlUsd - x.realizedPnlUsd)
        .slice(0, 3)
        .map((t) => ({ symbol: t.symbol, realizedPnlUsd: round(t.realizedPnlUsd, 2) }));
    const worst = tokens
        .filter((t) => t.realizedPnlUsd <= -0.005)
        .sort((x, y) => x.realizedPnlUsd - y.realizedPnlUsd)
        .slice(0, 3)
        .map((t) => ({ symbol: t.symbol, realizedPnlUsd: round(t.realizedPnlUsd, 2) }));

    const tradeRows = trades?.trades ?? [];
    const lastMs = tradeRows.reduce((m, t) => Math.max(m, Date.parse(t.attributes.block_timestamp) || 0), 0);
    const tokenCount = num(a?.total_tokens);
    const found = (tokenCount ?? 0) > 0 || tradeRows.length > 0;
    const realized = num(a?.total_realized_pnl_usd);
    const unrealized = num(a?.total_unrealized_pnl_usd);

    return {
        found,
        realizedPnlUsd: pnl && realized !== null ? round(realized, 2) : null,
        unrealizedPnlUsd: pnl && unrealized !== null ? round(unrealized, 2) : null,
        tokens: pnl ? (tokenCount ?? 0) : null,
        best,
        worst,
        trades30d: trades ? tradeRows.length : null,
        lastTradeAt: lastMs > 0 ? new Date(lastMs).toISOString() : null,
    };
}

export function phoenixRecord(p: TraderProfile): PhoenixRecord {
    if (!p.state.found) {
        return {
            found: false,
            collateralUsd: null,
            uPnlUsd: null,
            pnl7dUsd: null,
            pnl30dUsd: null,
            winRatePct: null,
            trades30d: null,
            openPositions: [],
        };
    }
    return {
        found: true,
        collateralUsd: p.state.collateralUsd,
        uPnlUsd: p.state.uPnlUsd,
        pnl7dUsd: p.pnl.pnl7dUsd,
        pnl30dUsd: p.pnl.pnl30dUsd,
        winRatePct: p.fills.winRatePct,
        trades30d: p.fills.trades30d,
        openPositions: p.state.openPositions,
    };
}

const signedUsd = (n: number) => {
    const a = Math.abs(n);
    const s = a >= 1000 ? Math.round(a).toLocaleString("en-US") : a.toFixed(2);
    return `${n < 0 ? "-" : "+"}$${s}`;
};
const plainUsd = (n: number) => {
    const a = Math.abs(n);
    const s = a >= 1000 ? Math.round(a).toLocaleString("en-US") : a.toFixed(2);
    return `${n < 0 ? "-" : ""}$${s}`;
};

export function walletFacts(r: Omit<WalletResponse, "read">, p: TraderProfile): Record<string, unknown> {
    return {
        kind: r.kind,
        perps: {
            found: r.phoenix.found,
            collateralUsd: r.phoenix.collateralUsd,
            unrealizedPnlUsd: r.phoenix.uPnlUsd,
            pnl7dUsd: r.phoenix.pnl7dUsd,
            pnl30dUsd: r.phoenix.pnl30dUsd,
            winRatePct: r.phoenix.winRatePct,
            closedTrades30d: r.phoenix.found ? p.fills.closes30d : null,
            fills30d: r.phoenix.trades30d,
            fills30dIsMinimum: p.fills.truncated,
            openPositions: p.state.openPositionCount,
            maxDrawdown30dPct: p.pnl.maxDrawdownPct,
        },
        spot: {
            found: r.spot.found,
            realizedPnlUsd: r.spot.realizedPnlUsd,
            unrealizedPnlUsd: r.spot.unrealizedPnlUsd,
            tokensTraded: r.spot.tokens,
            swaps30d: r.spot.trades30d,
            bestToken: r.spot.best[0] ?? null,
            worstToken: r.spot.worst[0] ?? null,
        },
    };
}

export function walletTemplate(r: Omit<WalletResponse, "read">, p: TraderProfile): string[] {
    const lines: string[] = [];
    const ph = r.phoenix;
    if (!ph.found) {
        lines.push("No perps account found for this wallet.");
    } else if (ph.pnl7dUsd !== null && ph.pnl30dUsd !== null) {
        const wr =
            ph.winRatePct !== null && p.fills.closes30d > 0
                ? `, winning ${round(ph.winRatePct, 0).toFixed(0)}% of ${p.fills.closes30d} closing trades`
                : ", with no closed trades in 30 days";
        lines.push(`Perps: ${signedUsd(ph.pnl7dUsd)} over 7 days and ${signedUsd(ph.pnl30dUsd)} over 30 days${wr}.`);
    } else {
        lines.push(`Perps account holds ${plainUsd(ph.collateralUsd ?? 0)} with no PnL history yet.`);
    }

    const sp = r.spot;
    if (!sp.found) {
        // The spot section already says there is no spot record; use the
        // line for the biggest open position instead.
        const open = ph.openPositions ?? [];
        const top = [...open].sort((a, b) => b.sizeUsd - a.sizeUsd)[0];
        if (top) {
            const lev = top.leverage !== null ? ` at ${round(top.leverage, 1).toFixed(1)}x` : "";
            const more = open.length > 1 ? `, the largest of ${open.length} open positions` : "";
            lines.push(
                `Biggest open position: ${top.symbol} ${top.side}${lev}, ${plainUsd(top.sizeUsd)} in size and ${signedUsd(top.uPnlUsd)} open${more}.`
            );
        } else {
            lines.push(ph.found ? "No open positions right now." : "No spot trading record found for this wallet.");
        }
    } else {
        const swaps = sp.trades30d !== null ? `; ${sp.trades30d} swaps in 30 days` : "";
        const realized = sp.realizedPnlUsd !== null ? `${plainUsd(sp.realizedPnlUsd)} realized` : "realized PnL unknown";
        lines.push(`Spot: ${realized} across ${sp.tokens ?? 0} tokens${swaps}.`);
    }

    const dd = p.pnl.maxDrawdownPct !== null ? ` Worst 30-day drop was ${round(p.pnl.maxDrawdownPct, 1).toFixed(1)}% of account value.` : "";
    const pattern =
        r.kind === "bot"
            ? "Trading pattern looks automated."
            : r.kind === "person"
              ? "Trading pattern looks like a person."
              : "Not enough history to tell a person from a bot.";
    lines.push(`${pattern}${dd}`);
    return lines;
}

export class WalletIntelService {
    private readonly profiles = new TtlCache(2000);

    constructor(
        private readonly cg: CoinGeckoApi,
        private readonly phoenix: PhoenixApi,
        private readonly reads: ReadLineService,
        private readonly index: TraderIndex | null,
        private readonly now: () => number = Date.now,
        private readonly seeker: SeekerApi | null = null
    ) {}

    private profile(address: string): Promise<TraderProfile> {
        const indexed = this.index?.get(address)?.profile;
        if (indexed && this.now() - indexed.fetchedAt < 2 * 60_000) return Promise.resolve(indexed);
        return this.profiles.get(address, 2 * 60_000, () => loadTraderProfile(this.phoenix, address, this.now()));
    }

    async build(address: string): Promise<WalletResponse> {
        const [profileR, pnlR, tradesR, seekerR] = await Promise.allSettled([
            this.profile(address),
            this.cg.configured ? this.cg.walletPnl(address) : Promise.reject(new Error("no key")),
            this.cg.configured ? this.cg.walletTrades30d(address) : Promise.reject(new Error("no key")),
            this.seeker?.configured ? this.seeker.check(address) : Promise.resolve({ seeker: false, mints: [] }),
        ]);
        if (profileR.status === "rejected") throw profileR.reason;
        if (seekerR.status === "rejected") {
            log.warn({ err: seekerR.reason instanceof Error ? seekerR.reason.message : String(seekerR.reason) }, "seeker check unavailable");
        }
        for (const [what, r] of [["pnl", pnlR], ["trades", tradesR]] as const) {
            if (r.status === "rejected" && this.cg.configured) {
                log.warn({ what, err: r.reason instanceof Error ? r.reason.message : String(r.reason) }, "spot data unavailable");
            }
        }
        const profile = profileR.value;
        const spot = summarizeSpot(
            pnlR.status === "fulfilled" ? pnlR.value : null,
            tradesR.status === "fulfilled" ? tradesR.value : null
        );
        const rec = this.index?.get(address);
        if (rec && seekerR.status === "fulfilled" && rec.seeker !== seekerR.value.seeker) {
            rec.seeker = seekerR.value.seeker;
            rec.seekerCheckedAt = this.now();
            this.index!.touch(address);
        }
        const c = classifyTrader({
            chain: rec?.activity ? { activity: rec.activity, sampledOrderTxs: this.index!.state.sampledOrderTxs } : null,
            state: profile.state,
            fills: profile.fills,
            spot:
                tradesR.status === "fulfilled"
                    ? { trades30d: tradesR.value.trades.length, truncated: tradesR.value.truncated }
                    : null,
        });

        const base: Omit<WalletResponse, "read"> = {
            address,
            kind: c.kind,
            kindReasons: c.reasons,
            // Unknown (RPC down) shows as no badge; it is not cached as "no SGT".
            seeker: seekerR.status === "fulfilled" ? seekerR.value.seeker : (rec?.seeker ?? false),
            phoenix: phoenixRecord(profile),
            spot,
            updatedAt: new Date(this.now()).toISOString(),
            attribution: ATTRIBUTION,
        };
        const read = await this.reads.lines({
            topic: "wallet",
            facts: walletFacts(base, profile),
            count: 3,
            fallback: () => walletTemplate(base, profile),
        });
        return { ...base, read: read.lines };
    }
}

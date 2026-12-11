/**
 * Recorded upstream responses (10 Dec 2026, trimmed to the fields the intel
 * code reads) and fakes built on them. Test-only: excluded from the build.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CoinGeckoApi, CgDerivativesExchange } from "../coingecko.js";
import type { ChainSource } from "../helius.js";
import type { RawChainTx } from "../chain-scan.js";
import type { FillHistory, PhoenixApi, PhoenixMarketInfo, RawPnlPoint, RawTraderState } from "../phoenix-api.js";

const here = dirname(fileURLToPath(import.meta.url));

export function fixture<T = unknown>(name: string): T {
    return JSON.parse(readFileSync(join(here, name), "utf8")) as T;
}

export const META = fixture<{ recordedAt: number; mm: string; person: string; spot: string }>("meta.json");
/** "Now" for every test: the moment the fixtures were recorded. */
export const NOW = META.recordedAt;

export class FakeCoinGecko implements CoinGeckoApi {
    configured = true;
    calls: string[] = [];
    derivativesExchange(id: string): Promise<CgDerivativesExchange> {
        this.calls.push(`ex:${id}`);
        try {
            return Promise.resolve(fixture<CgDerivativesExchange>(`cg-derivatives-${id}.json`));
        } catch {
            return Promise.resolve({ name: id, tickers: [] });
        }
    }
    coinMarket(id: string) {
        this.calls.push(`coin:${id}`);
        return Promise.resolve(fixture(`cg-coin-${id}.json`) as never);
    }
    marketChart7d(id: string) {
        this.calls.push(`chart:${id}`);
        return Promise.resolve(fixture(`cg-chart-${id}.json`) as never);
    }
    walletPnl(address: string) {
        this.calls.push(`wpnl:${address}`);
        if (address === META.spot) return Promise.resolve(fixture("cg-wallet-pnl-spot.json") as never);
        return Promise.resolve({ data: { attributes: { total_realized_pnl_usd: 0, total_unrealized_pnl_usd: 0, total_tokens: 0, token_stats: [] } } });
    }
    walletTrades30d(address: string) {
        this.calls.push(`wtrades:${address}`);
        if (address === META.spot) return Promise.resolve(fixture("cg-wallet-trades-spot.json") as never);
        return Promise.resolve({ trades: [], truncated: false });
    }
}

const TRADERS: Record<string, string> = { [META.mm]: "mm", [META.person]: "person" };

export class FakePhoenix implements PhoenixApi {
    calls: string[] = [];
    markets(): Promise<PhoenixMarketInfo[]> {
        return Promise.resolve(fixture<PhoenixMarketInfo[]>("phoenix-markets.json"));
    }
    traderState(a: string): Promise<RawTraderState | null> {
        this.calls.push(`state:${a}`);
        const name = TRADERS[a];
        return Promise.resolve(name ? fixture<RawTraderState>(`trader-${name}-state.json`) : null);
    }
    traderPnl(a: string): Promise<RawPnlPoint[]> {
        const name = TRADERS[a];
        return Promise.resolve(name ? fixture<RawPnlPoint[]>(`trader-${name}-pnl.json`) : []);
    }
    traderFills(a: string): Promise<FillHistory> {
        const name = TRADERS[a];
        return Promise.resolve(name ? fixture<FillHistory>(`trader-${name}-fills.json`) : { fills: [], truncated: false });
    }
    liveMarket(symbol: string) {
        try {
            return Promise.resolve(fixture(`phoenix-live-${symbol}.json`) as never);
        } catch {
            return Promise.resolve(null);
        }
    }
    hourlyCandles(symbol: string) {
        return Promise.resolve(fixture(`phoenix-candles-${symbol}.json`) as never);
    }
}

/** Serves the recorded SOL-market transactions once, then nothing new. */
export class FakeChain implements ChainSource {
    configured = true;
    calls: Array<{ address: string; afterSlot: number }> = [];
    constructor(private readonly byMarket: Record<string, RawChainTx[]>) {}
    recentTransactions(address: string, afterSlot: number): Promise<RawChainTx[]> {
        this.calls.push({ address, afterSlot });
        return Promise.resolve((this.byMarket[address] ?? []).filter((t) => t.slot > afterSlot));
    }
}

// ── Seeker Genesis Token (recorded Helius responses) ─────────────────────────

import type { ParsedAccount, ParsedTokenAccount, TokenRpc } from "../helius.js";

export interface SeekerFixture {
    holder: string;
    formerHolder: string;
    noToken2022: string;
    accounts: Record<string, ParsedTokenAccount[]>;
    mints: Record<string, ParsedAccount>;
}

export const SEEKER = fixture<SeekerFixture>("seeker-rpc.json");

export class FakeTokenRpc implements TokenRpc {
    configured = true;
    calls: string[] = [];
    failFor = new Set<string>();
    constructor(private readonly data: SeekerFixture = SEEKER) {}
    token2022Accounts(owner: string): Promise<ParsedTokenAccount[]> {
        this.calls.push(`accounts:${owner}`);
        if (this.failFor.has(owner)) return Promise.reject(new Error("rpc down"));
        return Promise.resolve(this.data.accounts[owner] ?? []);
    }
    parsedAccounts(addresses: string[]): Promise<Array<ParsedAccount | null>> {
        this.calls.push(`mints:${addresses.length}`);
        return Promise.resolve(addresses.map((a) => this.data.mints[a] ?? null));
    }
}

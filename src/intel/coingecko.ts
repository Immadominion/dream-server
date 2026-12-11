/**
 * CoinGecko Pro client (Analyst plan: 500 calls/min).
 *
 * The key lives only here and only in the `x-cg-pro-api-key` header; it is
 * never logged (URLs in errors carry no key) and never sent to the app.
 *
 * Caching: market data 60 s, charts and wallet data 10 min. Identical
 * in-flight requests share one upstream call.
 */

import config from "../config.js";
import { logger } from "../logger.js";
import { fetchJson, Gate, HttpError, TtlCache } from "./http.js";

const log = logger.child({ module: "coingecko" });

export const CG_MARKET_TTL_MS = 60_000;
export const CG_CHART_TTL_MS = 10 * 60_000;
export const CG_WALLET_TTL_MS = 10 * 60_000;

// ── Upstream shapes (only the fields we read) ──────────────────────────────

export interface CgDerivativeTicker {
    symbol: string;
    base: string;
    target: string;
    coin_id: string | null;
    contract_type: string;
    last: number | null;
    index: number | null;
    index_basis_percentage: number | null;
    /** Percent per hour on Phoenix, Hyperliquid and Pacifica (verified 10 Dec 2026). */
    funding_rate: number | null;
    open_interest_usd: number | null;
    h24_volume: number | null;
    h24_percentage_change: number | null;
    converted_volume?: { usd?: string | number };
    converted_last?: { usd?: string | number };
    last_traded: number | null;
    expired_at: string | null;
}

export interface CgDerivativesExchange {
    name: string;
    tickers?: CgDerivativeTicker[];
}

export interface CgCoinMarket {
    id: string;
    symbol: string;
    current_price: number | null;
    price_change_percentage_24h_in_currency?: number | null;
    price_change_percentage_7d_in_currency?: number | null;
    last_updated: string;
}

export interface CgMarketChart {
    prices: Array<[number, number]>;
}

export interface CgWalletTokenStat {
    network: string;
    address: string;
    symbol: string;
    name: string;
    realized_pnl_usd: string | null;
    unrealized_pnl_usd: string | null;
}

export interface CgWalletPnl {
    data?: {
        attributes?: {
            total_realized_pnl_usd: string | number | null;
            total_unrealized_pnl_usd: string | number | null;
            total_tokens: number | null;
            token_stats?: CgWalletTokenStat[];
        };
    };
}

export interface CgWalletTrade {
    attributes: {
        block_timestamp: string;
        kind: string;
        volume_in_usd: string;
        tx_hash: string;
    };
}

export interface CgWalletTrades {
    trades: CgWalletTrade[];
    /** True when more trades exist past the pages we read. */
    truncated: boolean;
}

/** What the intel builders need from CoinGecko (faked in tests). */
export interface CoinGeckoApi {
    readonly configured: boolean;
    derivativesExchange(id: string): Promise<CgDerivativesExchange>;
    coinMarket(id: string): Promise<CgCoinMarket | null>;
    marketChart7d(id: string): Promise<CgMarketChart>;
    walletPnl(address: string): Promise<CgWalletPnl>;
    walletTrades30d(address: string): Promise<CgWalletTrades>;
}

/** CoinGecko lists Scout watches (coin ids). */
export interface CoinGeckoSignals {
    readonly configured: boolean;
    /** `/search/trending`: the 15 most searched coins right now. */
    trendingCoinIds(): Promise<string[]>;
    /** `/coins/top_gainers_losers` (24h): the top 30 gainers. */
    topGainerIds(): Promise<string[]>;
}

/** Trending and gainer lists move slowly; 10 minutes keeps Scout fresh at 12 calls an hour. */
export const CG_SIGNAL_TTL_MS = 10 * 60_000;

/** Max wallet-trade pages (300 each) read per wallet lookup. */
const WALLET_TRADE_PAGES = 3;

export class CoinGeckoClient implements CoinGeckoApi, CoinGeckoSignals {
    private readonly cache = new TtlCache();
    private readonly gate = new Gate(8);
    /** Upstream calls made by this process (each is one API credit). */
    calls = 0;

    constructor(
        private readonly apiKey = config.COINGECKO_PRO_API_KEY,
        private readonly baseUrl = config.COINGECKO_API_URL
    ) {}

    get configured(): boolean {
        return this.apiKey.length > 0;
    }

    /**
     * Cached GET. With `ifNotFound`, a 404 is cached as that value for the
     * TTL instead of being retried on every request.
     */
    private get<T>(path: string, ttlMs: number, ifNotFound?: () => T): Promise<T> {
        if (!this.configured) {
            return Promise.reject(new Error("COINGECKO_PRO_API_KEY is not set"));
        }
        return this.cache.get(path, ttlMs, () =>
            this.gate.run(async () => {
                const started = Date.now();
                try {
                    const result = await fetchJson<T>(`${this.baseUrl}${path}`, {
                        headers: { "x-cg-pro-api-key": this.apiKey },
                        timeoutMs: 30_000,
                        onAttempt: () => {
                            this.calls += 1;
                        },
                    });
                    log.debug({ path, ms: Date.now() - started, calls: this.calls }, "coingecko call");
                    return result;
                } catch (err) {
                    if (ifNotFound && err instanceof HttpError && err.status === 404) return ifNotFound();
                    throw err;
                }
            })
        );
    }

    derivativesExchange(id: string): Promise<CgDerivativesExchange> {
        // Drift is listed in /derivatives/exchanges/list but its page 404s
        // ("market not found", 10 Dec 2026): treat that as no tickers.
        return this.get(
            `/derivatives/exchanges/${encodeURIComponent(id)}?include_tickers=all`,
            CG_MARKET_TTL_MS,
            () => ({ name: id, tickers: [] })
        );
    }

    async coinMarket(id: string): Promise<CgCoinMarket | null> {
        const rows = await this.get<CgCoinMarket[]>(
            `/coins/markets?vs_currency=usd&ids=${encodeURIComponent(id)}&price_change_percentage=24h,7d`,
            CG_MARKET_TTL_MS
        );
        return rows.find((r) => r.id === id) ?? null;
    }

    marketChart7d(id: string): Promise<CgMarketChart> {
        return this.get(
            `/coins/${encodeURIComponent(id)}/market_chart?vs_currency=usd&days=7`,
            CG_CHART_TTL_MS
        );
    }

    /**
     * `/coins/{id}/ohlc/range` in USD: rows of [timestampMs, open, high, low, close].
     * CoinGecko stamps each candle with its close time. Used by the agents backtest.
     */
    ohlcRange(id: string, fromSec: number, toSec: number, interval: "hourly" | "daily"): Promise<Array<[number, number, number, number, number]>> {
        return this.get(
            `/coins/${encodeURIComponent(id)}/ohlc/range?vs_currency=usd&from=${Math.floor(fromSec)}&to=${Math.floor(toSec)}&interval=${interval}`,
            CG_CHART_TTL_MS
        );
    }

    async trendingCoinIds(): Promise<string[]> {
        const res = await this.get<{ coins?: Array<{ item?: { id?: string } }> }>("/search/trending", CG_SIGNAL_TTL_MS);
        return (res.coins ?? []).map((c) => c.item?.id).filter((id): id is string => typeof id === "string");
    }

    async topGainerIds(): Promise<string[]> {
        const res = await this.get<{ top_gainers?: Array<{ id?: string }> }>(
            "/coins/top_gainers_losers?vs_currency=usd&duration=24h",
            CG_SIGNAL_TTL_MS
        );
        return (res.top_gainers ?? []).map((c) => c.id).filter((id): id is string => typeof id === "string");
    }

    walletPnl(address: string): Promise<CgWalletPnl> {
        return this.get(`/onchain/wallets/${address}/pnl?networks=solana`, CG_WALLET_TTL_MS);
    }

    walletTrades30d(address: string): Promise<CgWalletTrades> {
        // One cache entry for the whole 30-day read. CoinGecko needs `from` and
        // `to` together and rejects a `to` in the future, so the window ends at
        // the current minute.
        const key = `wallet-trades:${address}`;
        return this.cache.get(key, CG_WALLET_TTL_MS, async () => {
            const end = Math.floor(Date.now() / 60_000) * 60_000;
            const to = new Date(end).toISOString().slice(0, 16);
            const from = new Date(end - 30 * 86_400_000).toISOString().slice(0, 16);
            const trades: CgWalletTrade[] = [];
            let cursor: string | null = null;
            for (let page = 0; page < WALLET_TRADE_PAGES; page += 1) {
                const qs = new URLSearchParams({ from, to, per_page: "300" });
                if (cursor) qs.set("cursor", cursor);
                const res: { data?: CgWalletTrade[]; meta?: { next_cursor?: string | null } } =
                    await this.get(
                        `/onchain/networks/solana/wallets/${address}/trades?${qs.toString()}`,
                        CG_WALLET_TTL_MS
                    );
                trades.push(...(res.data ?? []));
                cursor = res.meta?.next_cursor ?? null;
                if (!cursor) break;
            }
            return { trades, truncated: cursor !== null };
        });
    }
}

export const coingecko = new CoinGeckoClient();

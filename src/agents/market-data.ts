/**
 * What the agents read about markets: closed 1h candles, mark, funding, and
 * the two universes ("majors" and Scout's CoinGecko list).
 *
 * Request budget: candles are fetched once per symbol per hour (a new closed
 * candle is the only reason to refetch; while waiting for it, at most once a
 * minute). Marks and funding come from the one Phoenix market socket. The
 * CoinGecko lists are cached 10 minutes to an hour.
 */

import { logger } from "../logger.js";
import type { CoinGeckoSignals, CgDerivativesExchange } from "../intel/coingecko.js";
import type { OhlcvQuery, PhoenixCandle, PhoenixLiveMarket, PhoenixMarketInfo } from "../intel/phoenix-api.js";
import { DAY_MS, HOUR_MS, utcDayStart } from "./risk.js";
import { LOOKBACK } from "./strategies.js";
import type { Candle } from "./types.js";

const log = logger.child({ module: "agent-market-data" });

export const CORE_MAJORS = ["BTC", "ETH", "SOL"] as const;
/** Busiest Phoenix markets added to the core three. */
export const EXTRA_MAJORS = 3;

export interface AgentMarketData {
    markets(): Promise<PhoenixMarketInfo[]>;
    /** Closed 1h candles, oldest first, at most LOOKBACK. */
    closedCandles(symbol: string, now: number): Promise<Candle[]>;
    /** Closed daily (00:00 UTC) candles, oldest first, at most LOOKBACK. */
    closedDailyCandles(symbol: string, now: number): Promise<Candle[]>;
    /** Phoenix mark price, or null when unavailable. */
    mark(symbol: string): Promise<number | null>;
    /** Phoenix funding, percent per hour, or null. */
    funding(symbol: string): Promise<number | null>;
    /** BTC, ETH, SOL plus the 3 crypto Phoenix markets with the most 24h volume. */
    majors(): Promise<string[]>;
    /** Phoenix markets whose coin is on CoinGecko's trending or top-gainers list. */
    scoutUniverse(): Promise<string[]>;
}

/** The Phoenix calls this needs (PhoenixPublicClient satisfies it). */
export interface PhoenixAgentSource {
    markets(): Promise<PhoenixMarketInfo[]>;
    liveMarket(symbol: string): Promise<PhoenixLiveMarket | null>;
    ohlcv(symbol: string, q?: OhlcvQuery): Promise<PhoenixCandle[]>;
}

export interface CoinGeckoAgentSource extends CoinGeckoSignals {
    derivativesExchange(id: string): Promise<CgDerivativesExchange>;
}

export function toCandle(c: PhoenixCandle): Candle {
    return {
        time: c.time,
        open: c.open ?? c.close,
        high: c.high ?? c.close,
        low: c.low ?? c.close,
        close: c.close,
        volume: c.volume ?? 0,
        markHigh: c.markHigh,
        markLow: c.markLow,
        markClose: c.markClose,
    };
}

/** Start of the newest candle that has fully closed at `now`. */
export const lastClosedStart = (now: number) => Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS;

/** Start of the newest daily candle that has fully closed at `now` (yesterday 00:00 UTC). */
export const lastClosedDayStart = (now: number) => utcDayStart(now) - DAY_MS;

/**
 * Crypto only: Phoenix tags each market with an asset class, and a crypto
 * market names its coin's CoinGecko id. FX (no class), equities (stocks,
 * ETFs, pre-IPO names like ANT, tokenized stocks with a CoinGecko id) and
 * commodities (GOLD) never count as "majors" or join Scout's list.
 */
export function isCryptoMarket(m: PhoenixMarketInfo): boolean {
    return m.marketStatus === "active" && m.metadata?.assetClass === "crypto" && !!m.metadata?.coinGeckoId;
}

export function activeMarket(markets: PhoenixMarketInfo[], symbol: string): PhoenixMarketInfo | null {
    return markets.find((m) => m.symbol === symbol && m.marketStatus === "active") ?? null;
}

/** Map CoinGecko's Phoenix tickers to active crypto Phoenix symbols by 24h USD volume. */
export function busiestPhoenixSymbols(ex: CgDerivativesExchange, markets: PhoenixMarketInfo[]): string[] {
    const crypto = markets.filter(isCryptoMarket);
    const bySymbol = new Map(crypto.map((m) => [m.symbol.toUpperCase(), m.symbol]));
    const byCoin = new Map(crypto.map((m) => [m.metadata!.coinGeckoId!, m.symbol]));
    const rows = (ex.tickers ?? [])
        .map((t) => ({
            symbol: bySymbol.get(t.base.toUpperCase()) ?? (t.coin_id ? byCoin.get(t.coin_id) : undefined),
            usd: Number(t.converted_volume?.usd ?? 0),
        }))
        .filter((r): r is { symbol: string; usd: number } => !!r.symbol && Number.isFinite(r.usd) && r.usd > 0)
        .sort((a, b) => b.usd - a.usd);
    return [...new Set(rows.map((r) => r.symbol))];
}

export function majorsFrom(busiest: string[]): string[] {
    const core: string[] = [...CORE_MAJORS];
    const extra = busiest.filter((s) => !core.includes(s)).slice(0, EXTRA_MAJORS);
    return [...core, ...extra];
}

/** Active crypto Phoenix markets whose CoinGecko id is in `coinIds` (list order kept). */
export function phoenixSymbolsForCoins(coinIds: string[], markets: PhoenixMarketInfo[]): string[] {
    const out: string[] = [];
    for (const id of coinIds) {
        const m = markets.find((x) => isCryptoMarket(x) && x.metadata?.coinGeckoId === id);
        if (m && !out.includes(m.symbol)) out.push(m.symbol);
    }
    return out;
}

export class PhoenixAgentMarketData implements AgentMarketData {
    private readonly candles = new Map<string, { candles: Candle[]; fetchedAt: number }>();
    private readonly daily = new Map<string, { candles: Candle[]; fetchedAt: number }>();
    private majorsCache: { value: string[]; at: number } | null = null;
    private scoutCache: { value: string[]; at: number } | null = null;

    constructor(
        private readonly phoenix: PhoenixAgentSource,
        private readonly cg: CoinGeckoAgentSource,
        private readonly clock: () => number = Date.now
    ) {}

    markets(): Promise<PhoenixMarketInfo[]> {
        return this.phoenix.markets();
    }

    async closedCandles(symbol: string, now: number): Promise<Candle[]> {
        const expected = lastClosedStart(now);
        const hit = this.candles.get(symbol);
        if (hit && (hit.candles.at(-1)?.time ?? 0) >= expected) return hit.candles;
        if (hit && this.clock() - hit.fetchedAt < 60_000) return hit.candles;
        try {
            const rows = await this.phoenix.ohlcv(symbol, { timeframe: "1h", limit: LOOKBACK + 2, ttlMs: 30_000 });
            const closed = rows.filter((r) => r.time + HOUR_MS <= now).map(toCandle).slice(-LOOKBACK);
            this.candles.set(symbol, { candles: closed, fetchedAt: this.clock() });
            return closed;
        } catch (err) {
            log.warn({ symbol, err: String(err) }, "candles unavailable");
            if (hit) return hit.candles;
            throw err;
        }
    }

    /** Fetched once per daily close; while waiting for it to appear, at most once a minute. */
    async closedDailyCandles(symbol: string, now: number): Promise<Candle[]> {
        const expected = lastClosedDayStart(now);
        const hit = this.daily.get(symbol);
        if (hit && (hit.candles.at(-1)?.time ?? 0) >= expected) return hit.candles;
        if (hit && this.clock() - hit.fetchedAt < 60_000) return hit.candles;
        try {
            const rows = await this.phoenix.ohlcv(symbol, { timeframe: "1d", limit: LOOKBACK + 2, ttlMs: 30_000 });
            const closed = rows.filter((r) => r.time + DAY_MS <= now).map(toCandle).slice(-LOOKBACK);
            this.daily.set(symbol, { candles: closed, fetchedAt: this.clock() });
            return closed;
        } catch (err) {
            log.warn({ symbol, err: String(err) }, "daily candles unavailable");
            if (hit) return hit.candles;
            throw err;
        }
    }

    async mark(symbol: string): Promise<number | null> {
        const live = await this.phoenix.liveMarket(symbol);
        if (live && live.markPx > 0) return live.markPx;
        const last = this.candles.get(symbol)?.candles.at(-1);
        return last ? (last.markClose ?? last.close) : null;
    }

    async funding(symbol: string): Promise<number | null> {
        const live = await this.phoenix.liveMarket(symbol);
        return live && Number.isFinite(live.funding) ? live.funding : null;
    }

    async majors(): Promise<string[]> {
        const now = this.clock();
        if (this.majorsCache && now - this.majorsCache.at < HOUR_MS) return this.majorsCache.value;
        let value: string[] = [...CORE_MAJORS];
        try {
            const [ex, markets] = await Promise.all([this.cg.derivativesExchange("phoenix"), this.phoenix.markets()]);
            value = majorsFrom(busiestPhoenixSymbols(ex, markets));
        } catch (err) {
            log.warn({ err: String(err) }, "busiest Phoenix markets unavailable; using BTC, ETH, SOL");
            if (this.majorsCache) return this.majorsCache.value;
        }
        this.majorsCache = { value, at: now };
        return value;
    }

    async scoutUniverse(): Promise<string[]> {
        const now = this.clock();
        if (this.scoutCache && now - this.scoutCache.at < 10 * 60_000) return this.scoutCache.value;
        try {
            const [trending, gainers, markets] = await Promise.all([
                this.cg.trendingCoinIds(),
                this.cg.topGainerIds(),
                this.phoenix.markets(),
            ]);
            const value = phoenixSymbolsForCoins([...trending, ...gainers], markets);
            this.scoutCache = { value, at: now };
            return value;
        } catch (err) {
            log.warn({ err: String(err) }, "CoinGecko trending/gainers unavailable");
            return this.scoutCache?.value ?? [];
        }
    }
}

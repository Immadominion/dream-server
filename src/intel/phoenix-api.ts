/**
 * Read-only client for Phoenix's public perps API (perp-api.phoenix.trade).
 *
 * Query params copy the Dream app's PhoenixTraderService: `/pnl` returns 400
 * without `resolution` and `limit`, and `startTime` is in milliseconds.
 */

import config from "../config.js";
import { logger } from "../logger.js";
import { toNumber } from "../phoenix/amount.js";
import { phoenixLimiter, type PhoenixPriority } from "../phoenix/limiter.js";
import { fetchJson, HttpError, TtlCache } from "./http.js";

const log = logger.child({ module: "phoenix-api" });

const DAY_MS = 86_400_000;

// ── Upstream shapes ────────────────────────────────────────────────────────

export interface PhoenixLeverageTier {
    maxLeverage: number;
    maxSizeBaseLots: number;
}

export interface PhoenixMarketInfo {
    symbol: string;
    marketStatus: string;
    marketPubkey: string;
    baseLotsDecimals: number;
    takerFee: number;
    makerFee: number;
    leverageTiers: PhoenixLeverageTier[];
    riskFactors?: { maintenance?: number };
    fundingIntervalSeconds: number;
    fundingPeriodSeconds: number;
    metadata?: { name?: string; coinGeckoId?: string | null; assetClass?: string };
    statsSnapshot?: { openInterestBaseLots?: string };
}

export interface RawPhoenixPosition {
    symbol?: string;
    positionSize?: unknown;
    positionValue?: unknown;
    entryPrice?: unknown;
    unrealizedPnl?: unknown;
    positionInitialMargin?: unknown;
    initialMargin?: unknown;
}

export interface RawLimitOrder {
    side?: string;
    isConditionalOrder?: boolean;
    isStopLoss?: boolean;
}

export interface RawTraderView {
    traderPdaIndex?: number;
    traderSubaccountIndex?: number;
    collateralBalance?: unknown;
    portfolioValue?: unknown;
    unrealizedPnl?: unknown;
    positions?: RawPhoenixPosition[];
    limitOrders?: Record<string, RawLimitOrder[]>;
    numMarketsWithSplines?: number;
}

export interface RawTraderState {
    authority?: string;
    traders?: RawTraderView[];
}

export interface RawPnlPoint {
    timestamp: number;
    cumulativePnl: number;
    unrealizedPnl: number;
    cumulativeFundingPayment?: number;
    cumulativeTakerFee?: number;
}

export interface RawFill {
    marketSymbol: string;
    subaccountIndex?: number;
    timestamp: string;
    instructionType?: string;
    baseLotsBefore: string;
    baseLotsAfter: string;
    price: string;
    realizedPnl: string;
    fees?: string;
    liquidity?: string;
    tradeType?: string;
}

export interface FillHistory {
    fills: RawFill[];
    /** True when older fills exist past what we read. */
    truncated: boolean;
}

export interface PhoenixLiveMarket {
    symbol: string;
    markPx: number;
    oraclePx: number;
    /** Percent per funding interval (1 h on every Phoenix market). */
    funding: number;
    openInterest: number;
    dayNtlVlm: number;
}

/**
 * One candle from Phoenix `/candles` (checked 11 Dec 2026): trade OHLCV plus
 * mark OHLC, `time` = candle start in ms UTC. Only closed candles came back
 * for 1h (the current hour was not in the list).
 */
export interface PhoenixCandle {
    time: number;
    close: number;
    open?: number;
    high?: number;
    low?: number;
    /** Base-unit volume traded in the candle. */
    volume?: number;
    markHigh?: number;
    markLow?: number;
    markClose?: number;
}

export interface OhlcvQuery {
    /** Phoenix timeframe, e.g. "1h". */
    timeframe?: string;
    limit?: number;
    /** ms UTC. */
    startTime?: number;
    endTime?: number;
    /** Cache lifetime for this exact query. */
    ttlMs?: number;
    background?: boolean;
}

/** One hourly funding print, percent per hour (+ = longs pay shorts). */
export interface FundingPoint {
    time: number;
    ratePctPerHour: number;
}

/** `background` requests (the indexer) yield to user requests. */
export interface RequestOpts {
    background?: boolean;
}

const coolDownPhoenix = (ms: number) => phoenixLimiter.coolDown(ms);

function priorityOf(opts: RequestOpts): PhoenixPriority {
    return opts.background ? "indexer" : "intel";
}

export interface PhoenixApi {
    markets(): Promise<PhoenixMarketInfo[]>;
    traderState(authority: string, opts?: RequestOpts): Promise<RawTraderState | null>;
    traderPnl(authority: string, opts?: RequestOpts): Promise<RawPnlPoint[]>;
    traderFills(authority: string, opts?: RequestOpts): Promise<FillHistory>;
    liveMarket(symbol: string): Promise<PhoenixLiveMarket | null>;
    hourlyCandles(symbol: string, hours: number): Promise<PhoenixCandle[]>;
}

const FILL_PAGE = 500;
const FILL_PAGES = 2;

export class PhoenixPublicClient implements PhoenixApi {
    private readonly cache = new TtlCache();
    // Phoenix answers bursts with 429 + retry-after: 2. Every Phoenix call in
    // the process shares one limiter (src/phoenix/limiter.ts): order builds
    // and copy-engine reads first, then user requests, then the indexer.
    private readonly gate = {
        run: <T>(task: () => Promise<T>, opts: RequestOpts = {}): Promise<T> =>
            phoenixLimiter.run(priorityOf(opts), task),
    };
    private feed: PhoenixMarketFeed | null = null;

    constructor(private readonly baseUrl = config.PHOENIX_API_URL) {}

    private get<T>(path: string, ttlMs: number, opts: RequestOpts = {}): Promise<T> {
        return this.cache.get(path, ttlMs, () =>
            this.gate.run(() => fetchJson<T>(`${this.baseUrl}${path}`, { timeoutMs: 30_000, retries: 4, onRateLimited: coolDownPhoenix }), opts)
        );
    }

    async markets(): Promise<PhoenixMarketInfo[]> {
        try {
            return await this.get<PhoenixMarketInfo[]>("/exchange/markets", 10 * 60_000);
        } catch (err) {
            const stale = this.cache.peek<PhoenixMarketInfo[]>("/exchange/markets");
            if (stale) {
                log.warn({ err }, "markets refresh failed; serving the last list");
                return stale;
            }
            throw err;
        }
    }

    async traderState(authority: string, opts: RequestOpts = {}): Promise<RawTraderState | null> {
        try {
            const state = await this.get<RawTraderState>(`/trader/${authority}/state`, 60_000, opts);
            return state?.traders && state.traders.length > 0 ? state : null;
        } catch (err) {
            if (err instanceof HttpError && err.status === 404) return null;
            throw err;
        }
    }

    async traderPnl(authority: string, opts: RequestOpts = {}): Promise<RawPnlPoint[]> {
        // 4 h buckets over 31 days: ~186 points, enough for 7 d, 30 d and drawdown.
        // Pin the start to the hour so the cache key is stable.
        const start = Math.floor((Date.now() - 31 * DAY_MS) / 3_600_000) * 3_600_000;
        try {
            const rows = await this.get<RawPnlPoint[]>(
                `/trader/${authority}/pnl?resolution=4h&limit=200&startTime=${start}`,
                5 * 60_000,
                opts
            );
            return Array.isArray(rows) ? rows : [];
        } catch (err) {
            if (err instanceof HttpError && err.status === 404) return [];
            throw err;
        }
    }

    traderFills(authority: string, opts: RequestOpts = {}): Promise<FillHistory> {
        return this.cache.get(`fills:${authority}`, 5 * 60_000, async () => {
            const cutoff = Date.now() - 30 * DAY_MS;
            const fills: RawFill[] = [];
            let cursor: string | null = null;
            let hasMore = false;
            for (let page = 0; page < FILL_PAGES; page += 1) {
                const qs = new URLSearchParams({ limit: String(FILL_PAGE) });
                if (cursor) qs.set("cursor", cursor);
                let res: { data?: RawFill[]; nextCursor?: string | null; hasMore?: boolean };
                try {
                    res = await this.gate.run(
                        () =>
                            fetchJson(`${this.baseUrl}/trader/${authority}/trades-history?${qs}`, {
                                timeoutMs: 30_000,
                                retries: 4,
                                onRateLimited: coolDownPhoenix,
                            }),
                        opts
                    );
                } catch (err) {
                    if (err instanceof HttpError && err.status === 404) break;
                    throw err;
                }
                const rows = res.data ?? [];
                fills.push(...rows);
                hasMore = Boolean(res.hasMore && res.nextCursor);
                cursor = res.nextCursor ?? null;
                const oldest = rows.at(-1);
                if (!hasMore || !oldest || Date.parse(oldest.timestamp) < cutoff) break;
            }
            const oldestRead = fills.at(-1);
            const truncated = hasMore && !!oldestRead && Date.parse(oldestRead.timestamp) >= cutoff;
            return { fills, truncated };
        });
    }

    /**
     * Live funding, mark and oracle for one market from Phoenix's websocket
     * `market` channel (the REST market endpoint has no current funding rate).
     * Served from one long-lived socket (PhoenixMarketFeed).
     */
    liveMarket(symbol: string): Promise<PhoenixLiveMarket | null> {
        this.feed ??= new PhoenixMarketFeed(this.wsUrl());
        return this.feed.get(symbol).catch((err) => {
            log.warn({ symbol, err: String(err) }, "phoenix live market unavailable");
            return null;
        });
    }

    /** Close the market socket (shutdown). */
    closeFeed(): void {
        this.feed?.close();
    }

    async hourlyCandles(symbol: string, hours: number): Promise<PhoenixCandle[]> {
        return this.ohlcv(symbol, { timeframe: "1h", limit: hours + 1, ttlMs: 10 * 60_000 });
    }

    /** Candles with OHLCV and mark OHLC, oldest first. */
    async ohlcv(symbol: string, q: OhlcvQuery = {}): Promise<PhoenixCandle[]> {
        const qs = new URLSearchParams({ symbol, timeframe: q.timeframe ?? "1h" });
        if (q.limit) qs.set("limit", String(q.limit));
        if (q.startTime) qs.set("startTime", String(Math.floor(q.startTime)));
        if (q.endTime) qs.set("endTime", String(Math.floor(q.endTime)));
        const rows = await this.get<Array<Record<string, unknown>>>(`/candles?${qs}`, q.ttlMs ?? 60_000, {
            background: q.background,
        });
        const opt = (v: unknown) => (v === undefined || v === null ? undefined : toNumber(v));
        return (Array.isArray(rows) ? rows : [])
            .map((r) => ({
                time: toNumber(r.time),
                close: toNumber(r.close),
                open: opt(r.open),
                high: opt(r.high),
                low: opt(r.low),
                volume: opt(r.volume),
                markHigh: opt(r.markHigh),
                markLow: opt(r.markLow),
                markClose: opt(r.markClose),
            }))
            .filter((r) => r.time > 0 && r.close > 0)
            .sort((a, b) => a.time - b.time);
    }

    /**
     * Hourly funding history (`/v1/funding/{symbol}/rates`). Checked 11 Dec
     * 2026: `timestamp` is unix seconds and `fundingRatePercentage` a string
     * in percent per hour; the API allows up to a year and 10,000 points.
     */
    async fundingHistory(symbol: string, startTime: number, endTime?: number): Promise<FundingPoint[]> {
        const qs = new URLSearchParams({ startTime: String(Math.floor(startTime)), limit: "10000" });
        if (endTime) qs.set("endTime", String(Math.floor(endTime)));
        const res = await this.get<{ rates?: Array<{ timestamp: unknown; fundingRatePercentage: unknown }> }>(
            `/v1/funding/${encodeURIComponent(symbol)}/rates?${qs}`,
            10 * 60_000
        );
        return (res?.rates ?? [])
            .map((r) => {
                const raw = r.timestamp;
                const t = typeof raw === "string" && !/^\d+$/.test(raw) ? Date.parse(raw) : toNumber(raw);
                return { time: t < 1e12 ? t * 1000 : t, ratePctPerHour: toNumber(r.fundingRatePercentage) };
            })
            .filter((r) => r.time > 0)
            .sort((a, b) => a.time - b.time);
    }

    private wsUrl(): string {
        const url = new URL(this.baseUrl);
        url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
        url.pathname = "/v1/ws";
        return url.toString();
    }
}

/**
 * One long-lived socket to Phoenix's market channel. Symbols are subscribed
 * on first use and their latest message is kept; later reads are instant.
 * The socket closes after 15 idle minutes and reconnects on the next read.
 */
export class PhoenixMarketFeed {
    private ws: WebSocket | null = null;
    private open = false;
    private readonly latest = new Map<string, { value: PhoenixLiveMarket; at: number }>();
    private readonly wanted = new Set<string>();
    private readonly waiters = new Map<string, Array<() => void>>();
    private lastUse = 0;
    private idleTimer: NodeJS.Timeout | null = null;

    constructor(
        private readonly url: string,
        private readonly maxAgeMs = 120_000,
        private readonly idleMs = 15 * 60_000
    ) {}

    async get(symbol: string, waitMs = 6_000): Promise<PhoenixLiveMarket | null> {
        this.lastUse = Date.now();
        this.armIdle();
        const fresh = this.fresh(symbol);
        if (fresh) return fresh;
        this.wanted.add(symbol);
        this.connect();
        if (this.open) this.subscribe(symbol);
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, waitMs);
            timer.unref?.();
            const list = this.waiters.get(symbol) ?? [];
            list.push(() => {
                clearTimeout(timer);
                resolve();
            });
            this.waiters.set(symbol, list);
        });
        return this.fresh(symbol);
    }

    close(): void {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = null;
        const ws = this.ws;
        this.ws = null;
        this.open = false;
        try {
            ws?.close();
        } catch {
            /* already closed */
        }
    }

    private fresh(symbol: string): PhoenixLiveMarket | null {
        const hit = this.latest.get(symbol);
        return hit && Date.now() - hit.at <= this.maxAgeMs ? hit.value : null;
    }

    private armIdle(): void {
        if (this.idleTimer) return;
        this.idleTimer = setInterval(() => {
            if (Date.now() - this.lastUse > this.idleMs) {
                this.close();
                this.wanted.clear();
            }
        }, 60_000);
        this.idleTimer.unref?.();
    }

    private subscribe(symbol: string): void {
        try {
            this.ws?.send(JSON.stringify({ type: "subscribe", subscription: { channel: "market", symbol } }));
        } catch (err) {
            log.warn({ symbol, err: String(err) }, "market subscribe failed");
        }
    }

    private connect(): void {
        if (this.ws) return;
        const ws = new WebSocket(this.url);
        this.ws = ws;
        ws.onopen = () => {
            this.open = true;
            for (const symbol of this.wanted) this.subscribe(symbol);
        };
        ws.onclose = () => {
            if (this.ws === ws) {
                this.ws = null;
                this.open = false;
            }
        };
        ws.onerror = () => {
            log.warn("phoenix market feed error");
            try {
                ws.close();
            } catch {
                /* ignore */
            }
            if (this.ws === ws) {
                this.ws = null;
                this.open = false;
            }
        };
        ws.onmessage = (event: MessageEvent) => {
            let msg: Record<string, unknown>;
            try {
                msg = JSON.parse(String(event.data)) as Record<string, unknown>;
            } catch {
                return;
            }
            if (msg.channel !== "market" || typeof msg.symbol !== "string") return;
            const symbol = msg.symbol;
            const value: PhoenixLiveMarket = {
                symbol,
                markPx: toNumber(msg.markPx),
                oraclePx: toNumber(msg.oraclePx),
                funding: toNumber(msg.funding),
                openInterest: toNumber(msg.openInterest),
                dayNtlVlm: toNumber(msg.dayNtlVlm),
            };
            if (!Number.isFinite(value.funding) || !(value.markPx > 0)) return;
            this.latest.set(symbol, { value, at: Date.now() });
            const list = this.waiters.get(symbol);
            if (list) {
                this.waiters.delete(symbol);
                for (const wake of list) wake();
            }
        };
    }
}

export const phoenixApi = new PhoenixPublicClient();

/** Canonical Phoenix symbol for user input ("sol", "SOL-PERP" → "SOL"), or null. */
export function resolveSymbol(input: string, markets: PhoenixMarketInfo[]): PhoenixMarketInfo | null {
    const wanted = input.trim().replace(/-PERP$/i, "").toUpperCase();
    if (!/^[A-Z0-9]{1,16}$/.test(wanted)) return null;
    return (
        markets.find((m) => m.symbol.toUpperCase() === wanted && m.marketStatus === "active") ??
        null
    );
}

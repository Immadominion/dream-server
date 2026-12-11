/**
 * Phoenix trader-state reader for the copy engine.
 *
 * Fetches GET /trader/{authority}/state and extracts open positions,
 * faithfully porting the Dream client's parsing:
 *  - The response holds a `traders[]` array (one per subaccount).
 *  - Positions are read across all trader views (isolated positions live on
 *    non-primary subaccounts and would otherwise disappear), and each keeps
 *    the account it sits in (`traderPdaIndex`, `traderSubaccountIndex`).
 *  - `positionSize` is signed: >= 0 → long, < 0 → short; size is its absolute.
 *  - Money fields are amount objects (see ./amount.ts).
 *
 * FAIL CLOSED. Any failure — a 429, a 5xx, a timeout, a body without a
 * `traders` array, a malformed position — returns `null`, never `[]`. An
 * empty list means "no open positions", and the engine would mirror that as
 * a close of everything. Callers must skip their work on `null`.
 *
 * Never cached: every call is a fresh read (closes depend on it).
 */

import config from "../config.js";
import { retryAfterMs } from "../intel/http.js";
import { logger } from "../logger.js";
import { toNumber } from "./amount.js";
import { phoenixLimiter, type PhoenixPriority } from "./limiter.js";
import type { LeaderPosition } from "./types.js";

const log = logger.child({ module: "phoenix-trader-state" });

interface RawPosition {
    symbol?: unknown;
    positionSize?: unknown;
    positionValue?: unknown;
    entryPrice?: unknown;
}

interface RawTraderView {
    traderPdaIndex?: unknown;
    traderSubaccountIndex?: unknown;
    portfolioValue?: unknown;
    positions?: unknown;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface TraderStateOptions {
    priority?: PhoenixPriority;
    timeoutMs?: number;
    /** Test seam. */
    fetchImpl?: FetchLike;
    baseUrl?: string;
}

const isIndex = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/**
 * Parse a trader-state body into open positions (size > 0). Returns null when
 * the body is not a usable state: no `traders` array, an empty one, or any
 * position or account index that cannot be read.
 */
export function parseTraderPositions(data: unknown): LeaderPosition[] | null {
    const traders = (data as { traders?: unknown } | null)?.traders;
    if (!Array.isArray(traders) || traders.length === 0) return null;

    const positions: LeaderPosition[] = [];
    for (const raw of traders as RawTraderView[]) {
        if (!raw || typeof raw !== "object") return null;
        const pdaIndex = raw.traderPdaIndex ?? 0;
        const subaccountIndex = raw.traderSubaccountIndex ?? 0;
        if (!isIndex(pdaIndex) || !isIndex(subaccountIndex)) return null;
        if (raw.positions !== undefined && !Array.isArray(raw.positions)) return null;
        const equity = toNumber(raw.portfolioValue);
        for (const p of (raw.positions ?? []) as RawPosition[]) {
            if (!p || typeof p !== "object") return null;
            if (typeof p.symbol !== "string" || p.symbol.length === 0) return null;
            const signedSize = toNumber(p.positionSize);
            if (!Number.isFinite(signedSize)) return null;
            const size = Math.abs(signedSize);
            if (size <= 0) continue;
            positions.push({
                market: p.symbol,
                side: signedSize >= 0 ? "long" : "short",
                size,
                entryPrice: toNumber(p.entryPrice),
                leverage:
                    equity > 0
                        ? Math.round((Math.abs(toNumber(p.positionValue)) / equity) * 10) / 10
                        : null,
                pdaIndex,
                subaccountIndex,
            });
        }
    }
    return positions;
}

/**
 * Fetch a trader's current open positions (size > 0) across every
 * subaccount. `null` on ANY failure — see the header.
 */
export async function fetchTraderPositions(
    authority: string,
    opts: TraderStateOptions = {}
): Promise<LeaderPosition[] | null> {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const baseUrl = opts.baseUrl ?? config.PHOENIX_API_URL;
    try {
        return await phoenixLimiter.run(opts.priority ?? "position", async () => {
            const res = await fetchImpl(`${baseUrl}/trader/${authority}/state`, {
                headers: { Accept: "application/json", "Cache-Control": "no-cache" },
                signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
            });
            if (!res.ok) {
                if (res.status === 429) phoenixLimiter.coolDown(retryAfterMs(res));
                log.warn({ authority, status: res.status }, "trader state fetch failed — skipping");
                return null;
            }
            const positions = parseTraderPositions(await res.json());
            if (positions === null) log.warn({ authority }, "trader state unreadable — skipping");
            return positions;
        });
    } catch (err) {
        log.warn({ authority, err: err instanceof Error ? err.message : String(err) }, "trader state read threw — skipping");
        return null;
    }
}

/** Back-compat name for leader reads. Fails closed like fetchTraderPositions. */
export function fetchLeaderPositions(authority: string): Promise<LeaderPosition[] | null> {
    return fetchTraderPositions(authority, { priority: "position" });
}

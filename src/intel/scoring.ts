/**
 * Trader scoring from Phoenix's own records. Pure functions; no I/O.
 *
 * - PnL over a window = change in total PnL (realized `cumulativePnl` plus
 *   `unrealizedPnl`, the same sum the app shows) between the last point and
 *   the last point at or before the window start, from Phoenix's 4 h series.
 * - Win rate = closing fills (realizedPnl ≠ 0) in 30 days that made money.
 * - Max drawdown = largest fall from a running peak of reconstructed equity
 *   (current equity minus later PnL) over 30 days. Unknown (null) when the
 *   reconstruction goes ≤ 0, which means deposits or withdrawals dominate.
 */

import { toNumber } from "../phoenix/amount.js";
import type { RawFill, RawPnlPoint, RawTraderState } from "./phoenix-api.js";
import type { IntelPosition } from "./types.js";

export const DAY_MS = 86_400_000;

export const round = (n: number, dp: number): number => {
    const f = 10 ** dp;
    return Math.round(n * f) / f;
};

// ── State ──────────────────────────────────────────────────────────────────

export interface StateSummary {
    found: boolean;
    collateralUsd: number;
    uPnlUsd: number;
    equityUsd: number;
    openPositions: IntelPosition[];
    openPositionCount: number;
    subaccountsWithPositions: number;
    /** Markets with resting non-conditional bids and asks at the same time. */
    quotesBothSidesIn: string[];
    splineMarkets: number;
}

export const MAX_POSITIONS_LISTED = 10;

export function summarizeState(state: RawTraderState | null): StateSummary {
    const empty: StateSummary = {
        found: false,
        collateralUsd: 0,
        uPnlUsd: 0,
        equityUsd: 0,
        openPositions: [],
        openPositionCount: 0,
        subaccountsWithPositions: 0,
        quotesBothSidesIn: [],
        splineMarkets: 0,
    };
    const views = state?.traders ?? [];
    if (views.length === 0) return empty;

    let collateral = 0;
    let upnl = 0;
    let equity = 0;
    let subsWithPositions = 0;
    let splineMarkets = 0;
    const positions: IntelPosition[] = [];
    const bothSides = new Set<string>();

    for (const view of views) {
        const viewEquity = toNumber(view.portfolioValue);
        collateral += toNumber(view.collateralBalance);
        upnl += toNumber(view.unrealizedPnl);
        equity += viewEquity;
        splineMarkets += Math.max(0, Number(view.numMarketsWithSplines ?? 0) || 0);

        let held = 0;
        for (const p of view.positions ?? []) {
            const size = toNumber(p.positionSize);
            if (size === 0) continue;
            held += 1;
            const value = Math.abs(toNumber(p.positionValue));
            positions.push({
                symbol: (p.symbol ?? "").replace(/-PERP$/i, ""),
                side: size > 0 ? "long" : "short",
                sizeUsd: round(value, 2),
                // Effective leverage: notional over the equity of the account
                // that carries it (isolated subaccounts hold one position each).
                leverage: viewEquity > 0 ? round(value / viewEquity, 1) : null,
                entryPrice: toNumber(p.entryPrice),
                uPnlUsd: round(toNumber(p.unrealizedPnl), 2),
            });
        }
        if (held > 0) subsWithPositions += 1;

        for (const [symbol, orders] of Object.entries(view.limitOrders ?? {})) {
            const live = (orders ?? []).filter((o) => !o.isConditionalOrder && !o.isStopLoss);
            if (live.some((o) => o.side === "bid") && live.some((o) => o.side === "ask")) {
                bothSides.add(symbol);
            }
        }
    }

    positions.sort((a, b) => b.sizeUsd - a.sizeUsd);
    return {
        found: true,
        collateralUsd: round(collateral, 2),
        uPnlUsd: round(upnl, 2),
        equityUsd: round(equity, 2),
        openPositions: positions.slice(0, MAX_POSITIONS_LISTED),
        openPositionCount: positions.length,
        subaccountsWithPositions: subsWithPositions,
        quotesBothSidesIn: [...bothSides].sort(),
        splineMarkets,
    };
}

// ── PnL series ─────────────────────────────────────────────────────────────

export interface PnlSummary {
    pnl7dUsd: number | null;
    pnl30dUsd: number | null;
    maxDrawdownPct: number | null;
}

const total = (p: RawPnlPoint) => toNumber(p.cumulativePnl) + toNumber(p.unrealizedPnl);
/** Phoenix timestamps are seconds; accept ms too. */
const pointMs = (p: RawPnlPoint) => (p.timestamp > 1e12 ? p.timestamp : p.timestamp * 1000);

export function summarizePnl(points: RawPnlPoint[], equityNowUsd: number, now = Date.now()): PnlSummary {
    const series = [...points].filter((p) => Number.isFinite(p.timestamp)).sort((a, b) => pointMs(a) - pointMs(b));
    if (series.length === 0) return { pnl7dUsd: null, pnl30dUsd: null, maxDrawdownPct: null };

    const latest = total(series.at(-1)!);
    const change = (days: number) => {
        const start = now - days * DAY_MS;
        let base: RawPnlPoint | undefined;
        for (const p of series) {
            if (pointMs(p) <= start) base = p;
            else break;
        }
        // No point before the window: the account started inside it, from 0.
        return round(latest - (base ? total(base) : 0), 2);
    };

    const windowStart = now - 30 * DAY_MS;
    const inWindow = series.filter((p) => pointMs(p) >= windowStart);
    let maxDrawdownPct: number | null = null;
    if (inWindow.length >= 2 && equityNowUsd > 0) {
        let peak = Number.NEGATIVE_INFINITY;
        let worst = 0;
        let valid = true;
        for (const p of inWindow) {
            const equity = equityNowUsd - (latest - total(p));
            if (equity <= 0) {
                valid = false;
                break;
            }
            peak = Math.max(peak, equity);
            worst = Math.max(worst, (peak - equity) / peak);
        }
        maxDrawdownPct = valid ? round(worst * 100, 1) : null;
    }

    return { pnl7dUsd: change(7), pnl30dUsd: change(30), maxDrawdownPct };
}

// ── Fills ──────────────────────────────────────────────────────────────────

export interface FillSummary {
    trades30d: number;
    /** trades30d is a lower bound (more fills exist than we read). */
    truncated: boolean;
    closes30d: number;
    winRatePct: number | null;
    lastTradeAt: string | null;
    makerShare: number | null;
    fillsPerDay: number;
    /** Days from the first to the last fill read in the 30-day window. */
    spanDays?: number;
    medianHoldMinutes: number | null;
    roundTrips: number;
}

const near0 = (n: number) => Math.abs(n) < 1e-9;

function median(xs: number[]): number | null {
    if (xs.length === 0) return null;
    const s = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function summarizeFills(fills: RawFill[], truncated: boolean, now = Date.now()): FillSummary {
    const cutoff = now - 30 * DAY_MS;
    const rows = fills
        .map((f) => ({ f, t: Date.parse(f.timestamp) }))
        .filter((r) => Number.isFinite(r.t) && r.t >= cutoff)
        .sort((a, b) => a.t - b.t);

    let wins = 0;
    let closes = 0;
    let makers = 0;
    let withLiquidity = 0;
    const openedAt = new Map<string, number>();
    const holds: number[] = [];

    for (const { f, t } of rows) {
        const realized = toNumber(f.realizedPnl);
        if (!near0(realized)) {
            closes += 1;
            if (realized > 0) wins += 1;
        }
        if (f.liquidity === "maker" || f.liquidity === "taker") {
            withLiquidity += 1;
            if (f.liquidity === "maker") makers += 1;
        }

        const key = `${f.subaccountIndex ?? 0}:${f.marketSymbol}`;
        const before = toNumber(f.baseLotsBefore);
        const after = toNumber(f.baseLotsAfter);
        const flipped = !near0(before) && !near0(after) && Math.sign(before) !== Math.sign(after);
        if (!near0(before) && (near0(after) || flipped)) {
            const opened = openedAt.get(key);
            if (opened !== undefined) holds.push(t - opened);
            openedAt.delete(key);
        }
        if (!near0(after) && (near0(before) || flipped)) openedAt.set(key, t);
    }

    const n = rows.length;
    const spanMs = n > 1 ? rows[n - 1]!.t - rows[0]!.t : 0;
    // A full page of fills is a dense window: measure it as is (≥ 1 h).
    // Otherwise spread over at least a day so two quick fills are not "a bot".
    const denomDays = Math.max(spanMs / DAY_MS, truncated ? 1 / 24 : 1);
    const lastTradeMs = fills.reduce((m, f) => Math.max(m, Date.parse(f.timestamp) || 0), 0);
    const med = median(holds);

    return {
        trades30d: n,
        truncated,
        closes30d: closes,
        winRatePct: closes > 0 ? round((wins / closes) * 100, 1) : null,
        lastTradeAt: lastTradeMs > 0 ? new Date(lastTradeMs).toISOString() : null,
        makerShare: withLiquidity > 0 ? makers / withLiquidity : null,
        fillsPerDay: n > 0 ? round(n / denomDays, 1) : 0,
        spanDays: round(spanMs / DAY_MS, 2),
        medianHoldMinutes: med === null ? null : round(med / 60_000, 1),
        roundTrips: holds.length,
    };
}

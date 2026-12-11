/**
 * Risk mapping, limits, fees and P&L maths for agents (docs/AGENTS.md).
 * Pure: every function takes "now" and data, so the runner, the routes and
 * the backtest share one definition.
 */

import type { CloseReason, RunFor, Side } from "./types.js";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export interface RiskParams {
    leverage: number;
    collateralPct: number;
    dailyLossPct: number;
}

const RISK_TABLE: Record<number, RiskParams> = {
    1: { leverage: 1, collateralPct: 10, dailyLossPct: 5 },
    2: { leverage: 2, collateralPct: 15, dailyLossPct: 8 },
    3: { leverage: 3, collateralPct: 20, dailyLossPct: 10 },
    4: { leverage: 4, collateralPct: 25, dailyLossPct: 15 },
    5: { leverage: 5, collateralPct: 33, dailyLossPct: 20 },
};

/** Slider 1–5 → leverage (never above the market's max), collateral %, daily loss %. */
export function riskParams(risk: number, marketMaxLeverage = Infinity): RiskParams {
    const base = RISK_TABLE[Math.min(5, Math.max(1, Math.round(risk)))]!;
    const cap = marketMaxLeverage > 0 ? marketMaxLeverage : base.leverage;
    return { ...base, leverage: Math.min(base.leverage, cap) };
}

export interface TradeSize {
    collateralUsd: number;
    leverage: number;
    sizeUsd: number;
}

export function tradeSize(budgetUsd: number, risk: number, marketMaxLeverage = Infinity): TradeSize {
    const p = riskParams(risk, marketMaxLeverage);
    const collateralUsd = (budgetUsd * p.collateralPct) / 100;
    return { collateralUsd, leverage: p.leverage, sizeUsd: collateralUsd * p.leverage };
}

/**
 * Safety rule: a stop may sit at most this share of the way to losing the
 * whole collateral (60% of 1/leverage), so it always fires before an isolated
 * position is liquidated.
 */
export const STOP_SAFETY_FRACTION = 0.6;

/**
 * Leverage a trade may use given its stop: max(1, min(slider leverage already
 * capped by the market, floor(0.6 / stopDistancePct))), where
 * stopDistancePct = |entry − stop| / entry. Null when the stop is more than 60%
 * away even at 1×: the entry is skipped.
 */
export function safeLeverage(cappedSliderLeverage: number, stopDistancePct: number): number | null {
    if (!Number.isFinite(stopDistancePct) || stopDistancePct < 0) return null;
    if (stopDistancePct === 0) return Math.max(1, cappedSliderLeverage);
    if (stopDistancePct > STOP_SAFETY_FRACTION + 1e-12) return null;
    // The epsilon keeps 0.6 / 0.2 at 3 (floating point gives 2.9999…).
    const bound = Math.floor(STOP_SAFETY_FRACTION / stopDistancePct + 1e-9);
    return Math.max(1, Math.min(cappedSliderLeverage, bound));
}

/** The slider's size with the safety rule: same collateral, leverage (and so notional) cut to fit the stop; null = skip. */
export function sizeForStop(budgetUsd: number, risk: number, marketMaxLeverage: number, stopDistancePct: number): TradeSize | null {
    const base = tradeSize(budgetUsd, risk, marketMaxLeverage);
    const leverage = safeLeverage(base.leverage, stopDistancePct);
    if (leverage === null) return null;
    return { collateralUsd: base.collateralUsd, leverage, sizeUsd: base.collateralUsd * leverage };
}

/**
 * Isolated liquidation distance as a fraction of entry: 1/leverage minus the
 * maintenance margin (a fraction of notional). Without the market's figure,
 * 0.9/leverage.
 */
export function liquidationDistance(leverage: number, maintenanceMargin: number | null): number {
    return maintenanceMargin === null ? 0.9 / leverage : Math.max(0, 1 / leverage - maintenanceMargin);
}

/** Points in a record's curve. */
export const CURVE_POINTS = 60;

/**
 * A record's equity path as cumulative net return in % of the budget, sampled
 * at `points` evenly spaced times from `start` to `end`: each point counts the
 * trades closed by then. The first point is 0 and the last is `finalPct` (which
 * may include open positions marked at `end`).
 */
export function equityCurvePct(
    trades: Array<{ closedAt: number; pnlUsd: number }>,
    budgetUsd: number,
    start: number,
    end: number,
    finalPct: number,
    points = CURVE_POINTS
): number[] {
    const sorted = [...trades].sort((a, b) => a.closedAt - b.closedAt);
    const out: number[] = [];
    let i = 0;
    let pnl = 0;
    for (let k = 0; k < points; k += 1) {
        const t = start + ((end - start) * k) / (points - 1);
        while (i < sorted.length && sorted[i]!.closedAt <= t) pnl += sorted[i++]!.pnlUsd;
        out.push(Math.round((pnl / budgetUsd) * 1e4) / 100);
    }
    out[0] = 0;
    out[points - 1] = finalPct;
    return out;
}

export function dailyLossCapUsd(budgetUsd: number, risk: number): number {
    return (budgetUsd * riskParams(risk).dailyLossPct) / 100;
}

export const LIMITS = {
    maxOpen: 3,
    maxOpensPerDay: 6,
    cooldownAfterStopMs: 2 * HOUR_MS,
    proposalTtlMs: 10 * 60_000,
    minBudgetUsd: 10,
    maxBudgetUsd: 10_000,
    maxActiveAgents: 5,
    keepFinishedMs: 7 * DAY_MS,
} as const;

const RUN_MS: Record<RunFor, number | null> = { "1d": DAY_MS, "3d": 3 * DAY_MS, "7d": 7 * DAY_MS, open: null };

export function endsAtFor(runFor: RunFor, fromMs: number): Date | null {
    const ms = RUN_MS[runFor];
    return ms === null ? null : new Date(fromMs + ms);
}

export const utcDayStart = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;
export const nextUtcMidnight = (ms: number) => utcDayStart(ms) + DAY_MS;
export const utcDay = (ms: number) => new Date(utcDayStart(ms)).toISOString().slice(0, 10);

export type LimitHit = "max_open" | "same_market" | "daily_opens" | "cooldown" | "budget";

export interface LimitInput {
    symbol: string;
    now: number;
    /** Open positions of this agent. */
    open: Array<{ symbol: string; collateralUsd: number }>;
    /** Positions opened since 00:00 UTC (open or closed). */
    opensToday: number;
    /** Stop-outs of this agent: symbol and close time (ms). */
    stops: Array<{ symbol: string; closedAt: number }>;
    /** Budget plus realized P&L, minus collateral already in open positions. */
    freeUsd: number;
    collateralUsd: number;
}

/** The first limit that blocks a new entry, or null. One per market comes first. */
export function entryBlockedBy(input: LimitInput): LimitHit | null {
    if (input.open.some((p) => p.symbol === input.symbol)) return "same_market";
    if (input.open.length >= LIMITS.maxOpen) return "max_open";
    if (input.opensToday >= LIMITS.maxOpensPerDay) return "daily_opens";
    if (input.stops.some((s) => s.symbol === input.symbol && input.now - s.closedAt < LIMITS.cooldownAfterStopMs)) {
        return "cooldown";
    }
    if (input.collateralUsd > input.freeUsd + 1e-9) return "budget";
    return null;
}

/** Taker + builder fee on a fill of `notionalUsd`. */
export function feeUsd(notionalUsd: number, takerFeeBps: number, builderFeeBps: number): number {
    return (Math.abs(notionalUsd) * (takerFeeBps + builderFeeBps)) / 10_000;
}

/** Gross price P&L of `quantity` base units from `from` to `to`. */
export function pricePnl(side: Side, quantity: number, from: number, to: number): number {
    return (side === "long" ? 1 : -1) * quantity * (to - from);
}

/** Funding over `hours` at `ratePctPerHour` (+ = longs pay): + received, − paid. */
export function fundingUsd(side: Side, notionalUsd: number, ratePctPerHour: number, hours: number): number {
    const paidByLong = notionalUsd * (ratePctPerHour / 100) * hours;
    return side === "long" ? -paidByLong : paidByLong;
}

/**
 * Did a bracket trigger inside [low, high]? When both could have, the stop
 * is assumed first (the conservative reading of a bar). No target: stop only.
 */
export function bracketHit(
    side: Side,
    stopPrice: number,
    takeProfitPrice: number | null,
    low: number,
    high: number
): Extract<CloseReason, "stop" | "take_profit"> | null {
    if (side === "long") {
        if (low <= stopPrice) return "stop";
        if (takeProfitPrice !== null && high >= takeProfitPrice) return "take_profit";
    } else {
        if (high >= stopPrice) return "stop";
        if (takeProfitPrice !== null && low <= takeProfitPrice) return "take_profit";
    }
    return null;
}

/** Re-anchor a bracket to the actual fill (no target stays no target). */
export function anchorBracket(side: Side, fill: number, stopDistance: number, takeProfitDistance: number | null) {
    const dir = side === "long" ? 1 : -1;
    return {
        stopPrice: fill - dir * stopDistance,
        takeProfitPrice: takeProfitDistance === null ? null : fill + dir * takeProfitDistance,
    };
}

/** Peak-to-trough drop of an equity curve, in percent of the peak. */
export function maxDrawdownPct(equity: number[]): number {
    let peak = -Infinity;
    let worst = 0;
    for (const e of equity) {
        if (e > peak) peak = e;
        if (peak > 0) worst = Math.max(worst, (peak - e) / peak);
    }
    return worst * 100;
}

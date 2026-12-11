/**
 * The rule agents (dream-longtail/docs/AGENTS.md, "The roster" and Revision 1),
 * as pure functions: closed candles (oldest first) + context → a decision or
 * null. Rider reads daily candles; the others read 1h candles (TIMEFRAME).
 *
 * Every decision carries a stop (and a take profit, except Rider's) priced
 * off the last close, plus the distances, so a fill at a different mark can
 * be re-anchored. No parameter here is tuned: the numbers are the spec's.
 */

import { adx, atr, bollinger, ema, last, rsi } from "./indicators.js";
import { fmtPct } from "./format.js";
import type { Candle, RuleKind, Side } from "./types.js";

/** Candles each evaluation looks at (enough warm-up for EMA50 and ADX14). */
export const LOOKBACK = 200;
/** Fewer closed candles than this and no agent decides anything. */
export const MIN_CANDLES = 60;

/** Candle each agent decides on. Rider checks once a day, on the closed 00:00 UTC daily candle. */
export const TIMEFRAME: Record<RuleKind, "1h" | "1d"> = { trend: "1d", reversion: "1h", scout: "1h", carry: "1h" };

/** Time stop in hours; null = none (Rider holds until its signal changes). */
export const HOLD_HOURS: Record<RuleKind, number | null> = { trend: null, reversion: 12, scout: 24, carry: 24 };

/** Rider (Revision 1): 50-day EMA trend filter and 28-day return, 3×ATR(14d) stop. */
export const RIDER_EMA_DAYS = 50;
export const RIDER_RETURN_DAYS = 28;
export const RIDER_STOP_ATR = 3;

/** Carry thresholds, percent per hour (Phoenix funds hourly). */
export const CARRY_ENTRY_PCT_PER_HOUR = 0.01;
export const CARRY_EXIT_PCT_PER_HOUR = 0.005;

export interface Decision {
    side: Side;
    /** Last close the decision was made on. */
    price: number;
    stopPrice: number;
    /** Null: no target (Rider). */
    takeProfitPrice: number | null;
    stopDistance: number;
    takeProfitDistance: number | null;
    atr: number;
    /** One plain sentence for users: no vendor names, no indicator acronyms. */
    reason: string;
}

export interface StrategyContext {
    symbol: string;
    /** Phoenix funding, percent per hour (+ = longs pay shorts). Carry only. */
    fundingPctPerHour?: number | null;
}

function bracket(side: Side, price: number, a: number, stopDistance: number, takeProfitDistance: number | null, reason: string): Decision {
    const dir = side === "long" ? 1 : -1;
    return {
        side,
        price,
        stopPrice: price - dir * stopDistance,
        takeProfitPrice: takeProfitDistance === null ? null : price + dir * takeProfitDistance,
        stopDistance,
        takeProfitDistance,
        atr: a,
        reason,
    };
}

const usable = (candles: Candle[]) => candles.length >= MIN_CANDLES;

/**
 * Rider's daily signal (Revision 1, time-series momentum): long when the
 * close is above EMA(50 days) and the 28-day return is positive; short when
 * below and negative; otherwise flat (null).
 */
export function riderSignal(daily: Candle[]): Side | null {
    if (!usable(daily)) return null;
    const closes = daily.map((c) => c.close);
    const n = closes.length;
    const close = closes[n - 1]!;
    const trend = last(ema(closes, RIDER_EMA_DAYS));
    const before = closes[n - 1 - RIDER_RETURN_DAYS]!;
    if (!Number.isFinite(trend) || !(before > 0)) return null;
    const ret = close / before - 1;
    if (close > trend && ret > 0) return "long";
    if (close < trend && ret < 0) return "short";
    return null;
}

/**
 * Rider (trend), on closed daily candles. Enters on riderSignal with an
 * on-chain stop at 3×ATR(14 days) and no take profit; exits when the signal
 * is no longer the same side (signalHolds), with no time stop.
 */
export function rider(daily: Candle[], ctx: StrategyContext): Decision | null {
    const side = riderSignal(daily);
    if (!side) return null;
    const a = last(atr(daily, 14));
    if (!(a > 0)) return null;
    const close = daily[daily.length - 1]!.close;
    const reason =
        side === "long"
            ? `${ctx.symbol} has risen over the last 4 weeks and sits above its 50-day average.`
            : `${ctx.symbol} has fallen over the last 4 weeks and sits below its 50-day average.`;
    return bracket(side, close, a, RIDER_STOP_ATR * a, null, reason);
}

/** For agents that exit on their signal (Rider): does a held side still have it? */
export function signalHolds(kind: RuleKind, candles: Candle[], side: Side): boolean {
    if (kind !== "trend") return true;
    return riderSignal(candles) === side;
}

/**
 * Snap (reversion). Long: ADX(14) < 20 (ranging), RSI(14) < 28 and close below
 * the lower Bollinger(20,2) band. Short mirrors (RSI > 72, above the upper
 * band). Stop 1.5×ATR; take profit at the middle band, at least 1×ATR away.
 */
export function snap(candles: Candle[], ctx: StrategyContext): Decision | null {
    if (!usable(candles)) return null;
    const closes = candles.map((c) => c.close);
    const a = last(atr(candles, 14));
    const strength = last(adx(candles, 14));
    const r = last(rsi(closes, 14));
    const bands = bollinger(closes, 20, 2);
    const close = closes[closes.length - 1]!;
    const mid = last(bands.middle);
    if (!(a > 0) || !(strength < 20)) return null;
    if (r < 28 && close < last(bands.lower)) {
        const tp = Math.max(mid - close, a);
        return bracket("long", close, a, 1.5 * a, tp, `${ctx.symbol} dropped far below its usual range in a calm market.`);
    }
    if (r > 72 && close > last(bands.upper)) {
        const tp = Math.max(close - mid, a);
        return bracket("short", close, a, 1.5 * a, tp, `${ctx.symbol} spiked far above its usual range in a calm market.`);
    }
    return null;
}

/**
 * Scout (long only). For a market whose coin is on CoinGecko's trending or
 * top-gainers list: the 1h close is above the prior 24h high and the 1h volume
 * is at least 1.5× the prior 24h average. Stop 1.5×ATR, take profit 3×ATR.
 */
export function scout(candles: Candle[], ctx: StrategyContext): Decision | null {
    if (!usable(candles)) return null;
    const n = candles.length;
    const cur = candles[n - 1]!;
    const prior = candles.slice(n - 25, n - 1);
    const priorHigh = Math.max(...prior.map((c) => c.high));
    const avgVolume = prior.reduce((s, c) => s + c.volume, 0) / prior.length;
    const a = last(atr(candles, 14));
    if (!(a > 0) || !(avgVolume > 0)) return null;
    const surge = cur.volume / avgVolume;
    if (cur.close > priorHigh && surge >= 1.5) {
        return bracket("long", cur.close, a, 1.5 * a, 3 * a, `${ctx.symbol} is heating up and broke its high of the last day on ${surge.toFixed(1)}× its usual volume.`);
    }
    return null;
}

/**
 * Carry. When |funding| ≥ 0.01%/h, take the side that receives funding, unless
 * price is more than 2×ATR from EMA50 against that side. Stop 2.5×ATR, take
 * profit 2×ATR. Exits early when |funding| falls below 0.005%/h.
 */
export function carry(candles: Candle[], ctx: StrategyContext): Decision | null {
    if (!usable(candles)) return null;
    const rate = ctx.fundingPctPerHour;
    if (rate === null || rate === undefined || !Number.isFinite(rate)) return null;
    if (Math.abs(rate) < CARRY_ENTRY_PCT_PER_HOUR) return null;
    const closes = candles.map((c) => c.close);
    const a = last(atr(candles, 14));
    const slow = last(ema(closes, 50));
    const close = closes[closes.length - 1]!;
    if (!(a > 0) || !Number.isFinite(slow)) return null;
    // Positive funding: longs pay shorts, so the short receives.
    const side: Side = rate > 0 ? "short" : "long";
    const against = side === "short" ? close - slow : slow - close;
    if (against > 2 * a) return null;
    const payer = side === "short" ? "longs" : "shorts";
    const payee = side === "short" ? "shorts" : "longs";
    return bracket(side, close, a, 2.5 * a, 2 * a, `${ctx.symbol} ${payer} are paying ${payee} ${fmtPct(Math.abs(rate), 4)} an hour in funding.`);
}

/** Funding the held side receives, percent per hour (negative: it pays). */
export function fundingReceived(side: Side, fundingPctPerHour: number): number {
    return side === "short" ? fundingPctPerHour : -fundingPctPerHour;
}

/**
 * Carry's early exit: the funding the position receives has dropped below
 * 0.005%/h. That includes a flip, where the held side starts paying.
 */
export function carryShouldExit(side: Side, fundingPctPerHour: number | null | undefined): boolean {
    if (fundingPctPerHour === null || fundingPctPerHour === undefined || !Number.isFinite(fundingPctPerHour)) return false;
    return fundingReceived(side, fundingPctPerHour) < CARRY_EXIT_PCT_PER_HOUR;
}

export function evaluate(kind: RuleKind, candles: Candle[], ctx: StrategyContext): Decision | null {
    switch (kind) {
        case "trend":
            return rider(candles, ctx);
        case "reversion":
            return snap(candles, ctx);
        case "scout":
            return scout(candles, ctx);
        case "carry":
            return carry(candles, ctx);
    }
}

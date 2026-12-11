/**
 * Technical indicators as pure functions over oldest-first series. Each
 * returns an array the length of its input, NaN until it has enough data.
 *
 * Conventions (the ones TradingView uses, so values can be checked there):
 *  - EMA seeds with the simple average of the first `period` values.
 *  - Wilder smoothing ("RMA") seeds with a simple average, then
 *    s = s_prev + (x − s_prev) / period.
 *  - ATR: true range of the first candle is high − low.
 *  - RSI: first value at index `period`, from the first `period` changes.
 *  - ADX: +DM/−DM/TR from index 1, Wilder-smoothed over `period`; ADX is the
 *    Wilder average of DX, first value at index 2·period − 1.
 *  - Bollinger: population standard deviation.
 */

import type { Candle } from "./types.js";

export function sma(values: number[], period: number): number[] {
    const out = new Array<number>(values.length).fill(NaN);
    let sum = 0;
    for (let i = 0; i < values.length; i += 1) {
        sum += values[i]!;
        if (i >= period) sum -= values[i - period]!;
        if (i >= period - 1) out[i] = sum / period;
    }
    return out;
}

export function ema(values: number[], period: number): number[] {
    const out = new Array<number>(values.length).fill(NaN);
    if (values.length < period) return out;
    const k = 2 / (period + 1);
    let prev = 0;
    for (let i = 0; i < period; i += 1) prev += values[i]!;
    prev /= period;
    out[period - 1] = prev;
    for (let i = period; i < values.length; i += 1) {
        prev = values[i]! * k + prev * (1 - k);
        out[i] = prev;
    }
    return out;
}

/** Wilder smoothing of `values` starting at index `from` (inclusive). */
function wilder(values: number[], period: number, from = 0): number[] {
    const out = new Array<number>(values.length).fill(NaN);
    const seedEnd = from + period - 1;
    if (values.length <= seedEnd) return out;
    let s = 0;
    for (let i = from; i <= seedEnd; i += 1) s += values[i]!;
    s /= period;
    out[seedEnd] = s;
    for (let i = seedEnd + 1; i < values.length; i += 1) {
        s += (values[i]! - s) / period;
        out[i] = s;
    }
    return out;
}

export function trueRange(candles: Candle[]): number[] {
    return candles.map((c, i) => {
        if (i === 0) return c.high - c.low;
        const prev = candles[i - 1]!.close;
        return Math.max(c.high - c.low, Math.abs(c.high - prev), Math.abs(c.low - prev));
    });
}

export function atr(candles: Candle[], period = 14): number[] {
    return wilder(trueRange(candles), period);
}

export function rsi(closes: number[], period = 14): number[] {
    const out = new Array<number>(closes.length).fill(NaN);
    if (closes.length <= period) return out;
    const gains = closes.map((c, i) => (i === 0 ? 0 : Math.max(c - closes[i - 1]!, 0)));
    const losses = closes.map((c, i) => (i === 0 ? 0 : Math.max(closes[i - 1]! - c, 0)));
    const g = wilder(gains, period, 1);
    const l = wilder(losses, period, 1);
    for (let i = period; i < closes.length; i += 1) {
        const ag = g[i]!;
        const al = l[i]!;
        out[i] = al === 0 ? (ag === 0 ? 50 : 100) : 100 - 100 / (1 + ag / al);
    }
    return out;
}

export interface Dmi {
    plusDi: number[];
    minusDi: number[];
    adx: number[];
}

export function dmi(candles: Candle[], period = 14): Dmi {
    const n = candles.length;
    const plusDm = new Array<number>(n).fill(0);
    const minusDm = new Array<number>(n).fill(0);
    const tr = trueRange(candles);
    for (let i = 1; i < n; i += 1) {
        const up = candles[i]!.high - candles[i - 1]!.high;
        const down = candles[i - 1]!.low - candles[i]!.low;
        plusDm[i] = up > down && up > 0 ? up : 0;
        minusDm[i] = down > up && down > 0 ? down : 0;
    }
    const sTr = wilder(tr, period, 1);
    const sPlus = wilder(plusDm, period, 1);
    const sMinus = wilder(minusDm, period, 1);
    const plusDi = new Array<number>(n).fill(NaN);
    const minusDi = new Array<number>(n).fill(NaN);
    const dx = new Array<number>(n).fill(NaN);
    for (let i = period; i < n; i += 1) {
        const t = sTr[i]!;
        plusDi[i] = t > 0 ? (100 * sPlus[i]!) / t : 0;
        minusDi[i] = t > 0 ? (100 * sMinus[i]!) / t : 0;
        const sum = plusDi[i]! + minusDi[i]!;
        dx[i] = sum > 0 ? (100 * Math.abs(plusDi[i]! - minusDi[i]!)) / sum : 0;
    }
    const adx = wilder(dx.map((v) => (Number.isNaN(v) ? 0 : v)), period, period);
    return { plusDi, minusDi, adx };
}

export function adx(candles: Candle[], period = 14): number[] {
    return dmi(candles, period).adx;
}

export interface Bands {
    middle: number[];
    upper: number[];
    lower: number[];
}

export function bollinger(closes: number[], period = 20, mult = 2): Bands {
    const middle = sma(closes, period);
    const upper = new Array<number>(closes.length).fill(NaN);
    const lower = new Array<number>(closes.length).fill(NaN);
    for (let i = period - 1; i < closes.length; i += 1) {
        const m = middle[i]!;
        let v = 0;
        for (let j = i - period + 1; j <= i; j += 1) v += (closes[j]! - m) ** 2;
        const sd = Math.sqrt(v / period);
        upper[i] = m + mult * sd;
        lower[i] = m - mult * sd;
    }
    return { middle, upper, lower };
}

export const last = (xs: number[]): number => xs[xs.length - 1] ?? NaN;

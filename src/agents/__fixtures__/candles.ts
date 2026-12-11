/** Synthetic candle series for agent tests. Test-only. */

import type { Candle } from "../types.js";

export const H = 3_600_000;
export const D = 86_400_000;
/** 10 Dec 2026 00:00 UTC. */
export const T0 = Date.UTC(2026, 11, 10, 0, 0, 0);

/** Candles from closes: open = previous close, wick `spread` beyond the body. */
export function fromCloses(closes: number[], opts: { start?: number; spread?: number; volume?: number | number[]; step?: number } = {}): Candle[] {
    const start = opts.start ?? T0;
    const step = opts.step ?? H;
    const spread = opts.spread ?? 0.3;
    return closes.map((close, i) => {
        const open = i === 0 ? close : closes[i - 1]!;
        const volume = Array.isArray(opts.volume) ? opts.volume[i]! : (opts.volume ?? 100);
        return {
            time: start + i * step,
            open,
            high: Math.max(open, close) + spread,
            low: Math.min(open, close) - spread,
            close,
            volume,
        };
    });
}

/** Reflect prices around `k` (a long setup becomes the short mirror). */
export function mirror(candles: Candle[], k = 200): Candle[] {
    return candles.map((c) => ({
        ...c,
        open: k - c.open,
        close: k - c.close,
        high: k - c.low,
        low: k - c.high,
    }));
}

/** Deterministic pseudo-random in [0, 1). */
export function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 2 ** 32;
    };
}

/** Quiet range: 100 ± 0.5 on a slow wave. */
export function quiet(n: number): number[] {
    return Array.from({ length: n }, (_, i) => 100 + 0.5 * Math.sin(i * 0.9));
}

/**
 * Scout breakout: `n - 1` quiet candles at volume 100, then a close at
 * `lastClose` on `lastVolume`.
 */
export function breakout(n = 80, lastClose = 102, lastVolume = 300, start = T0): Candle[] {
    const closes = [...quiet(n - 1), lastClose];
    const volume = [...Array.from({ length: n - 1 }, () => 100), lastVolume];
    return fromCloses(closes, { volume, start });
}

/** Daily candles (00:00 UTC starts) from closes, ending with the candle that starts `lastStart`. */
export function dailyCloses(closes: number[], lastStart: number, spread = 1): Candle[] {
    return fromCloses(closes, { start: lastStart - (closes.length - 1) * D, spread, step: D });
}

/** 90 days rising steadily from 100 to ~189: Rider's long. */
export const dailyRise = (n = 90) => Array.from({ length: n }, (_, i) => 100 + i);

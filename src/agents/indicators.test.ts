import { describe, expect, it } from "vitest";
import { adx, atr, bollinger, dmi, ema, rsi, sma, trueRange } from "./indicators.js";
import type { Candle } from "./types.js";

const c = (high: number, low: number, close: number): Candle => ({ time: 0, open: close, high, low, close, volume: 0 });

// Six candles, worked by hand in the comments below.
const SIX: Candle[] = [c(10, 8, 9), c(12, 9, 11), c(11.5, 10.5, 11), c(14, 11, 13), c(13.5, 10, 10.5), c(9, 8, 8.5)];

describe("sma / ema", () => {
    it("matches hand-worked values", () => {
        expect(sma([10, 11, 12, 10, 14], 3).slice(2)).toEqual([11, 11, 12]);
        // EMA(3): seed = (10+11+12)/3 = 11, k = 0.5 → 10.5, then 12.25.
        const e = ema([10, 11, 12, 10, 14], 3);
        expect(e.slice(0, 2).every(Number.isNaN)).toBe(true);
        expect(e.slice(2)).toEqual([11, 10.5, 12.25]);
    });
});

describe("true range / ATR (Wilder)", () => {
    it("matches hand-worked values", () => {
        // TR: 2; max(3,3,0)=3; max(1,.5,.5)=1; max(3,3,0)=3; max(3.5,.5,3)=3.5; gap down max(1,1.5,2.5)=2.5
        expect(trueRange(SIX)).toEqual([2, 3, 1, 3, 3.5, 2.5]);
        // ATR(3): (2+3+1)/3 = 2 → 2 + (3−2)/3 → 2.3333 + (3.5−2.3333)/3 → 2.7222 + (2.5−2.7222)/3
        const a = atr(SIX, 3);
        expect(a[1]).toBeNaN();
        expect(a[2]).toBeCloseTo(2, 10);
        expect(a[3]).toBeCloseTo(2.333333, 5);
        expect(a[4]).toBeCloseTo(2.722222, 5);
        expect(a[5]).toBeCloseTo(2.648148, 5);
    });
});

describe("RSI (Wilder)", () => {
    it("matches hand-worked values", () => {
        // Changes +1, −0.5, +1.5, −1, +2. Seed gain (1+0+1.5)/3, loss 0.5/3 → RS 5 → 83.33.
        // Then gain .5556, loss .4444 → RS 1.25 → 55.56; gain 1.0370, loss .2963 → RS 3.5 → 77.78.
        const r = rsi([10, 11, 10.5, 12, 11, 13], 3);
        expect(r.slice(0, 3).every(Number.isNaN)).toBe(true);
        expect(r[3]).toBeCloseTo(83.3333, 3);
        expect(r[4]).toBeCloseTo(55.5556, 3);
        expect(r[5]).toBeCloseTo(77.7778, 3);
    });

    it("is 100 with no losses and 50 when flat", () => {
        expect(rsi([1, 2, 3, 4], 3)[3]).toBe(100);
        expect(rsi([5, 5, 5, 5], 3)[3]).toBe(50);
    });
});

describe("ADX (Wilder)", () => {
    it("matches hand-worked values", () => {
        // +DM: 0, 2, 0, 2.5, 0, 0   −DM: 0, 0, 0, 0, 1, 2   TR from index 1: 3, 1, 3, 3.5, 2.5
        // period 2, seeded at index 2: sTR 2, 2.5, 3, 2.75; s+DM 1, 1.75, .875, .4375; s−DM 0, 0, .5, 1.25
        // +DI 50, 70, 29.17, 15.91; −DI 0, 0, 16.67, 45.45; DX 100, 100, 27.27, 48.15
        // ADX seeded at index 3: (100+100)/2 = 100 → 63.64 → 55.89
        const d = dmi(SIX, 2);
        expect(d.plusDi[2]).toBeCloseTo(50, 6);
        expect(d.plusDi[3]).toBeCloseTo(70, 6);
        expect(d.plusDi[4]).toBeCloseTo(29.1667, 3);
        expect(d.minusDi[4]).toBeCloseTo(16.6667, 3);
        expect(d.plusDi[5]).toBeCloseTo(15.9091, 3);
        expect(d.minusDi[5]).toBeCloseTo(45.4545, 3);
        const a = adx(SIX, 2);
        expect(a[2]).toBeNaN();
        expect(a[3]).toBeCloseTo(100, 6);
        expect(a[4]).toBeCloseTo(63.6364, 3);
        expect(a[5]).toBeCloseTo(55.8923, 3);
    });

    it("needs 2·period candles before the first value", () => {
        const many = Array.from({ length: 40 }, (_, i) => c(100 + i + 1, 100 + i - 1, 100 + i));
        const a = adx(many, 14);
        expect(a[26]).toBeNaN();
        expect(a[27]).toBeGreaterThan(0);
        // A clean, steady uptrend is all +DM: ADX at 100.
        expect(a[39]).toBeCloseTo(100, 6);
    });
});

describe("Bollinger (population sd)", () => {
    it("matches hand-worked values", () => {
        // [10,11,12]: mean 11, var 2/3, sd .8165 → 12.6330 / 9.3670. [12,10,14]: mean 12, sd 1.6330.
        const b = bollinger([10, 11, 12, 10, 14], 3, 2);
        expect(b.middle[2]).toBeCloseTo(11, 10);
        expect(b.upper[2]).toBeCloseTo(12.63299, 4);
        expect(b.lower[2]).toBeCloseTo(9.36701, 4);
        expect(b.middle[4]).toBeCloseTo(12, 10);
        expect(b.upper[4]).toBeCloseTo(15.26599, 4);
        expect(b.lower[4]).toBeCloseTo(8.73401, 4);
        expect(b.upper[1]).toBeNaN();
    });
});

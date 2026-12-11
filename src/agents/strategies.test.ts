import { describe, expect, it } from "vitest";
import { breakout, dailyCloses, dailyRise, fromCloses, mirror, quiet } from "./__fixtures__/candles.js";
import { adx, atr, bollinger, ema, last, rsi } from "./indicators.js";
import { carry, carryShouldExit, evaluate, rider, riderSignal, scout, signalHolds, snap } from "./strategies.js";
import type { Candle } from "./types.js";

const ctx = { symbol: "SOL" };

const DAY0 = Date.UTC(2026, 11, 10);

describe("Rider (trend, daily)", () => {
    it("goes long when the close is above its 50-day average and up over 28 days; stop 3×ATR, no target", () => {
        const days = dailyCloses(dailyRise(90), DAY0);
        const d = rider(days, ctx)!;
        const closes = days.map((c) => c.close);
        // The rule, checked from the indicators directly.
        expect(last(closes)).toBeGreaterThan(last(ema(closes, 50)));
        expect(last(closes) / closes[closes.length - 29]! - 1).toBeGreaterThan(0);
        const a = last(atr(days, 14));
        expect(d).toMatchObject({ side: "long", price: 189, takeProfitPrice: null, takeProfitDistance: null });
        expect(d.stopDistance).toBeCloseTo(3 * a, 9);
        expect(d.stopPrice).toBeCloseTo(189 - 3 * a, 9);
        expect(d.reason).toBe("SOL has risen over the last 4 weeks and sits above its 50-day average.");
        expect(evaluate("trend", days, ctx)?.side).toBe("long");
    });

    it("shorts the mirror image", () => {
        const days = mirror(dailyCloses(dailyRise(90), DAY0), 400);
        const d = rider(days, ctx)!;
        expect(d.side).toBe("short");
        expect(d.stopPrice).toBeCloseTo(d.price + 3 * d.atr, 9);
        expect(d.takeProfitPrice).toBeNull();
        expect(d.reason).toBe("SOL has fallen over the last 4 weeks and sits below its 50-day average.");
    });

    it("stays flat when the two disagree, or with under 60 days of history", () => {
        // Up to 200, then 30 days drifting down to 195: above the average, but down over 28 days.
        const rise = Array.from({ length: 70 }, (_, i) => 100 + (100 * i) / 69);
        const drift = Array.from({ length: 30 }, (_, i) => 199.8 - (i * 4.8) / 29);
        const days = dailyCloses([...rise, ...drift], DAY0);
        const closes = days.map((c) => c.close);
        expect(last(closes)).toBeGreaterThan(last(ema(closes, 50)));
        expect(last(closes)).toBeLessThan(closes[closes.length - 29]!);
        expect(riderSignal(days)).toBeNull();
        expect(rider(days, ctx)).toBeNull();
        expect(rider(dailyCloses(dailyRise(59), DAY0), ctx)).toBeNull();
    });

    it("holds while the signal is the same side, and exits when it changes", () => {
        const up = dailyCloses(dailyRise(90), DAY0);
        expect(signalHolds("trend", up, "long")).toBe(true);
        expect(signalHolds("trend", up, "short")).toBe(false);
        const rise = Array.from({ length: 70 }, (_, i) => 100 + (100 * i) / 69);
        const drift = Array.from({ length: 30 }, (_, i) => 199.8 - (i * 4.8) / 29);
        expect(signalHolds("trend", dailyCloses([...rise, ...drift], DAY0), "long")).toBe(false); // flat now
        // Other agents never exit on a signal.
        expect(signalHolds("scout", up, "short")).toBe(true);
    });
});

describe("Snap (reversion)", () => {
    const dip = fromCloses([...quiet(100), 98, 96]);

    it("buys a sharp dip in a quiet market; target is the middle band", () => {
        const closes = dip.map((c) => c.close);
        const bands = bollinger(closes, 20, 2);
        const a = last(atr(dip, 14));
        expect(last(adx(dip, 14))).toBeLessThan(20);
        expect(last(rsi(closes, 14))).toBeLessThan(28);
        expect(96).toBeLessThan(last(bands.lower));
        const d = snap(dip, { symbol: "ETH" })!;
        expect(d.side).toBe("long");
        expect(d.stopPrice).toBeCloseTo(96 - 1.5 * a, 9);
        expect(d.takeProfitPrice).toBeCloseTo(Math.max(last(bands.middle), 96 + a), 9);
        expect(d.reason).toBe("ETH dropped far below its usual range in a calm market.");
    });

    it("takes no trade in a trend (ADX ≥ 20) even when RSI and the band say so", () => {
        const trend = Array.from({ length: 100 }, (_, i) => 150 - i * 0.5);
        const falling = fromCloses([...trend, trend[99]! - 2, trend[99]! - 4.5]);
        const closes = falling.map((c) => c.close);
        expect(last(rsi(closes, 14))).toBeLessThan(28);
        expect(last(closes)).toBeLessThan(last(bollinger(closes).lower));
        expect(last(adx(falling, 14))).toBeGreaterThanOrEqual(20);
        expect(snap(falling, ctx)).toBeNull();
        // A small dip that doesn't push RSI under 28 is not enough either.
        expect(snap(fromCloses([...quiet(100), 98.4, 97.0]), ctx)).toBeNull();
    });

    it("sells the mirrored spike", () => {
        const d = snap(mirror(dip), { symbol: "ETH" })!;
        expect(d.side).toBe("short");
        expect(d.stopPrice).toBeCloseTo(d.price + 1.5 * d.atr, 9);
        expect(d.takeProfitPrice).toBeLessThan(d.price);
        expect(d.price - d.takeProfitPrice).toBeGreaterThanOrEqual(d.atr - 1e-9);
        expect(d.reason).toBe("ETH spiked far above its usual range in a calm market.");
    });
});

describe("Scout", () => {
    it("goes long when the close breaks the prior 24h high on 1.5× volume", () => {
        const series = breakout(80, 102, 300);
        const a = last(atr(series, 14));
        const d = scout(series, { symbol: "PEARL" })!;
        expect(d.side).toBe("long");
        expect(d.price).toBe(102);
        expect(d.stopPrice).toBeCloseTo(102 - 1.5 * a, 9);
        expect(d.takeProfitPrice).toBeCloseTo(102 + 3 * a, 9);
        expect(d.reason).toBe("PEARL is heating up and broke its high of the last day on 3.0× its usual volume.");
    });

    it("needs both the breakout and the volume", () => {
        expect(scout(breakout(80, 102, 140), ctx)).toBeNull(); // 1.4× volume
        expect(scout(breakout(80, 100.2, 300), ctx)).toBeNull(); // inside the range
        expect(scout(breakout(80, 102, 150), ctx)).not.toBeNull(); // exactly 1.5×
    });

    it("never shorts: the mirrored breakdown is no trade", () => {
        expect(scout(mirror(breakout(80, 102, 300)), ctx)).toBeNull();
    });
});

describe("Carry", () => {
    const flat = fromCloses(quiet(80));

    it("shorts when longs pay ≥ 0.01%/h, with a 2.5/2 ATR bracket", () => {
        const a = last(atr(flat, 14));
        const d = carry(flat, { symbol: "BTC", fundingPctPerHour: 0.012 })!;
        expect(d.side).toBe("short");
        expect(d.stopPrice).toBeCloseTo(d.price + 2.5 * a, 9);
        expect(d.takeProfitPrice).toBeCloseTo(d.price - 2 * a, 9);
        expect(d.reason).toBe("BTC longs are paying shorts 0.0120% an hour in funding.");
    });

    it("mirrors: goes long when shorts pay", () => {
        const d = carry(flat, { symbol: "BTC", fundingPctPerHour: -0.015 })!;
        expect(d.side).toBe("long");
        expect(d.stopPrice).toBeLessThan(d.price);
        expect(d.reason).toBe("BTC shorts are paying longs 0.0150% an hour in funding.");
    });

    it("skips small funding, unknown funding, and price running against the side", () => {
        expect(carry(flat, { symbol: "BTC", fundingPctPerHour: 0.0099 })).toBeNull();
        expect(carry(flat, { symbol: "BTC", fundingPctPerHour: null })).toBeNull();
        // A strong rally: price far above EMA50, so the funding short is skipped...
        const rally = fromCloses(Array.from({ length: 80 }, (_, i) => 100 + i * 1.5));
        const closes = rally.map((c) => c.close);
        expect(last(closes) - last(ema(closes, 50))).toBeGreaterThan(2 * last(atr(rally, 14)));
        expect(carry(rally, { symbol: "BTC", fundingPctPerHour: 0.02 })).toBeNull();
        // ...but the long that rally doesn't fight is taken.
        expect(carry(rally, { symbol: "BTC", fundingPctPerHour: -0.02 })?.side).toBe("long");
    });

    it("exits when the funding it receives cools below 0.005%/h, or flips", () => {
        expect(carryShouldExit("short", 0.0049)).toBe(true);
        expect(carryShouldExit("long", -0.0049)).toBe(true);
        expect(carryShouldExit("short", 0.005)).toBe(false);
        expect(carryShouldExit("long", -0.02)).toBe(false);
        // A flip: the held side now pays, however large the rate.
        expect(carryShouldExit("short", -0.02)).toBe(true);
        expect(carryShouldExit("long", 0.02)).toBe(true);
        expect(carryShouldExit("short", null)).toBe(false);
    });

    it("is reached through evaluate()", () => {
        expect(evaluate("carry", flat, { symbol: "BTC", fundingPctPerHour: 0.02 })?.side).toBe("short");
        expect(evaluate("scout", breakout(), ctx)?.side).toBe("long");
    });
});

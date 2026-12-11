import { describe, expect, it } from "vitest";
import {
    anchorBracket,
    equityCurvePct,
    liquidationDistance,
    safeLeverage,
    sizeForStop,
    bracketHit,
    dailyLossCapUsd,
    endsAtFor,
    entryBlockedBy,
    feeUsd,
    fundingUsd,
    maxDrawdownPct,
    nextUtcMidnight,
    pricePnl,
    riskParams,
    tradeSize,
    utcDay,
} from "./risk.js";

describe("risk slider", () => {
    it("maps 1–5 to leverage, collateral % and daily loss %", () => {
        expect([1, 2, 3, 4, 5].map((r) => riskParams(r))).toEqual([
            { leverage: 1, collateralPct: 10, dailyLossPct: 5 },
            { leverage: 2, collateralPct: 15, dailyLossPct: 8 },
            { leverage: 3, collateralPct: 20, dailyLossPct: 10 },
            { leverage: 4, collateralPct: 25, dailyLossPct: 15 },
            { leverage: 5, collateralPct: 33, dailyLossPct: 20 },
        ]);
    });

    it("never exceeds the market's max leverage", () => {
        expect(riskParams(5, 3).leverage).toBe(3);
        expect(tradeSize(200, 5, 3)).toEqual({ collateralUsd: 66, leverage: 3, sizeUsd: 198 });
        expect(tradeSize(1000, 3, 40)).toEqual({ collateralUsd: 200, leverage: 3, sizeUsd: 600 });
        expect(dailyLossCapUsd(1000, 3)).toBe(100);
    });
});

describe("safety rule: the stop sits inside 60% of the way to liquidation", () => {
    it("cuts leverage at floor(0.6 / stop distance), just inside and just outside each bound", () => {
        // 3× allows a stop up to 20% away.
        expect(safeLeverage(3, 0.2)).toBe(3);
        expect(safeLeverage(3, 0.1999)).toBe(3);
        expect(safeLeverage(3, 0.2001)).toBe(2);
        // 2× up to 30%; 1× up to 60%.
        expect(safeLeverage(3, 0.3)).toBe(2);
        expect(safeLeverage(3, 0.3001)).toBe(1);
        expect(safeLeverage(5, 0.6)).toBe(1);
        // Past 60% even 1× is unsafe: skip.
        expect(safeLeverage(5, 0.6001)).toBeNull();
        expect(safeLeverage(3, Number.NaN)).toBeNull();
        // A tight stop never raises leverage above the slider (or the market's cap).
        expect(safeLeverage(3, 0.01)).toBe(3);
    });

    it("keeps the collateral and shrinks the notional", () => {
        expect(sizeForStop(1000, 3, 20, 0.05)).toEqual({ collateralUsd: 200, leverage: 3, sizeUsd: 600 });
        expect(sizeForStop(1000, 3, 20, 0.25)).toEqual({ collateralUsd: 200, leverage: 2, sizeUsd: 400 });
        expect(sizeForStop(1000, 5, 2, 0.05)).toEqual({ collateralUsd: 330, leverage: 2, sizeUsd: 660 }); // market cap
        expect(sizeForStop(1000, 3, 20, 0.7)).toBeNull();
    });

    it("puts isolated liquidation at 1/leverage less maintenance, or 0.9/leverage without it", () => {
        // Phoenix BTC: maintenance 50% of the initial margin at 40× = 1.25% of notional.
        expect(liquidationDistance(3, 0.0125)).toBeCloseTo(1 / 3 - 0.0125, 12);
        expect(liquidationDistance(3, null)).toBeCloseTo(0.3, 12);
        // With the rule, the stop (≤ 0.6/leverage) is always nearer than liquidation at 1–5× here.
        for (const lev of [1, 2, 3, 4, 5]) expect(0.6 / lev).toBeLessThan(liquidationDistance(lev, 0.02));
    });
});

describe("record curve", () => {
    it("samples cumulative net return at 60 even times: starts at 0, ends at the record", () => {
        const start = Date.UTC(2026, 0, 1);
        const end = start + 59 * 86_400_000;
        const trades = [
            { closedAt: start + 10 * 86_400_000, pnlUsd: 50 },
            { closedAt: start + 30.5 * 86_400_000, pnlUsd: -20 },
            { closedAt: end, pnlUsd: 7.456 },
        ];
        const curve = equityCurvePct(trades, 1000, start, end, 3.75);
        expect(curve).toHaveLength(60);
        expect(curve[0]).toBe(0);
        expect(curve[9]).toBe(0);
        expect(curve[10]).toBe(5);
        expect(curve[31]).toBe(3);
        expect(curve[59]).toBe(3.75);
    });
});

describe("limits", () => {
    const now = Date.UTC(2026, 11, 10, 12);
    const base = { symbol: "SOL", now, open: [], opensToday: 0, stops: [], freeUsd: 1000, collateralUsd: 200 };

    it("allows a clean entry", () => {
        expect(entryBlockedBy(base)).toBeNull();
    });

    it("blocks one per market, 3 open, 6 opens a day, 2h after a stop, and over budget", () => {
        expect(entryBlockedBy({ ...base, open: [{ symbol: "SOL", collateralUsd: 200 }] })).toBe("same_market");
        const three = ["BTC", "ETH", "HYPE"].map((symbol) => ({ symbol, collateralUsd: 100 }));
        expect(entryBlockedBy({ ...base, open: three })).toBe("max_open");
        expect(entryBlockedBy({ ...base, opensToday: 6 })).toBe("daily_opens");
        expect(entryBlockedBy({ ...base, opensToday: 5 })).toBeNull();
        expect(entryBlockedBy({ ...base, stops: [{ symbol: "SOL", closedAt: now - 119 * 60_000 }] })).toBe("cooldown");
        expect(entryBlockedBy({ ...base, stops: [{ symbol: "SOL", closedAt: now - 121 * 60_000 }] })).toBeNull();
        expect(entryBlockedBy({ ...base, stops: [{ symbol: "BTC", closedAt: now - 60_000 }] })).toBeNull();
        expect(entryBlockedBy({ ...base, freeUsd: 150 })).toBe("budget");
    });
});

describe("money maths", () => {
    it("fees, P&L and funding", () => {
        // $600 at 3.5 bps taker + 0 builder.
        expect(feeUsd(600, 3.5, 0)).toBeCloseTo(0.21, 10);
        expect(feeUsd(600, 3.5, 2)).toBeCloseTo(0.33, 10);
        expect(pricePnl("long", 2, 100, 103)).toBe(6);
        expect(pricePnl("short", 2, 100, 103)).toBe(-6);
        // +0.01%/h on $1,000 for 3h: longs pay $0.30, shorts receive it.
        expect(fundingUsd("long", 1000, 0.01, 3)).toBeCloseTo(-0.3, 10);
        expect(fundingUsd("short", 1000, 0.01, 3)).toBeCloseTo(0.3, 10);
    });

    it("bracket hits, stop first when both are inside one bar", () => {
        expect(bracketHit("long", 95, 110, 96, 109)).toBeNull();
        expect(bracketHit("long", 95, 110, 94, 105)).toBe("stop");
        expect(bracketHit("long", 95, 110, 96, 110)).toBe("take_profit");
        expect(bracketHit("long", 95, 110, 90, 120)).toBe("stop");
        expect(bracketHit("short", 105, 90, 91, 104)).toBeNull();
        expect(bracketHit("short", 105, 90, 95, 106)).toBe("stop");
        expect(bracketHit("short", 105, 90, 89, 100)).toBe("take_profit");
    });

    it("re-anchors a bracket to the fill", () => {
        expect(anchorBracket("long", 50, 2, 3)).toEqual({ stopPrice: 48, takeProfitPrice: 53 });
        expect(anchorBracket("short", 50, 2, 3)).toEqual({ stopPrice: 52, takeProfitPrice: 47 });
    });

    it("max drawdown is the worst peak-to-trough drop", () => {
        expect(maxDrawdownPct([1000, 1100, 990, 1050, 880, 1200])).toBeCloseTo(20, 10);
        expect(maxDrawdownPct([1000, 1010, 1020])).toBe(0);
    });
});

describe("time", () => {
    it("run lengths and UTC days", () => {
        const t = Date.UTC(2026, 11, 10, 15, 30);
        expect(endsAtFor("1d", t)?.toISOString()).toBe("2026-12-11T15:30:00.000Z");
        expect(endsAtFor("7d", t)?.toISOString()).toBe("2026-12-17T15:30:00.000Z");
        expect(endsAtFor("open", t)).toBeNull();
        expect(new Date(nextUtcMidnight(t)).toISOString()).toBe("2026-12-11T00:00:00.000Z");
        expect(utcDay(t)).toBe("2026-12-10");
    });
});

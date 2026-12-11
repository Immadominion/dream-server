import { describe, expect, it } from "vitest";
import { breakout, D, fromCloses, H, quiet, T0 } from "./__fixtures__/candles.js";
import { buyAndHold, quarterlyStats, quarters, runBacktest, type BacktestMarket, type BacktestResult } from "./backtest.js";
import type { Candle } from "./types.js";

function market(symbol: string, candles: Candle[], funding = new Map<number, number>()): BacktestMarket {
    return { symbol, candles, funding, takerBps: 3.5, maxLeverage: 20 };
}

describe("runBacktest", () => {
    it("runs Scout's breakout to its target with the engine's sizing and fees", () => {
        // 80 quiet candles + the breakout, then a rally that tags the target.
        const base = breakout(80, 102, 300);
        const after = fromCloses([103, 104, 105, 106], { start: T0 + 80 * H });
        const candles = [...base, ...after];
        const r = runBacktest({
            kind: "scout",
            markets: new Map([["PEARL", market("PEARL", candles)]]),
            start: T0 + 60 * H,
            end: T0 + 84 * H,
            budgetUsd: 1000,
            risk: 3,
            builderFeeBps: 0,
            universeAt: () => ["PEARL"],
        });
        expect(r.trades).toBe(1);
        const [t] = r.tradeLog;
        expect(t).toMatchObject({ symbol: "PEARL", side: "long", entry: 102, reason: "take_profit", sizeUsd: 600 });
        const qty = 600 / 102;
        const fees = 600 * 3.5e-4 + qty * t!.exit * 3.5e-4;
        expect(t!.pnlUsd).toBeCloseTo(qty * (t!.exit - 102) - fees, 9);
        expect(r.netReturnPct).toBeCloseTo((t!.pnlUsd / 1000) * 100, 2);
        expect(r.winRatePct).toBe(100);
    });

    it("pays and receives funding, and closes Carry when funding cools", () => {
        const candles = fromCloses(quiet(100));
        const funding = new Map<number, number>();
        for (let i = 0; i <= 100; i += 1) funding.set(T0 + i * H, i < 85 ? 0.02 : 0.001);
        const r = runBacktest({
            kind: "carry",
            markets: new Map([["BTC", market("BTC", candles, funding)]]),
            start: T0 + 79 * H,
            end: T0 + 100 * H,
            budgetUsd: 1000,
            risk: 3,
            builderFeeBps: 0,
            universeAt: () => ["BTC"],
        });
        const first = r.tradeLog[0]!;
        expect(first.side).toBe("short");
        expect(first.fundingUsd).toBeGreaterThan(0); // shorts receive while longs pay
        expect(r.exits.time).toBeGreaterThan(0);
        // No re-entry once funding is under 0.01%/h.
        expect(r.tradeLog.every((t) => t.openedAt <= T0 + 86 * H)).toBe(true);
    });

    it("steps Rider on daily candles: holds with a stop only, exits when the signal changes, funding summed per day", () => {
        // 80 days up 1 a day, then down 1 a day: long from day 60, flat once the 4-week return turns negative.
        const closes = [...Array.from({ length: 80 }, (_, i) => 100 + i), ...Array.from({ length: 20 }, (_, k) => 178 - k)];
        const DAY0 = Date.UTC(2026, 0, 1);
        const candles = fromCloses(closes, { start: DAY0, spread: 1, step: D });
        const funding = new Map<number, number>();
        for (let t = DAY0; t <= DAY0 + 100 * D; t += H) funding.set(t, 0.001);
        const r = runBacktest({
            kind: "trend",
            markets: new Map([["BTC", market("BTC", candles, funding)]]),
            start: DAY0 + 60 * D,
            end: DAY0 + 100 * D,
            budgetUsd: 1000,
            risk: 3,
            builderFeeBps: 0,
            universeAt: () => ["BTC"],
        });
        const t = r.tradeLog[0]!;
        expect(t).toMatchObject({ symbol: "BTC", side: "long", entry: 160, sizeUsd: 600, reason: "signal", openedAt: DAY0 + 61 * D });
        expect(r.exits.take_profit).toBeUndefined();
        expect(r.exits.time).toBeUndefined();
        // Exit on candle 93 (closes 165, as 28 days before): a 4-week return of 0 is no longer "risen".
        expect(t.closedAt).toBe(DAY0 + 94 * D);
        expect(t.exit).toBe(165);
        const days = (t.closedAt - t.openedAt) / D;
        expect(t.fundingUsd).toBeCloseTo(-600 * (24 * 0.001) / 100 * days, 9);
    });

    it("applies the safety rule: wide stops trade at lower leverage, too-wide ones are skipped", () => {
        const DAY0 = Date.UTC(2026, 0, 1);
        const run = (spread: number) =>
            runBacktest({
                kind: "trend",
                markets: new Map([["BTC", market("BTC", fromCloses(Array.from({ length: 70 }, (_, i) => 100 + i), { start: DAY0, spread, step: D }))]]),
                start: DAY0 + 60 * D,
                end: DAY0 + 70 * D,
                budgetUsd: 1000,
                risk: 3,
                builderFeeBps: 0,
                universeAt: () => ["BTC"],
            });
        // Spread 7.4: 3× the usual move is ~25% of the price, so 2×: same $200 collateral, $400 notional.
        const two = run(7.4);
        expect(two.tradeLog[0]).toMatchObject({ leverage: 2, sizeUsd: 400 });
        expect(two.entriesByLeverage).toEqual({ "2x": 1 });
        // Spread 40: the stop would be past 60% away; every entry is skipped.
        const none = run(40);
        expect(none.trades).toBe(0);
        expect(none.skipped.stop_too_wide).toBeGreaterThan(0);
    });

    it("liquidates an isolated position that reaches its liquidation price before the stop", () => {
        // A long at 160 (3×, stop ~5.6% away); maintenance so high that liquidation sits 3.3% away.
        const DAY0 = Date.UTC(2026, 0, 1);
        const closes = [...Array.from({ length: 61 }, (_, i) => 100 + i), 155];
        const m = { ...market("BTC", fromCloses(closes, { start: DAY0, spread: 1, step: D })), maintenanceMargin: 0.3 };
        const r = runBacktest({
            kind: "trend",
            markets: new Map([["BTC", m]]),
            start: DAY0 + 60 * D,
            end: DAY0 + 62 * D,
            budgetUsd: 1000,
            risk: 3,
            builderFeeBps: 0,
            universeAt: () => ["BTC"],
        });
        const t = r.tradeLog[0]!;
        expect(t).toMatchObject({ side: "long", entry: 160, leverage: 3, reason: "liquidated", fundingUsd: 0 });
        expect(t.exit).toBeCloseTo(160 * (1 - (1 / 3 - 0.3)), 9);
        expect(t.pnlUsd).toBeCloseTo(-200 - 600 * 3.5e-4, 9); // the whole collateral, plus the entry fee
        // Without the market's figure, liquidation sits at 0.9/leverage = 30%: the stop comes first.
        const r2 = runBacktest({
            kind: "trend",
            markets: new Map([["BTC", { ...m, maintenanceMargin: undefined }]]),
            start: DAY0 + 60 * D,
            end: DAY0 + 62 * D,
            budgetUsd: 1000,
            risk: 3,
            builderFeeBps: 0,
            universeAt: () => ["BTC"],
        });
        expect(r2.exits.liquidated).toBeUndefined();
    });

    it("never holds two positions in one market and caps opens at 6 a UTC day", () => {
        const candles = fromCloses(quiet(130));
        const funding = new Map<number, number>();
        for (let i = 0; i <= 130; i += 1) funding.set(T0 + i * H, 0.02);
        const r = runBacktest({
            kind: "carry",
            markets: new Map([["BTC", market("BTC", candles, funding)]]),
            start: T0 + 79 * H,
            end: T0 + 130 * H,
            budgetUsd: 1000,
            risk: 3,
            builderFeeBps: 0,
            universeAt: () => ["BTC"],
        });
        const sorted = [...r.tradeLog].sort((a, b) => a.openedAt - b.openedAt);
        for (let i = 1; i < sorted.length; i += 1) expect(sorted[i]!.openedAt).toBeGreaterThanOrEqual(sorted[i - 1]!.closedAt);
        const perDay = new Map<number, number>();
        for (const t of sorted) perDay.set(Math.floor(t.openedAt / 86_400_000), (perDay.get(Math.floor(t.openedAt / 86_400_000)) ?? 0) + 1);
        expect(Math.max(...perDay.values())).toBeLessThanOrEqual(6);
    });

    it("slices a run into calendar quarters: trades by close time, drawdown inside the quarter", () => {
        const t = (m: number, d: number) => Date.UTC(2026, m, d);
        expect(quarters(t(1, 15), t(6, 2)).map((q) => [q.label, new Date(q.start).toISOString().slice(0, 10), new Date(q.end).toISOString().slice(0, 10)])).toEqual([
            ["2026-Q1", "2026-02-15", "2026-04-01"],
            ["2026-Q2", "2026-04-01", "2026-07-01"],
            ["2026-Q3", "2026-07-01", "2026-07-02"],
        ]);
        const trade = (closedAt: number, pnlUsd: number) => ({ closedAt, pnlUsd }) as BacktestResult["tradeLog"][number];
        const r = {
            tradeLog: [trade(t(2, 1), 30), trade(t(2, 20), -10), trade(t(4, 2), -50)],
            curve: [
                [t(1, 15), 1000],
                [t(2, 1), 1030],
                [t(2, 20), 1020],
                [t(3, 1), 1020],
                [t(4, 2), 969],
                [t(5, 1), 990],
                [t(6, 2), 990],
            ],
        } as BacktestResult;
        const q = quarterlyStats(r, 1000);
        expect(q.map((x) => [x.period, x.netReturnPct, x.trades, x.winRatePct])).toEqual([
            ["2026-Q1", 2, 2, 50],
            ["2026-Q2", -5, 1, 0],
            ["2026-Q3", 0, 0, 0],
        ]);
        // Q1 peaks at 1,030 and ends at 1,020; Q2 starts at 1,020 and falls to 969.
        expect(q[0]!.maxDrawdownPct).toBeCloseTo((10 / 1030) * 100, 2);
        expect(q[1]!.maxDrawdownPct).toBe(5);
    });

    it("measures buy-and-hold from the close at the start to the close at the end", () => {
        const candles = fromCloses([100, 120, 90, 150]);
        // Closes at T0+1h … T0+4h. From T0+1h (close 100) to T0+4h (close 150).
        expect(buyAndHold(candles, T0 + H, T0 + 4 * H)).toEqual({ returnPct: 50, maxDrawdownPct: 25 });
        expect(buyAndHold(candles, T0 + 2 * H, T0 + 3 * H)).toEqual({ returnPct: -25, maxDrawdownPct: 25 });
    });
});

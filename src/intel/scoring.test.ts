import { describe, expect, it } from "vitest";
import { DAY_MS, summarizeFills, summarizePnl, summarizeState } from "./scoring.js";
import type { RawFill, RawPnlPoint, RawTraderState } from "./phoenix-api.js";
import { fixture, NOW } from "./__fixtures__/load.js";

const amt = (ui: number) => ({ value: Math.round(ui * 1e6), decimals: 6, ui: String(ui) });
const sec = (ms: number) => Math.floor(ms / 1000);

describe("summarizePnl", () => {
    const now = Date.UTC(2026, 11, 10, 12);
    const point = (daysAgo: number, realized: number, unrealized = 0): RawPnlPoint => ({
        timestamp: sec(now - daysAgo * DAY_MS),
        cumulativePnl: realized,
        unrealizedPnl: unrealized,
    });

    it("measures 7 and 30 day change in realized + unrealized PnL", () => {
        const series = [point(35, 100), point(30, 120), point(10, 150), point(7, 140, 10), point(1, 200, -20), point(0, 210, 5)];
        const s = summarizePnl(series, 1000, now);
        // 7 d: latest 215 minus the point at the window start (150).
        expect(s.pnl7dUsd).toBe(65);
        // 30 d: 215 minus 120.
        expect(s.pnl30dUsd).toBe(95);
    });

    it("uses zero as the baseline for accounts younger than the window", () => {
        const s = summarizePnl([point(3, 0), point(1, 40), point(0, 55)], 500, now);
        expect(s.pnl7dUsd).toBe(55);
        expect(s.pnl30dUsd).toBe(55);
    });

    it("finds the largest fall from a peak of reconstructed equity", () => {
        // Equity now 1000; PnL path 0 → 200 → 50 → 100 means equity 900 → 1100 → 950 → 1000.
        const s = summarizePnl([point(20, 0), point(15, 200), point(10, 50), point(0, 100)], 1000, now);
        expect(s.maxDrawdownPct).toBeCloseTo((150 / 1100) * 100, 1);
    });

    it("reports drawdown as unknown when deposits dominate (equity would go ≤ 0)", () => {
        const s = summarizePnl([point(20, 0), point(0, 5000)], 1000, now);
        expect(s.maxDrawdownPct).toBeNull();
    });

    it("returns nulls with no history", () => {
        expect(summarizePnl([], 100, now)).toEqual({ pnl7dUsd: null, pnl30dUsd: null, maxDrawdownPct: null });
    });

    it("matches a hand reading of the recorded 4 h series", () => {
        const series = fixture<RawPnlPoint[]>("trader-person-pnl.json");
        const total = (p: RawPnlPoint) => p.cumulativePnl + p.unrealizedPnl;
        const last = series.at(-1)!;
        const base7 = [...series].reverse().find((p) => p.timestamp * 1000 <= NOW - 7 * DAY_MS)!;
        const s = summarizePnl(series, 900, NOW);
        expect(s.pnl7dUsd).toBeCloseTo(total(last) - total(base7), 2);
    });
});

describe("summarizeFills", () => {
    const now = Date.UTC(2026, 11, 10, 12);
    const fill = (minutesAgo: number, before: number, after: number, realized = 0, liquidity = "taker"): RawFill => ({
        marketSymbol: "SOL",
        subaccountIndex: 0,
        timestamp: new Date(now - minutesAgo * 60_000).toISOString(),
        baseLotsBefore: String(before),
        baseLotsAfter: String(after),
        price: "60",
        realizedPnl: String(realized),
        liquidity,
    });

    it("counts wins over closing fills only", () => {
        const s = summarizeFills(
            [fill(600, 0, 1), fill(500, 1, 0, 5), fill(400, 0, -1), fill(300, -1, 0, -2), fill(200, 0, 2), fill(100, 2, 0, 3)],
            false,
            now
        );
        expect(s.trades30d).toBe(6);
        expect(s.closes30d).toBe(3);
        expect(s.winRatePct).toBeCloseTo(66.7, 1);
        expect(s.roundTrips).toBe(3);
        expect(s.medianHoldMinutes).toBe(100);
        expect(s.makerShare).toBe(0);
    });

    it("ignores fills older than 30 days", () => {
        const s = summarizeFills([fill(31 * 24 * 60, 0, 1), fill(10, 1, 0, 1)], false, now);
        expect(s.trades30d).toBe(1);
        expect(s.lastTradeAt).toBe(new Date(now - 10 * 60_000).toISOString());
    });

    it("does not call two quick fills a high daily rate", () => {
        const s = summarizeFills([fill(2, 0, 1), fill(1, 1, 0, 1)], false, now);
        expect(s.fillsPerDay).toBe(2);
    });

    it("reads the recorded fills of a person", () => {
        const h = fixture<{ fills: RawFill[]; truncated: boolean }>("trader-person-fills.json");
        const s = summarizeFills(h.fills, h.truncated, NOW);
        const inWindow = h.fills.filter((f) => Date.parse(f.timestamp) >= NOW - 30 * DAY_MS);
        const closes = inWindow.filter((f) => Number(f.realizedPnl) !== 0);
        const wins = closes.filter((f) => Number(f.realizedPnl) > 0);
        expect(s.trades30d).toBe(inWindow.length);
        expect(s.winRatePct).toBeCloseTo((wins.length / closes.length) * 100, 1);
    });
});

describe("summarizeState", () => {
    it("sums subaccounts and reports effective leverage per position", () => {
        const state: RawTraderState = {
            traders: [
                { collateralBalance: amt(100), portfolioValue: amt(110), unrealizedPnl: amt(10), positions: [] },
                {
                    collateralBalance: amt(50),
                    portfolioValue: amt(40),
                    unrealizedPnl: amt(-10),
                    positions: [{ symbol: "SOL", positionSize: amt(-2), positionValue: amt(-120), entryPrice: amt(55), unrealizedPnl: amt(-10) }],
                },
            ],
        };
        const s = summarizeState(state);
        expect(s.found).toBe(true);
        expect(s.collateralUsd).toBe(150);
        expect(s.uPnlUsd).toBe(0);
        expect(s.openPositions).toEqual([{ symbol: "SOL", side: "short", sizeUsd: 120, leverage: 3, entryPrice: 55, uPnlUsd: -10 }]);
    });

    it("flags resting bids and asks in the same market, ignoring stops", () => {
        const s = summarizeState({
            traders: [
                {
                    portfolioValue: amt(1000),
                    limitOrders: {
                        SOL: [{ side: "bid" }, { side: "ask" }],
                        BTC: [{ side: "bid" }, { side: "ask", isStopLoss: true }],
                    },
                },
            ],
        });
        expect(s.quotesBothSidesIn).toEqual(["SOL"]);
    });

    it("counts every open position of the recorded market maker but lists the 10 largest", () => {
        const s = summarizeState(fixture<RawTraderState>("trader-mm-state.json"));
        expect(s.openPositionCount).toBeGreaterThan(25);
        expect(s.openPositions).toHaveLength(10);
        const sizes = s.openPositions.map((p) => p.sizeUsd);
        expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
    });

    it("is not found without trader views", () => {
        expect(summarizeState(null).found).toBe(false);
        expect(summarizeState({ traders: [] }).found).toBe(false);
    });
});

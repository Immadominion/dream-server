import { describe, expect, it } from "vitest";
import { aggregateTxs, type RawChainTx } from "./chain-scan.js";
import { classifyTrader } from "./classify.js";
import type { RawFill, RawTraderState } from "./phoenix-api.js";
import { summarizeFills, summarizeState, type FillSummary } from "./scoring.js";
import { fixture, META, NOW } from "./__fixtures__/load.js";

const fills = (overrides: Partial<FillSummary>): FillSummary => ({
    trades30d: 40,
    truncated: false,
    closes30d: 15,
    winRatePct: 60,
    lastTradeAt: null,
    makerShare: 0.1,
    fillsPerDay: 3,
    medianHoldMinutes: 240,
    roundTrips: 12,
    ...overrides,
});

describe("classifyTrader on recorded data", () => {
    const txs = fixture<RawChainTx[]>("chain-sol-txs.json");
    const chain = aggregateTxs(txs, "SOL", NOW);

    it("calls the Phoenix market maker a bot, with reasons", () => {
        const activity = chain.bySigner.get(META.mm);
        expect(activity).toBeDefined();
        const state = summarizeState(fixture<RawTraderState>("trader-mm-state.json"));
        const h = fixture<{ fills: RawFill[]; truncated: boolean }>("trader-mm-fills.json");
        const c = classifyTrader({
            chain: { activity: activity!, sampledOrderTxs: chain.orderTxs },
            state,
            fills: summarizeFills(h.fills, h.truncated, NOW),
        });
        expect(c.kind).toBe("bot");
        expect(c.reasons.some((r) => /sampled from the chain/.test(r))).toBe(true);
        expect(c.reasons.some((r) => /open positions/.test(r))).toBe(true);
    });

    it("calls a hand trader a person", () => {
        const h = fixture<{ fills: RawFill[]; truncated: boolean }>("trader-person-fills.json");
        const c = classifyTrader({
            state: summarizeState(fixture<RawTraderState>("trader-person-state.json")),
            fills: summarizeFills(h.fills, h.truncated, NOW),
        });
        expect(c.kind).toBe("person");
        expect(c.reasons.length).toBeGreaterThanOrEqual(2);
    });

    it("finds the market maker's share of order transactions in the sample", () => {
        const mm = chain.bySigner.get(META.mm)!;
        expect(mm.orderTxs / chain.orderTxs).toBeGreaterThan(0.25);
    });
});

describe("classifyTrader rules", () => {
    it("flags a fast trader by fill rate", () => {
        const c = classifyTrader({ fills: fills({ trades30d: 900, fillsPerDay: 450 }) });
        expect(c).toEqual({ kind: "bot", reasons: ["Averages 450 fills a day"] });
    });

    it("shows where a per-day rate comes from, so it agrees with the 30-day count", () => {
        const c = classifyTrader({ fills: fills({ trades30d: 824, fillsPerDay: 48.5, spanDays: 16.99 }) });
        expect(c.reasons).toContain("Trades about 49 times a day (824 fills in 17 days)");
        const fast = classifyTrader({ fills: fills({ trades30d: 900, truncated: true, fillsPerDay: 450, spanDays: 2 }) });
        expect(fast.reasons).toContain("Averages 450 fills a day (900+ fills in 2 days)");
        const burst = classifyTrader({ fills: fills({ trades30d: 12, fillsPerDay: 12, spanDays: 0.25 }) });
        expect(burst.reasons).toContain("Trades about 12 times a day (12 fills in 6 hours)");
    });

    it("flags very short holding times", () => {
        const c = classifyTrader({ fills: fills({ medianHoldMinutes: 0.5, roundTrips: 40 }) });
        expect(c.kind).toBe("bot");
        expect(c.reasons[0]).toMatch(/30 seconds over 40 round trips/);
    });

    it("flags a passive quoter by maker share", () => {
        const c = classifyTrader({ fills: fills({ makerShare: 0.97, trades30d: 2000, fillsPerDay: 70 }) });
        expect(c.kind).toBe("bot");
        expect(c.reasons.join(" ")).toMatch(/maker\) on 97% of 2,000 fills/);
    });

    it("needs history before calling anyone a person", () => {
        const c = classifyTrader({ fills: fills({ trades30d: 2, closes30d: 1, fillsPerDay: 0.1 }) });
        expect(c.kind).toBe("unknown");
        expect(c.reasons[0]).toMatch(/Only 2 perps fills in 30 days/);
    });

    it("leaves the middle ground unknown and says why", () => {
        const c = classifyTrader({ fills: fills({ fillsPerDay: 120, trades30d: 3600 }) });
        expect(c.kind).toBe("unknown");
        expect(c.reasons[0]).toMatch(/faster than most people/);
    });

    it("says so when there is no perps account", () => {
        expect(classifyTrader({ state: summarizeState(null) }).kind).toBe("unknown");
    });

    it("flags a crank-only keeper", () => {
        const c = classifyTrader({
            chain: {
                activity: { orderTxs: 0, takerTxs: 0, limitTxs: 0, multiLimitTxs: 0, cancelAllTxs: 0, crankTxs: 30, markets: ["SOL"], firstSeenAt: 0, lastSeenAt: 0 },
                sampledOrderTxs: 500,
            },
        });
        expect(c.kind).toBe("bot");
    });
});

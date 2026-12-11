import { describe, expect, it } from "vitest";
import type { CgDerivativesExchange } from "./coingecko.js";
import {
    assessCrowding,
    CROWDED_PCT_PER_HOUR,
    dailyVolatilityPct,
    fundingCostPerDayUsd,
    hourlySeries,
    liquidationDistancePct,
    suggestedStopPct,
} from "./funding.js";
import { findPhoenixTicker } from "./market-intel.js";
import type { PhoenixLiveMarket, PhoenixMarketInfo } from "./phoenix-api.js";
import { fixture } from "./__fixtures__/load.js";

describe("funding unit (percent per hour)", () => {
    it("matches Phoenix's own hourly settlements: payment = −size × price × rate / 100", () => {
        // One hour of Phoenix funding-history settlements (20:00 UTC). Sizes are
        // signed (short < 0); a positive rate makes longs pay.
        const { events } = fixture<{
            events: Array<{ timestamp: string; symbol: string; fundingPayment: string; fundingRatePercentage: string; positionSize: string }>;
        }>("phoenix-funding-history.json");
        const markets = fixture<PhoenixMarketInfo[]>("phoenix-markets.json");
        expect(markets.every((m) => m.fundingIntervalSeconds === 3600)).toBe(true);

        const implied = new Map<string, number>();
        for (const e of events) {
            const rate = Number(e.fundingRatePercentage);
            const payment = Number(e.fundingPayment);
            const size = Number(e.positionSize);
            expect(new Date(e.timestamp).getUTCMinutes()).toBe(0);
            if (rate === 0 || payment === 0) continue;
            expect(Math.sign(payment)).toBe(-Math.sign(size) * Math.sign(rate));
            implied.set(e.symbol, payment / (-size * (rate / 100)));
        }
        // Read as percent per hour, each settlement implies the market's real
        // price. Per 8 h or per day would imply prices 8× or 24× too low.
        expect(implied.get("GBPUSD")).toBeGreaterThan(1.1);
        expect(implied.get("GBPUSD")).toBeLessThan(1.5);
        expect(implied.get("EURUSD")).toBeGreaterThan(0.9);
        expect(implied.get("EURUSD")).toBeLessThan(1.3);
        expect(implied.get("SPY")).toBeGreaterThan(400);
        expect(implied.get("SPY")).toBeLessThan(1200);
    });

    it("CoinGecko's Phoenix funding_rate equals Phoenix's live rate rounded to 3 decimals", () => {
        const ex = fixture<CgDerivativesExchange>("cg-derivatives-phoenix.json");
        for (const symbol of ["SOL", "BTC"]) {
            const live = fixture<PhoenixLiveMarket>(`phoenix-live-${symbol}.json`);
            const ticker = findPhoenixTicker(ex.tickers ?? [], symbol)!;
            expect(ticker.funding_rate).toBeCloseTo(Number(live.funding.toFixed(3)), 3);
        }
    });
});

describe("fundingCostPerDayUsd", () => {
    it("charges a long when the rate is positive", () => {
        // $100 notional at 0.00125 %/h for 24 h = $0.03.
        expect(fundingCostPerDayUsd(100, 0.00125, "long")).toBeCloseTo(0.03, 10);
    });
    it("pays a short when the rate is positive", () => {
        expect(fundingCostPerDayUsd(100, 0.00125, "short")).toBeCloseTo(-0.03, 10);
    });
    it("scales with notional (size × leverage)", () => {
        expect(fundingCostPerDayUsd(20 * 5, -0.01, "long")).toBeCloseTo(-0.24, 10);
    });
});

describe("assessCrowding", () => {
    it("is crowded when your side pays at least twice the base rate", () => {
        const c = assessCrowding("long", CROWDED_PCT_PER_HOUR, [0.003, -0.001]);
        expect(c.crowded).toBe(true);
        expect(c.reason).toMatch(/Longs pay shorts 0\.0025% an hour/);
        expect(c.reason).toMatch(/1 of 2 other venues charge longs extra too/);
    });
    it("words the other venues plainly", () => {
        expect(assessCrowding("long", 0.0012, [-0.001, 0.0005]).reason).toMatch(/No other venue charges longs extra right now\.$/);
        expect(assessCrowding("short", -0.003, [-0.003]).reason).toMatch(/The other venue charges shorts extra too\.$/);
        expect(assessCrowding("long", 0.003, [0.003, 0.004]).reason).toMatch(/Both other venues charge longs extra too\.$/);
        expect(assessCrowding("long", 0.003, [0.003, 0.004, 0.005]).reason).toMatch(/All 3 other venues charge longs extra too\.$/);
        expect(assessCrowding("long", 0.003, [0.003, 0.004]).reason).not.toMatch(/base rate/);
    });
    it("is not crowded when your side is paid", () => {
        const c = assessCrowding("short", 0.01, []);
        expect(c.crowded).toBe(false);
        expect(c.reason).toMatch(/shorts are paid to hold/);
    });
    it("is not crowded below the line", () => {
        expect(assessCrowding("long", 0.0012, []).crowded).toBe(false);
    });
    it("says when funding is unknown", () => {
        expect(assessCrowding("long", null, [])).toEqual({
            crowded: false,
            reason: "Funding is unavailable right now, so crowding can't be judged.",
        });
    });
});

describe("volatility and stop", () => {
    it("is zero for a flat series and needs a day of data", () => {
        expect(dailyVolatilityPct(Array(30).fill(10))).toBe(0);
        expect(dailyVolatilityPct([1, 2, 3])).toBeNull();
    });

    it("scales hourly log-return deviation by √24", () => {
        // 48 alternating ±1% moves: sample stdev = ln(1.01) × √(48/47) per hour.
        const prices = [100];
        for (let i = 1; i < 49; i += 1) prices.push(prices[i - 1]! * (i % 2 ? 1.01 : 1 / 1.01));
        expect(dailyVolatilityPct(prices)!).toBeCloseTo(Math.log(1.01) * Math.sqrt(48 / 47) * Math.sqrt(24) * 100, 6);
    });

    it("keeps one price per hour from CoinGecko's chart", () => {
        const chart = fixture<{ prices: Array<[number, number]> }>("cg-chart-solana.json");
        const hourly = hourlySeries(chart.prices);
        expect(hourly.length).toBeGreaterThanOrEqual(168);
        expect(hourly.length).toBeLessThanOrEqual(170);
    });

    it("caps the stop at 80% of the distance to liquidation", () => {
        // 5x on a 25x market, maintenance 50% of initial: liq ≈ 20% − 2% = 18%.
        expect(liquidationDistancePct(5, 25, 50)).toBeCloseTo(18, 10);
        expect(suggestedStopPct(20, 5, 25, 50)).toBe(14.4);
        expect(suggestedStopPct(3, 5, 25, 50)).toBe(6);
        expect(suggestedStopPct(0.2, 2, 25, 50)).toBe(1);
        expect(suggestedStopPct(null, 5, 25)).toBeNull();
    });
});

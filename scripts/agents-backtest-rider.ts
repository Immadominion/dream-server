/**
 * Rider's backtest on daily candles (AGENTS.md, Revision 1): BTC, ETH and SOL
 * from Feb 2018 to the last closed day, with the engine's own strategy, limit,
 * fee and funding code, at risk 3 on a $1,000 budget. Run once; the rules are
 * the spec's and nothing is tuned to the result.
 *
 *   npx tsx scripts/agents-backtest-rider.ts [--out data/agents-backtest.json]
 *
 * Data:
 *  - Prices: CoinGecko Pro `/coins/{id}/ohlc/range?interval=daily` (USD,
 *    aggregated spot; at most 180 days a request). A daily candle is stamped
 *    at its close (00:00 UTC of the next day): checked against the hourly
 *    candles, open/high/low/close match exactly. Fetched from Jun 2017 so the
 *    50-day average is warm by Feb 2018.
 *  - Funding: Phoenix `/v1/funding/{symbol}/rates` (hourly, from Nov 2025 for
 *    BTC/ETH/SOL), summed over each day held. None before: "where known".
 *  - Liquidation: Phoenix `/exchange/markets` maintenance margin per market
 *    (riskFactors.maintenance, a % of the initial margin at the market's max
 *    leverage), else 0.9/leverage. With the safety rule (leverage cut so the
 *    stop sits inside 60% of 1/leverage) the stop always comes first.
 *
 * Writes Rider's roster row (`agents.trend`), drops the retired Snap row,
 * and adds the `riderDaily` section; every other section is kept.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import config from "../src/config.js";
import { buyAndHold, quarterlyStats, quarters, runBacktest, type BacktestMarket } from "../src/agents/backtest.js";
import { DAY_MS, equityCurvePct, HOUR_MS, riskParams, utcDayStart } from "../src/agents/risk.js";
import { MIN_CANDLES, RIDER_EMA_DAYS, RIDER_RETURN_DAYS, RIDER_STOP_ATR } from "../src/agents/strategies.js";
import type { Candle } from "../src/agents/types.js";
import { coingecko } from "../src/intel/coingecko.js";
import { phoenixApi } from "../src/intel/phoenix-api.js";

const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const OUT = resolve(process.cwd(), arg("out", config.AGENT_BACKTEST_PATH));
const FETCH_FROM = Date.UTC(2017, 5, 1);
const START = Date.UTC(2018, 1, 1);
const BUDGET = 1000;
const RISK = 3;
/** Phoenix's taker fee on its crypto markets (markets list, 11 Dec 2026). */
const TAKER_BPS = 3.5;
const MAX_LEVERAGE = 20;
const COINS = [
    { id: "bitcoin", symbol: "BTC" },
    { id: "ethereum", symbol: "ETH" },
    { id: "solana", symbol: "SOL" },
];
const CHUNK_DAYS = 180;

/** The run ends at today's 00:00 UTC: the last candle is yesterday's, closed. */
const END = utcDayStart(Date.now());
const cacheRoot = join(tmpdir(), "dream-agents-backtest", "long");
mkdirSync(cacheRoot, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cached<T>(key: string, frozen: boolean, load: () => Promise<T>): Promise<T> {
    const file = join(cacheRoot, `${key.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
    if (frozen && existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as T;
    for (let attempt = 0; ; attempt += 1) {
        try {
            const value = await load();
            writeFileSync(file, JSON.stringify(value));
            return value;
        } catch (err) {
            if (attempt >= 4 || !String(err).includes("429")) throw err;
            await sleep(5000 * 2 ** attempt);
        }
    }
}

/** CoinGecko daily OHLC → candles keyed by their 00:00 UTC start (close stamp − 1 day). */
async function loadDaily(id: string): Promise<Candle[]> {
    const byStart = new Map<number, Candle>();
    for (let from = FETCH_FROM; from < END; from += CHUNK_DAYS * DAY_MS) {
        const to = Math.min(from + CHUNK_DAYS * DAY_MS, END);
        const rows = await cached(`cg-daily-${id}-${from}`, to < END - DAY_MS, async () => {
            await sleep(150);
            return coingecko.ohlcRange(id, from / 1000, to / 1000, "daily");
        });
        for (const [ts, open, high, low, close] of rows) {
            const start = ts - DAY_MS;
            if (ts % DAY_MS !== 0 || ts > END) continue;
            byStart.set(start, { time: start, open, high, low, close, volume: 0 });
        }
    }
    return [...byStart.values()].sort((a, b) => a.time - b.time);
}

/** Phoenix hourly funding, % per hour, keyed by hour (same cache as the long run). */
async function loadFunding(symbol: string): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    const first = Date.UTC(2025, 0, 1);
    for (let from = first; from < END; from += 360 * DAY_MS) {
        const to = Math.min(from + 360 * DAY_MS, END);
        const rows = await cached(`phx-funding-${symbol}-${from}`, to < END - DAY_MS, async () => {
            await sleep(750);
            return phoenixApi.fundingHistory(symbol, from, to);
        });
        for (const p of rows) out.set(Math.floor(p.time / HOUR_MS) * HOUR_MS, p.ratePctPerHour);
    }
    return out;
}

const iso = (t: number) => new Date(t).toISOString();
const round2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Rider's roster note. The coordinator's wording said "Most of the gain came in 2021"; with the
 * safety rule 2021 holds 47% of it (share2021Pct), so the second sentence says "Nearly half".
 */
const RECORD_NOTE = "Simulated on BTC, ETH and SOL daily prices, Feb 2018 to Dec 2026, after fees. Nearly half the gain came in 2021.";

/** Phoenix maintenance margin as a fraction of notional, per market (null when not published). */
async function loadMaintenance(): Promise<Record<string, { maintenanceMargin: number | null; source: string }>> {
    const list = await phoenixApi.markets();
    const out: Record<string, { maintenanceMargin: number | null; source: string }> = {};
    for (const c of COINS) {
        const m = list.find((x) => x.symbol === c.symbol);
        const pct = m?.riskFactors?.maintenance;
        const maxLev = m?.leverageTiers?.[0]?.maxLeverage;
        out[c.symbol] =
            pct !== undefined && maxLev
                ? { maintenanceMargin: pct / 100 / maxLev, source: `Phoenix: ${pct}% of the initial margin at ${maxLev}× = ${round2(pct / maxLev)}% of notional` }
                : { maintenanceMargin: null, source: "not published: liquidation at 0.9/leverage" };
    }
    return out;
}

async function main() {
    const markets = new Map<string, BacktestMarket>();
    const dataQuality: Record<string, unknown> = {};
    const maintenance = await loadMaintenance();
    console.log("maintenance", JSON.stringify(maintenance));
    for (const coin of COINS) {
        const candles = await loadDaily(coin.id);
        const funding = await loadFunding(coin.symbol);
        markets.set(coin.symbol, {
            symbol: coin.symbol,
            candles,
            funding,
            takerBps: TAKER_BPS,
            maxLeverage: MAX_LEVERAGE,
            maintenanceMargin: maintenance[coin.symbol]!.maintenanceMargin,
        });
        const span = (candles.at(-1)!.time - candles[0]!.time) / DAY_MS + 1;
        const hours = [...funding.keys()].sort((a, b) => a - b);
        dataQuality[coin.symbol] = {
            candles: candles.length,
            first: iso(candles[0]!.time),
            last: iso(candles.at(-1)!.time),
            missingDays: span - candles.length,
            fundingPrints: funding.size,
            fundingFrom: hours.length ? iso(hours[0]!) : null,
        };
        console.log(coin.symbol, JSON.stringify(dataQuality[coin.symbol]));
    }
    console.log(`coingecko calls this run: ${coingecko.calls}`);

    // A market joins once it has the 60 closed days the engine needs to decide.
    const firstEval = (s: string) => markets.get(s)!.candles[MIN_CANDLES - 1]!.time;
    const universeAt = (t: number) => COINS.map((c) => c.symbol).filter((s) => t >= firstEval(s));

    const r = runBacktest({ kind: "trend", markets, start: START, end: END, budgetUsd: BUDGET, risk: RISK, builderFeeBps: config.AGENT_BUILDER_FEE_BPS, universeAt });
    const q = quarterlyStats(r, BUDGET);
    const sorted = [...q].sort((a, b) => a.netReturnPct - b.netReturnPct);
    const btc = markets.get("BTC")!.candles;
    const hold = buyAndHold(btc, START, END, DAY_MS);
    const holdQuarters = quarters(START, END).map((x) => ({ period: x.label, ...buyAndHold(btc, x.start, x.end, DAY_MS) }));
    const days = Math.round((END - START) / DAY_MS);
    const size = riskParams(RISK);

    // Net by the year a trade closed, as % of the budget; and by coin.
    const years: Record<string, { netReturnPct: number; trades: number }> = {};
    const coinYears: Record<string, Record<string, number>> = {};
    for (const t of r.tradeLog) {
        const y = String(new Date(t.closedAt - 1).getUTCFullYear());
        const row = (years[y] ??= { netReturnPct: 0, trades: 0 });
        row.netReturnPct += (t.pnlUsd / BUDGET) * 100;
        row.trades += 1;
        const cy = (coinYears[t.symbol] ??= {});
        cy[y] = (cy[y] ?? 0) + (t.pnlUsd / BUDGET) * 100;
    }
    for (const y of Object.values(years)) y.netReturnPct = round2(y.netReturnPct);
    for (const cy of Object.values(coinYears)) for (const y of Object.keys(cy)) cy[y] = round2(cy[y]!);
    const share2021 = r.pnlUsd > 0 ? ((years["2021"]?.netReturnPct ?? 0) / r.netReturnPct) * 100 : 0;
    const label = RECORD_NOTE;
    const liquidations = r.tradeLog.filter((t) => t.reason === "liquidated").length;

    const riderDaily = {
        generatedAt: new Date().toISOString(),
        label,
        period: { start: iso(START), end: iso(END), days },
        rules: {
            check: "once a day, on the closed 00:00 UTC daily candle",
            long: `close > EMA(${RIDER_EMA_DAYS} days) and the ${RIDER_RETURN_DAYS}-day return > 0`,
            short: `close < EMA(${RIDER_EMA_DAYS} days) and the ${RIDER_RETURN_DAYS}-day return < 0`,
            exit: "at the next daily close once the signal is no longer the same side; no take profit, no time stop",
            stop: `${RIDER_STOP_ATR}× ATR(14 days), on every entry`,
        },
        assumptions: {
            budgetUsd: BUDGET,
            risk: RISK,
            sizing: `fixed to the $1,000 budget (no compounding): ${size.collateralPct}% collateral at up to ${size.leverage}× per trade`,
            safetyRule: "leverage = max(1, min(slider, market max, floor(0.6 / stop distance %))), same collateral; skipped when the stop is more than 60% away",
            liquidation: "isolated: the whole collateral is lost when the adverse move reaches 1/leverage − maintenance margin before the stop",
            maintenance,
            markets: "BTC and ETH from the start; SOL once it has 60 daily candles",
            fees: `${TAKER_BPS} bps taker + builder fee ${config.AGENT_BUILDER_FEE_BPS} bps, on entry and exit`,
            funding: "Phoenix's hourly funding summed over each day held, where Phoenix has it (from Nov 2025); none before",
            fills: "entries and signal exits at the daily close; stops fill at the stop price on the day's high/low (no gap slippage); CoinGecko's aggregated spot, not Phoenix's mark",
            dailyLossCap: "checked at each daily close only (intraday swings are not seen)",
            cooldown: "a stop is taken as hit mid-day for the 2-hour cooldown",
            quarters: "trades counted in the quarter they closed; drawdown marked to market at daily closes inside the quarter",
            tuning: "none: rules fixed before the run, run once",
        },
        dataSource: "CoinGecko Pro /coins/{id}/ohlc/range daily (USD, aggregated spot; candle stamped at its close) for prices; Phoenix /v1/funding/{symbol}/rates for hourly funding",
        dataQuality,
        result: {
            netReturnPct: r.netReturnPct,
            pnlUsd: r.pnlUsd,
            trades: r.trades,
            winRatePct: r.winRatePct,
            maxDrawdownPct: r.maxDrawdownPct,
            feesUsd: r.feesUsd,
            fundingUsd: r.fundingUsd,
            exits: r.exits,
            skipped: r.skipped,
            liquidations,
            entriesByLeverage: r.entriesByLeverage,
            dailyLossPauses: r.dailyLossPauses,
            byMarket: r.byMarket,
        },
        quarterSummary: {
            quarters: q.length,
            positive: q.filter((x) => x.netReturnPct > 0).length,
            negative: q.filter((x) => x.netReturnPct < 0).length,
            flat: q.filter((x) => x.netReturnPct === 0).length,
            best: sorted.at(-1),
            worst: sorted[0],
        },
        quarters: q,
        years,
        byCoinYear: coinYears,
        share2021Pct: round2(share2021),
        buyAndHoldBtc: { note: "Reference only: the budget in BTC at 1×, no fees", start: iso(START), end: iso(END), ...hold, quarters: holdQuarters },
    };

    const prev = existsSync(OUT) ? (JSON.parse(readFileSync(OUT, "utf8")) as Record<string, unknown>) : {};
    const agents = { ...((prev.agents as Record<string, unknown> | undefined) ?? {}) };
    delete agents.reversion; // Snap is retired from the roster (Revision 1).
    agents.trend = {
        label,
        days,
        netReturnPct: r.netReturnPct,
        trades: r.trades,
        winRatePct: r.winRatePct,
        maxDrawdownPct: r.maxDrawdownPct,
        curve: equityCurvePct(r.tradeLog, BUDGET, START, END, r.netReturnPct),
    };
    const file = {
        ...prev,
        generatedAt: new Date().toISOString(),
        rosterSource: "trend: riderDaily; carry: long",
        period: { start: iso(START), end: iso(END), days },
        agents,
        riderDaily,
    };
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify(file, null, 2));
    writeFileSync(OUT.replace(/\.json$/, "-rider-trades.json"), JSON.stringify(r.tradeLog.map((t) => ({ ...t, openedAt: iso(t.openedAt), closedAt: iso(t.closedAt) }))));

    console.log(`\nRider daily ${iso(START).slice(0, 10)} → ${iso(END).slice(0, 10)} (${days} days)`);
    console.log(JSON.stringify(riderDaily.result));
    console.log(JSON.stringify(riderDaily.quarterSummary));
    console.log(`BTC hold: ${hold.returnPct}% (maxDD ${hold.maxDrawdownPct}%)`);
    console.log("years", JSON.stringify(years));
    console.log("byCoinYear", JSON.stringify(coinYears));
    console.log(`2021 share of the gain: ${round2(share2021)}%`);
    console.log(`label: ${label}`);
    console.log(`wrote ${OUT}`);
    phoenixApi.closeFeed();
}

main().then(
    () => process.exit(0),
    (err) => {
        console.error(err);
        process.exit(1);
    }
);

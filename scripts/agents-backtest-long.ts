/**
 * Long-window backtest of Snap and Carry on BTC, ETH and SOL on hourly
 * candles, with the spec's rules unchanged (the same strategy, limit, fee and
 * funding code as the live engine), and a per-quarter walk-forward view.
 * Rider runs on daily candles since Revision 1: scripts/agents-backtest-rider.ts.
 *
 *   npx tsx scripts/agents-backtest-long.ts [--from 2018-02-09] [--end <ISO hour>] [--out data/agents-backtest.json]
 *
 * Data:
 *  - Prices: CoinGecko Pro `/coins/{id}/ohlc/range?interval=hourly` (USD,
 *    aggregated spot; at most 31 days a request; candles are stamped with
 *    their close time). Hourly history on this plan reaches back to Feb 2018.
 *  - Funding: Phoenix `/v1/funding/{symbol}/rates` (hourly, from Nov 2025 for
 *    BTC/ETH/SOL; at most a year a request). Rider and Snap are charged or
 *    paid funding only where Phoenix has it. Carry needs funding to decide,
 *    so Carry runs only over Phoenix's funding history.
 *  - Scout: not run. CoinGecko keeps no history of its trending or
 *    top-gainers lists, so no honest backtest exists.
 *
 * Writes Carry's roster row (`agents.carry`), `notes` and `long` into the
 * backtest file, keeping every other section (Rider's daily record, the
 * 90-day Phoenix run). Snap is retired from the roster: its run stays in
 * `long` for reference only.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import config from "../src/config.js";
import { buyAndHold, quarterlyStats, quarters, runBacktest, type BacktestMarket, type BacktestResult } from "../src/agents/backtest.js";
import { lastClosedStart } from "../src/agents/market-data.js";
import { SCOUT_NO_BACKTEST } from "../src/agents/roster.js";
import { DAY_MS, equityCurvePct, HOUR_MS } from "../src/agents/risk.js";
import { LOOKBACK } from "../src/agents/strategies.js";
import type { Candle, RuleKind } from "../src/agents/types.js";
import { coingecko } from "../src/intel/coingecko.js";
import { phoenixApi } from "../src/intel/phoenix-api.js";

const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const FROM = Date.parse(arg("from", "2018-02-09T00:00:00Z"));
const OUT = resolve(process.cwd(), arg("out", config.AGENT_BACKTEST_PATH));
const BUDGET = 1000;
const RISK = 3;
/** Phoenix's taker fee on its crypto markets (markets list, 11 Dec 2026). */
const TAKER_BPS = 3.5;
/** Phoenix's tier-1 max leverage on BTC/ETH/SOL is far above risk 3's 3×; only the cap matters. */
const MAX_LEVERAGE = 20;
const COINS: Array<{ id: string; symbol: string }> = [
    { id: "bitcoin", symbol: "BTC" },
    { id: "ethereum", symbol: "ETH" },
    { id: "solana", symbol: "SOL" },
];
const CHUNK_DAYS = 30;

/** Default: the last closed hour. `--end` pins it (to reproduce an earlier run from the cache). */
const END_ARG = arg("end", "");
const end = END_ARG ? Date.parse(END_ARG) : lastClosedStart(Date.now()) + HOUR_MS;
const cacheRoot = join(tmpdir(), "dream-agents-backtest", "long");
mkdirSync(cacheRoot, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cached<T>(key: string, frozen: boolean, load: () => Promise<T>): Promise<T> {
    // Closed history never changes: cache it for good. The newest chunk is refetched each run.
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

/** CoinGecko hourly OHLC → candles keyed by start time (close stamp − 1h). */
async function loadCandles(id: string): Promise<Candle[]> {
    const byStart = new Map<number, Candle>();
    for (let from = FROM; from < end; from += CHUNK_DAYS * DAY_MS) {
        const to = Math.min(from + CHUNK_DAYS * DAY_MS, end);
        const rows = await cached(`cg-${id}-${from}`, to < end - DAY_MS, async () => {
            await sleep(150);
            return coingecko.ohlcRange(id, from / 1000, to / 1000, "hourly");
        });
        for (const [ts, open, high, low, close] of rows) {
            const start = ts - HOUR_MS;
            if (ts % HOUR_MS !== 0 || start + HOUR_MS > end) continue;
            byStart.set(start, { time: start, open, high, low, close, volume: 0 });
        }
    }
    return [...byStart.values()].sort((a, b) => a.time - b.time);
}

/** Phoenix hourly funding, % per hour, keyed by hour. */
async function loadFunding(symbol: string): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    const first = Date.UTC(2025, 0, 1);
    for (let from = first; from < end; from += 360 * DAY_MS) {
        const to = Math.min(from + 360 * DAY_MS, end);
        const rows = await cached(`phx-funding-${symbol}-${from}`, to < end - DAY_MS, async () => {
            await sleep(750);
            return phoenixApi.fundingHistory(symbol, from, to);
        });
        for (const p of rows) out.set(Math.floor(p.time / HOUR_MS) * HOUR_MS, p.ratePctPerHour);
    }
    return out;
}

interface Quality {
    candles: number;
    first: string;
    last: string;
    missingHours: number;
    flatCandles: number;
    medianRangePct: number;
}

function quality(c: Candle[]): Quality {
    const span = (c.at(-1)!.time - c[0]!.time) / HOUR_MS + 1;
    const ranges = c.map((x) => (x.high - x.low) / x.close).sort((a, b) => a - b);
    return {
        candles: c.length,
        first: new Date(c[0]!.time).toISOString(),
        last: new Date(c.at(-1)!.time).toISOString(),
        missingHours: span - c.length,
        flatCandles: c.filter((x) => x.high === x.low).length,
        medianRangePct: Math.round(ranges[Math.floor(ranges.length / 2)]! * 1e4) / 100,
    };
}

function summary(r: BacktestResult, label: string, start: number, end: number) {
    return {
        label,
        period: { start: new Date(start).toISOString(), end: new Date(end).toISOString(), days: Math.round((end - start) / DAY_MS) },
        days: r.days,
        netReturnPct: r.netReturnPct,
        trades: r.trades,
        winRatePct: r.winRatePct,
        maxDrawdownPct: r.maxDrawdownPct,
        pnlUsd: r.pnlUsd,
        feesUsd: r.feesUsd,
        fundingUsd: r.fundingUsd,
        exits: r.exits,
        skipped: r.skipped,
        dailyLossPauses: r.dailyLossPauses,
        byMarket: r.byMarket,
        quarters: quarterlyStats(r, BUDGET),
    };
}

const fmtMonth = (t: number) => new Date(t).toLocaleString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });

async function main() {
    const markets = new Map<string, BacktestMarket>();
    const dataQuality: Record<string, Quality & { fundingPrints: number; fundingFrom: string | null }> = {};
    for (const coin of COINS) {
        const candles = await loadCandles(coin.id);
        const funding = await loadFunding(coin.symbol);
        const hours = [...funding.keys()].sort((a, b) => a - b);
        markets.set(coin.symbol, { symbol: coin.symbol, candles, funding, takerBps: TAKER_BPS, maxLeverage: MAX_LEVERAGE });
        dataQuality[coin.symbol] = { ...quality(candles), fundingPrints: funding.size, fundingFrom: hours.length ? new Date(hours[0]!).toISOString() : null };
        console.log(coin.symbol, JSON.stringify(dataQuality[coin.symbol]));
    }
    console.log(`coingecko calls this run: ${coingecko.calls}`);

    // Each market joins once it has LOOKBACK hours of history; the run starts when BTC does.
    const firstEval = (s: string) => markets.get(s)!.candles[LOOKBACK]!.time;
    const priceStart = Math.ceil(firstEval("BTC") / DAY_MS) * DAY_MS;
    const fundingStart = Math.max(...COINS.map((c) => Date.parse(dataQuality[c.symbol]!.fundingFrom ?? "2100-01-01")));
    const carryStart = Math.ceil(fundingStart / DAY_MS) * DAY_MS;
    const universeAt = (t: number) => COINS.map((c) => c.symbol).filter((s) => t >= firstEval(s));

    const runs: Array<{ kind: RuleKind; start: number }> = [
        { kind: "reversion", start: priceStart },
        { kind: "carry", start: carryStart },
    ];
    const results: Partial<Record<RuleKind, ReturnType<typeof summary>>> = {};
    const raw: Partial<Record<RuleKind, BacktestResult>> = {};
    for (const { kind, start } of runs) {
        const r = runBacktest({ kind, markets, start, end, budgetUsd: BUDGET, risk: RISK, builderFeeBps: config.AGENT_BUILDER_FEE_BPS, universeAt });
        raw[kind] = r;
        const label =
            kind === "carry"
                ? `Backtest on BTC, ETH and SOL, ${fmtMonth(start)} to ${fmtMonth(end)} (all the funding history there is), net of fees and funding`
                : `Backtest on BTC, ETH and SOL, ${fmtMonth(start)} to ${fmtMonth(end)}, hourly prices, net of fees`;
        results[kind] = summary(r, label, start, end);
    }

    const btc = markets.get("BTC")!.candles;
    const hold = (start: number) => ({
        ...buyAndHold(btc, start, end),
        quarters: quarters(start, end).map((q) => ({ period: q.label, ...buyAndHold(btc, q.start, q.end) })),
    });

    const long = {
        generatedAt: new Date().toISOString(),
        dataSource:
            "CoinGecko Pro /coins/{id}/ohlc/range hourly (USD, aggregated spot; candle stamped at its close) for prices; Phoenix /v1/funding/{symbol}/rates for hourly funding",
        assumptions: {
            budgetUsd: BUDGET,
            risk: RISK,
            markets: "BTC, ETH and SOL only (the 3 busiest crypto markets on Phoenix change over time and most have no long history); SOL joins when its CoinGecko history allows",
            fees: `${TAKER_BPS} bps taker (Phoenix crypto) + builder fee ${config.AGENT_BUILDER_FEE_BPS} bps, on entry and exit`,
            fills: "close of the signal candle; stop and target fill at their price; stop assumed first when both are inside one candle; CoinGecko's hourly high/low is aggregated spot, not Phoenix's mark",
            funding: "Snap pays or receives Phoenix's hourly funding only where Phoenix has it (from Nov 2025); none before. Carry runs only where funding exists",
            sizing: "fixed to the $1,000 budget (no compounding); returns are on the budget",
            rules: "the spec's, unchanged; no parameter tuned",
            quarters: "trades counted in the quarter they closed; drawdown marked to market inside the quarter",
        },
        dataQuality,
        agents: results,
        scout: { available: false, reason: "CoinGecko keeps no history of its trending or top-gainers lists, so Scout cannot be backtested honestly. Its practice record builds from the house agent's first day." },
        buyAndHoldBtc: {
            note: "Reference only: holding 1 BTC-worth of the budget at 1×, no fees",
            fromPriceStart: { start: new Date(priceStart).toISOString(), ...hold(priceStart) },
            fromCarryStart: { start: new Date(carryStart).toISOString(), ...hold(carryStart) },
        },
    };

    const prev = existsSync(OUT) ? (JSON.parse(readFileSync(OUT, "utf8")) as Record<string, unknown>) : {};
    const c = results.carry!;
    const file = {
        ...prev,
        generatedAt: new Date().toISOString(),
        // Only Carry's row; Rider's comes from the daily run, Snap is retired.
        agents: {
            ...((prev.agents as Record<string, unknown> | undefined) ?? {}),
            carry: {
                label: c.label,
                days: c.period.days,
                netReturnPct: c.netReturnPct,
                trades: c.trades,
                winRatePct: c.winRatePct,
                maxDrawdownPct: c.maxDrawdownPct,
                curve: equityCurvePct(raw.carry!.tradeLog, BUDGET, carryStart, end, c.netReturnPct),
            },
        },
        // User-facing (roster recordNote): no vendor names.
        notes: { ...((prev.notes as Record<string, unknown> | undefined) ?? {}), scout: SCOUT_NO_BACKTEST },
        long,
    };
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify(file, null, 2));
    const iso = (t: number) => new Date(t).toISOString();
    writeFileSync(
        OUT.replace(/\.json$/, "-long-trades.json"),
        JSON.stringify(
            Object.fromEntries(
                Object.entries(raw).map(([k, r]) => [k, r!.tradeLog.map((t) => ({ ...t, openedAt: iso(t.openedAt), closedAt: iso(t.closedAt) }))])
            )
        )
    );

    console.log("\nkind       span                     net%     trades  win%    maxDD%");
    for (const k of ["reversion", "carry"] as RuleKind[]) {
        const r = results[k]!;
        console.log(`${k.padEnd(10)} ${r.period.start.slice(0, 10)}→${r.period.end.slice(0, 10)}  ${String(r.netReturnPct).padStart(7)}  ${String(r.trades).padStart(6)}  ${String(r.winRatePct).padStart(6)}  ${String(r.maxDrawdownPct).padStart(6)}`);
    }
    console.log(`BTC hold from ${long.buyAndHoldBtc.fromPriceStart.start.slice(0, 10)}: ${long.buyAndHoldBtc.fromPriceStart.returnPct}% (maxDD ${long.buyAndHoldBtc.fromPriceStart.maxDrawdownPct}%)`);
    console.log(`BTC hold from ${long.buyAndHoldBtc.fromCarryStart.start.slice(0, 10)}: ${long.buyAndHoldBtc.fromCarryStart.returnPct}% (maxDD ${long.buyAndHoldBtc.fromCarryStart.maxDrawdownPct}%)`);
    console.log(`\nwrote ${OUT}`);
    phoenixApi.closeFeed();
}

main().then(
    () => process.exit(0),
    (err) => {
        console.error(err);
        process.exit(1);
    }
);

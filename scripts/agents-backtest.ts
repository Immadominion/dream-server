/**
 * Backtest Rider, Snap and Carry over the last 90 days of Phoenix 1h candles,
 * into the `phoenix90d` section of the backtest file (data/agents-backtest.json
 * by default). The roster shows the long-window run instead
 * (scripts/agents-backtest-long.ts); this one is kept, labelled, because it is
 * the only run on Phoenix's own mark prices.
 *
 *   npx tsx scripts/agents-backtest.ts [--days 90] [--out data/agents-backtest.json]
 *
 * Data: Phoenix `/candles` (1h trade OHLCV + mark OHLC) and Phoenix funding
 * history (`/v1/funding/{symbol}/rates`). The rules are the spec's; nothing
 * here is tuned.
 *
 * Known bias, written into the file too: "majors" are BTC, ETH, SOL plus
 * today's 3 busiest crypto markets on Phoenix (by CoinGecko 24h volume),
 * applied to the whole period. Scout is not run: CoinGecko keeps no history
 * of its trending or top-gainers lists.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import config from "../src/config.js";
import { quarterlyStats, runBacktest, type BacktestMarket, type BacktestResult } from "../src/agents/backtest.js";
import { busiestPhoenixSymbols, lastClosedStart, majorsFrom, toCandle, CORE_MAJORS } from "../src/agents/market-data.js";
import { LOOKBACK } from "../src/agents/strategies.js";
import { DAY_MS, HOUR_MS } from "../src/agents/risk.js";
import type { Candle, RuleKind } from "../src/agents/types.js";
import { coingecko } from "../src/intel/coingecko.js";
import { phoenixApi, type PhoenixMarketInfo } from "../src/intel/phoenix-api.js";

const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const DAYS = Number(arg("days", "90"));
const OUT = resolve(process.cwd(), arg("out", config.AGENT_BACKTEST_PATH));
const BUDGET = 1000;
const RISK = 3;
const KINDS: RuleKind[] = ["trend", "reversion", "carry"];

const end = lastClosedStart(Date.now()) + HOUR_MS; // candle starts < end are closed
const start = end - DAYS * DAY_MS;
const warmStart = start - (LOOKBACK + 48) * HOUR_MS;

const cacheDir = join(tmpdir(), "dream-agents-backtest", String(end));
mkdirSync(cacheDir, { recursive: true });

async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const file = join(cacheDir, `${key.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as T;
    // Phoenix answers 429 after quick bursts: back off and try again (5 tries, 5s → 80s).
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function loadMarket(info: PhoenixMarketInfo): Promise<BacktestMarket | null> {
    const symbol = info.symbol;
    const raw = await cached(`candles-${symbol}`, async () => {
        await sleep(750);
        return phoenixApi.ohlcv(symbol, { timeframe: "1h", startTime: warmStart, limit: 2500, ttlMs: 0 });
    });
    const candles: Candle[] = raw.filter((c) => c.time >= warmStart && c.time < end).map(toCandle);
    if (candles.length < 60) return null;
    const prints = await cached(`funding-${symbol}`, async () => {
        await sleep(750);
        return phoenixApi.fundingHistory(symbol, start - 2 * HOUR_MS, end + HOUR_MS);
    });
    const funding = new Map<number, number>();
    for (const p of prints) funding.set(Math.floor(p.time / HOUR_MS) * HOUR_MS, p.ratePctPerHour);
    return {
        symbol,
        candles,
        funding,
        takerBps: info.takerFee > 0 ? info.takerFee * 10_000 : 3.5,
        maxLeverage: info.leverageTiers?.[0]?.maxLeverage ?? 1,
    };
}

function summary(r: BacktestResult) {
    const { tradeLog: _log, curve: _curve, ...rest } = r;
    return rest;
}

async function main() {
    const markets = (await phoenixApi.markets()).filter((m) => m.marketStatus === "active");
    let busiest: string[] = [];
    let majorsNote = "BTC, ETH, SOL plus the 3 crypto Phoenix markets with the most 24h volume on CoinGecko when the backtest ran";
    try {
        busiest = busiestPhoenixSymbols(await coingecko.derivativesExchange("phoenix"), markets);
    } catch (err) {
        majorsNote = `BTC, ETH, SOL only: CoinGecko volume unavailable (${String(err)})`;
    }
    const majors = busiest.length > 0 ? majorsFrom(busiest) : [...CORE_MAJORS];
    const symbols = majors;
    console.log(`period ${new Date(start).toISOString()} → ${new Date(end).toISOString()} (${DAYS} days)`);
    console.log(`majors: ${majors.join(", ")}`);

    const data = new Map<string, BacktestMarket>();
    const coverage: Record<string, { firstCandle: string; candles: number; fundingPrints: number }> = {};
    for (const symbol of symbols) {
        const info = markets.find((m) => m.symbol === symbol)!;
        try {
            const m = await loadMarket(info);
            if (!m) continue;
            data.set(symbol, m);
            coverage[symbol] = {
                firstCandle: new Date(m.candles[0]!.time).toISOString(),
                candles: m.candles.filter((c) => c.time >= start).length,
                fundingPrints: m.funding.size,
            };
        } catch (err) {
            console.warn(`  ${symbol}: skipped (${String(err).slice(0, 120)})`);
        }
    }
    console.log(`loaded ${data.size} markets`);

    const majorsLoaded = majors.filter((s) => data.has(s));
    const results: Partial<Record<RuleKind, BacktestResult>> = {};
    for (const kind of KINDS) {
        const universeAt = () => majorsLoaded;
        const r = runBacktest({
            kind,
            markets: data,
            start,
            end,
            budgetUsd: BUDGET,
            risk: RISK,
            builderFeeBps: config.AGENT_BUILDER_FEE_BPS,
            universeAt,
        });
        results[kind] = r;
    }

    const section = {
        label: `Backtest on Phoenix's own prices, last ${DAYS} days (${new Date(start).toISOString().slice(0, 10)} to ${new Date(end).toISOString().slice(0, 10)}), net of fees and funding. Not shown in the roster.`,
        generatedAt: new Date().toISOString(),
        period: { start: new Date(start).toISOString(), end: new Date(end).toISOString(), days: DAYS },
        dataSource:
            "Phoenix /candles 1h (trade OHLCV for signals, mark OHLC for fills and exits) and Phoenix /v1/funding/{symbol}/rates (hourly funding)",
        assumptions: {
            budgetUsd: BUDGET,
            risk: RISK,
            fees: `market taker fee (3.5 bps on crypto) + builder fee ${config.AGENT_BUILDER_FEE_BPS} bps, on entry and exit`,
            fills: "mark close of the signal candle; stop and target fill at their price; stop assumed first when both are inside one candle",
            funding: "charged or received every hour a position is open, at Phoenix's printed rate",
            majors: majorsNote,
            scout: "not run: CoinGecko keeps no history of its trending or top-gainers lists",
            openAtEnd: "closed at the last mark close",
        },
        markets: { majors: majorsLoaded, coverage },
        agents: Object.fromEntries(KINDS.map((k) => [k, { ...summary(results[k]!), quarters: quarterlyStats(results[k]!, BUDGET) }])),
    };
    // Only this run's section changes; the roster section and the long run stay.
    const prev = existsSync(OUT) ? (JSON.parse(readFileSync(OUT, "utf8")) as Record<string, unknown>) : {};
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify({ ...prev, phoenix90d: section }, null, 2));
    const tradesOut = OUT.replace(/\.json$/, "-phoenix90d-trades.json");
    writeFileSync(
        tradesOut,
        JSON.stringify(
            Object.fromEntries(
                KINDS.map((k) => [
                    k,
                    results[k]!.tradeLog.map((x) => ({
                        ...x,
                        openedAt: new Date(x.openedAt).toISOString(),
                        closedAt: new Date(x.closedAt).toISOString(),
                        pnlUsd: Math.round(x.pnlUsd * 100) / 100,
                    })),
                ])
            ),
            null,
            1
        )
    );

    console.log("\nkind       net%    trades  win%    maxDD%  fees$   funding$");
    for (const k of KINDS) {
        const r = results[k]!;
        console.log(
            `${k.padEnd(10)} ${String(r.netReturnPct).padStart(6)}  ${String(r.trades).padStart(6)}  ${String(r.winRatePct).padStart(6)}  ${String(r.maxDrawdownPct).padStart(6)}  ${String(r.feesUsd).padStart(6)}  ${String(r.fundingUsd).padStart(7)}`
        );
    }
    console.log(`\nwrote ${OUT}\nwrote ${tradesOut}`);
    phoenixApi.closeFeed();
}

main().then(
    () => process.exit(0),
    (err) => {
        console.error(err);
        process.exit(1);
    }
);

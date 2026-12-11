/**
 * Backtest one rule agent with the engine's own rules: the same strategy
 * functions, risk mapping, limits (3 open, one per market, 6 opens a UTC day,
 * 2h after a stop), daily loss pause, fees and funding. It steps on the
 * agent's own candle (TIMEFRAME): 1h, or 1d for Rider.
 *
 * Timeline per step t (the candle starting at t closes at t + step):
 *  1. Open positions see candle t: funding for the step, then the stop and
 *     target on the candle's mark high/low (stop first if both), then at the
 *     close the time stop, Carry's funding exit and Rider's signal exit.
 *  2. Equity is marked at the close; the daily loss cap is checked, then a
 *     new UTC day starts (lifting a pause).
 *  3. Each market in the universe evaluates its last LOOKBACK closed candles;
 *     entries fill at the candle's mark close (the live engine fills at the
 *     mark a minute later).
 * Positions still open at the end are closed at the last mark close.
 *
 * Safety rule (as the engine): leverage is cut so the stop sits inside 60% of
 * 1/leverage (same collateral, smaller notional), or the entry is skipped.
 * Isolated liquidation is modelled: when the adverse move reaches
 * 1/leverage − maintenance margin before the stop, the whole collateral is lost.
 */

import { cents } from "./format.js";
import {
    anchorBracket,
    bracketHit,
    dailyLossCapUsd,
    DAY_MS,
    entryBlockedBy,
    feeUsd,
    fundingUsd,
    HOUR_MS,
    liquidationDistance,
    maxDrawdownPct,
    pricePnl,
    sizeForStop,
    tradeSize,
    utcDayStart,
    type LimitHit,
} from "./risk.js";
import { carryShouldExit, evaluate, HOLD_HOURS, LOOKBACK, signalHolds, TIMEFRAME } from "./strategies.js";
import type { Candle, CloseReason, RuleKind, Side } from "./types.js";

export interface BacktestMarket {
    symbol: string;
    candles: Candle[];
    /** Funding % per hour keyed by the hour (ms) it was paid at. */
    funding: Map<number, number>;
    takerBps: number;
    maxLeverage: number;
    /**
     * Maintenance margin as a fraction of notional (Phoenix: riskFactors.maintenance % of
     * the initial margin at max leverage). Undefined/null: liquidation at 0.9/leverage.
     */
    maintenanceMargin?: number | null;
}

export interface BacktestConfig {
    kind: RuleKind;
    markets: Map<string, BacktestMarket>;
    /** First candle start (inclusive) and last candle start (exclusive), aligned to the agent's candle. */
    start: number;
    end: number;
    budgetUsd: number;
    risk: number;
    builderFeeBps: number;
    /** Markets this agent may enter at the close of candle t. */
    universeAt: (t: number) => string[];
}

export interface BacktestTrade {
    symbol: string;
    side: Side;
    openedAt: number;
    closedAt: number;
    entry: number;
    exit: number;
    sizeUsd: number;
    leverage: number;
    /** "signal": Rider's daily signal changed (the engine reports it as "time"). "liquidated": collateral lost. */
    reason: BacktestExit;
    feesUsd: number;
    fundingUsd: number;
    pnlUsd: number;
}

export type BacktestExit = CloseReason | "signal" | "liquidated";

export interface BacktestResult {
    kind: RuleKind;
    days: number;
    netReturnPct: number;
    trades: number;
    winRatePct: number;
    maxDrawdownPct: number;
    pnlUsd: number;
    feesUsd: number;
    fundingUsd: number;
    exits: Partial<Record<BacktestExit, number>>;
    skipped: Partial<Record<LimitHit | "daily_loss_pause" | "stop_too_wide", number>>;
    /** Entries by the leverage actually used (after the safety rule). */
    entriesByLeverage: Record<string, number>;
    dailyLossPauses: number;
    byMarket: Record<string, { trades: number; pnlUsd: number }>;
    tradeLog: BacktestTrade[];
    /** Equity marked to market at each hour's close: [time ms, equity USD]. */
    curve: Array<[number, number]>;
}

interface Open {
    symbol: string;
    side: Side;
    openedAt: number;
    /** Infinity: no time stop. */
    holdUntil: number;
    entry: number;
    quantity: number;
    sizeUsd: number;
    collateralUsd: number;
    leverage: number;
    stop: number;
    tp: number | null;
    /** Isolated liquidation price. */
    liq: number;
    fees: number;
    funding: number;
    takerBps: number;
}

/** Funding for the hour starting at t (paid at t + 1h; falls back to the print at t). */
export function fundingFor(m: BacktestMarket, t: number): number | null {
    return m.funding.get(t + HOUR_MS) ?? m.funding.get(t) ?? null;
}

/** Funding over the step starting at t: the hourly prints paid inside it (1h: fundingFor). */
export function fundingOver(m: BacktestMarket, t: number, stepMs: number): number | null {
    if (stepMs === HOUR_MS) return fundingFor(m, t);
    let sum = 0;
    let any = false;
    for (let h = t + HOUR_MS; h <= t + stepMs; h += HOUR_MS) {
        const r = m.funding.get(h);
        if (r !== undefined) {
            sum += r;
            any = true;
        }
    }
    return any ? sum : null;
}

export function runBacktest(cfg: BacktestConfig): BacktestResult {
    const step = TIMEFRAME[cfg.kind] === "1d" ? DAY_MS : HOUR_MS;
    const hold = HOLD_HOURS[cfg.kind];
    const index = new Map<string, Map<number, number>>();
    for (const [s, m] of cfg.markets) index.set(s, new Map(m.candles.map((c, i) => [c.time, i])));
    const candleAt = (s: string, t: number): Candle | null => {
        const i = index.get(s)?.get(t);
        return i === undefined ? null : cfg.markets.get(s)!.candles[i]!;
    };

    const open: Open[] = [];
    const trades: BacktestTrade[] = [];
    const stops: Array<{ symbol: string; closedAt: number }> = [];
    const opensByDay = new Map<number, number>();
    const skipped: BacktestResult["skipped"] = {};
    let realized = 0;
    let pausedUntil = 0;
    let dailyLossPauses = 0;
    let dayStart = utcDayStart(cfg.start);
    let dayStartEquity = cfg.budgetUsd;
    const lastMark = new Map<string, number>();
    const curve: number[] = [cfg.budgetUsd];
    const points: Array<[number, number]> = [[cfg.start, cfg.budgetUsd]];
    const cap = dailyLossCapUsd(cfg.budgetUsd, cfg.risk);

    const entriesByLeverage: Record<string, number> = {};
    const close = (p: Open, price: number, at: number, reason: BacktestExit) => {
        // Liquidated: the whole collateral (and the entry fee) is gone; funding is inside the lost margin.
        const liquidated = reason === "liquidated";
        const exitFee = liquidated ? 0 : feeUsd(p.quantity * price, p.takerBps, cfg.builderFeeBps);
        const funding = liquidated ? 0 : p.funding;
        const pnl = liquidated ? -p.collateralUsd - p.fees : pricePnl(p.side, p.quantity, p.entry, price) - p.fees - exitFee + funding;
        realized += pnl;
        trades.push({
            symbol: p.symbol,
            side: p.side,
            openedAt: p.openedAt,
            closedAt: at,
            entry: p.entry,
            exit: price,
            sizeUsd: p.sizeUsd,
            leverage: p.leverage,
            reason,
            feesUsd: p.fees + exitFee,
            fundingUsd: funding,
            pnlUsd: pnl,
        });
        // The 2h cooldown after a stop: on daily steps the hit time is unknown, so it is
        // taken as mid-day (live, a stop usually fires hours before the next 00:00 check).
        if (reason === "stop") stops.push({ symbol: p.symbol, closedAt: step === DAY_MS ? at - step / 2 : at });
        open.splice(open.indexOf(p), 1);
    };
    const equity = () =>
        cfg.budgetUsd +
        realized +
        open.reduce((s, p) => s + pricePnl(p.side, p.quantity, p.entry, lastMark.get(p.symbol) ?? p.entry) - p.fees + p.funding, 0);

    for (let t = cfg.start; t < cfg.end; t += step) {
        const closeAt = t + step;

        // 1. Exits on candle t.
        for (const p of [...open]) {
            const c = candleAt(p.symbol, t);
            if (!c || t < p.openedAt) continue;
            const m = cfg.markets.get(p.symbol)!;
            const rate = fundingOver(m, t, step);
            // Daily steps sum the hour's rates, so one "hour" of the summed rate.
            if (rate !== null) p.funding += fundingUsd(p.side, p.sizeUsd, rate, 1);
            const markClose = c.markClose ?? c.close;
            lastMark.set(p.symbol, markClose);
            const low = c.markLow ?? c.low;
            const high = c.markHigh ?? c.high;
            // Liquidation fires first only when it sits nearer than the stop (the safety rule prevents that).
            const liqNearer = Math.abs(p.entry - p.liq) < Math.abs(p.entry - p.stop);
            if (liqNearer && (p.side === "long" ? low <= p.liq : high >= p.liq)) {
                close(p, p.liq, closeAt, "liquidated");
                continue;
            }
            const hit = bracketHit(p.side, p.stop, p.tp, low, high);
            if (hit) {
                close(p, hit === "stop" || p.tp === null ? p.stop : p.tp, closeAt, hit);
                continue;
            }
            if (closeAt >= p.holdUntil) {
                close(p, markClose, closeAt, "time");
                continue;
            }
            if (cfg.kind === "carry" && carryShouldExit(p.side, m.funding.get(closeAt) ?? rate)) {
                close(p, markClose, closeAt, "time");
                continue;
            }
            if (step === DAY_MS) {
                const i = index.get(p.symbol)!.get(t)!;
                const window = m.candles.slice(Math.max(0, i - LOOKBACK + 1), i + 1);
                if (!signalHolds(cfg.kind, window, p.side)) close(p, markClose, closeAt, "signal");
            }
        }

        // 2. Mark to market; the daily loss cap for the day so far; then a new UTC day.
        for (const s of cfg.markets.keys()) {
            const c = candleAt(s, t);
            if (c) lastMark.set(s, c.markClose ?? c.close);
        }
        const eq = equity();
        curve.push(eq);
        points.push([closeAt, eq]);
        if (pausedUntil === 0 && dayStartEquity - eq >= cap) {
            pausedUntil = dayStart + DAY_MS;
            dailyLossPauses += 1;
        }
        if (closeAt % DAY_MS === 0) {
            dayStart = closeAt;
            dayStartEquity = eq;
        }
        if (pausedUntil !== 0 && closeAt >= pausedUntil) pausedUntil = 0;

        // 3. Entries at the close of candle t.
        for (const symbol of cfg.universeAt(t)) {
            const m = cfg.markets.get(symbol);
            const i = index.get(symbol)?.get(t);
            if (!m || i === undefined) continue;
            const window = m.candles.slice(Math.max(0, i - LOOKBACK + 1), i + 1);
            const funding = cfg.kind === "carry" ? (m.funding.get(closeAt) ?? fundingOver(m, t, step)) : undefined;
            const d = evaluate(cfg.kind, window, { symbol, fundingPctPerHour: funding });
            if (!d) continue;
            if (pausedUntil !== 0) {
                skipped.daily_loss_pause = (skipped.daily_loss_pause ?? 0) + 1;
                continue;
            }
            const size = tradeSize(cfg.budgetUsd, cfg.risk, m.maxLeverage);
            const committed = open.reduce((s, p) => s + p.collateralUsd, 0);
            const blocked = entryBlockedBy({
                symbol,
                now: closeAt,
                open: open.map((p) => ({ symbol: p.symbol, collateralUsd: p.collateralUsd })),
                opensToday: opensByDay.get(utcDayStart(closeAt)) ?? 0,
                stops,
                freeUsd: cfg.budgetUsd + realized - committed,
                collateralUsd: size.collateralUsd,
            });
            if (blocked) {
                if (blocked !== "same_market") skipped[blocked] = (skipped[blocked] ?? 0) + 1;
                continue;
            }
            const c = m.candles[i]!;
            const fill = c.markClose ?? c.close;
            // Safety rule at the fill: same collateral, leverage cut to fit the stop, or skip.
            const safe = sizeForStop(cfg.budgetUsd, cfg.risk, m.maxLeverage, d.stopDistance / fill);
            if (!safe) {
                skipped.stop_too_wide = (skipped.stop_too_wide ?? 0) + 1;
                continue;
            }
            entriesByLeverage[`${safe.leverage}x`] = (entriesByLeverage[`${safe.leverage}x`] ?? 0) + 1;
            const { stopPrice, takeProfitPrice } = anchorBracket(d.side, fill, d.stopDistance, d.takeProfitDistance);
            const liqDistance = liquidationDistance(safe.leverage, m.maintenanceMargin ?? null);
            open.push({
                symbol,
                side: d.side,
                openedAt: closeAt,
                holdUntil: hold === null ? Infinity : closeAt + hold * HOUR_MS,
                entry: fill,
                quantity: safe.sizeUsd / fill,
                sizeUsd: safe.sizeUsd,
                collateralUsd: safe.collateralUsd,
                leverage: safe.leverage,
                stop: stopPrice,
                tp: takeProfitPrice,
                liq: d.side === "long" ? fill * (1 - liqDistance) : fill * (1 + liqDistance),
                fees: feeUsd(safe.sizeUsd, m.takerBps, cfg.builderFeeBps),
                funding: 0,
                takerBps: m.takerBps,
            });
            opensByDay.set(utcDayStart(closeAt), (opensByDay.get(utcDayStart(closeAt)) ?? 0) + 1);
        }
    }

    for (const p of [...open]) close(p, lastMark.get(p.symbol) ?? p.entry, cfg.end, "run_ended");
    curve.push(cfg.budgetUsd + realized);
    points.push([cfg.end, cfg.budgetUsd + realized]);

    const wins = trades.filter((x) => x.pnlUsd > 0).length;
    const exits: BacktestResult["exits"] = {};
    const byMarket: BacktestResult["byMarket"] = {};
    for (const x of trades) {
        exits[x.reason] = (exits[x.reason] ?? 0) + 1;
        const b = (byMarket[x.symbol] ??= { trades: 0, pnlUsd: 0 });
        b.trades += 1;
        b.pnlUsd = cents(b.pnlUsd + x.pnlUsd);
    }
    return {
        kind: cfg.kind,
        days: Math.round((cfg.end - cfg.start) / DAY_MS),
        netReturnPct: cents((realized / cfg.budgetUsd) * 100),
        trades: trades.length,
        winRatePct: trades.length > 0 ? cents((wins / trades.length) * 100) : 0,
        maxDrawdownPct: cents(maxDrawdownPct(curve)),
        pnlUsd: cents(realized),
        feesUsd: cents(trades.reduce((s, x) => s + x.feesUsd, 0)),
        fundingUsd: cents(trades.reduce((s, x) => s + x.fundingUsd, 0)),
        exits,
        skipped,
        entriesByLeverage,
        dailyLossPauses,
        byMarket,
        tradeLog: trades,
        curve: points,
    };
}

/** One slice of a run: trades that closed in it, and the drawdown inside it. */
export interface PeriodStats {
    period: string;
    start: string;
    end: string;
    netReturnPct: number;
    trades: number;
    winRatePct: number;
    maxDrawdownPct: number;
}

/** Calendar quarters (UTC) covering [start, end), clipped to it. */
export function quarters(start: number, end: number): Array<{ label: string; start: number; end: number }> {
    const out: Array<{ label: string; start: number; end: number }> = [];
    const d = new Date(start);
    let y = d.getUTCFullYear();
    let q = Math.floor(d.getUTCMonth() / 3);
    for (;;) {
        const qs = Date.UTC(y, q * 3, 1);
        const qe = Date.UTC(y, q * 3 + 3, 1);
        if (qs >= end) break;
        out.push({ label: `${y}-Q${q + 1}`, start: Math.max(qs, start), end: Math.min(qe, end) });
        q += 1;
        if (q === 4) {
            q = 0;
            y += 1;
        }
    }
    return out;
}

/** Walk-forward view: per calendar quarter, net return on the budget, trades, win rate and drawdown. */
export function quarterlyStats(r: BacktestResult, budgetUsd: number): PeriodStats[] {
    const start = r.curve[0]![0];
    const end = r.curve.at(-1)![0];
    return quarters(start, end).map((q) => {
        const closed = r.tradeLog.filter((t) => t.closedAt > q.start && t.closedAt <= q.end);
        const pnl = closed.reduce((s, t) => s + t.pnlUsd, 0);
        const wins = closed.filter((t) => t.pnlUsd > 0).length;
        const before = r.curve.filter(([t]) => t <= q.start).at(-1)?.[1] ?? budgetUsd;
        const inside = r.curve.filter(([t]) => t > q.start && t <= q.end).map(([, e]) => e);
        return {
            period: q.label,
            start: new Date(q.start).toISOString(),
            end: new Date(q.end).toISOString(),
            netReturnPct: cents((pnl / budgetUsd) * 100),
            trades: closed.length,
            winRatePct: closed.length > 0 ? cents((wins / closed.length) * 100) : 0,
            maxDrawdownPct: cents(maxDrawdownPct([before, ...inside])),
        };
    });
}

/** Holding the coin (1×, no fees) from `start` to `end`: price at a time is the close of the candle ending then. */
export function buyAndHold(candles: Candle[], start: number, end: number, stepMs = HOUR_MS): { returnPct: number; maxDrawdownPct: number } {
    const closes = candles.filter((c) => c.time + stepMs > start && c.time + stepMs <= end).map((c) => c.close);
    const first = candles.filter((c) => c.time + stepMs <= start).at(-1)?.close ?? closes[0];
    if (first === undefined || closes.length === 0) return { returnPct: 0, maxDrawdownPct: 0 };
    return {
        returnPct: cents((closes.at(-1)! / first - 1) * 100),
        maxDrawdownPct: cents(maxDrawdownPct([first, ...closes])),
    };
}

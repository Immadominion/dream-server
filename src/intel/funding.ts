/**
 * Funding, crowding, volatility and stop maths for the market endpoint.
 *
 * Units (verified 10 Dec 2026, see the PR notes):
 *  - Phoenix pays funding every hour (`fundingIntervalSeconds: 3600`) and its
 *    `funding` / `fundingRatePercentage` values are percent per hour: a BTC
 *    long of 0.0222 at ~$47,500 paid $0.01332 at 0.001264%.
 *  - CoinGecko's derivatives `funding_rate` for Phoenix, Hyperliquid and
 *    Pacifica equals each venue's own hourly rate in percent, rounded to
 *    3 decimals. GMX funding accrues continuously and its CoinGecko unit could
 *    not be confirmed, so GMX funding is reported as null.
 *
 * Sign: a positive rate means longs pay shorts.
 */

import { round } from "./scoring.js";
import type { Side } from "./types.js";

/** Interest-rate component most perps charge: 0.01% per 8 h = 0.00125%/h. */
export const BASE_FUNDING_PCT_PER_HOUR = 0.00125;
/** A side is "crowded" when it pays at least twice the base rate. */
export const CROWDED_PCT_PER_HOUR = 2 * BASE_FUNDING_PCT_PER_HOUR;

/** USD you pay per day (negative = you receive) holding `notionalUsd`. */
export function fundingCostPerDayUsd(notionalUsd: number, ratePctPerHour: number, side: Side): number {
    const sign = side === "long" ? 1 : -1;
    return notionalUsd * (ratePctPerHour / 100) * 24 * sign;
}

/** Does `side` pay funding at this rate? */
export const sidePays = (side: Side, ratePctPerHour: number) =>
    side === "long" ? ratePctPerHour > 0 : ratePctPerHour < 0;

const fmtRate = (r: number) => `${round(Math.abs(r), 4).toFixed(4)}%`;
const sideWord = (side: Side) => (side === "long" ? "Longs" : "Shorts");
const otherWord = (side: Side) => (side === "long" ? "shorts" : "longs");

export interface Crowding {
    crowded: boolean;
    reason: string;
}

/**
 * Crowded = your side pays at least twice the base rate on Phoenix. Other
 * venues add context ("2 of 3 other venues lean the same way") but do not
 * decide it, because their rates arrive rounded to 3 decimals.
 */
export function assessCrowding(side: Side, phoenixRate: number | null, otherRates: number[]): Crowding {
    if (phoenixRate === null || !Number.isFinite(phoenixRate)) {
        return { crowded: false, reason: "Funding is unavailable right now, so crowding can't be judged." };
    }
    const pays = sidePays(side, phoenixRate);
    const crowded = pays && Math.abs(phoenixRate) >= CROWDED_PCT_PER_HOUR;
    const leaning = otherRates.filter((r) => sidePays(side, r) && Math.abs(r) > BASE_FUNDING_PCT_PER_HOUR).length;
    const who = side === "long" ? "longs" : "shorts";
    const n = otherRates.length;
    const venues =
        n === 0
            ? ""
            : leaning === 0
              ? ` No other venue charges ${who} extra right now.`
              : n === 1
                ? ` The other venue charges ${who} extra too.`
                : leaning === n
                  ? ` ${n === 2 ? "Both" : `All ${n}`} other venues charge ${who} extra too.`
                  : ` ${leaning} of ${n} other venues charge ${who} extra too.`;

    let reason: string;
    if (phoenixRate === 0) {
        reason = `Funding is flat, so neither side pays.${venues}`;
    } else if (!pays) {
        reason = `${sideWord(side === "long" ? "short" : "long")} pay ${side === "long" ? "longs" : "shorts"} ${fmtRate(phoenixRate)} an hour, so ${side === "long" ? "longs" : "shorts"} are paid to hold.${venues}`;
    } else if (crowded) {
        reason = `${sideWord(side)} pay ${otherWord(side)} ${fmtRate(phoenixRate)} an hour, at or above the ${fmtRate(CROWDED_PCT_PER_HOUR)} crowding line.${venues}`;
    } else {
        reason = `${sideWord(side)} pay ${fmtRate(phoenixRate)} an hour, below the ${fmtRate(CROWDED_PCT_PER_HOUR)} crowding line.${venues}`;
    }
    return { crowded, reason: reason.trim() };
}

/**
 * Daily volatility in percent: standard deviation of hourly log returns,
 * scaled by √24. Needs at least a day of hourly prices.
 */
export function dailyVolatilityPct(hourlyPrices: number[]): number | null {
    const p = hourlyPrices.filter((x) => Number.isFinite(x) && x > 0);
    if (p.length < 25) return null;
    const rets: number[] = [];
    for (let i = 1; i < p.length; i += 1) rets.push(Math.log(p[i]! / p[i - 1]!));
    const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
    const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (rets.length - 1);
    return Math.sqrt(variance) * Math.sqrt(24) * 100;
}

/** Keep one price per hour (CoinGecko's 7-day chart is hourly plus a live point). */
export function hourlySeries(points: Array<[number, number]>): number[] {
    const byHour = new Map<number, number>();
    for (const [t, price] of points) byHour.set(Math.floor(t / 3_600_000), price);
    return [...byHour.entries()].sort((a, b) => a[0] - b[0]).map(([, price]) => price);
}

/**
 * Price move (percent) at which the position is liquidated, roughly:
 * 1/leverage minus the maintenance margin. Phoenix's maintenance factor is a
 * percent of the initial margin at the market's max leverage.
 */
export function liquidationDistancePct(leverage: number, maxLeverage: number, maintenancePctOfInitial = 50): number {
    const maintenance = (maintenancePctOfInitial / 100) / Math.max(1, maxLeverage);
    return Math.max(0, (1 / leverage - maintenance) * 100);
}

/**
 * Suggested stop: two days of typical movement (2 × daily volatility), at
 * least 1%, and never past 80% of the way to liquidation at your leverage.
 */
export function suggestedStopPct(
    volatilityDailyPct: number | null,
    leverage: number,
    maxLeverage: number,
    maintenancePctOfInitial = 50
): number | null {
    if (volatilityDailyPct === null || !Number.isFinite(volatilityDailyPct)) return null;
    const cap = 0.8 * liquidationDistancePct(leverage, maxLeverage, maintenancePctOfInitial);
    const stop = Math.min(Math.max(2 * volatilityDailyPct, 1), cap);
    return round(stop, 1);
}

export function pctChange(from: number, to: number): number | null {
    if (!(from > 0) || !Number.isFinite(to)) return null;
    return ((to - from) / from) * 100;
}

/**
 * Person / bot / unknown, with the reasons stated in plain words.
 *
 * Any one bot signal makes a trader a bot. A person needs enough history,
 * a human pace, and at least two person signals. Everything else is unknown,
 * and the reason says what was missing.
 */

import type { ChainActivity } from "./chain-scan.js";
import type { FillSummary, StateSummary } from "./scoring.js";
import type { TraderKind } from "./types.js";

export const THRESHOLDS = {
    /** Share of sampled order transactions signed by one wallet. */
    chainShare: 0.25,
    chainShareMinSample: 100,
    chainShareMinTxs: 20,
    /** Share of a wallet's txs that are cancel-all / multi-order re-quotes. */
    requoteShare: 0.8,
    requoteMinTxs: 10,
    botFillsPerDay: 200,
    personMaxFillsPerDay: 50,
    botMedianHoldMinutes: 2,
    botMedianHoldMinRoundTrips: 10,
    personMedianHoldMinutes: 15,
    botOpenPositions: 25,
    botMakerShare: 0.9,
    botMakerMinFills: 50,
    botMakerMinFillsPerDay: 20,
    botSpotTrades30d: 3000,
    personMinFills: 3,
    bothSidesMinMarkets: 2,
} as const;

export interface ClassifyInput {
    chain?: { activity: ChainActivity; sampledOrderTxs: number } | null;
    state?: StateSummary | null;
    fills?: FillSummary | null;
    spot?: { trades30d: number; truncated: boolean } | null;
}

export interface Classification {
    kind: TraderKind;
    reasons: string[];
}

const fmtInt = (n: number) => Math.round(n).toLocaleString("en-US");
const fmtPct = (share: number) => `${Math.round(share * 100)}%`;

/**
 * " (824 fills in 17 days)": shows where a per-day rate comes from, so it
 * agrees with the 30-day trade count shown next to it.
 */
function fillPace(fills: FillSummary, tradesLabel: string): string {
    const d = fills.spanDays;
    if (d === undefined || d <= 0) return "";
    if (d >= 1) {
        const days = Math.round(d);
        return ` (${tradesLabel} fills in ${fmtInt(days)} day${days === 1 ? "" : "s"})`;
    }
    const hours = Math.max(1, Math.round(d * 24));
    return ` (${tradesLabel} fills in ${hours} hour${hours === 1 ? "" : "s"})`;
}

function fmtDuration(minutes: number): string {
    if (minutes < 1) return `${Math.max(1, Math.round(minutes * 60))} seconds`;
    if (minutes < 90) return `${Math.round(minutes)} minutes`;
    if (minutes < 48 * 60) return `${(minutes / 60).toFixed(1)} hours`;
    return `${(minutes / 1440).toFixed(1)} days`;
}

function list(items: string[], max = 3): string {
    const shown = items.slice(0, max).join(", ");
    return items.length > max ? `${shown} and ${items.length - max} more` : shown;
}

export function classifyTrader(input: ClassifyInput): Classification {
    const bot: string[] = [];
    const person: string[] = [];
    const T = THRESHOLDS;

    const chain = input.chain;
    if (chain) {
        const a = chain.activity;
        const share = chain.sampledOrderTxs > 0 ? a.orderTxs / chain.sampledOrderTxs : 0;
        if (
            chain.sampledOrderTxs >= T.chainShareMinSample &&
            a.orderTxs >= T.chainShareMinTxs &&
            share >= T.chainShare
        ) {
            bot.push(
                `Signed ${fmtPct(share)} of the ${fmtInt(chain.sampledOrderTxs)} perps order transactions sampled from the chain`
            );
        }
        const requotes = Math.max(a.multiLimitTxs, a.cancelAllTxs);
        if (a.multiLimitTxs >= T.requoteMinTxs && a.orderTxs > 0 && requotes / a.orderTxs >= T.requoteShare) {
            bot.push(
                `Re-quotes the book with cancel-all and multi-order transactions (${fmtInt(a.multiLimitTxs)} seen)`
            );
        }
        if (a.crankTxs > 0 && a.orderTxs === 0) {
            bot.push("Only signs exchange maintenance (crank) transactions");
        }
    }

    const state = input.state;
    if (state?.found) {
        if (state.splineMarkets > 0) {
            bot.push(`Runs market-making curves on ${fmtInt(state.splineMarkets)} markets`);
        }
        if (state.quotesBothSidesIn.length >= T.bothSidesMinMarkets) {
            bot.push(`Has resting bids and asks at once in ${list(state.quotesBothSidesIn)}`);
        }
        if (state.openPositionCount >= T.botOpenPositions) {
            bot.push(
                `Holds ${fmtInt(state.openPositionCount)} open positions across ${fmtInt(state.subaccountsWithPositions)} account${state.subaccountsWithPositions === 1 ? "" : "s"}`
            );
        }
    }

    const fills = input.fills;
    if (fills && fills.trades30d > 0) {
        const tradesLabel = `${fmtInt(fills.trades30d)}${fills.truncated ? "+" : ""}`;
        const pace = fillPace(fills, tradesLabel);
        if (fills.fillsPerDay >= T.botFillsPerDay) {
            bot.push(`Averages ${fmtInt(fills.fillsPerDay)} fills a day${pace}`);
        }
        if (
            fills.medianHoldMinutes !== null &&
            fills.roundTrips >= T.botMedianHoldMinRoundTrips &&
            fills.medianHoldMinutes < T.botMedianHoldMinutes
        ) {
            bot.push(
                `Median holding time is ${fmtDuration(fills.medianHoldMinutes)} over ${fmtInt(fills.roundTrips)} round trips`
            );
        }
        if (
            fills.makerShare !== null &&
            fills.makerShare >= T.botMakerShare &&
            fills.trades30d >= T.botMakerMinFills &&
            fills.fillsPerDay >= T.botMakerMinFillsPerDay
        ) {
            bot.push(`Provides liquidity (maker) on ${fmtPct(fills.makerShare)} of ${tradesLabel} fills`);
        }

        if (fills.fillsPerDay <= T.personMaxFillsPerDay) {
            person.push(
                fills.fillsPerDay < 1
                    ? `Trades occasionally (${tradesLabel} fills in 30 days)`
                    : `Trades about ${fmtInt(fills.fillsPerDay)} times a day${pace}`
            );
        }
        if (fills.medianHoldMinutes !== null && fills.medianHoldMinutes >= T.personMedianHoldMinutes && fills.roundTrips >= 1) {
            person.push(`Holds positions for a median of ${fmtDuration(fills.medianHoldMinutes)}`);
        }
        if (fills.makerShare !== null && fills.makerShare < 0.5) {
            person.push("Mostly trades with market orders");
        }
    }
    if (state?.found && state.openPositionCount > 0 && state.openPositionCount <= 10 && state.quotesBothSidesIn.length === 0) {
        person.push(`Holds ${fmtInt(state.openPositionCount)} open position${state.openPositionCount === 1 ? "" : "s"}`);
    }

    const spot = input.spot;
    if (spot && spot.trades30d >= T.botSpotTrades30d) {
        bot.push(`Made ${fmtInt(spot.trades30d)}${spot.truncated ? "+" : ""} spot swaps in 30 days`);
    }

    if (bot.length > 0) return { kind: "bot", reasons: bot };

    const n = fills?.trades30d ?? 0;
    if (n >= T.personMinFills && (fills?.fillsPerDay ?? 0) <= T.personMaxFillsPerDay && person.length >= 2) {
        return { kind: "person", reasons: person };
    }

    if (!state?.found && n === 0) {
        return { kind: "unknown", reasons: ["No perps account, so there is no trading pattern to read"] };
    }
    if (n < T.personMinFills) {
        return {
            kind: "unknown",
            reasons: [`Only ${fmtInt(n)} perps fill${n === 1 ? "" : "s"} in 30 days: not enough to tell`],
        };
    }
    if ((fills?.fillsPerDay ?? 0) > T.personMaxFillsPerDay) {
        return {
            kind: "unknown",
            reasons: [
                `Trades about ${fmtInt(fills!.fillsPerDay)} times a day${fillPace(fills!, `${fmtInt(n)}${fills!.truncated ? "+" : ""}`)}: faster than most people, slower than the bots we flag`,
            ],
        };
    }
    return { kind: "unknown", reasons: person.length > 0 ? person : ["Mixed signals"] };
}

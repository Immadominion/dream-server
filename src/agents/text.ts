/**
 * Every sentence an agent says, in one place. Plain, short, first person,
 * real numbers, no emoji and no hype. Push bodies use the same text.
 */

import { fmtLeverage, fmtPct, fmtPrice, fmtUsd, riskWord } from "./format.js";
import type { LimitHit } from "./risk.js";
import type { AgentMode, CloseReason, PausedReason, RunFor, Side } from "./types.js";

const RUN_TEXT: Record<RunFor, string> = {
    "1d": "for 1 day",
    "3d": "for 3 days",
    "7d": "for 1 week",
    open: "until you stop me",
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "a $4.20 gain" / "a $3.10 loss" / "no gain or loss". */
export function pnlPhrase(pnlUsd: number): string {
    if (Math.abs(pnlUsd) < 0.005) return "no gain or loss";
    return `a ${fmtUsd(pnlUsd)} ${pnlUsd > 0 ? "gain" : "loss"}`;
}

/** "up $4.20" / "down $3.10" / "flat". */
export function upDown(pnlUsd: number): string {
    if (Math.abs(pnlUsd) < 0.005) return "flat";
    return `${pnlUsd > 0 ? "up" : "down"} ${fmtUsd(pnlUsd)}`;
}

export function startedText(p: { mode: AgentMode; budgetUsd: number; risk: number; runFor: RunFor; markets: string; confirmTrades: boolean }): string {
    const money = p.mode === "practice" ? `${fmtUsd(p.budgetUsd)} of practice money` : `a ${fmtUsd(p.budgetUsd)} budget, trading live`;
    const ask = p.confirmTrades ? " I'll ask you before each trade." : "";
    return `I'm on with ${money} at ${riskWord(p.risk)} risk, ${RUN_TEXT[p.runFor]}. I check ${p.markets}.${ask}`;
}

export interface TradeText {
    symbol: string;
    side: Side;
    collateralUsd: number;
    leverage: number;
    stopPrice: number;
    /** Null: no target (Rider). */
    takeProfitPrice: number | null;
}

export function openedText(reason: string, t: TradeText): string {
    const target = t.takeProfitPrice === null ? "" : `, target ${fmtPrice(t.takeProfitPrice)}`;
    return `${reason} I went ${t.side} ${fmtUsd(t.collateralUsd)} at ${fmtLeverage(t.leverage)}. Stop ${fmtPrice(t.stopPrice)}${target}.`;
}

export function proposalText(reason: string, t: TradeText): string {
    const target = t.takeProfitPrice === null ? "" : ` and a target at ${fmtPrice(t.takeProfitPrice)}`;
    return `${reason} I'd go ${t.side} ${fmtUsd(t.collateralUsd)} at ${fmtLeverage(t.leverage)} with a stop at ${fmtPrice(t.stopPrice)}${target}. Approve within 10 minutes?`;
}

export function proposalExpiredText(symbol: string, side: Side): string {
    return `You didn't answer within 10 minutes, so I let the ${symbol} ${side} go.`;
}

export interface ClosedTextInput {
    symbol: string;
    side: Side;
    exitPrice: number;
    pnlUsd: number;
    reason: CloseReason;
    holdHours?: number;
    /** Carry's funding exit: the rate that triggered it. */
    fundingPctPerHour?: number | null;
    /** Rider's exit: the daily signal is no longer this side. */
    trendChanged?: boolean;
}

export function closedText(t: ClosedTextInput): string {
    const tail = `for ${pnlPhrase(t.pnlUsd)} after fees.`;
    const at = fmtPrice(t.exitPrice);
    switch (t.reason) {
        case "take_profit":
            return `${t.symbol} hit my target at ${at}. I closed the ${t.side} ${tail}`;
        case "stop":
            return `${t.symbol} hit my stop at ${at}. I closed the ${t.side} ${tail}`;
        case "time":
            if (t.trendChanged) {
                return `${t.symbol}'s trend changed, so I closed the ${t.side} at ${at} ${tail}`;
            }
            if (t.fundingPctPerHour !== undefined && t.fundingPctPerHour !== null) {
                const received = t.side === "short" ? t.fundingPctPerHour : -t.fundingPctPerHour;
                if (received < 0) {
                    return `Funding on ${t.symbol} flipped: ${t.side}s now pay ${fmtPct(-received, 4)} an hour, so I closed the ${t.side} at ${at} ${tail}`;
                }
                return `Funding on ${t.symbol} cooled to ${fmtPct(received, 4)} an hour, so I closed the ${t.side} at ${at} ${tail}`;
            }
            return `My ${t.holdHours ? `${t.holdHours}-hour ` : ""}time limit on ${t.symbol} ran out, so I closed the ${t.side} at ${at} ${tail}`;
        case "user":
            return `You stopped me, so I closed the ${t.symbol} ${t.side} at ${at} ${tail}`;
        case "run_ended":
            return `My run is over, so I closed the ${t.symbol} ${t.side} at ${at} ${tail}`;
        case "daily_loss":
            return `I closed the ${t.symbol} ${t.side} at ${at} ${tail}`;
    }
}

export type SkipReason = Exclude<LimitHit, "same_market"> | "stop_too_wide" | "owner_holds";

export function skippedText(symbol: string, side: Side, limit: SkipReason): string {
    const setup = `${symbol} set up a ${side}, but`;
    switch (limit) {
        case "stop_too_wide":
            return `${setup} its stop would sit more than 60% away, too far to trade safely. I let it go.`;
        case "max_open":
            return `${setup} I already hold 3 positions, my limit. I let it go.`;
        case "daily_opens":
            return `${setup} I've opened 6 trades today, my daily limit. I let it go.`;
        case "cooldown":
            return `${setup} I was stopped out there less than 2 hours ago, so I'm waiting.`;
        case "budget":
            return `${setup} there isn't enough budget left for another trade. I let it go.`;
        case "owner_holds":
            return `${setup} you already hold ${symbol} on Phoenix (your own trade, a copy or another agent), so I left it alone.`;
    }
}

export function pausedText(reason: PausedReason, p: { lossUsd?: number; capUsd?: number; detail?: string } = {}): string {
    switch (reason) {
        case "user":
            return "You paused me. I won't open new trades. Open positions keep their stops.";
        case "daily_loss":
            return `I'm ${fmtUsd(p.lossUsd ?? 0)} down today, at my ${fmtUsd(p.capUsd ?? 0)} daily loss limit. I'll stop opening trades until 00:00 UTC.`;
        case "no_credits":
            return "I'm out of credits, so I've paused. Each live trade costs 1 credit.";
        case "error":
            return p.detail ?? "Something went wrong, so I've paused to be safe. Resume me to try again.";
    }
}

export function resumedText(reason: "user" | "new_day"): string {
    return reason === "new_day" ? "It's a new UTC day, so I'm trading again." : "I'm back on and watching for setups.";
}

export function stoppedText(p: { closed: number; leftOpen: number; pnlUsd: number }): string {
    const parts = ["You stopped me."];
    if (p.closed > 0) parts.push(`I closed ${plural(p.closed, "position")}.`);
    if (p.leftOpen > 0) parts.push(`${plural(p.leftOpen, "position")} stay${p.leftOpen === 1 ? "s" : ""} open with ${p.leftOpen === 1 ? "its stop" : "their stops"}.`);
    parts.push(`I finished ${upDown(p.pnlUsd)} after fees.`);
    return parts.join(" ");
}

export function endedText(p: { runFor: RunFor; trades: number; pnlUsd: number }): string {
    const run = p.runFor === "1d" ? "1-day" : p.runFor === "3d" ? "3-day" : p.runFor === "7d" ? "1-week" : "";
    return `My ${run ? `${run} ` : ""}run is over. I made ${plural(p.trades, "trade")} and finished ${upDown(p.pnlUsd)} after fees.`;
}

export function openErrorText(symbol: string, side: Side, live: boolean): string {
    return live
        ? `I couldn't place the ${symbol} ${side} order, so I've paused to be safe. Resume me to try again.`
        : `I couldn't price ${symbol} just now, so I skipped this ${side}.`;
}

/** The live order reached Phoenix and failed there. */
export function openFailedText(symbol: string, side: Side): string {
    return `The ${symbol} ${side} order failed on Phoenix, so nothing was traded and your credit is back. I've paused to be safe. Resume me to try again.`;
}

/** The live order never showed up on Phoenix and can no longer land. */
export function openLostText(symbol: string, side: Side): string {
    return `The ${symbol} ${side} order never went through on Phoenix, so nothing was traded and your credit is back. I've paused to be safe. Resume me to try again.`;
}

/** Opening line for a live order confirmed on a later tick. */
export const LATE_OPEN_REASON = "Phoenix confirmed my order.";

export function accountUnreadableText(symbol: string, side: Side): string {
    return `I couldn't read your Phoenix account just now, so I skipped this ${symbol} ${side}.`;
}

export function closeErrorText(symbol: string): string {
    return `I couldn't close ${symbol} just now. Its stop is still in place, and I'll try again.`;
}

export function liveDisabledText(): string {
    return "Live trading is switched off on Dream's server right now, so I've paused. Nothing was traded.";
}

export function dailySummaryText(p: { closed: number; wins: number; pnlUsd: number; open: number }): string {
    const holding = p.open > 0 ? ` I hold ${plural(p.open, "open position")}.` : "";
    if (p.closed === 0) return `Yesterday I closed no trades.${holding}`;
    const losses = p.closed - p.wins;
    return `Yesterday I closed ${plural(p.closed, "trade")}: ${plural(p.wins, "win")} and ${plural(losses, "loss", "losses")}, ${upDown(p.pnlUsd)} after fees.${holding}`;
}

/**
 * Dream Agents — shared types. The API shapes (Agent, AgentEvent, RosterAgent)
 * follow the contract in dream-longtail/docs/AGENTS.md exactly.
 */

export const RULE_KINDS = ["trend", "reversion", "scout", "carry"] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
/** Kinds a user can hire (Revision 1: Snap, "reversion", is retired; its code stays). */
export const HIREABLE_KINDS = ["trend", "scout", "carry"] as const;
export type AgentKind = RuleKind | "copy";

export type Side = "long" | "short";
export type AgentMode = "live" | "practice";
export type AgentStatus = "running" | "paused" | "stopped" | "ended";
export type PausedReason = "user" | "daily_loss" | "no_credits" | "error";
export type RunFor = "1d" | "3d" | "7d" | "open";
export type CloseReason = "take_profit" | "stop" | "time" | "user" | "run_ended" | "daily_loss";
export type ProposalStatus = "pending" | "approved" | "declined" | "expired";

export const EVENT_TYPES = [
    "started",
    "opened",
    "closed",
    "skipped",
    "proposal",
    "proposal_expired",
    "paused",
    "resumed",
    "stopped",
    "ended",
    "error",
    "daily_summary",
] as const;
export type AgentEventType = (typeof EVENT_TYPES)[number];

/** One closed 1h candle. Trade OHLCV drives the indicators; mark OHLC drives fills. */
export interface Candle {
    /** Candle start, ms UTC. */
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    markHigh?: number;
    markLow?: number;
    markClose?: number;
}

export interface EventData {
    symbol?: string;
    side?: Side;
    sizeUsd?: number;
    leverage?: number;
    entryPrice?: number;
    exitPrice?: number;
    stopPrice?: number;
    takeProfitPrice?: number;
    pnlUsd?: number;
    txSignature?: string;
    reason?: CloseReason;
    proposalStatus?: ProposalStatus;
    expiresAt?: string;
}

export interface AgentEventJson {
    id: string;
    agentId: string;
    createdAt: string;
    type: AgentEventType;
    text: string;
    data: EventData;
}

export interface AgentPositionJson {
    symbol: string;
    side: Side;
    sizeUsd: number;
    collateralUsd: number;
    leverage: number;
    entryPrice: number;
    stopPrice: number;
    /** Null when the agent sets no target (Rider holds while its trend lasts). */
    takeProfitPrice: number | null;
    markPrice: number;
    pnlUsd: number;
    openedAt: string;
}

export interface AgentStatsJson {
    pnlUsd: number;
    pnlTodayUsd: number;
    trades: number;
    wins: number;
    openPositions: number;
}

export interface AgentJson {
    id: string;
    kind: AgentKind;
    name: string;
    mode: AgentMode;
    status: AgentStatus;
    pausedReason: PausedReason | null;
    risk: number;
    budgetUsd: number;
    runFor: RunFor;
    endsAt: string | null;
    confirmTrades: boolean;
    createdAt: string;
    stats: AgentStatsJson;
    positions: AgentPositionJson[];
    lastEvent: AgentEventJson | null;
}

export interface AgentRecord {
    source: "practice" | "backtest";
    days: number;
    netReturnPct: number;
    trades: number;
    winRatePct: number;
    maxDrawdownPct: number;
    /**
     * Cumulative net return in %, 60 evenly spaced points in time across the
     * record's span: starts at 0, ends at netReturnPct. Absent when unknown.
     */
    curve?: number[];
}

export interface RosterAgentJson {
    kind: AgentKind;
    name: string;
    /** Exactly 3 short labels for the hire sheet (≤ 18 characters, sentence case, no full stops). */
    traits: string[];
    tagline: string;
    description: string;
    markets: string;
    holdTime: string;
    howItDecides: string[];
    record: AgentRecord | null;
    /** Revision 1: live hiring is allowed only once the record is positive after fees. */
    liveAllowed: boolean;
    liveBlockedReason: string | null;
    /**
     * Addition to the contract: one plain line saying where `record` comes
     * from (or why there is none), e.g. "Backtest on BTC, ETH and SOL, Feb
     * 2018 to Dec 2026, …" or "… Practice record builds from today."
     */
    recordNote: string | null;
}

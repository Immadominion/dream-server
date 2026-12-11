/**
 * AgentEngine — everything an agent does, for the runner and the routes.
 *
 *  - tick(): per agent, in order: expire proposals, manage exits (bracket,
 *    time stop, Carry's funding exit, Rider's daily signal change), end the
 *    run, roll the UTC day (daily summary, lift a daily-loss pause), check
 *    the daily loss cap, then read each newly closed candle in the agent's
 *    universe and act on it: 1h candles, except Rider, which acts once per
 *    closed 00:00 UTC daily candle although the runner ticks every minute.
 *  - The user actions behind /v1/agents (create, patch, pause, resume, stop,
 *    approve, decline) with the contract's error codes.
 *
 * Practice positions fill and exit at Phoenix mark prices, net of the
 * market's taker fee plus the configured builder fee, with funding accrued
 * from the live rate. Live positions go through a LiveBroker (Phoenix isolated
 * market order with an on-chain stop and take profit, signed by Privy); the
 * engine has no broker unless AGENT_LIVE_ENABLED is true, so nothing live can
 * be sent otherwise.
 */

import { randomUUID } from "node:crypto";
import { logger } from "../logger.js";
import type { PhoenixMarketInfo } from "../intel/phoenix-api.js";
import { cents } from "./format.js";
import { activeMarket, lastClosedDayStart, lastClosedStart, type AgentMarketData } from "./market-data.js";
import {
    anchorBracket,
    bracketHit,
    dailyLossCapUsd,
    DAY_MS,
    endsAtFor,
    entryBlockedBy,
    feeUsd,
    fundingUsd,
    HOUR_MS,
    LIMITS,
    nextUtcMidnight,
    pricePnl,
    riskParams,
    safeLeverage,
    sizeForStop,
    tradeSize,
    utcDay,
    utcDayStart,
    type LimitHit,
} from "./risk.js";
import { agentName, checksPhrase } from "./roster.js";
import type { AgentEventRow, AgentPositionRow, AgentRow, AgentStore } from "./store.js";
import { carryShouldExit, evaluate, HOLD_HOURS, signalHolds, TIMEFRAME, type Decision } from "./strategies.js";
import * as T from "./text.js";
import type {
    AgentEventJson,
    AgentEventType,
    AgentJson,
    AgentMode,
    AgentPositionJson,
    AgentStatsJson,
    CloseReason,
    EventData,
    PausedReason,
    RuleKind,
    RunFor,
    Side,
} from "./types.js";
import { HIREABLE_KINDS } from "./types.js";

const log = logger.child({ module: "agent-engine" });

export const HOUSE_OWNER = "house";
export const HOUSE_BUDGET_USD = 1000;
export const HOUSE_RISK = 3;
const DEFAULT_TAKER_BPS = 3.5;
/** A live position missing on chain this long after opening was closed by its bracket. */
const LIVE_SETTLE_MS = 2 * 60_000;
/** The same skipped setup is reported at most once in this window. */
const SKIP_DEDUPE_MS = 6 * HOUR_MS;

// ── Errors (contract codes) ──────────────────────────────────────────────

export type AgentErrorCode =
    | "budget_too_small"
    | "too_many_agents"
    | "needs_delegation"
    | "no_credits"
    | "live_unavailable"
    | "invalid_request"
    | "not_found"
    | "invalid_state"
    | "daily_loss"
    | "proposal_closed"
    | "limit_reached"
    | "order_failed"
    | "agents_unavailable"
    | "practice_only";

export class AgentError extends Error {
    constructor(
        readonly code: AgentErrorCode,
        readonly status: 400 | 402 | 404 | 409 | 502 | 503,
        message: string
    ) {
        super(message);
        this.name = "AgentError";
    }
}

// ── Live broker ──────────────────────────────────────────────────────────

export interface ChainPosition {
    symbol: string;
    side: Side;
    size: number;
    entryPrice: number;
}

export interface BrokerResult {
    ok: boolean;
    txSignature?: string;
    error?: string;
}

export interface LiveBroker {
    open(p: {
        owner: string;
        privyWalletId: string;
        symbol: string;
        side: Side;
        quantity: number;
        collateralUsd: number;
        stopPrice: number;
        /** Null: stop only (Rider). */
        takeProfitPrice: number | null;
    }): Promise<BrokerResult>;
    close(p: { owner: string; privyWalletId: string; symbol: string; side: Side; quantity: number }): Promise<BrokerResult>;
    /** The owner's open Phoenix positions, or null when they can't be read. */
    positions(owner: string): Promise<ChainPosition[] | null>;
}

// ── Engine ───────────────────────────────────────────────────────────────

export interface EngineDeps {
    store: AgentStore;
    market: AgentMarketData;
    /** Present only when AGENT_LIVE_ENABLED is true. */
    live: LiveBroker | null;
    /** Push for opened / closed / proposal / paused (daily loss, credits) / ended. */
    notify: (agent: AgentRow, event: AgentEventJson) => Promise<void>;
    builderFeeBps: number;
    /** False while AGENT_ENGINE_ENABLED is off: new agents are refused. */
    engineEnabled: boolean;
    /** Practice-first gate (RosterService.liveGate). Without it, live is not gated by record. */
    liveGate?: (kind: string) => Promise<{ allowed: boolean; reason: string | null }>;
    now?: () => number;
}

export interface CreateInput {
    kind: string;
    mode: AgentMode;
    budgetUsd: number;
    risk: number;
    runFor: RunFor;
    confirmTrades: boolean;
}

export interface PatchInput {
    budgetUsd?: number;
    risk?: number;
    confirmTrades?: boolean;
    runFor?: RunFor;
}

interface Plan {
    symbol: string;
    side: Side;
    reason: string | null;
    collateralUsd: number;
    leverage: number;
    sizeUsd: number;
    stopDistance: number;
    takeProfitDistance: number | null;
    /** Price the decision was made on (fallback fill when no mark). */
    price: number;
}

/** Kinds that can be hired (Snap, "reversion", is retired: its code stays for old agents). */
const isHireable = (k: string): k is RuleKind => (HIREABLE_KINDS as readonly string[]).includes(k);
const isActive = (a: AgentRow) => a.status === "running" || a.status === "paused";
const PUSH_TYPES = new Set<AgentEventType>(["opened", "closed", "proposal", "paused", "ended"]);

export function takerBps(info: PhoenixMarketInfo | null): number {
    const f = info?.takerFee;
    return typeof f === "number" && f > 0 ? f * 10_000 : DEFAULT_TAKER_BPS;
}

export function maxLeverage(info: PhoenixMarketInfo | null): number {
    return info?.leverageTiers?.[0]?.maxLeverage ?? Infinity;
}

/** Net P&L of a position: realized when closed, else at `mark` (entry fee and funding included). */
export function netPnl(p: AgentPositionRow, mark: number | null = p.lastMark): number {
    if (p.status === "closed") return p.pnlUsd ?? 0;
    const m = mark ?? p.entryPrice;
    return pricePnl(p.side as Side, p.quantity, p.entryPrice, m) - p.feesUsd + p.fundingUsd;
}

/** P&L made since 00:00 UTC on the day containing `now`. */
export function pnlToday(p: AgentPositionRow, now: number): number {
    const dayStart = utcDayStart(now);
    if (p.status === "closed" && (!p.closedAt || p.closedAt.getTime() < dayStart)) return 0;
    const current = netPnl(p);
    if (p.openedAt.getTime() >= dayStart) return current;
    const carried = p.dayStartAt && p.dayStartAt.getTime() >= dayStart ? (p.dayStartPnlUsd ?? 0) : 0;
    return current - carried;
}

export function computeStats(positions: AgentPositionRow[], now: number): AgentStatsJson {
    const closed = positions.filter((p) => p.status === "closed");
    const open = positions.filter((p) => p.status === "open");
    return {
        pnlUsd: cents(positions.reduce((s, p) => s + netPnl(p), 0)),
        pnlTodayUsd: cents(positions.reduce((s, p) => s + pnlToday(p, now), 0)),
        trades: closed.length,
        wins: closed.filter((p) => (p.pnlUsd ?? 0) > 0).length,
        openPositions: open.length,
    };
}

export function eventJson(e: AgentEventRow): AgentEventJson {
    return {
        id: e.id,
        agentId: e.agentId,
        createdAt: e.createdAt.toISOString(),
        type: e.type as AgentEventType,
        text: e.text,
        data: (e.data ?? {}) as EventData,
    };
}

function positionJson(p: AgentPositionRow): AgentPositionJson {
    const mark = p.lastMark ?? p.entryPrice;
    return {
        symbol: p.symbol,
        side: p.side as Side,
        sizeUsd: cents(p.sizeUsd),
        collateralUsd: cents(p.collateralUsd),
        leverage: p.leverage,
        entryPrice: p.entryPrice,
        stopPrice: p.stopPrice,
        takeProfitPrice: p.takeProfitPrice,
        markPrice: mark,
        pnlUsd: cents(netPnl(p, mark)),
        openedAt: p.openedAt.toISOString(),
    };
}

export class AgentEngine {
    private readonly store: AgentStore;
    private readonly market: AgentMarketData;
    private readonly now: () => number;
    private lastEventMs = 0;
    private readonly locks = new Map<string, Promise<unknown>>();

    constructor(private readonly deps: EngineDeps) {
        this.store = deps.store;
        this.market = deps.market;
        this.now = deps.now ?? Date.now;
    }

    // ── Serialisation ────────────────────────────────────────────────────

    async toJson(agent: AgentRow, positions?: AgentPositionRow[], lastEvent?: AgentEventRow | null): Promise<AgentJson> {
        const pos = positions ?? (await this.store.positions([agent.id]));
        const last = lastEvent === undefined ? (await this.store.latestEvents([agent.id])).get(agent.id) ?? null : lastEvent;
        return {
            id: agent.id,
            kind: agent.kind as RuleKind,
            name: agent.name,
            mode: agent.mode as AgentMode,
            status: agent.status as AgentJson["status"],
            pausedReason: (agent.pausedReason as PausedReason | null) ?? null,
            risk: agent.risk,
            budgetUsd: agent.budgetUsd,
            runFor: agent.runFor as RunFor,
            endsAt: agent.endsAt ? agent.endsAt.toISOString() : null,
            confirmTrades: agent.confirmTrades,
            createdAt: agent.createdAt.toISOString(),
            stats: computeStats(pos, this.now()),
            positions: pos.filter((p) => p.status === "open").map(positionJson),
            lastEvent: last ? eventJson(last) : null,
        };
    }

    /** The caller's agents, newest first; stopped and ended ones for 7 days. */
    async list(owner: string): Promise<AgentJson[]> {
        const cutoff = this.now() - LIMITS.keepFinishedMs;
        const rows = (await this.store.ownerAgents(owner)).filter(
            (a) => !a.isHouse && (isActive(a) || (a.finishedAt ?? a.updatedAt).getTime() >= cutoff)
        );
        const ids = rows.map((a) => a.id);
        const [positions, latest] = await Promise.all([this.store.positions(ids), this.store.latestEvents(ids)]);
        return Promise.all(
            rows.map((a) => this.toJson(a, positions.filter((p) => p.agentId === a.id), latest.get(a.id) ?? null))
        );
    }

    async owned(owner: string, id: string): Promise<AgentRow> {
        const agent = await this.store.getAgent(id);
        if (!agent || agent.ownerWallet !== owner || agent.isHouse) {
            throw new AgentError("not_found", 404, "No agent with that id.");
        }
        return agent;
    }

    async events(owner: string, id: string, before: Date | undefined, limit: number): Promise<AgentEventJson[]> {
        const agent = await this.owned(owner, id);
        return (await this.store.events(agent.id, { before, limit })).map(eventJson);
    }

    // ── User actions ─────────────────────────────────────────────────────

    async create(owner: string, input: CreateInput): Promise<AgentJson> {
        if (!this.deps.engineEnabled) {
            throw new AgentError("agents_unavailable", 503, "Agents are not running on this server yet.");
        }
        if (!isHireable(input.kind)) {
            throw new AgentError("invalid_request", 400, "Pick Rider (trend), Scout (scout) or Carry (carry). Shadow is set up from Copy.");
        }
        if (!(input.budgetUsd >= LIMITS.minBudgetUsd)) {
            throw new AgentError("budget_too_small", 400, `The budget must be at least $${LIMITS.minBudgetUsd}.`);
        }
        const active = (await this.store.ownerAgents(owner)).filter(isActive).length;
        if (active >= LIMITS.maxActiveAgents) {
            throw new AgentError("too_many_agents", 409, `You can run up to ${LIMITS.maxActiveAgents} agents at once. Stop one first.`);
        }
        if (input.mode === "live") {
            await this.assertRecordAllowsLive(input.kind);
            await this.assertLiveAllowed(owner);
        }

        const now = this.now();
        const agent = await this.store.insertAgent({
            id: randomUUID(),
            ownerWallet: owner,
            kind: input.kind,
            name: agentName(input.kind),
            mode: input.mode,
            status: "running",
            pausedReason: null,
            risk: input.risk,
            budgetUsd: input.budgetUsd,
            runFor: input.runFor,
            endsAt: endsAtFor(input.runFor, now),
            confirmTrades: input.confirmTrades,
            isHouse: false,
            evalState: {},
            pausedUntil: null,
            lastSummaryDay: utcDay(now),
            finishedAt: null,
            createdAt: new Date(now),
            updatedAt: new Date(now),
        });
        const started = await this.post(agent, "started", T.startedText({ ...input, markets: checksPhrase(input.kind) }), {});
        return this.toJson(agent, [], started);
    }

    /** Practice first: live only once the agent's record is positive after fees. */
    private async assertRecordAllowsLive(kind: string): Promise<void> {
        if (!this.deps.liveGate) return;
        const gate = await this.deps.liveGate(kind);
        if (!gate.allowed) {
            throw new AgentError("practice_only", 409, gate.reason ?? "Practice only until its record is positive after fees.");
        }
    }

    private async assertLiveAllowed(owner: string): Promise<void> {
        if (!this.deps.live) {
            throw new AgentError("live_unavailable", 503, "Live agents aren't switched on yet. Start this one in practice.");
        }
        const follower = await this.store.follower(owner);
        if (!follower || follower.signerStatus !== "active" || !follower.privyWalletId) {
            throw new AgentError("needs_delegation", 409, "Turn on trading from Dream first so the agent can place orders for you.");
        }
        if (follower.points <= 0) {
            throw new AgentError("no_credits", 402, "You're out of credits. Each live trade costs 1 credit.");
        }
    }

    patch(owner: string, id: string, input: PatchInput): Promise<AgentJson> {
        return this.withLock(id, async () => {
            const agent = await this.owned(owner, id);
            if (!isActive(agent)) throw new AgentError("invalid_state", 409, `This agent has ${agent.status === "ended" ? "ended" : "stopped"}.`);
            const patch: Partial<AgentRow> = {};
            if (input.budgetUsd !== undefined) {
                if (!(input.budgetUsd >= LIMITS.minBudgetUsd)) {
                    throw new AgentError("budget_too_small", 400, `The budget must be at least $${LIMITS.minBudgetUsd}.`);
                }
                patch.budgetUsd = input.budgetUsd;
            }
            if (input.risk !== undefined) patch.risk = input.risk;
            if (input.confirmTrades !== undefined) patch.confirmTrades = input.confirmTrades;
            if (input.runFor !== undefined) {
                patch.runFor = input.runFor;
                // A new run length counts from now.
                patch.endsAt = endsAtFor(input.runFor, this.now());
            }
            const next = Object.keys(patch).length > 0 ? await this.store.updateAgent(agent.id, patch) : agent;
            return this.toJson(next);
        });
    }

    pause(owner: string, id: string): Promise<AgentJson> {
        return this.withLock(id, async () => {
            const agent = await this.owned(owner, id);
            if (!isActive(agent)) throw new AgentError("invalid_state", 409, "This agent is no longer running.");
            if (agent.status === "paused" && agent.pausedReason === "user") return this.toJson(agent);
            const next = await this.store.updateAgent(agent.id, { status: "paused", pausedReason: "user", pausedUntil: null });
            await this.post(next, "paused", T.pausedText("user"), { reason: "user" });
            return this.toJson(next);
        });
    }

    resume(owner: string, id: string): Promise<AgentJson> {
        return this.withLock(id, async () => {
            const agent = await this.owned(owner, id);
            if (!isActive(agent)) throw new AgentError("invalid_state", 409, "This agent is no longer running.");
            if (agent.status === "running") return this.toJson(agent);
            if (agent.mode === "live") await this.assertLiveAllowed(owner);
            const positions = await this.store.positions([agent.id]);
            const loss = -positions.reduce((s, p) => s + pnlToday(p, this.now()), 0);
            const cap = dailyLossCapUsd(agent.budgetUsd, agent.risk);
            if (loss >= cap) {
                throw new AgentError("daily_loss", 409, "Today's loss limit is reached, so I stay paused until 00:00 UTC.");
            }
            const next = await this.store.updateAgent(agent.id, { status: "running", pausedReason: null, pausedUntil: null });
            await this.post(next, "resumed", T.resumedText("user"), {});
            return this.toJson(next);
        });
    }

    stop(owner: string, id: string, closePositions: boolean): Promise<AgentJson> {
        return this.withLock(id, async () => {
            const agent = await this.owned(owner, id);
            if (!isActive(agent)) throw new AgentError("invalid_state", 409, "This agent is no longer running.");
            const positions = await this.store.positions([agent.id]);
            let closed = 0;
            if (closePositions) {
                const markets = await this.marketsSafe();
                for (const p of positions.filter((x) => x.status === "open")) {
                    const mark = (await this.markSafe(p.symbol)) ?? p.lastMark ?? p.entryPrice;
                    if (await this.closePosition(agent, p, mark, "user", activeMarket(markets, p.symbol), { quiet: true })) closed += 1;
                }
            }
            const after = await this.store.positions([agent.id]);
            const leftOpen = after.filter((p) => p.status === "open").length;
            const pnl = after.reduce((s, p) => s + netPnl(p), 0);
            const next = await this.store.updateAgent(agent.id, {
                status: "stopped",
                pausedReason: null,
                pausedUntil: null,
                finishedAt: new Date(this.now()),
            });
            await this.post(next, "stopped", T.stoppedText({ closed, leftOpen, pnlUsd: pnl }), { pnlUsd: cents(pnl), reason: "user" });
            return this.toJson(next, after);
        });
    }

    approve(owner: string, id: string, eventId: string): Promise<AgentEventJson> {
        return this.withLock(id, async () => {
            const agent = await this.owned(owner, id);
            const ev = await this.pendingProposal(agent, eventId);
            if (agent.status !== "running") {
                throw new AgentError("invalid_state", 409, "I'm paused, so I can't take this trade. Resume me first.");
            }
            const d = ev.data as EventData;
            const markets = await this.marketsSafe();
            const info = activeMarket(markets, d.symbol!);
            const leverage = d.leverage ?? 1;
            const plan: Plan = {
                symbol: d.symbol!,
                side: d.side!,
                reason: null,
                leverage,
                sizeUsd: d.sizeUsd!,
                collateralUsd: d.sizeUsd! / leverage,
                stopDistance: Math.abs(d.entryPrice! - d.stopPrice!),
                takeProfitDistance: d.takeProfitPrice === undefined ? null : Math.abs(d.takeProfitPrice - d.entryPrice!),
                price: d.entryPrice!,
            };
            const positions = await this.store.positions([agent.id]);
            const blocked = this.blockedBy(agent, positions, plan);
            if (blocked) {
                throw new AgentError(
                    "limit_reached",
                    409,
                    blocked === "same_market" ? `I already hold ${plan.symbol}.` : T.skippedText(plan.symbol, plan.side, blocked)
                );
            }
            const opened = await this.openPosition(agent, info, plan);
            if (opened === "stop_too_wide") throw new AgentError("limit_reached", 409, T.skippedText(plan.symbol, plan.side, "stop_too_wide"));
            if (opened === "failed") throw new AgentError("order_failed", 502, "The order didn't go through. Nothing was traded.");
            const updated = await this.store.updateEvent(ev.id, { data: { ...d, proposalStatus: "approved" } });
            return eventJson(updated);
        });
    }

    decline(owner: string, id: string, eventId: string): Promise<AgentEventJson> {
        return this.withLock(id, async () => {
            const agent = await this.owned(owner, id);
            const ev = await this.pendingProposal(agent, eventId);
            const updated = await this.store.updateEvent(ev.id, { data: { ...(ev.data as EventData), proposalStatus: "declined" } });
            return eventJson(updated);
        });
    }

    private async pendingProposal(agent: AgentRow, eventId: string): Promise<AgentEventRow> {
        const ev = await this.store.getEvent(eventId);
        if (!ev || ev.agentId !== agent.id || ev.type !== "proposal") {
            throw new AgentError("not_found", 404, "No proposal with that id.");
        }
        const d = ev.data as EventData;
        if (d.proposalStatus !== "pending") {
            throw new AgentError("proposal_closed", 409, `This proposal was already ${d.proposalStatus}.`);
        }
        if (d.expiresAt && Date.parse(d.expiresAt) <= this.now()) {
            await this.expireProposal(agent, ev);
            throw new AgentError("proposal_closed", 409, "This proposal expired after 10 minutes.");
        }
        return ev;
    }

    // ── House agents ─────────────────────────────────────────────────────

    /** One always-on $1,000, risk 3 practice agent per hireable kind; retired kinds (Snap) are stopped. */
    async ensureHouseAgents(): Promise<void> {
        const house = await this.store.houseAgents();
        for (const old of house.filter((a) => !isHireable(a.kind) && isActive(a))) {
            await this.withLock(old.id, () => this.retireHouseAgent(old));
        }
        const have = new Set(house.filter((a) => isHireable(a.kind)).map((a) => a.kind));
        const now = this.now();
        for (const kind of HIREABLE_KINDS) {
            if (have.has(kind)) continue;
            const agent = await this.store.insertAgent({
                id: randomUUID(),
                ownerWallet: HOUSE_OWNER,
                kind,
                name: agentName(kind),
                mode: "practice",
                status: "running",
                pausedReason: null,
                risk: HOUSE_RISK,
                budgetUsd: HOUSE_BUDGET_USD,
                runFor: "open",
                endsAt: null,
                confirmTrades: false,
                isHouse: true,
                evalState: {},
                pausedUntil: null,
                lastSummaryDay: utcDay(now),
                finishedAt: null,
                createdAt: new Date(now),
                updatedAt: new Date(now),
            });
            await this.post(
                agent,
                "started",
                T.startedText({ mode: "practice", budgetUsd: HOUSE_BUDGET_USD, risk: HOUSE_RISK, runFor: "open", markets: checksPhrase(kind), confirmTrades: false }),
                {}
            );
            log.info({ kind, id: agent.id }, "house agent created");
        }
    }

    private async retireHouseAgent(agent: AgentRow): Promise<void> {
        const markets = await this.marketsSafe();
        for (const p of (await this.store.positions([agent.id])).filter((x) => x.status === "open")) {
            const mark = (await this.markSafe(p.symbol)) ?? p.lastMark ?? p.entryPrice;
            await this.closePosition(agent, p, mark, "user", activeMarket(markets, p.symbol), { quiet: true });
        }
        const next = await this.store.updateAgent(agent.id, { status: "stopped", pausedReason: null, pausedUntil: null, finishedAt: new Date(this.now()) });
        await this.post(next, "stopped", "I've been retired from the roster, so I've stopped.", { reason: "user" });
        log.info({ kind: agent.kind, id: agent.id }, "house agent retired");
    }

    // ── The tick ─────────────────────────────────────────────────────────

    /** One pass over every running or paused agent. Errors stay per agent. */
    async tick(): Promise<{ agents: number; errors: number }> {
        const agents = await this.store.activeAgents();
        let errors = 0;
        for (const agent of agents) {
            try {
                await this.withLock(agent.id, () => this.tickAgent(agent.id));
            } catch (err) {
                errors += 1;
                log.error({ agentId: agent.id, kind: agent.kind, err: err instanceof Error ? err.stack : String(err) }, "agent tick failed");
            }
        }
        return { agents: agents.length, errors };
    }

    async tickAgent(id: string): Promise<void> {
        let agent = await this.store.getAgent(id);
        if (!agent || !isActive(agent)) return;
        const now = this.now();
        const markets = await this.marketsSafe();

        await this.expireProposals(agent);

        // A live agent with live trading switched off pauses once, trading nothing.
        if (agent.mode === "live" && !this.deps.live && agent.status === "running") {
            agent = await this.store.updateAgent(agent.id, { status: "paused", pausedReason: "error" });
            await this.post(agent, "paused", T.liveDisabledText(), {});
            return;
        }

        await this.manageExits(agent, markets);

        if (agent.endsAt && agent.endsAt.getTime() <= now) {
            await this.endRun(agent, markets);
            return;
        }

        agent = await this.rollDay(agent);
        agent = await this.checkDailyLoss(agent);
        if (agent.status === "running") await this.evaluateEntries(agent, markets);
    }

    private async expireProposals(agent: AgentRow): Promise<void> {
        const rows = await this.store.events(agent.id, {
            type: "proposal",
            since: new Date(this.now() - 2 * HOUR_MS),
            limit: 50,
        });
        for (const ev of rows) {
            const d = ev.data as EventData;
            if (d.proposalStatus === "pending" && d.expiresAt && Date.parse(d.expiresAt) <= this.now()) {
                await this.expireProposal(agent, ev);
            }
        }
    }

    private async expireProposal(agent: AgentRow, ev: AgentEventRow): Promise<void> {
        const d = ev.data as EventData;
        await this.store.updateEvent(ev.id, { data: { ...d, proposalStatus: "expired" } });
        await this.post(agent, "proposal_expired", T.proposalExpiredText(d.symbol ?? "", d.side ?? "long"), {
            symbol: d.symbol,
            side: d.side,
        });
    }

    /** Update marks, accrue funding, and close on bracket, time stop or Carry's funding exit. */
    private async manageExits(agent: AgentRow, markets: PhoenixMarketInfo[]): Promise<void> {
        const now = this.now();
        let open = (await this.store.positions([agent.id])).filter((p) => p.status === "open");
        if (open.length === 0) return;

        if (agent.mode === "live") open = await this.syncLive(agent, open, markets);

        for (const p of open) {
            const mark = await this.markSafe(p.symbol);
            if (mark === null) continue;
            const side = p.side as Side;
            const info = activeMarket(markets, p.symbol);
            const funding = await this.fundingSafe(p.symbol);

            // Extremes since opening: every mark we saw, plus candles that started after the fill.
            let low = Math.min(p.lowSeen ?? p.entryPrice, mark);
            let high = Math.max(p.highSeen ?? p.entryPrice, mark);
            const candles = await this.candlesSafe(p.symbol, now);
            for (const c of candles) {
                if (c.time < p.openedAt.getTime()) continue;
                low = Math.min(low, c.markLow ?? c.low);
                high = Math.max(high, c.markHigh ?? c.high);
            }

            const patch: Partial<AgentPositionRow> = { lastMark: mark, lastMarkAt: new Date(now), lowSeen: low, highSeen: high };
            if (agent.mode === "practice" && funding !== null) {
                const since = (p.lastFundingAt ?? p.openedAt).getTime();
                const hours = Math.max(0, now - since) / HOUR_MS;
                patch.fundingUsd = p.fundingUsd + fundingUsd(side, p.sizeUsd, funding, hours);
                patch.lastFundingAt = new Date(now);
            }
            let pos = await this.store.updatePosition(p.id, patch);

            // Carry the day's opening P&L forward once per UTC day.
            const dayStart = utcDayStart(now);
            if (pos.openedAt.getTime() < dayStart && (!pos.dayStartAt || pos.dayStartAt.getTime() < dayStart)) {
                pos = await this.store.updatePosition(pos.id, { dayStartPnlUsd: netPnl(pos, mark), dayStartAt: new Date(dayStart) });
            }

            if (agent.mode === "practice") {
                const hit = bracketHit(side, pos.stopPrice, pos.takeProfitPrice, low, high);
                if (hit) {
                    await this.closePosition(agent, pos, hit === "stop" || pos.takeProfitPrice === null ? pos.stopPrice : pos.takeProfitPrice, hit, info);
                    continue;
                }
            }
            if (pos.holdUntil && pos.holdUntil.getTime() <= now) {
                await this.closePosition(agent, pos, mark, "time", info, { holdHours: HOLD_HOURS[agent.kind as RuleKind] ?? undefined });
                continue;
            }
            if (agent.kind === "carry" && carryShouldExit(side, funding)) {
                await this.closePosition(agent, pos, mark, "time", info, { fundingPctPerHour: funding });
                continue;
            }
            // Rider: at the daily check, close when the signal is no longer this side.
            // Runs while paused too (pausing stops new trades, not exits).
            if (TIMEFRAME[agent.kind as RuleKind] === "1d") {
                const daily = await this.dailySafe(pos.symbol, now);
                const lastT = daily.at(-1)?.time ?? 0;
                // A check is a daily candle that closed after the position opened.
                const check = lastT >= lastClosedDayStart(now) && lastT + DAY_MS > pos.openedAt.getTime();
                if (check && !signalHolds(agent.kind as RuleKind, daily, side)) {
                    await this.closePosition(agent, pos, mark, "time", info, { trendChanged: true });
                }
            }
        }
    }

    /** Live: positions gone from chain were closed by their on-chain bracket. */
    private async syncLive(agent: AgentRow, open: AgentPositionRow[], markets: PhoenixMarketInfo[]): Promise<AgentPositionRow[]> {
        const broker = this.deps.live;
        if (!broker) return open;
        const chain = await broker.positions(agent.ownerWallet).catch(() => null);
        if (!chain) return open;
        const still: AgentPositionRow[] = [];
        for (const p of open) {
            const onChain = chain.filter((c) => c.symbol === p.symbol && c.side === p.side);
            if (onChain.length > 0) {
                if (onChain.length === 1 && onChain[0]!.entryPrice > 0 && Math.abs(onChain[0]!.entryPrice - p.entryPrice) > 1e-12) {
                    still.push(await this.store.updatePosition(p.id, { entryPrice: onChain[0]!.entryPrice }));
                } else {
                    still.push(p);
                }
                continue;
            }
            if (this.now() - p.openedAt.getTime() < LIVE_SETTLE_MS) {
                still.push(p);
                continue;
            }
            // Which side of the bracket fired: whichever the last mark is nearer.
            const mark = (await this.markSafe(p.symbol)) ?? p.lastMark ?? p.entryPrice;
            const tp = p.takeProfitPrice;
            const reason: CloseReason = tp === null || Math.abs(mark - p.stopPrice) <= Math.abs(mark - tp) ? "stop" : "take_profit";
            await this.closePosition(agent, p, reason === "stop" || tp === null ? p.stopPrice : tp, reason, activeMarket(markets, p.symbol), {
                alreadyClosed: true,
            });
        }
        return still;
    }

    /**
     * Close a position at `price` and post the event. Live positions are closed
     * on Phoenix first unless `alreadyClosed` (the bracket did it). Returns
     * false when a live close failed (the position stays open).
     */
    private async closePosition(
        agent: AgentRow,
        p: AgentPositionRow,
        price: number,
        reason: CloseReason,
        info: PhoenixMarketInfo | null,
        opts: { holdHours?: number; fundingPctPerHour?: number | null; trendChanged?: boolean; alreadyClosed?: boolean; quiet?: boolean } = {}
    ): Promise<boolean> {
        const now = this.now();
        let txSignature: string | undefined;
        if (agent.mode === "live" && !opts.alreadyClosed) {
            const broker = this.deps.live;
            const follower = await this.store.follower(agent.ownerWallet);
            if (!broker || !follower) return false;
            const res = await broker.close({
                owner: agent.ownerWallet,
                privyWalletId: follower.privyWalletId,
                symbol: p.symbol,
                side: p.side as Side,
                quantity: p.quantity,
            });
            if (!res.ok) {
                log.warn({ agentId: agent.id, symbol: p.symbol, error: res.error }, "live close failed");
                await this.postOnce(agent, "error", `I couldn't close ${p.symbol} just now. Its stop is still in place, and I'll try again.`, { symbol: p.symbol }, HOUR_MS);
                return false;
            }
            txSignature = res.txSignature;
        }
        const side = p.side as Side;
        const exitFee = feeUsd(p.quantity * price, takerBps(info), this.deps.builderFeeBps);
        const pnl = pricePnl(side, p.quantity, p.entryPrice, price) - p.feesUsd - exitFee + p.fundingUsd;
        await this.store.updatePosition(p.id, {
            status: "closed",
            exitPrice: price,
            closedAt: new Date(now),
            closeReason: reason,
            feesUsd: p.feesUsd + exitFee,
            pnlUsd: pnl,
            lastMark: price,
            lastMarkAt: new Date(now),
            closeTx: txSignature ?? null,
        });
        const text = T.closedText({
            symbol: p.symbol,
            side,
            exitPrice: price,
            pnlUsd: pnl,
            reason,
            holdHours: opts.holdHours,
            fundingPctPerHour: opts.fundingPctPerHour,
            trendChanged: opts.trendChanged,
        });
        const data: EventData = {
            symbol: p.symbol,
            side,
            sizeUsd: cents(p.sizeUsd),
            leverage: p.leverage,
            entryPrice: p.entryPrice,
            exitPrice: price,
            stopPrice: p.stopPrice,
            ...(p.takeProfitPrice !== null ? { takeProfitPrice: p.takeProfitPrice } : {}),
            pnlUsd: cents(pnl),
            reason,
            ...(txSignature ? { txSignature } : {}),
        };
        // Closes the user asked for (stop) are posted but not pushed.
        await this.post(agent, "closed", text, data, { push: !opts.quiet });
        return true;
    }

    private async endRun(agent: AgentRow, markets: PhoenixMarketInfo[]): Promise<void> {
        for (const p of (await this.store.positions([agent.id])).filter((x) => x.status === "open")) {
            const mark = (await this.markSafe(p.symbol)) ?? p.lastMark ?? p.entryPrice;
            await this.closePosition(agent, p, mark, "run_ended", activeMarket(markets, p.symbol));
        }
        const after = await this.store.positions([agent.id]);
        if (after.some((p) => p.status === "open")) return; // a live close failed; try again next tick
        const pnl = after.reduce((s, p) => s + netPnl(p), 0);
        const next = await this.store.updateAgent(agent.id, {
            status: "ended",
            pausedReason: null,
            pausedUntil: null,
            finishedAt: new Date(this.now()),
        });
        await this.post(
            next,
            "ended",
            T.endedText({ runFor: agent.runFor as RunFor, trades: after.filter((p) => p.status === "closed").length, pnlUsd: pnl }),
            { pnlUsd: cents(pnl), reason: "run_ended" }
        );
    }

    /** New UTC day: summarise yesterday, lift a daily-loss pause. */
    private async rollDay(agent: AgentRow): Promise<AgentRow> {
        const now = this.now();
        const today = utcDay(now);
        let next = agent;
        if (agent.lastSummaryDay !== today) {
            if (agent.lastSummaryDay) {
                const dayStart = utcDayStart(now);
                const positions = await this.store.positions([agent.id]);
                const closedY = positions.filter(
                    (p) => p.status === "closed" && p.closedAt && p.closedAt.getTime() >= dayStart - DAY_MS && p.closedAt.getTime() < dayStart
                );
                const open = positions.filter((p) => p.status === "open").length;
                if (closedY.length > 0 || open > 0) {
                    const pnl = closedY.reduce((s, p) => s + (p.pnlUsd ?? 0), 0);
                    const wins = closedY.filter((p) => (p.pnlUsd ?? 0) > 0).length;
                    await this.post(agent, "daily_summary", T.dailySummaryText({ closed: closedY.length, wins, pnlUsd: pnl, open }), {
                        pnlUsd: cents(pnl),
                    });
                }
            }
            next = await this.store.updateAgent(agent.id, { lastSummaryDay: today });
        }
        if (next.status === "paused" && next.pausedReason === "daily_loss" && next.pausedUntil && next.pausedUntil.getTime() <= now) {
            next = await this.store.updateAgent(next.id, { status: "running", pausedReason: null, pausedUntil: null });
            await this.post(next, "resumed", T.resumedText("new_day"), {});
        }
        return next;
    }

    private async checkDailyLoss(agent: AgentRow): Promise<AgentRow> {
        if (agent.status !== "running") return agent;
        const positions = await this.store.positions([agent.id]);
        const today = positions.reduce((s, p) => s + pnlToday(p, this.now()), 0);
        const cap = dailyLossCapUsd(agent.budgetUsd, agent.risk);
        if (-today < cap) return agent;
        const next = await this.store.updateAgent(agent.id, {
            status: "paused",
            pausedReason: "daily_loss",
            pausedUntil: new Date(nextUtcMidnight(this.now())),
        });
        await this.post(next, "paused", T.pausedText("daily_loss", { lossUsd: -today, capUsd: cap }), {
            reason: "daily_loss",
            pnlUsd: cents(today),
        });
        return next;
    }

    /** Read each newly closed candle in the agent's universe and act on it. */
    private async evaluateEntries(agent: AgentRow, markets: PhoenixMarketInfo[]): Promise<void> {
        const now = this.now();
        const kind = agent.kind as RuleKind;
        if (TIMEFRAME[kind] === "1d") return this.evaluateDaily(agent, markets);
        const universe = kind === "scout" ? await this.market.scoutUniverse() : await this.market.majors();
        const state = { ...((agent.evalState ?? {}) as Record<string, number>) };
        let changed = false;
        const freshAfter = lastClosedStart(now) - 2 * HOUR_MS;

        for (const symbol of universe) {
            const info = activeMarket(markets, symbol);
            if (!info) continue;
            const candles = await this.candlesSafe(symbol, now);
            const lastT = candles.at(-1)?.time;
            if (!lastT || (state[symbol] ?? 0) >= lastT) continue;
            state[symbol] = lastT;
            changed = true;
            if (lastT < freshAfter) continue; // stale data: never trade on it
            const funding = kind === "carry" ? await this.fundingSafe(symbol) : undefined;
            const decision = evaluate(kind, candles, { symbol, fundingPctPerHour: funding });
            if (!decision) continue;
            const current = await this.store.getAgent(agent.id);
            if (!current || current.status !== "running") break;
            const keepGoing = await this.act(current, info, symbol, decision);
            if (!keepGoing) break;
        }
        if (changed) await this.store.updateAgent(agent.id, { evalState: state });
    }

    /**
     * Rider: act once per closed 00:00 UTC daily candle per market. Until that
     * candle is published the market is retried (candles are refetched at most
     * once a minute); after acting, nothing more happens there that day.
     */
    private async evaluateDaily(agent: AgentRow, markets: PhoenixMarketInfo[]): Promise<void> {
        const now = this.now();
        const kind = agent.kind as RuleKind;
        const expected = lastClosedDayStart(now);
        const state = { ...((agent.evalState ?? {}) as Record<string, number>) };
        let changed = false;
        for (const symbol of await this.market.majors()) {
            const key = `d:${symbol}`;
            if ((state[key] ?? 0) >= expected) continue;
            const info = activeMarket(markets, symbol);
            if (!info) continue;
            const daily = await this.dailySafe(symbol, now);
            const lastT = daily.at(-1)?.time ?? 0;
            if (lastT < expected) continue; // not published yet: try again next tick
            state[key] = lastT;
            changed = true;
            const decision = evaluate(kind, daily, { symbol });
            if (!decision) continue;
            const current = await this.store.getAgent(agent.id);
            if (!current || current.status !== "running") break;
            const keepGoing = await this.act(current, info, symbol, decision);
            if (!keepGoing) break;
        }
        if (changed) await this.store.updateAgent(agent.id, { evalState: state });
    }

    private blockedBy(agent: AgentRow, positions: AgentPositionRow[], plan: Plan): LimitHit | null {
        const now = this.now();
        const dayStart = utcDayStart(now);
        const open = positions.filter((p) => p.status === "open");
        const realized = positions.filter((p) => p.status === "closed").reduce((s, p) => s + (p.pnlUsd ?? 0), 0);
        const committed = open.reduce((s, p) => s + p.collateralUsd, 0);
        return entryBlockedBy({
            symbol: plan.symbol,
            now,
            open: open.map((p) => ({ symbol: p.symbol, collateralUsd: p.collateralUsd })),
            opensToday: positions.filter((p) => p.openedAt.getTime() >= dayStart).length,
            stops: positions
                .filter((p) => p.closeReason === "stop" && p.closedAt)
                .map((p) => ({ symbol: p.symbol, closedAt: p.closedAt!.getTime() })),
            freeUsd: agent.budgetUsd + realized - committed,
            collateralUsd: plan.collateralUsd,
        });
    }

    /** Apply limits, then open or propose. False stops this candle's loop (out of credits). */
    private async act(agent: AgentRow, info: PhoenixMarketInfo, symbol: string, d: Decision): Promise<boolean> {
        const size = tradeSize(agent.budgetUsd, agent.risk, maxLeverage(info));
        const plan: Plan = {
            symbol,
            side: d.side,
            reason: d.reason,
            ...size,
            stopDistance: d.stopDistance,
            takeProfitDistance: d.takeProfitDistance,
            price: d.price,
        };
        const positions = await this.store.positions([agent.id]);
        const blocked = this.blockedBy(agent, positions, plan);
        if (blocked === "same_market") return true;
        if (blocked) {
            await this.postSkip(agent, symbol, d.side, blocked);
            return true;
        }
        // Safety rule: the stop must sit inside 60% of the way to liquidation; leverage shrinks to fit.
        const safe = sizeForStop(agent.budgetUsd, agent.risk, maxLeverage(info), d.stopDistance / d.price);
        if (!safe) {
            await this.postSkip(agent, symbol, d.side, "stop_too_wide");
            return true;
        }
        plan.leverage = safe.leverage;
        plan.sizeUsd = safe.sizeUsd;

        if (agent.mode === "live") {
            const follower = await this.store.follower(agent.ownerWallet);
            if (!follower || follower.points <= 0) {
                const reason: PausedReason = follower ? "no_credits" : "error";
                const next = await this.store.updateAgent(agent.id, { status: "paused", pausedReason: reason });
                await this.post(
                    next,
                    "paused",
                    follower ? T.pausedText("no_credits") : T.pausedText("error", { detail: "Trading from Dream is switched off for this wallet, so I've paused. Turn it on and resume me." }),
                    {}
                );
                return false;
            }
        }

        if (agent.confirmTrades && !agent.isHouse) {
            const pending = (await this.store.events(agent.id, { type: "proposal", since: new Date(this.now() - LIMITS.proposalTtlMs), limit: 20 })).some(
                (e) => (e.data as EventData).symbol === symbol && (e.data as EventData).proposalStatus === "pending"
            );
            if (pending) return true;
            const tradeText = { symbol, side: d.side, collateralUsd: plan.collateralUsd, leverage: plan.leverage, stopPrice: d.stopPrice, takeProfitPrice: d.takeProfitPrice };
            await this.post(agent, "proposal", T.proposalText(d.reason, tradeText), {
                symbol,
                side: d.side,
                sizeUsd: cents(plan.sizeUsd),
                leverage: plan.leverage,
                entryPrice: d.price,
                stopPrice: d.stopPrice,
                ...(d.takeProfitPrice !== null ? { takeProfitPrice: d.takeProfitPrice } : {}),
                proposalStatus: "pending",
                expiresAt: new Date(this.now() + LIMITS.proposalTtlMs).toISOString(),
            });
            return true;
        }

        await this.openPosition(agent, info, plan);
        return true;
    }

    /** One "skipped" line per market per dedupe window. */
    private async postSkip(agent: AgentRow, symbol: string, side: Side, why: T.SkipReason): Promise<void> {
        const recent = await this.store.events(agent.id, { type: "skipped", since: new Date(this.now() - SKIP_DEDUPE_MS), limit: 20 });
        if (!recent.some((e) => (e.data as EventData).symbol === symbol)) {
            await this.post(agent, "skipped", T.skippedText(symbol, side, why), { symbol, side });
        }
    }

    /**
     * Fill at the Phoenix mark (practice) or place the live order. The safety
     * rule is applied again at the fill: same collateral, leverage cut so the
     * stop sits inside 60% of the way to liquidation, or no trade.
     */
    private async openPosition(agent: AgentRow, info: PhoenixMarketInfo | null, plan: Plan): Promise<"opened" | "failed" | "stop_too_wide"> {
        const now = this.now();
        const fill = (await this.markSafe(plan.symbol)) ?? plan.price;
        if (!(fill > 0)) {
            await this.post(agent, "error", T.openErrorText(plan.symbol, plan.side, false), { symbol: plan.symbol, side: plan.side });
            return "failed";
        }
        const leverage = safeLeverage(riskParams(agent.risk, maxLeverage(info)).leverage, plan.stopDistance / fill);
        if (leverage === null) {
            await this.postSkip(agent, plan.symbol, plan.side, "stop_too_wide");
            return "stop_too_wide";
        }
        plan = { ...plan, leverage, sizeUsd: plan.collateralUsd * leverage };
        const { stopPrice, takeProfitPrice } = anchorBracket(plan.side, fill, plan.stopDistance, plan.takeProfitDistance);
        const quantity = plan.sizeUsd / fill;
        let txSignature: string | undefined;

        if (agent.mode === "live") {
            const broker = this.deps.live;
            const follower = await this.store.follower(agent.ownerWallet);
            if (!broker || !follower) return "failed";
            const res = await broker.open({
                owner: agent.ownerWallet,
                privyWalletId: follower.privyWalletId,
                symbol: plan.symbol,
                side: plan.side,
                quantity,
                collateralUsd: plan.collateralUsd,
                stopPrice,
                takeProfitPrice,
            });
            if (!res.ok) {
                log.warn({ agentId: agent.id, symbol: plan.symbol, error: res.error }, "live open failed");
                const next = await this.store.updateAgent(agent.id, { status: "paused", pausedReason: "error" });
                await this.post(next, "error", T.openErrorText(plan.symbol, plan.side, true), { symbol: plan.symbol, side: plan.side });
                return "failed";
            }
            txSignature = res.txSignature;
            await this.store.spendCredit(agent.ownerWallet);
        }

        const entryFee = feeUsd(plan.sizeUsd, takerBps(info), this.deps.builderFeeBps);
        await this.store.insertPosition({
            id: randomUUID(),
            agentId: agent.id,
            mode: agent.mode,
            symbol: plan.symbol,
            side: plan.side,
            status: "open",
            sizeUsd: plan.sizeUsd,
            quantity,
            collateralUsd: plan.collateralUsd,
            leverage: plan.leverage,
            entryPrice: fill,
            stopPrice,
            takeProfitPrice,
            holdUntil: (() => {
                const hold = HOLD_HOURS[agent.kind as RuleKind];
                return hold === null ? null : new Date(now + hold * HOUR_MS);
            })(),
            openedAt: new Date(now),
            lastMark: fill,
            lastMarkAt: new Date(now),
            lowSeen: fill,
            highSeen: fill,
            dayStartPnlUsd: null,
            dayStartAt: null,
            feesUsd: entryFee,
            fundingUsd: 0,
            lastFundingAt: new Date(now),
            exitPrice: null,
            closedAt: null,
            closeReason: null,
            pnlUsd: null,
            openTx: txSignature ?? null,
            closeTx: null,
        });
        const trade = { symbol: plan.symbol, side: plan.side, collateralUsd: plan.collateralUsd, leverage: plan.leverage, stopPrice, takeProfitPrice };
        const reason = plan.reason ?? "You approved it.";
        await this.post(agent, "opened", T.openedText(reason, trade), {
            symbol: plan.symbol,
            side: plan.side,
            sizeUsd: cents(plan.sizeUsd),
            leverage: plan.leverage,
            entryPrice: fill,
            stopPrice,
            ...(takeProfitPrice !== null ? { takeProfitPrice } : {}),
            ...(txSignature ? { txSignature } : {}),
        });
        return "opened";
    }

    // ── Helpers ──────────────────────────────────────────────────────────

    /** Insert an event (strictly increasing time) and push it when the contract says so. */
    private async post(
        agent: AgentRow,
        type: AgentEventType,
        text: string,
        data: EventData,
        opts: { push?: boolean } = {}
    ): Promise<AgentEventRow> {
        const t = Math.max(this.now(), this.lastEventMs + 1);
        this.lastEventMs = t;
        const row = await this.store.insertEvent({
            id: randomUUID(),
            agentId: agent.id,
            type,
            text,
            data: data as Record<string, unknown>,
            createdAt: new Date(t),
        });
        const pushable =
            opts.push !== false &&
            PUSH_TYPES.has(type) &&
            !agent.isHouse &&
            (type !== "paused" || agent.pausedReason === "daily_loss" || agent.pausedReason === "no_credits");
        if (pushable) {
            await this.deps.notify(agent, eventJson(row)).catch((err) => log.warn({ err: String(err) }, "agent push failed"));
        }
        return row;
    }

    /** Post unless the same type for the same symbol was posted within `windowMs`. */
    private async postOnce(agent: AgentRow, type: AgentEventType, text: string, data: EventData, windowMs: number): Promise<void> {
        const recent = await this.store.events(agent.id, { type, since: new Date(this.now() - windowMs), limit: 20 });
        if (recent.some((e) => (e.data as EventData).symbol === data.symbol)) return;
        await this.post(agent, type, text, data);
    }

    private async marketsSafe(): Promise<PhoenixMarketInfo[]> {
        try {
            return await this.market.markets();
        } catch (err) {
            log.warn({ err: String(err) }, "market list unavailable");
            return [];
        }
    }

    private async markSafe(symbol: string): Promise<number | null> {
        try {
            const m = await this.market.mark(symbol);
            return m !== null && m > 0 ? m : null;
        } catch {
            return null;
        }
    }

    private async fundingSafe(symbol: string): Promise<number | null> {
        try {
            return await this.market.funding(symbol);
        } catch {
            return null;
        }
    }

    private async dailySafe(symbol: string, now: number) {
        try {
            return await this.market.closedDailyCandles(symbol, now);
        } catch {
            return [];
        }
    }

    private async candlesSafe(symbol: string, now: number) {
        try {
            return await this.market.closedCandles(symbol, now);
        } catch {
            return [];
        }
    }

    /** Serialise work on one agent (tick vs. user action). */
    private async withLock<R>(id: string, fn: () => Promise<R>): Promise<R> {
        const prev = this.locks.get(id) ?? Promise.resolve();
        const run = prev.then(fn, fn);
        const tail = run.catch(() => undefined);
        this.locks.set(id, tail);
        try {
            return await run;
        } finally {
            if (this.locks.get(id) === tail) this.locks.delete(id);
        }
    }
}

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
 *
 * Live money path: the candle is marked read, the credit taken and an
 * "opening" row written before an order goes out; the row turns "open" only
 * once its signature is confirmed, and "failed" (credit refunded) when the
 * order provably never traded. Each live row is matched to the one Phoenix
 * account it opened, and a close is never sent again while an earlier one
 * could still land.
 */

import { randomUUID } from "node:crypto";
import { logger } from "../logger.js";
import type { PhoenixMarketInfo } from "../intel/phoenix-api.js";
import { cents, fmtUsd } from "./format.js";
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
/** A confirmed open not yet seen in Phoenix's trader state gets this long before it counts as gone. */
const UNSEEN_SETTLE_MS = 10 * 60_000;
/**
 * An order's blockhash expires about 90 seconds after it is built; a
 * transaction not on chain this long after it was sent never will be.
 */
const TX_EXPIRE_MS = 3 * 60_000;
/** The same skipped setup is reported at most once in this window. */
const SKIP_DEDUPE_MS = 6 * HOUR_MS;

// ── Errors (contract codes) ──────────────────────────────────────────────

export type AgentErrorCode =
    | "budget_too_small"
    | "budget_too_large"
    | "insufficient_funds"
    | "balance_unavailable"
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
    /** The Phoenix trader account holding it, "pdaIndex:subaccountIndex" (an isolated position sits alone in its own). */
    account: string;
}

/** A fresh (uncached) read of the owner's Phoenix account. */
export interface ChainAccount {
    /** False when Phoenix has no trader account for the wallet yet. */
    exists: boolean;
    positions: ChainPosition[];
    /** Collateral free for a new isolated position, USD. */
    freeCollateralUsd: number;
}

export interface BrokerResult {
    ok: boolean;
    txSignature?: string;
    error?: string;
    /** True when the order failed before it was signed: nothing can reach the chain. */
    notSent?: boolean;
}

export type TxStatus = "confirmed" | "failed" | "unknown";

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
        /** The agent position row this order is for (logs). */
        clientId: string;
    }): Promise<BrokerResult>;
    close(p: { owner: string; privyWalletId: string; symbol: string; side: Side; quantity: number; clientId: string }): Promise<BrokerResult>;
    /** The owner's Phoenix account read fresh, or null when it can't be read. */
    account(owner: string): Promise<ChainAccount | null>;
    /** USDC in the owner's wallet, or null when it can't be read. */
    walletUsdc(owner: string): Promise<number | null>;
    /** A signature's outcome; waits up to `waitMs` (default: the broker's own wait) for it to settle. */
    confirm(signature: string, opts?: { waitMs?: number }): Promise<TxStatus>;
}

// ── Engine ───────────────────────────────────────────────────────────────

export interface EngineDeps {
    store: AgentStore;
    market: AgentMarketData;
    /** Present only when AGENT_LIVE_ENABLED is true. */
    live: LiveBroker | null;
    /** Push for opened / closed / proposal / paused (daily loss, credits, error) / ended. */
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

type OpenOutcome = "opened" | "pending" | "failed" | "stop_too_wide" | "no_credits" | "held";
type CloseOutcome = { status: "closed"; txSignature?: string; reason: CloseReason } | { status: "pending" } | { status: "gone" };

/** Kinds that can be hired (Snap, "reversion", is retired: its code stays for old agents). */
const isHireable = (k: string): k is RuleKind => (HIREABLE_KINDS as readonly string[]).includes(k);
const isActive = (a: AgentRow) => a.status === "running" || a.status === "paused";
/** Live rows that hold or may hold a Phoenix position. */
const isLiveHeld = (p: AgentPositionRow) => p.status === "open" || p.status === "opening";

/**
 * The Phoenix position that is this row's own: in the account it was matched
 * to, or, before that, one on its market and side that no other live row of
 * the owner has claimed.
 */
function ownChainPosition(p: AgentPositionRow, account: ChainAccount, claimed: Set<string>): ChainPosition | null {
    const sameTrade = (c: ChainPosition) => c.symbol === p.symbol && c.side === p.side;
    if (p.traderAccount) return account.positions.find((c) => sameTrade(c) && c.account === p.traderAccount) ?? null;
    return account.positions.find((c) => sameTrade(c) && !claimed.has(c.account)) ?? null;
}

/** Match a row to its Phoenix position the first time it is seen; keep its entry price current. */
function chainPatch(p: AgentPositionRow, c: ChainPosition): Partial<AgentPositionRow> {
    const entry = c.entryPrice > 0 ? c.entryPrice : p.entryPrice;
    if (!p.traderAccount) {
        const quantity = c.size > 0 ? c.size : p.quantity;
        const sizeUsd = quantity * entry;
        return {
            traderAccount: c.account,
            entryPrice: entry,
            quantity,
            sizeUsd,
            // The estimated entry fee, rescaled to the size that filled.
            feesUsd: p.sizeUsd > 0 ? (p.feesUsd * sizeUsd) / p.sizeUsd : p.feesUsd,
        };
    }
    return Math.abs(entry - p.entryPrice) > 1e-12 ? { entryPrice: entry } : {};
}

function assertBudget(budgetUsd: number): void {
    if (!(budgetUsd >= LIMITS.minBudgetUsd)) {
        throw new AgentError("budget_too_small", 400, `The budget must be at least $${LIMITS.minBudgetUsd}.`);
    }
    if (budgetUsd > LIMITS.maxBudgetUsd) {
        throw new AgentError("budget_too_large", 400, `The budget can be at most ${fmtUsd(LIMITS.maxBudgetUsd)}.`);
    }
}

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
    // A live order not yet confirmed, or one that never traded, has no P&L.
    if (p.status !== "open") return 0;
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
        assertBudget(input.budgetUsd);
        const active = (await this.store.ownerAgents(owner)).filter(isActive).length;
        if (active >= LIMITS.maxActiveAgents) {
            throw new AgentError("too_many_agents", 409, `You can run up to ${LIMITS.maxActiveAgents} agents at once. Stop one first.`);
        }
        if (input.mode === "live") {
            await this.assertRecordAllowsLive(input.kind);
            await this.assertLiveAllowed(owner);
            await this.assertFundsCover(owner, input.budgetUsd, 0);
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

    /** Live: the budget not yet in positions must fit in the owner's free Phoenix collateral plus wallet USDC. */
    private async assertFundsCover(owner: string, budgetUsd: number, committedUsd: number): Promise<void> {
        const broker = this.deps.live;
        if (!broker) return;
        const account = await this.accountSafe(owner);
        if (!account) {
            throw new AgentError("balance_unavailable", 503, "I couldn't check your Phoenix balance just now. Try again in a minute.");
        }
        const wallet = await broker.walletUsdc(owner).catch(() => null);
        const available = account.freeCollateralUsd + (wallet ?? 0);
        const need = budgetUsd - committedUsd;
        if (need > available + 1e-6) {
            const where = wallet === null ? "Your Phoenix account has" : "Your Phoenix account and wallet have";
            throw new AgentError(
                "insufficient_funds",
                409,
                `${where} ${fmtUsd(available)} free, short of the ${fmtUsd(need)} this budget needs. Add funds or lower the budget.`
            );
        }
    }

    /** Collateral this agent has in live orders and positions. */
    private async committedUsd(agent: AgentRow): Promise<number> {
        return (await this.store.positions([agent.id])).filter(isLiveHeld).reduce((s, p) => s + p.collateralUsd, 0);
    }

    patch(owner: string, id: string, input: PatchInput): Promise<AgentJson> {
        return this.withLock(id, async () => {
            const agent = await this.owned(owner, id);
            if (!isActive(agent)) throw new AgentError("invalid_state", 409, `This agent has ${agent.status === "ended" ? "ended" : "stopped"}.`);
            const patch: Partial<AgentRow> = {};
            if (input.budgetUsd !== undefined) {
                assertBudget(input.budgetUsd);
                if (agent.mode === "live" && input.budgetUsd > agent.budgetUsd) {
                    await this.assertFundsCover(owner, input.budgetUsd, await this.committedUsd(agent));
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
            if (agent.mode === "live") {
                await this.assertLiveAllowed(owner);
                await this.assertFundsCover(owner, agent.budgetUsd, await this.committedUsd(agent));
            }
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
            let positions = await this.store.positions([agent.id]);
            let closed = 0;
            if (closePositions) {
                const markets = await this.marketsSafe();
                const opening = positions.filter((x) => x.status === "opening");
                if (agent.mode === "live" && opening.length > 0) {
                    // An order confirmed meanwhile becomes a position this stop closes too.
                    await this.settleOpenings(agent, opening, await this.accountSafe(agent.ownerWallet), { pause: false });
                    positions = await this.store.positions([agent.id]);
                }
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
            if (agent.mode === "live") {
                await this.assertRecordAllowsLive(agent.kind);
                await this.assertLiveAllowed(owner);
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
            if (opened === "held") throw new AgentError("limit_reached", 409, T.skippedText(plan.symbol, plan.side, "owner_holds"));
            if (opened === "no_credits") throw new AgentError("no_credits", 402, "You're out of credits. Each live trade costs 1 credit.");
            if (opened === "failed") throw new AgentError("order_failed", 502, "The order didn't go through. Nothing was traded.");
            // "pending": sent, and settled from Phoenix on the next ticks.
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

    /**
     * One pass over every running or paused agent, then over stopped or ended
     * agents whose live orders are still settling. Errors stay per agent.
     */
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
        if (this.deps.live) {
            for (const agent of await this.store.unsettledLiveAgents()) {
                try {
                    await this.withLock(agent.id, () => this.settleFinished(agent.id));
                } catch (err) {
                    errors += 1;
                    log.error({ agentId: agent.id, err: err instanceof Error ? err.stack : String(err) }, "settling a finished agent failed");
                }
            }
        }
        return { agents: agents.length, errors };
    }

    /** A stopped or ended live agent: settle unconfirmed opens and closes, open nothing new. */
    private async settleFinished(id: string): Promise<void> {
        const agent = await this.store.getAgent(id);
        if (!agent || isActive(agent) || agent.mode !== "live") return;
        const rows = await this.store.positions([agent.id]);
        const opening = rows.filter((p) => p.status === "opening");
        if (opening.length > 0) await this.settleOpenings(agent, opening, await this.accountSafe(agent.ownerWallet), { pause: false });
        const closing = rows.filter((p) => p.status === "open" && p.closeSentAt);
        if (closing.length === 0) return;
        const markets = await this.marketsSafe();
        for (const p of closing) {
            const mark = (await this.markSafe(p.symbol)) ?? p.lastMark ?? p.entryPrice;
            await this.closePosition(agent, p, mark, (p.closeReason as CloseReason | null) ?? "user", activeMarket(markets, p.symbol), { quiet: true });
        }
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
        // Settling a live order may have paused it.
        agent = (await this.store.getAgent(agent.id)) ?? agent;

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
        const rows = await this.store.positions([agent.id]);
        let open = rows.filter((p) => p.status === "open");
        if (agent.mode === "live") {
            const opening = rows.filter((p) => p.status === "opening");
            if (open.length === 0 && opening.length === 0) return;
            const account = await this.accountSafe(agent.ownerWallet);
            if (opening.length > 0) {
                await this.settleOpenings(agent, opening, account);
                open = (await this.store.positions([agent.id])).filter((p) => p.status === "open");
            }
            open = await this.syncLive(agent, open, account, markets);
        }
        if (open.length === 0) return;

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

    /**
     * Live: keep each row matched to its own Phoenix position (the account it
     * opened, never just the market). One gone from chain was closed by its
     * on-chain bracket, or by a close we sent.
     */
    private async syncLive(
        agent: AgentRow,
        open: AgentPositionRow[],
        account: ChainAccount | null,
        markets: PhoenixMarketInfo[]
    ): Promise<AgentPositionRow[]> {
        // Unreadable, or no trader account at all: never close anything on a guess.
        if (!account || !account.exists) return open;
        const claimed = await this.claimedAccounts(agent.ownerWallet);
        const still: AgentPositionRow[] = [];
        for (const p of open) {
            const own = ownChainPosition(p, account, claimed);
            if (own) {
                const patch = chainPatch(p, own);
                if (patch.traderAccount) claimed.add(patch.traderAccount);
                still.push(Object.keys(patch).length > 0 ? await this.store.updatePosition(p.id, patch) : p);
                continue;
            }
            if (this.now() - p.openedAt.getTime() < (p.traderAccount ? LIVE_SETTLE_MS : UNSEEN_SETTLE_MS)) {
                still.push(p);
                continue;
            }
            await this.bookGone(agent, p, activeMarket(markets, p.symbol));
        }
        return still;
    }

    /** Book a live position that left the chain without a close of ours confirming it. */
    private async bookGone(agent: AgentRow, p: AgentPositionRow, info: PhoenixMarketInfo | null): Promise<void> {
        const mark = (await this.markSafe(p.symbol)) ?? p.lastMark ?? p.entryPrice;
        if (p.closeSentAt) {
            // The close we sent went through.
            const reason = (p.closeReason as CloseReason | null) ?? "user";
            await this.closePosition(agent, p, mark, reason, info, { alreadyClosed: true, txSignature: p.closeTx ?? undefined, quiet: reason === "user" });
            return;
        }
        // Which side of the bracket fired: whichever the last mark is nearer.
        const tp = p.takeProfitPrice;
        const reason: CloseReason = tp === null || Math.abs(mark - p.stopPrice) <= Math.abs(mark - tp) ? "stop" : "take_profit";
        await this.closePosition(agent, p, reason === "stop" || tp === null ? p.stopPrice : tp, reason, info, { alreadyClosed: true });
    }

    /**
     * Close a position at `price` and post the event. Live positions are closed
     * on Phoenix first unless `alreadyClosed` (the bracket did it). Returns
     * false while a live close is not confirmed (the position stays open).
     */
    private async closePosition(
        agent: AgentRow,
        p: AgentPositionRow,
        price: number,
        reason: CloseReason,
        info: PhoenixMarketInfo | null,
        opts: {
            holdHours?: number;
            fundingPctPerHour?: number | null;
            trendChanged?: boolean;
            alreadyClosed?: boolean;
            quiet?: boolean;
            txSignature?: string;
        } = {}
    ): Promise<boolean> {
        const now = this.now();
        let txSignature = opts.txSignature;
        if (agent.mode === "live" && !opts.alreadyClosed) {
            const res = await this.closeLive(agent, p, reason);
            if (res.status === "pending") return false;
            if (res.status === "gone") {
                await this.bookGone(agent, p, info);
                return true;
            }
            txSignature = res.txSignature;
            reason = res.reason;
        }
        const side = p.side as Side;
        const exitFee = feeUsd(p.quantity * price, takerBps(info), this.deps.builderFeeBps);
        const pnl = pricePnl(side, p.quantity, p.entryPrice, price) - p.feesUsd - exitFee + p.fundingUsd;
        const closed = await this.store.transitionPosition(p.id, "open", {
            status: "closed",
            exitPrice: price,
            closedAt: new Date(now),
            closeReason: reason,
            feesUsd: p.feesUsd + exitFee,
            pnlUsd: pnl,
            lastMark: price,
            lastMarkAt: new Date(now),
            closeTx: txSignature ?? p.closeTx ?? null,
            closeSentAt: null,
        });
        if (!closed) return true; // booked already (another tick or a user action)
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

    /**
     * Close a live position on Phoenix. A close in flight is settled first and
     * never sent again until its signature failed or provably can't land. The
     * owner's account is read fresh before any close, and only this row's own
     * Phoenix position is closed, at its on-chain size.
     */
    private async closeLive(agent: AgentRow, p: AgentPositionRow, reason: CloseReason): Promise<CloseOutcome> {
        const broker = this.deps.live;
        const follower = await this.store.follower(agent.ownerWallet);
        if (!broker || !follower) return { status: "pending" };
        const now = this.now();
        let inFlight = Boolean(p.closeSentAt);
        const pendingReason = (p.closeReason as CloseReason | null) ?? reason;
        if (inFlight) {
            const status: TxStatus = p.closeTx ? await broker.confirm(p.closeTx, { waitMs: 0 }).catch(() => "unknown" as const) : "unknown";
            if (status === "confirmed") return { status: "closed", txSignature: p.closeTx!, reason: pendingReason };
            if (status === "unknown" && now - p.closeSentAt!.getTime() < TX_EXPIRE_MS) return { status: "pending" };
            if (status === "failed") {
                await this.store.updatePosition(p.id, { closeSentAt: null, closeReason: null });
                inFlight = false;
            }
            // Unknown past the blockhash's life: it can no longer land; the account below decides.
        }

        const account = await this.accountSafe(agent.ownerWallet);
        if (!account || !account.exists) {
            await this.postOnce(agent, "error", T.closeErrorText(p.symbol), { symbol: p.symbol }, HOUR_MS);
            return { status: "pending" };
        }
        const own = ownChainPosition(p, account, await this.claimedAccounts(agent.ownerWallet, p.id));
        if (!own) {
            if (inFlight) return { status: "closed", txSignature: p.closeTx ?? undefined, reason: pendingReason };
            if (!p.traderAccount && now - p.openedAt.getTime() < UNSEEN_SETTLE_MS) return { status: "pending" };
            return { status: "gone" };
        }

        // Still on chain, so nothing of ours closed it. Written before the close
        // goes out: until this one settles, nothing sends another.
        const sendReason = inFlight ? pendingReason : reason;
        await this.store.updatePosition(p.id, { closeSentAt: new Date(now), closeTx: null, closeReason: sendReason });
        const res = await broker.close({
            owner: agent.ownerWallet,
            privyWalletId: follower.privyWalletId,
            symbol: p.symbol,
            side: p.side as Side,
            quantity: own.size,
            clientId: p.id,
        });
        if (!res.txSignature) {
            log.warn({ agentId: agent.id, positionId: p.id, symbol: p.symbol, error: res.error, notSent: res.notSent === true }, "live close failed");
            if (res.notSent) {
                await this.store.updatePosition(p.id, { closeSentAt: null, closeReason: null });
                await this.postOnce(agent, "error", T.closeErrorText(p.symbol), { symbol: p.symbol }, HOUR_MS);
            }
            // Otherwise it may have gone out: settled from the chain on a later tick.
            return { status: "pending" };
        }
        await this.store.updatePosition(p.id, { closeTx: res.txSignature });
        const status = await broker.confirm(res.txSignature).catch(() => "unknown" as const);
        if (status === "confirmed") return { status: "closed", txSignature: res.txSignature, reason: sendReason };
        if (status === "failed") {
            log.warn({ agentId: agent.id, positionId: p.id, symbol: p.symbol, txSignature: res.txSignature }, "live close failed on chain");
            await this.store.updatePosition(p.id, { closeSentAt: null, closeReason: null });
            await this.postOnce(agent, "error", T.closeErrorText(p.symbol), { symbol: p.symbol }, HOUR_MS);
        }
        return { status: "pending" };
    }

    private async endRun(agent: AgentRow, markets: PhoenixMarketInfo[]): Promise<void> {
        for (const p of (await this.store.positions([agent.id])).filter((x) => x.status === "open")) {
            const mark = (await this.markSafe(p.symbol)) ?? p.lastMark ?? p.entryPrice;
            await this.closePosition(agent, p, mark, "run_ended", activeMarket(markets, p.symbol));
        }
        const after = await this.store.positions([agent.id]);
        // A live close or open is not settled yet: the next tick looks again (and never resends a close in flight).
        if (after.some(isLiveHeld)) return;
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
            // Marked read before anything trades on it: a failure after an order goes out never trades it twice.
            await this.store.updateAgent(agent.id, { evalState: state });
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
            // Marked read before anything trades on it (see evaluateEntries).
            await this.store.updateAgent(agent.id, { evalState: state });
            const keepGoing = await this.act(current, info, symbol, decision);
            if (!keepGoing) break;
        }
        if (changed) await this.store.updateAgent(agent.id, { evalState: state });
    }

    /** Every limit counts live orders still "opening" as positions; orders that never traded count for nothing. */
    private blockedBy(agent: AgentRow, positions: AgentPositionRow[], plan: Plan): LimitHit | null {
        const now = this.now();
        const dayStart = utcDayStart(now);
        const open = positions.filter(isLiveHeld);
        const realized = positions.filter((p) => p.status === "closed").reduce((s, p) => s + (p.pnlUsd ?? 0), 0);
        const committed = open.reduce((s, p) => s + p.collateralUsd, 0);
        return entryBlockedBy({
            symbol: plan.symbol,
            now,
            open: open.map((p) => ({ symbol: p.symbol, collateralUsd: p.collateralUsd })),
            opensToday: positions.filter((p) => p.status !== "failed" && p.openedAt.getTime() >= dayStart).length,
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
            // A quick look before proposing; the credit itself is taken atomically when the order is placed.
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

        return (await this.openPosition(agent, info, plan)) !== "no_credits";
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
    private async openPosition(agent: AgentRow, info: PhoenixMarketInfo | null, plan: Plan): Promise<OpenOutcome> {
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
        const row: AgentPositionRow = {
            id: randomUUID(),
            agentId: agent.id,
            mode: agent.mode,
            symbol: plan.symbol,
            side: plan.side,
            status: agent.mode === "live" ? "opening" : "open",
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
            feesUsd: feeUsd(plan.sizeUsd, takerBps(info), this.deps.builderFeeBps),
            fundingUsd: 0,
            lastFundingAt: new Date(now),
            exitPrice: null,
            closedAt: null,
            closeReason: null,
            pnlUsd: null,
            openTx: null,
            closeTx: null,
            traderAccount: null,
            closeSentAt: null,
        };
        const reason = plan.reason ?? "You approved it.";
        if (agent.mode === "live") return this.openLive(agent, row, reason);

        const pos = await this.store.insertPosition(row);
        await this.postOpened(agent, pos, reason);
        return "opened";
    }

    /**
     * The live order. In order: the owner must not hold the market already,
     * the credit is taken, the "opening" row is written, then the order goes
     * out. The row turns "open" once the signature is confirmed; a definite
     * failure marks it "failed" and refunds the credit; anything unclear stays
     * "opening" for settleOpenings to decide from the chain.
     */
    private async openLive(agent: AgentRow, row: AgentPositionRow, reason: string): Promise<OpenOutcome> {
        const broker = this.deps.live;
        const owner = agent.ownerWallet;
        const follower = await this.store.follower(owner);
        if (!broker || !follower) return "failed";
        const side = row.side as Side;

        const holds = await this.ownerHolds(agent, row.symbol);
        if (holds === null) {
            await this.postOnce(agent, "error", T.accountUnreadableText(row.symbol, side), { symbol: row.symbol, side }, HOUR_MS);
            return "failed";
        }
        if (holds) {
            await this.postSkip(agent, row.symbol, side, "owner_holds");
            return "held";
        }

        if ((await this.store.spendCredit(owner)) === null) {
            const next = await this.store.updateAgent(agent.id, { status: "paused", pausedReason: "no_credits" });
            await this.post(next, "paused", T.pausedText("no_credits"), {});
            return "no_credits";
        }
        let pos: AgentPositionRow;
        try {
            pos = await this.store.insertPosition(row);
        } catch (err) {
            await this.store.refundCredit(owner);
            throw err;
        }

        const res = await broker.open({
            owner,
            privyWalletId: follower.privyWalletId,
            symbol: pos.symbol,
            side,
            quantity: pos.quantity,
            collateralUsd: pos.collateralUsd,
            stopPrice: pos.stopPrice,
            takeProfitPrice: pos.takeProfitPrice,
            clientId: pos.id,
        });
        if (!res.txSignature) {
            log.warn({ agentId: agent.id, positionId: pos.id, symbol: pos.symbol, error: res.error, notSent: res.notSent === true }, "live open failed");
            if (res.notSent) {
                await this.failOpening(agent, pos, T.openErrorText(pos.symbol, side, true));
                return "failed";
            }
            // It may or may not have reached Phoenix: the row stays "opening" until the chain says which.
            return "pending";
        }
        const signature = res.txSignature;
        pos = await this.store.updatePosition(pos.id, { openTx: signature }).catch((err) => {
            log.error({ agentId: agent.id, positionId: pos.id, txSignature: signature, err: String(err) }, "could not save the open signature");
            return { ...pos, openTx: signature };
        });
        const status = await broker.confirm(signature).catch(() => "unknown" as const);
        if (status === "failed") {
            log.warn({ agentId: agent.id, positionId: pos.id, symbol: pos.symbol, txSignature: signature }, "live open failed on chain");
            await this.failOpening(agent, pos, T.openFailedText(pos.symbol, side));
            return "failed";
        }
        if (status === "unknown") return "pending";
        return (await this.confirmOpening(agent, pos, reason, await this.accountSafe(owner))) ? "opened" : "pending";
    }

    /**
     * Live orders still "opening": settled from their signature, else from the
     * owner's fresh Phoenix account. Our position showing means it went through;
     * nothing showing once the order can no longer land means it never traded.
     */
    private async settleOpenings(
        agent: AgentRow,
        opening: AgentPositionRow[],
        account: ChainAccount | null,
        opts: { pause?: boolean } = {}
    ): Promise<void> {
        const broker = this.deps.live;
        if (!broker) return;
        for (const p of opening) {
            const side = p.side as Side;
            const status: TxStatus = p.openTx ? await broker.confirm(p.openTx, { waitMs: 0 }).catch(() => "unknown" as const) : "unknown";
            if (status === "confirmed") {
                await this.confirmOpening(agent, p, T.LATE_OPEN_REASON, account);
                continue;
            }
            if (status === "failed") {
                await this.failOpening(agent, p, T.openFailedText(p.symbol, side), opts);
                continue;
            }
            if (!account) continue;
            if (account.exists) {
                const claimed = await this.claimedAccounts(agent.ownerWallet, p.id);
                if (ownChainPosition(p, account, claimed)) {
                    await this.confirmOpening(agent, p, T.LATE_OPEN_REASON, account);
                    continue;
                }
            }
            if (this.now() - p.openedAt.getTime() >= TX_EXPIRE_MS) {
                await this.failOpening(agent, p, T.openLostText(p.symbol, side), opts);
            }
        }
    }

    /** "opening" → "open", matched to its Phoenix position when the account shows it. */
    private async confirmOpening(agent: AgentRow, p: AgentPositionRow, reason: string, account: ChainAccount | null): Promise<boolean> {
        let patch: Partial<AgentPositionRow> = { status: "open", openTx: p.openTx };
        if (account?.exists) {
            const own = ownChainPosition(p, account, await this.claimedAccounts(agent.ownerWallet, p.id));
            if (own) patch = { ...patch, ...chainPatch(p, own) };
        }
        const opened = await this.store.transitionPosition(p.id, "opening", patch);
        if (!opened) return false; // settled elsewhere
        await this.postOpened(agent, opened, reason);
        return true;
    }

    /** "opening" → "failed": nothing traded, so the credit comes back and the agent pauses (pushed). */
    private async failOpening(agent: AgentRow, p: AgentPositionRow, text: string, opts: { pause?: boolean } = {}): Promise<void> {
        const failed = await this.store.transitionPosition(p.id, "opening", { status: "failed", closedAt: new Date(this.now()) });
        if (!failed) return;
        await this.store.refundCredit(agent.ownerWallet);
        const current = (await this.store.getAgent(agent.id)) ?? agent;
        const data: EventData = { symbol: p.symbol, side: p.side as Side };
        if (opts.pause !== false && current.status === "running") {
            const next = await this.store.updateAgent(agent.id, { status: "paused", pausedReason: "error" });
            await this.post(next, "paused", text, data);
        } else {
            await this.post(current, "error", text, data);
        }
    }

    private async postOpened(agent: AgentRow, p: AgentPositionRow, reason: string): Promise<void> {
        const side = p.side as Side;
        const trade = { symbol: p.symbol, side, collateralUsd: p.collateralUsd, leverage: p.leverage, stopPrice: p.stopPrice, takeProfitPrice: p.takeProfitPrice };
        await this.post(agent, "opened", T.openedText(reason, trade), {
            symbol: p.symbol,
            side,
            sizeUsd: cents(p.sizeUsd),
            leverage: p.leverage,
            entryPrice: p.entryPrice,
            stopPrice: p.stopPrice,
            ...(p.takeProfitPrice !== null ? { takeProfitPrice: p.takeProfitPrice } : {}),
            ...(p.openTx ? { txSignature: p.openTx } : {}),
        });
    }

    /**
     * Does the owner already hold `symbol`, from their own trade, a copy or
     * another agent? Null when their Phoenix account can't be read.
     */
    private async ownerHolds(agent: AgentRow, symbol: string): Promise<boolean | null> {
        const others = (await this.store.ownerAgents(agent.ownerWallet)).filter((a) => a.id !== agent.id && a.mode === "live");
        if (others.length > 0 && (await this.store.positions(others.map((a) => a.id))).some((p) => p.symbol === symbol && isLiveHeld(p))) {
            return true;
        }
        const account = await this.accountSafe(agent.ownerWallet);
        if (!account) return null;
        return account.positions.some((c) => c.symbol === symbol);
    }

    /** Phoenix accounts already matched to one of the owner's live rows (except `exceptId`). */
    private async claimedAccounts(owner: string, exceptId?: string): Promise<Set<string>> {
        const ids = (await this.store.ownerAgents(owner)).filter((a) => a.mode === "live").map((a) => a.id);
        const rows = await this.store.positions(ids);
        return new Set(rows.filter((p) => isLiveHeld(p) && p.traderAccount && p.id !== exceptId).map((p) => p.traderAccount!));
    }

    private async accountSafe(owner: string): Promise<ChainAccount | null> {
        const broker = this.deps.live;
        if (!broker) return null;
        try {
            return await broker.account(owner);
        } catch (err) {
            log.warn({ err: String(err) }, "Phoenix account unreadable");
            return null;
        }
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
            (type !== "paused" || agent.pausedReason === "daily_loss" || agent.pausedReason === "no_credits" || agent.pausedReason === "error");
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

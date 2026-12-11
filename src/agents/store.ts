/**
 * Agent persistence behind one interface: Postgres in the server, memory in
 * tests. Only what the engine and routes need.
 */

import { and, desc, eq, gt, inArray, isNotNull, lt, notInArray, or, sql } from "drizzle-orm";
import {
    agentEvents,
    agentPositions,
    agents,
    followerWallets,
    type AgentEventRow,
    type AgentPositionRow,
    type AgentRow,
} from "../db/schema.js";

export type { AgentEventRow, AgentPositionRow, AgentRow };

export interface FollowerInfo {
    privyWalletId: string;
    signerStatus: string;
    points: number;
}

export interface NewEvent {
    id: string;
    agentId: string;
    type: string;
    text: string;
    data: Record<string, unknown>;
    createdAt: Date;
}

export interface EventQuery {
    before?: Date;
    since?: Date;
    type?: string;
    limit: number;
}

export interface AgentStore {
    insertAgent(row: AgentRow): Promise<AgentRow>;
    getAgent(id: string): Promise<AgentRow | null>;
    /** All of an owner's agents, newest first. */
    ownerAgents(owner: string): Promise<AgentRow[]>;
    /** Running or paused agents, house agents included. */
    activeAgents(): Promise<AgentRow[]>;
    houseAgents(): Promise<AgentRow[]>;
    updateAgent(id: string, patch: Partial<AgentRow>): Promise<AgentRow>;

    insertEvent(e: NewEvent): Promise<AgentEventRow>;
    getEvent(id: string): Promise<AgentEventRow | null>;
    updateEvent(id: string, patch: Partial<Pick<AgentEventRow, "data" | "text">>): Promise<AgentEventRow>;
    /** Newest first. */
    events(agentId: string, q: EventQuery): Promise<AgentEventRow[]>;
    latestEvents(agentIds: string[]): Promise<Map<string, AgentEventRow>>;

    insertPosition(p: AgentPositionRow): Promise<AgentPositionRow>;
    updatePosition(id: string, patch: Partial<AgentPositionRow>): Promise<AgentPositionRow>;
    /** Apply `patch` only while the position's status is still `from`; null when it no longer is. */
    transitionPosition(id: string, from: string, patch: Partial<AgentPositionRow>): Promise<AgentPositionRow | null>;
    positions(agentIds: string[]): Promise<AgentPositionRow[]>;
    /** Stopped or ended agents with a live position still settling (an unconfirmed open or close). */
    unsettledLiveAgents(): Promise<AgentRow[]>;

    follower(wallet: string): Promise<FollowerInfo | null>;
    /** Take one credit if the balance is above zero; the new balance, or null if none was taken. */
    spendCredit(wallet: string): Promise<number | null>;
    /** Give back one credit taken for an order that never traded. */
    refundCredit(wallet: string): Promise<void>;
}

type Db = typeof import("../db/index.js").db;

export class PgAgentStore implements AgentStore {
    constructor(private readonly db: Db) {}

    async insertAgent(row: AgentRow): Promise<AgentRow> {
        const [r] = await this.db.insert(agents).values(row).returning();
        return r!;
    }

    async getAgent(id: string): Promise<AgentRow | null> {
        const [r] = await this.db.select().from(agents).where(eq(agents.id, id)).limit(1);
        return r ?? null;
    }

    ownerAgents(owner: string): Promise<AgentRow[]> {
        return this.db.select().from(agents).where(eq(agents.ownerWallet, owner)).orderBy(desc(agents.createdAt));
    }

    activeAgents(): Promise<AgentRow[]> {
        return this.db
            .select()
            .from(agents)
            .where(or(eq(agents.status, "running"), eq(agents.status, "paused")))
            .orderBy(agents.createdAt);
    }

    houseAgents(): Promise<AgentRow[]> {
        return this.db.select().from(agents).where(eq(agents.isHouse, true));
    }

    async updateAgent(id: string, patch: Partial<AgentRow>): Promise<AgentRow> {
        const [r] = await this.db
            .update(agents)
            .set({ ...patch, updatedAt: patch.updatedAt ?? new Date() })
            .where(eq(agents.id, id))
            .returning();
        if (!r) throw new Error(`agent ${id} not found`);
        return r;
    }

    async insertEvent(e: NewEvent): Promise<AgentEventRow> {
        const [r] = await this.db.insert(agentEvents).values(e).returning();
        return r!;
    }

    async getEvent(id: string): Promise<AgentEventRow | null> {
        const [r] = await this.db.select().from(agentEvents).where(eq(agentEvents.id, id)).limit(1);
        return r ?? null;
    }

    async updateEvent(id: string, patch: Partial<Pick<AgentEventRow, "data" | "text">>): Promise<AgentEventRow> {
        const [r] = await this.db.update(agentEvents).set(patch).where(eq(agentEvents.id, id)).returning();
        if (!r) throw new Error(`event ${id} not found`);
        return r;
    }

    events(agentId: string, q: EventQuery): Promise<AgentEventRow[]> {
        const conds = [eq(agentEvents.agentId, agentId)];
        if (q.before) conds.push(lt(agentEvents.createdAt, q.before));
        if (q.since) conds.push(gt(agentEvents.createdAt, q.since));
        if (q.type) conds.push(eq(agentEvents.type, q.type));
        return this.db
            .select()
            .from(agentEvents)
            .where(and(...conds))
            .orderBy(desc(agentEvents.createdAt), desc(agentEvents.id))
            .limit(q.limit);
    }

    async latestEvents(agentIds: string[]): Promise<Map<string, AgentEventRow>> {
        if (agentIds.length === 0) return new Map();
        const rows = await this.db
            .selectDistinctOn([agentEvents.agentId])
            .from(agentEvents)
            .where(inArray(agentEvents.agentId, agentIds))
            .orderBy(agentEvents.agentId, desc(agentEvents.createdAt), desc(agentEvents.id));
        return new Map(rows.map((r) => [r.agentId, r]));
    }

    async insertPosition(p: AgentPositionRow): Promise<AgentPositionRow> {
        const [r] = await this.db.insert(agentPositions).values(p).returning();
        return r!;
    }

    async updatePosition(id: string, patch: Partial<AgentPositionRow>): Promise<AgentPositionRow> {
        const [r] = await this.db.update(agentPositions).set(patch).where(eq(agentPositions.id, id)).returning();
        if (!r) throw new Error(`position ${id} not found`);
        return r;
    }

    async transitionPosition(id: string, from: string, patch: Partial<AgentPositionRow>): Promise<AgentPositionRow | null> {
        const [r] = await this.db
            .update(agentPositions)
            .set(patch)
            .where(and(eq(agentPositions.id, id), eq(agentPositions.status, from)))
            .returning();
        return r ?? null;
    }

    positions(agentIds: string[]): Promise<AgentPositionRow[]> {
        if (agentIds.length === 0) return Promise.resolve([]);
        return this.db.select().from(agentPositions).where(inArray(agentPositions.agentId, agentIds)).orderBy(agentPositions.openedAt);
    }

    async unsettledLiveAgents(): Promise<AgentRow[]> {
        const rows = await this.db
            .selectDistinct({ agentId: agentPositions.agentId })
            .from(agentPositions)
            .where(
                and(
                    eq(agentPositions.mode, "live"),
                    or(eq(agentPositions.status, "opening"), and(eq(agentPositions.status, "open"), isNotNull(agentPositions.closeSentAt)))
                )
            );
        if (rows.length === 0) return [];
        return this.db
            .select()
            .from(agents)
            .where(and(inArray(agents.id, rows.map((r) => r.agentId)), notInArray(agents.status, ["running", "paused"])));
    }

    async follower(wallet: string): Promise<FollowerInfo | null> {
        const [r] = await this.db
            .select({ privyWalletId: followerWallets.privyWalletId, signerStatus: followerWallets.signerStatus, points: followerWallets.points })
            .from(followerWallets)
            .where(eq(followerWallets.followerWallet, wallet))
            .limit(1);
        return r ?? null;
    }

    async spendCredit(wallet: string): Promise<number | null> {
        const [r] = await this.db
            .update(followerWallets)
            .set({ points: sql`${followerWallets.points} - 1`, updatedAt: new Date() })
            .where(and(eq(followerWallets.followerWallet, wallet), gt(followerWallets.points, 0)))
            .returning({ points: followerWallets.points });
        return r ? r.points : null;
    }

    async refundCredit(wallet: string): Promise<void> {
        await this.db
            .update(followerWallets)
            .set({ points: sql`${followerWallets.points} + 1`, updatedAt: new Date() })
            .where(eq(followerWallets.followerWallet, wallet));
    }
}

/** In-memory store for tests and the backtest. */
export class MemoryAgentStore implements AgentStore {
    readonly agents = new Map<string, AgentRow>();
    readonly eventRows = new Map<string, AgentEventRow>();
    readonly positionRows = new Map<string, AgentPositionRow>();
    readonly followers = new Map<string, FollowerInfo>();

    async insertAgent(row: AgentRow) {
        this.agents.set(row.id, { ...row });
        return { ...row };
    }
    async getAgent(id: string) {
        const r = this.agents.get(id);
        return r ? { ...r } : null;
    }
    async ownerAgents(owner: string) {
        return [...this.agents.values()]
            .filter((a) => a.ownerWallet === owner)
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
            .map((a) => ({ ...a }));
    }
    async activeAgents() {
        return [...this.agents.values()].filter((a) => a.status === "running" || a.status === "paused").map((a) => ({ ...a }));
    }
    async houseAgents() {
        return [...this.agents.values()].filter((a) => a.isHouse).map((a) => ({ ...a }));
    }
    async updateAgent(id: string, patch: Partial<AgentRow>) {
        const cur = this.agents.get(id);
        if (!cur) throw new Error(`agent ${id} not found`);
        const next = { ...cur, ...patch, updatedAt: patch.updatedAt ?? new Date() };
        this.agents.set(id, next);
        return { ...next };
    }
    async insertEvent(e: NewEvent) {
        const row: AgentEventRow = { ...e };
        this.eventRows.set(e.id, row);
        return { ...row };
    }
    async getEvent(id: string) {
        const r = this.eventRows.get(id);
        return r ? { ...r } : null;
    }
    async updateEvent(id: string, patch: Partial<Pick<AgentEventRow, "data" | "text">>) {
        const cur = this.eventRows.get(id);
        if (!cur) throw new Error(`event ${id} not found`);
        const next = { ...cur, ...patch };
        this.eventRows.set(id, next);
        return { ...next };
    }
    async events(agentId: string, q: EventQuery) {
        return [...this.eventRows.values()]
            .filter(
                (e) =>
                    e.agentId === agentId &&
                    (!q.before || e.createdAt < q.before) &&
                    (!q.since || e.createdAt > q.since) &&
                    (!q.type || e.type === q.type)
            )
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1))
            .slice(0, q.limit)
            .map((e) => ({ ...e }));
    }
    async latestEvents(agentIds: string[]) {
        const out = new Map<string, AgentEventRow>();
        for (const id of agentIds) {
            const [first] = await this.events(id, { limit: 1 });
            if (first) out.set(id, first);
        }
        return out;
    }
    async insertPosition(p: AgentPositionRow) {
        this.positionRows.set(p.id, { ...p });
        return { ...p };
    }
    async updatePosition(id: string, patch: Partial<AgentPositionRow>) {
        const cur = this.positionRows.get(id);
        if (!cur) throw new Error(`position ${id} not found`);
        const next = { ...cur, ...patch };
        this.positionRows.set(id, next);
        return { ...next };
    }
    async transitionPosition(id: string, from: string, patch: Partial<AgentPositionRow>) {
        const cur = this.positionRows.get(id);
        if (!cur || cur.status !== from) return null;
        return this.updatePosition(id, patch);
    }
    async unsettledLiveAgents() {
        const ids = new Set(
            [...this.positionRows.values()]
                .filter((p) => p.mode === "live" && (p.status === "opening" || (p.status === "open" && p.closeSentAt)))
                .map((p) => p.agentId)
        );
        return [...this.agents.values()].filter((a) => ids.has(a.id) && a.status !== "running" && a.status !== "paused").map((a) => ({ ...a }));
    }
    async positions(agentIds: string[]) {
        return [...this.positionRows.values()]
            .filter((p) => agentIds.includes(p.agentId))
            .sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime())
            .map((p) => ({ ...p }));
    }
    async follower(wallet: string) {
        const f = this.followers.get(wallet);
        return f ? { ...f } : null;
    }
    async spendCredit(wallet: string) {
        const f = this.followers.get(wallet);
        if (!f || f.points <= 0) return null;
        f.points -= 1;
        return f.points;
    }
    async refundCredit(wallet: string) {
        const f = this.followers.get(wallet);
        if (f) f.points += 1;
    }
}

/**
 * Copy-engine persistence behind one interface: Postgres in the server,
 * memory in tests. Only what the orchestrator needs.
 *
 * mirror_executions is both the audit log and the engine's memory:
 *  - every open/increase is claimed under an idempotency key BEFORE its order
 *    is sent (status pending), then settled (done / failed / unknown);
 *  - a done open with `closed_at` null is a copy position the engine owns,
 *    with the follower account it sits in — the only positions it may close;
 *  - close attempts are rows of their own, keyed `close:<open id>:<n>`.
 */

import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, like, sql } from "drizzle-orm";
import type { Database } from "../db/index.js";
import {
    copySubscriptions,
    followerWallets,
    leaderSnapshots,
    mirrorExecutions,
    type CopySubscriptionRow,
} from "../db/schema.js";
import type { SnapshotPosition } from "./diff.js";

export type ExecStatus = "pending" | "done" | "failed" | "skipped" | "unknown";

export interface ExecRecord {
    id: number;
    subscriptionId: number | null;
    followerWallet: string;
    leaderWallet: string;
    market: string;
    changeType: string;
    side: string;
    quantity: number;
    notionalUsdc: number;
    status: ExecStatus;
    changeId: string | null;
    positionKey: string | null;
    leaderSide: "long" | "short" | null;
    followerPdaIndex: number | null;
    followerSubaccountIndex: number | null;
    txSignature: string | null;
    error: string | null;
    createdAt: Date;
    closedAt: Date | null;
}

export interface NewExec {
    subscriptionId: number;
    followerWallet: string;
    leaderWallet: string;
    market: string;
    changeType: "opened" | "increased" | "closed";
    side: "buy" | "sell";
    quantity: number;
    notionalUsdc: number;
    status: ExecStatus;
    changeId: string;
    positionKey: string;
    leaderSide: "long" | "short";
    error?: string;
}

export type ExecPatch = Partial<
    Pick<ExecRecord, "status" | "txSignature" | "error" | "quantity" | "followerPdaIndex" | "followerSubaccountIndex">
>;

export interface FollowerSigner {
    signerStatus: string;
    points: number;
}

export interface CopyStore {
    activeSubscriptions(): Promise<CopySubscriptionRow[]>;
    getSnapshot(leader: string): Promise<{ positions: SnapshotPosition[]; seq: number } | null>;
    /** Write the snapshot under a new, never-reused version. */
    saveSnapshot(leader: string, positions: SnapshotPosition[]): Promise<void>;
    deleteSnapshotIfUnused(leader: string): Promise<void>;
    follower(wallet: string): Promise<FollowerSigner | null>;
    /** Atomic `points = points - 1 WHERE points > 0`; the new balance, or null if none left. */
    debitPoint(wallet: string): Promise<number | null>;
    /** Insert unless its idempotency key exists: the new row id, or null if already claimed. */
    claim(row: NewExec): Promise<number | null>;
    update(id: number, patch: ExecPatch): Promise<void>;
    /** Opens + increases for (follower, leader) since `since` that may have executed. */
    countOpensSince(follower: string, leader: string, since: Date): Promise<number>;
    /** The follower's copy opens/increases (all leaders) not marked closed, status pending/done/unknown. */
    openCopyRecords(follower: string): Promise<ExecRecord[]>;
    /** Opens/increases for (follower, leader) still pending or unknown. */
    unsettledOpens(follower: string, leader: string): Promise<ExecRecord[]>;
    /** Close attempts for an open record, newest first. */
    closeAttempts(follower: string, leader: string, market: string, openId: number): Promise<ExecRecord[]>;
    markClosed(ids: number[], at: Date): Promise<void>;
    /** Stop managing a subscription's copy positions (copying disabled). */
    releaseSubscription(follower: string, leader: string, at: Date): Promise<void>;
}

const OPEN_TYPES = ["opened", "increased"];
const LIVE_STATUSES = ["pending", "done", "unknown"];

function toRecord(r: typeof mirrorExecutions.$inferSelect): ExecRecord {
    return {
        id: r.id,
        subscriptionId: r.subscriptionId,
        followerWallet: r.followerWallet,
        leaderWallet: r.leaderWallet,
        market: r.market,
        changeType: r.changeType,
        side: r.side,
        quantity: r.quantity,
        notionalUsdc: r.notionalUsdc,
        status: r.status as ExecStatus,
        changeId: r.changeId,
        positionKey: r.positionKey,
        leaderSide: r.leaderSide === "long" || r.leaderSide === "short" ? r.leaderSide : null,
        followerPdaIndex: r.followerPdaIndex,
        followerSubaccountIndex: r.followerSubaccountIndex,
        txSignature: r.txSignature,
        error: r.error,
        createdAt: r.createdAt,
        closedAt: r.closedAt,
    };
}

export class PgCopyStore implements CopyStore {
    constructor(private readonly db: Database) {}

    activeSubscriptions(): Promise<CopySubscriptionRow[]> {
        return this.db.select().from(copySubscriptions).where(eq(copySubscriptions.status, "active"));
    }

    async getSnapshot(leader: string): Promise<{ positions: SnapshotPosition[]; seq: number } | null> {
        const [row] = await this.db
            .select()
            .from(leaderSnapshots)
            .where(eq(leaderSnapshots.leaderWallet, leader))
            .limit(1);
        if (!row) return null;
        return { positions: (row.positions as SnapshotPosition[] | null) ?? [], seq: row.seq };
    }

    async saveSnapshot(leader: string, positions: SnapshotPosition[]): Promise<void> {
        const now = new Date();
        await this.db
            .insert(leaderSnapshots)
            .values({ leaderWallet: leader, positions, updatedAt: now })
            .onConflictDoUpdate({
                target: leaderSnapshots.leaderWallet,
                set: { positions, seq: sql`nextval('leader_snapshot_seq')`, updatedAt: now },
            });
    }

    async deleteSnapshotIfUnused(leader: string): Promise<void> {
        const remaining = await this.db
            .select({ id: copySubscriptions.id })
            .from(copySubscriptions)
            .where(and(eq(copySubscriptions.leaderWallet, leader), eq(copySubscriptions.status, "active")))
            .limit(1);
        if (remaining.length === 0) {
            await this.db.delete(leaderSnapshots).where(eq(leaderSnapshots.leaderWallet, leader));
        }
    }

    async follower(wallet: string): Promise<FollowerSigner | null> {
        const [r] = await this.db
            .select({ signerStatus: followerWallets.signerStatus, points: followerWallets.points })
            .from(followerWallets)
            .where(eq(followerWallets.followerWallet, wallet))
            .limit(1);
        return r ?? null;
    }

    async debitPoint(wallet: string): Promise<number | null> {
        const [r] = await this.db
            .update(followerWallets)
            .set({ points: sql`${followerWallets.points} - 1`, updatedAt: new Date() })
            .where(and(eq(followerWallets.followerWallet, wallet), gt(followerWallets.points, 0)))
            .returning({ points: followerWallets.points });
        return r ? r.points : null;
    }

    async claim(row: NewExec): Promise<number | null> {
        const [r] = await this.db
            .insert(mirrorExecutions)
            .values({ ...row, success: row.status === "done" })
            .onConflictDoNothing({
                target: [
                    mirrorExecutions.followerWallet,
                    mirrorExecutions.leaderWallet,
                    mirrorExecutions.market,
                    mirrorExecutions.changeId,
                ],
            })
            .returning({ id: mirrorExecutions.id });
        return r ? r.id : null;
    }

    async update(id: number, patch: ExecPatch): Promise<void> {
        await this.db
            .update(mirrorExecutions)
            .set({
                ...patch,
                ...(patch.status ? { success: patch.status === "done" } : {}),
                updatedAt: new Date(),
            })
            .where(eq(mirrorExecutions.id, id));
    }

    async countOpensSince(follower: string, leader: string, since: Date): Promise<number> {
        const [r] = await this.db
            .select({ n: sql<number>`count(*)::int` })
            .from(mirrorExecutions)
            .where(
                and(
                    eq(mirrorExecutions.followerWallet, follower),
                    eq(mirrorExecutions.leaderWallet, leader),
                    inArray(mirrorExecutions.changeType, OPEN_TYPES),
                    inArray(mirrorExecutions.status, LIVE_STATUSES),
                    gte(mirrorExecutions.createdAt, since)
                )
            );
        return r?.n ?? 0;
    }

    async openCopyRecords(follower: string): Promise<ExecRecord[]> {
        const rows = await this.db
            .select()
            .from(mirrorExecutions)
            .where(
                and(
                    eq(mirrorExecutions.followerWallet, follower),
                    inArray(mirrorExecutions.changeType, OPEN_TYPES),
                    inArray(mirrorExecutions.status, LIVE_STATUSES),
                    isNull(mirrorExecutions.closedAt),
                    isNotNull(mirrorExecutions.positionKey)
                )
            )
            .orderBy(mirrorExecutions.id);
        return rows.map(toRecord);
    }

    async unsettledOpens(follower: string, leader: string): Promise<ExecRecord[]> {
        const rows = await this.db
            .select()
            .from(mirrorExecutions)
            .where(
                and(
                    eq(mirrorExecutions.followerWallet, follower),
                    eq(mirrorExecutions.leaderWallet, leader),
                    inArray(mirrorExecutions.changeType, OPEN_TYPES),
                    inArray(mirrorExecutions.status, ["pending", "unknown"]),
                    isNull(mirrorExecutions.closedAt)
                )
            )
            .orderBy(mirrorExecutions.id);
        return rows.map(toRecord);
    }

    async closeAttempts(follower: string, leader: string, market: string, openId: number): Promise<ExecRecord[]> {
        const rows = await this.db
            .select()
            .from(mirrorExecutions)
            .where(
                and(
                    eq(mirrorExecutions.followerWallet, follower),
                    eq(mirrorExecutions.leaderWallet, leader),
                    eq(mirrorExecutions.market, market),
                    eq(mirrorExecutions.changeType, "closed"),
                    like(mirrorExecutions.changeId, `close:${openId}:%`)
                )
            )
            .orderBy(desc(mirrorExecutions.id));
        return rows.map(toRecord);
    }

    async markClosed(ids: number[], at: Date): Promise<void> {
        if (ids.length === 0) return;
        await this.db
            .update(mirrorExecutions)
            .set({ closedAt: at, updatedAt: at })
            .where(and(inArray(mirrorExecutions.id, ids), isNull(mirrorExecutions.closedAt)));
    }

    async releaseSubscription(follower: string, leader: string, at: Date): Promise<void> {
        await this.db
            .update(mirrorExecutions)
            .set({ closedAt: at, updatedAt: at })
            .where(
                and(
                    eq(mirrorExecutions.followerWallet, follower),
                    eq(mirrorExecutions.leaderWallet, leader),
                    inArray(mirrorExecutions.changeType, OPEN_TYPES),
                    isNull(mirrorExecutions.closedAt)
                )
            );
    }
}

/** In-memory store for tests. Same semantics as PgCopyStore. */
export class MemoryCopyStore implements CopyStore {
    subscriptions: CopySubscriptionRow[] = [];
    readonly snapshots = new Map<string, { positions: SnapshotPosition[]; seq: number }>();
    readonly followers = new Map<string, FollowerSigner>();
    readonly rows: ExecRecord[] = [];
    private seq = 0;
    private nextId = 1;
    /** Test clock for createdAt. */
    now: () => number = () => Date.now();

    async activeSubscriptions(): Promise<CopySubscriptionRow[]> {
        return this.subscriptions.filter((s) => s.status === "active");
    }

    async getSnapshot(leader: string) {
        const s = this.snapshots.get(leader);
        return s ? { positions: structuredClone(s.positions), seq: s.seq } : null;
    }

    async saveSnapshot(leader: string, positions: SnapshotPosition[]): Promise<void> {
        this.seq += 1;
        this.snapshots.set(leader, { positions: structuredClone(positions), seq: this.seq });
    }

    async deleteSnapshotIfUnused(leader: string): Promise<void> {
        if (!this.subscriptions.some((s) => s.leaderWallet === leader && s.status === "active")) {
            this.snapshots.delete(leader);
        }
    }

    async follower(wallet: string): Promise<FollowerSigner | null> {
        const f = this.followers.get(wallet);
        return f ? { ...f } : null;
    }

    async debitPoint(wallet: string): Promise<number | null> {
        const f = this.followers.get(wallet);
        if (!f || f.points <= 0) return null;
        f.points -= 1;
        return f.points;
    }

    async claim(row: NewExec): Promise<number | null> {
        const dup = this.rows.some(
            (r) =>
                r.followerWallet === row.followerWallet &&
                r.leaderWallet === row.leaderWallet &&
                r.market === row.market &&
                r.changeId === row.changeId
        );
        if (dup) return null;
        const id = this.nextId++;
        this.rows.push({
            id,
            subscriptionId: row.subscriptionId,
            followerWallet: row.followerWallet,
            leaderWallet: row.leaderWallet,
            market: row.market,
            changeType: row.changeType,
            side: row.side,
            quantity: row.quantity,
            notionalUsdc: row.notionalUsdc,
            status: row.status,
            changeId: row.changeId,
            positionKey: row.positionKey,
            leaderSide: row.leaderSide,
            followerPdaIndex: null,
            followerSubaccountIndex: null,
            txSignature: null,
            error: row.error ?? null,
            createdAt: new Date(this.now()),
            closedAt: null,
        });
        return id;
    }

    async update(id: number, patch: ExecPatch): Promise<void> {
        const r = this.rows.find((x) => x.id === id);
        if (r) Object.assign(r, patch);
    }

    async countOpensSince(follower: string, leader: string, since: Date): Promise<number> {
        return this.rows.filter(
            (r) =>
                r.followerWallet === follower &&
                r.leaderWallet === leader &&
                OPEN_TYPES.includes(r.changeType) &&
                LIVE_STATUSES.includes(r.status) &&
                r.createdAt >= since
        ).length;
    }

    async openCopyRecords(follower: string): Promise<ExecRecord[]> {
        return this.rows
            .filter(
                (r) =>
                    r.followerWallet === follower &&
                    OPEN_TYPES.includes(r.changeType) &&
                    LIVE_STATUSES.includes(r.status) &&
                    r.closedAt === null &&
                    r.positionKey !== null
            )
            .map((r) => ({ ...r }));
    }

    async unsettledOpens(follower: string, leader: string): Promise<ExecRecord[]> {
        return this.rows
            .filter(
                (r) =>
                    r.followerWallet === follower &&
                    r.leaderWallet === leader &&
                    OPEN_TYPES.includes(r.changeType) &&
                    (r.status === "pending" || r.status === "unknown") &&
                    r.closedAt === null
            )
            .map((r) => ({ ...r }));
    }

    async closeAttempts(follower: string, leader: string, market: string, openId: number): Promise<ExecRecord[]> {
        return this.rows
            .filter(
                (r) =>
                    r.followerWallet === follower &&
                    r.leaderWallet === leader &&
                    r.market === market &&
                    r.changeType === "closed" &&
                    (r.changeId ?? "").startsWith(`close:${openId}:`)
            )
            .sort((a, b) => b.id - a.id)
            .map((r) => ({ ...r }));
    }

    async markClosed(ids: number[], at: Date): Promise<void> {
        for (const r of this.rows) if (ids.includes(r.id) && r.closedAt === null) r.closedAt = at;
    }

    async releaseSubscription(follower: string, leader: string, at: Date): Promise<void> {
        for (const r of this.rows) {
            if (r.followerWallet === follower && r.leaderWallet === leader && OPEN_TYPES.includes(r.changeType) && r.closedAt === null) {
                r.closedAt = at;
            }
        }
    }
}

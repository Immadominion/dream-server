/**
 * One engine process at a time.
 *
 * The copy orchestrator and the agent runner place real orders. Two
 * processes running them (a deploy overlapping the old container, a second
 * replica) would mirror every change twice. So they only run while this
 * process holds a Postgres advisory lock, taken with pg_try_advisory_lock on
 * a dedicated connection and retried every ~10 s until it is ours.
 *
 * Advisory locks belong to the session: if that connection drops, Postgres
 * releases the lock and another process may take it. So the connection is
 * checked on every retry interval, and on any error the engines are stopped
 * (awaiting their in-flight ticks) before the lock is sought again.
 */

import type { PoolClient } from "pg";
import { logger } from "../logger.js";

const log = logger.child({ module: "engine-lock" });

/** Fixed key for the engine lock (any stable bigint; "dream-engine" as ASCII). */
export const ENGINE_LOCK_KEY = "110813291611478";

export interface LockConnection {
    query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
    release(destroy?: boolean): void;
    on?(event: "error", listener: (err: Error) => void): unknown;
}

export interface EngineLockOptions {
    connect: () => Promise<LockConnection>;
    /** Start the engines; called once each time the lock is acquired. */
    onAcquired: () => Promise<void>;
    /** Stop the engines and await their in-flight work; called when the lock is lost or released. */
    onLost: () => Promise<void>;
    retryMs?: number;
}

export class EngineLock {
    private client: LockConnection | null = null;
    private timer: NodeJS.Timeout | null = null;
    private stopped = false;
    private busy: Promise<void> = Promise.resolve();
    private held = false;

    constructor(private readonly opts: EngineLockOptions) {}

    get isHeld(): boolean {
        return this.held;
    }

    /** Begin trying to take the lock (immediately, then every retryMs). */
    start(): void {
        this.stopped = false;
        void this.step();
        this.timer = setInterval(() => void this.step(), this.opts.retryMs ?? 10_000);
        this.timer.unref?.();
    }

    /** Stop trying, stop the engines (awaiting in-flight ticks) and release the lock. */
    async stop(): Promise<void> {
        this.stopped = true;
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        await this.busy;
        await this.drop("shutdown");
    }

    /** One acquire-or-check step; steps never overlap. */
    step(): Promise<void> {
        this.busy = this.busy.then(() => this.tryStep()).catch((err) => {
            log.error({ err: err instanceof Error ? err.message : String(err) }, "engine lock step failed");
        });
        return this.busy;
    }

    private async tryStep(): Promise<void> {
        if (this.stopped) return;
        if (this.held && this.client) {
            try {
                await this.client.query("SELECT 1");
            } catch (err) {
                log.error({ err: err instanceof Error ? err.message : String(err) }, "engine lock connection lost");
                await this.drop("connection lost", true);
            }
            return;
        }
        if (!this.client) {
            const client = await this.opts.connect();
            client.on?.("error", (err) => {
                log.error({ err: err.message }, "engine lock connection error");
                this.busy = this.busy
                    .then(async () => {
                        if (this.client === client) await this.drop("connection error", true);
                    })
                    .catch(() => undefined);
            });
            this.client = client;
        }
        const res = await this.client.query("SELECT pg_try_advisory_lock($1::bigint) AS locked", [ENGINE_LOCK_KEY]);
        if (res.rows[0]?.locked !== true) {
            log.debug("engine lock held elsewhere — standing by");
            return;
        }
        this.held = true;
        log.info("engine lock acquired — starting engines");
        try {
            await this.opts.onAcquired();
        } catch (err) {
            log.error({ err: err instanceof Error ? err.message : String(err) }, "engines failed to start — releasing the lock");
            await this.drop("start failed");
        }
    }

    private async drop(reason: string, broken = false): Promise<void> {
        const wasHeld = this.held;
        this.held = false;
        if (wasHeld) {
            log.warn({ reason }, "engine lock released — stopping engines");
            await this.opts.onLost();
        }
        const client = this.client;
        this.client = null;
        if (!client) return;
        if (wasHeld && !broken) {
            await client.query("SELECT pg_advisory_unlock($1::bigint)", [ENGINE_LOCK_KEY]).catch(() => undefined);
        }
        client.release(broken);
    }
}

/** Adapter for a node-postgres pool client. */
export function pgLockConnection(client: PoolClient): LockConnection {
    return client as unknown as LockConnection;
}

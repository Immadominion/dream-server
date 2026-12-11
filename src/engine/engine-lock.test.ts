import { describe, expect, it } from "vitest";
import { EngineLock, ENGINE_LOCK_KEY, type LockConnection } from "./engine-lock.js";

/** Fake Postgres: one advisory lock shared by every connection to it. */
function fakePg() {
    const db = { holder: null as FakeConn | null, connects: 0 };
    class FakeConn implements LockConnection {
        broken = false;
        released: boolean | null = null;
        queries: string[] = [];
        private onError: ((err: Error) => void) | null = null;
        async query(sql: string, params?: unknown[]) {
            if (this.broken) throw new Error("connection terminated");
            this.queries.push(sql);
            if (sql.includes("pg_try_advisory_lock")) {
                expect(params).toEqual([ENGINE_LOCK_KEY]);
                if (db.holder && db.holder !== this && !db.holder.broken) return { rows: [{ locked: false }] };
                db.holder = this;
                return { rows: [{ locked: true }] };
            }
            if (sql.includes("pg_advisory_unlock") && db.holder === this) db.holder = null;
            return { rows: [{}] };
        }
        release(destroy?: boolean) {
            this.released = destroy ?? false;
        }
        on(_event: "error", listener: (err: Error) => void) {
            this.onError = listener;
        }
        /** The session dies: Postgres frees its locks. */
        die() {
            this.broken = true;
            if (db.holder === this) db.holder = null;
        }
        emitError() {
            this.die();
            this.onError?.(new Error("terminated"));
        }
    }
    return { db, connect: async () => (db.connects++, new FakeConn()), FakeConn };
}

function engines() {
    const log: string[] = [];
    let running = false;
    return {
        log,
        running: () => running,
        onAcquired: async () => {
            running = true;
            log.push("start");
        },
        onLost: async () => {
            running = false;
            log.push("stop");
        },
    };
}

describe("EngineLock", () => {
    it("runs the engines in one process only", async () => {
        const pg = fakePg();
        const a = engines();
        const b = engines();
        const lockA = new EngineLock({ connect: pg.connect, onAcquired: a.onAcquired, onLost: a.onLost, retryMs: 60_000 });
        const lockB = new EngineLock({ connect: pg.connect, onAcquired: b.onAcquired, onLost: b.onLost, retryMs: 60_000 });
        await lockA.step();
        await lockB.step();
        await lockB.step();
        expect(a.running()).toBe(true);
        expect(b.running()).toBe(false);

        // A shuts down: engines stopped first, then the lock is released; B takes over.
        await lockA.stop();
        expect(a.log).toEqual(["start", "stop"]);
        await lockB.step();
        expect(b.running()).toBe(true);
        await lockB.stop();
    });

    it("stops the engines when the lock's connection dies, then re-acquires", async () => {
        const pg = fakePg();
        const a = engines();
        const lock = new EngineLock({ connect: pg.connect, onAcquired: a.onAcquired, onLost: a.onLost, retryMs: 60_000 });
        await lock.step();
        const conn = pg.db.holder!;
        conn.die();
        await lock.step(); // health check fails
        expect(a.log).toEqual(["start", "stop"]);
        expect(conn.released).toBe(true); // destroyed, not returned to the pool
        await lock.step(); // fresh connection
        expect(a.log).toEqual(["start", "stop", "start"]);
        expect(pg.db.connects).toBe(2);
        await lock.stop();
    });

    it("reacts to a connection error event", async () => {
        const pg = fakePg();
        const a = engines();
        const lock = new EngineLock({ connect: pg.connect, onAcquired: a.onAcquired, onLost: a.onLost, retryMs: 60_000 });
        await lock.step();
        (pg.db.holder as unknown as { emitError(): void }).emitError();
        await lock.step();
        expect(a.log.slice(0, 2)).toEqual(["start", "stop"]);
        await lock.stop();
    });

    it("releases the lock if the engines fail to start", async () => {
        const pg = fakePg();
        const lock = new EngineLock({
            connect: pg.connect,
            onAcquired: async () => {
                throw new Error("migrations missing");
            },
            onLost: async () => {},
            retryMs: 60_000,
        });
        await lock.step();
        expect(lock.isHeld).toBe(false);
        expect(pg.db.holder).toBeNull();
    });
});

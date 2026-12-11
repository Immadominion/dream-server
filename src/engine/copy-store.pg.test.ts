/**
 * Postgres integration test for migration 0007, PgCopyStore and the atomic
 * payout. Runs only against a throwaway database: set TEST_DATABASE_URL and
 * DATABASE_URL to the SAME local URL, e.g.
 *
 *   TEST_DATABASE_URL=postgres://dream@127.0.0.1:55437/copytest \
 *   DATABASE_URL=postgres://dream@127.0.0.1:55437/copytest npx vitest run src/engine/copy-store.pg.test.ts
 */

import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import config from "../config.js";
import db, { closeDatabase, runMigrations } from "../db/index.js";
import { broadcasterEarnings, broadcasterPayouts, broadcasters, followerWallets, mirrorExecutions } from "../db/schema.js";
import { testWallet } from "../middleware/__fixtures__/wallet.js";
import { broadcastersAuth } from "../routes/broadcasters.js";
import { PgCopyStore, type NewExec } from "./copy-store.js";

const url = process.env.TEST_DATABASE_URL;
const enabled = Boolean(url && process.env.DATABASE_URL === url && /127\.0\.0\.1|localhost/.test(url));

const exec = (over: Partial<NewExec> = {}): NewExec => ({
    subscriptionId: 1,
    followerWallet: "F",
    leaderWallet: "L",
    market: "SOL",
    changeType: "opened",
    side: "buy",
    quantity: 1,
    notionalUsdc: 100,
    status: "pending",
    changeId: "1:opened:SOL#0:1",
    positionKey: "SOL#0:1",
    leaderSide: "long",
    ...over,
});

describe.skipIf(!enabled)("Postgres: migration 0007, copy store, payout", () => {
    const store = new PgCopyStore(db);

    beforeAll(async () => {
        await runMigrations();
        config.TELEGRAM_BOT_TOKEN = "";
    });
    afterAll(async () => {
        await closeDatabase();
    });

    it("applies 0007: new columns, the idempotency index and the snapshot sequence", async () => {
        const cols = await db.execute<{ column_name: string }>(
            sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'mirror_executions'`
        );
        const names = cols.rows.map((r) => r.column_name);
        for (const c of ["status", "change_id", "subscription_id", "position_key", "leader_side", "follower_pda_index", "follower_subaccount_index", "closed_at"]) {
            expect(names).toContain(c);
        }
        const idx = await db.execute(sql`SELECT 1 FROM pg_indexes WHERE indexname = 'mirror_exec_idempotency_uq'`);
        expect(idx.rows).toHaveLength(1);
    });

    it("claims a change once: the second claim of the same key gets nothing", async () => {
        const first = await store.claim(exec());
        const again = await store.claim(exec({ status: "pending" }));
        const other = await store.claim(exec({ changeId: "2:opened:SOL#0:1" }));
        expect(first).toBeTypeOf("number");
        expect(again).toBeNull();
        expect(other).toBeTypeOf("number");
        await store.update(first!, { status: "done", followerPdaIndex: 0, followerSubaccountIndex: 3, txSignature: "s" });
        const [row] = await db.select().from(mirrorExecutions).where(eq(mirrorExecutions.id, first!));
        expect(row).toMatchObject({ status: "done", success: true, followerSubaccountIndex: 3 });
    });

    it("debits points atomically: never below zero under concurrency", async () => {
        await db.insert(followerWallets).values({ followerWallet: "PTS", privyWalletId: "p", signerStatus: "active", points: 3 });
        const results = await Promise.all(Array.from({ length: 10 }, () => store.debitPoint("PTS")));
        expect(results.filter((r) => r !== null).sort()).toEqual([0, 1, 2]);
        expect(await store.follower("PTS")).toMatchObject({ points: 0 });
    });

    it("never reuses a snapshot version, even after the snapshot is deleted", async () => {
        await store.saveSnapshot("LS", []);
        const a = (await store.getSnapshot("LS"))!.seq;
        await store.saveSnapshot("LS", []);
        const b = (await store.getSnapshot("LS"))!.seq;
        await store.deleteSnapshotIfUnused("LS");
        expect(await store.getSnapshot("LS")).toBeNull();
        await store.saveSnapshot("LS", []);
        const c = (await store.getSnapshot("LS"))!.seq;
        expect(b).toBeGreaterThan(a);
        expect(c).toBeGreaterThan(b);
    });

    it("tracks copy records: open, close attempts, closed, released", async () => {
        const open = await store.claim(exec({ followerWallet: "F2", changeId: "9:opened:ETH#0:1", market: "ETH", positionKey: "ETH#0:1" }));
        await store.update(open!, { status: "done" });
        expect((await store.openCopyRecords("F2")).map((r) => r.id)).toEqual([open]);
        expect(await store.countOpensSince("F2", "L", new Date(Date.now() - 60_000))).toBe(1);
        const c1 = await store.claim(exec({ followerWallet: "F2", market: "ETH", changeType: "closed", changeId: `close:${open}:1` }));
        await store.update(c1!, { status: "failed" });
        const c2 = await store.claim(exec({ followerWallet: "F2", market: "ETH", changeType: "closed", changeId: `close:${open}:2` }));
        expect((await store.closeAttempts("F2", "L", "ETH", open!)).map((r) => r.id)).toEqual([c2, c1]);
        await store.markClosed([open!], new Date());
        expect(await store.openCopyRecords("F2")).toEqual([]);

        const open2 = await store.claim(exec({ followerWallet: "F3", changeId: "10:opened:BTC#0:1", market: "BTC" }));
        await store.update(open2!, { status: "done" });
        await store.releaseSubscription("F3", "L", new Date());
        expect(await store.openCopyRecords("F3")).toEqual([]);
    });

    it("pays a claimable balance exactly once under concurrent requests", async () => {
        const w = testWallet();
        await db.insert(broadcasters).values({ address: w.address, displayName: "Pay_er*", claimableUsd: 100, paidOutUsd: 10 });
        const app = new Hono().route("/v1/broadcasters", broadcastersAuth);
        let n = 0;
        const pay = () => app.request("/v1/broadcasters/payout", { method: "POST", headers: w.bound("POST", "/v1/broadcasters/payout", Date.now() - ++n), body: "" });
        const res = await Promise.all([pay(), pay(), pay()]);
        const statuses = res.map((r) => r.status).sort();
        expect(statuses).toEqual([200, 400, 400]);
        const ok = await res.find((r) => r.status === 200)!.json();
        expect(ok).toMatchObject({ ok: true, amountUsd: 100, claimableUsd: 0, paidOutUsd: 110 });

        const [b] = await db.select().from(broadcasters).where(eq(broadcasters.address, w.address));
        expect(b).toMatchObject({ claimableUsd: 0, paidOutUsd: 110 });
        const payouts = await db.select().from(broadcasterPayouts).where(eq(broadcasterPayouts.broadcasterAddress, w.address));
        expect(payouts.map((p) => p.amountUsd)).toEqual([100]);
        const earnings = await db.select().from(broadcasterEarnings).where(eq(broadcasterEarnings.broadcasterAddress, w.address));
        expect(earnings.map((e) => e.earnedUsd)).toEqual([-100]);
    });

    it("refuses a payout below the minimum without touching the balance", async () => {
        const w = testWallet();
        await db.insert(broadcasters).values({ address: w.address, displayName: "Small", claimableUsd: 1 });
        const app = new Hono().route("/v1/broadcasters", broadcastersAuth);
        const res = await app.request("/v1/broadcasters/payout", { method: "POST", headers: w.bound("POST", "/v1/broadcasters/payout"), body: "" });
        expect(res.status).toBe(400);
        const [b] = await db.select().from(broadcasters).where(eq(broadcasters.address, w.address));
        expect(b!.claimableUsd).toBe(1);
    });
});

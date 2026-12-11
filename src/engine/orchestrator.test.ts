import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import type { CopySubscriptionRow } from "../db/schema.js";
import type { ConfirmResult, SignatureCheck } from "../phoenix/confirm.js";
import type { OrderResult, PlaceOrderParams } from "../phoenix/order-service.js";
import type { LeaderPosition } from "../phoenix/types.js";
import { MemoryCopyStore } from "./copy-store.js";
import type { CopyExecutionNotification } from "./notification-events.js";
import { BLOCKHASH_EXPIRY_MS, CopyOrchestrator, mirrorNotional, type CloseOrderParams } from "./orchestrator.js";

const addr = (n: number) => bs58.encode(new Uint8Array(32).fill(n));
const LEADER = addr(1);
const FOLLOWER = addr(2);
const OTHER_FOLLOWER = addr(3);
const OTHER_LEADER = addr(4);
const T0 = Date.UTC(2026, 11, 11, 12, 0, 0);

const lp = (market: string, side: "long" | "short", size: number, sub = 1, entryPrice = 100): LeaderPosition => ({
    market,
    side,
    size,
    entryPrice,
    leverage: 3,
    pdaIndex: 0,
    subaccountIndex: sub,
});

function sub(id: number, follower: string, leader: string, settings: Record<string, number> = {}): CopySubscriptionRow {
    return {
        id,
        followerWallet: follower,
        privyWalletId: `privy-${id}`,
        leaderWallet: leader,
        settings: { copyUSDC: 100, maxSlippage: 0.01, stopLossRatio: 0.1, ...settings },
        status: "active",
        createdAt: new Date(T0),
        updatedAt: new Date(T0),
    };
}

/**
 * A small fake of the exchange: positions per wallet; opens fill into a new
 * isolated subaccount, reduce-only closes remove the position.
 */
function harness() {
    const store = new MemoryCopyStore();
    let now = T0;
    store.now = () => now;
    const positions = new Map<string, LeaderPosition[]>();
    const unreadable = new Set<string>();
    const throwing = new Set<string>();
    const reads: string[] = [];
    const orders: PlaceOrderParams[] = [];
    const closes: CloseOrderParams[] = [];
    const notified: CopyExecutionNotification[] = [];
    const attributed: string[] = [];
    const checks = new Map<string, SignatureCheck>();
    let contextCalls = 0;
    let sigN = 0;
    const h = {
        store,
        positions,
        unreadable,
        throwing,
        reads,
        orders,
        closes,
        notified,
        attributed,
        checks,
        contextCalls: () => contextCalls,
        fill: true,
        orderResult: null as null | ((p: PlaceOrderParams) => OrderResult),
        closeResult: null as null | ((p: CloseOrderParams) => OrderResult),
        confirmResult: "confirmed" as ConfirmResult,
        advance(ms: number) {
            now += ms;
        },
        now: () => now,
        leader(...ps: LeaderPosition[]) {
            positions.set(LEADER, ps);
        },
        follower(wallet: string, points = 5, signerStatus = "active") {
            store.followers.set(wallet, { signerStatus, points });
        },
        rows: (type?: string) => store.rows.filter((r) => !type || r.changeType === type),
    };
    const orch = new CopyOrchestrator({
        store,
        readPositions: async (a) => {
            reads.push(a);
            if (throwing.has(a)) throw new Error("boom");
            if (unreadable.has(a)) return null;
            return structuredClone(positions.get(a) ?? []);
        },
        placeOrder: async (p) => {
            orders.push(p);
            if (h.orderResult) return h.orderResult(p);
            const sig = `open-sig-${++sigN}`;
            if (h.fill) {
                const list = positions.get(p.authority) ?? [];
                const nextSub = Math.max(0, ...list.map((x) => x.subaccountIndex ?? 0)) + 1;
                list.push({ market: p.symbol, side: p.side === "buy" ? "long" : "short", size: p.quantity, entryPrice: 100, pdaIndex: 0, subaccountIndex: nextSub });
                positions.set(p.authority, list);
            }
            return { success: true, txSignature: sig, outcome: "sent" };
        },
        closeOrder: async (p) => {
            closes.push(p);
            if (h.closeResult) return h.closeResult(p);
            const list = positions.get(p.authority) ?? [];
            positions.set(p.authority, list.filter((x) => !(x.market === p.symbol && (x.pdaIndex ?? 0) === (p.pdaIndex ?? 0))));
            return { success: true, txSignature: `close-sig-${++sigN}`, outcome: "sent" };
        },
        confirm: async () => h.confirmResult,
        checkSignature: async (s) => checks.get(s) ?? "not_found",
        tradeContext: async () => {
            contextCalls += 1;
            return { checkLine: "check", leverage: 3, label: "Leader" };
        },
        notify: async (n) => {
            notified.push(n);
        },
        attribute: async (e) => {
            attributed.push(`${e.walletAddress}:${e.market}:${e.eventType}`);
        },
        now: () => now,
        intervalMs: 60_000,
    });
    return Object.assign(h, { orch });
}

/** Subscription active, baseline taken with the leader flat. */
async function ready(...ps: LeaderPosition[]) {
    const h = harness();
    h.store.subscriptions.push(sub(1, FOLLOWER, LEADER));
    h.follower(FOLLOWER);
    h.leader(...ps);
    await h.orch.tick();
    return h;
}

describe("baseline", () => {
    it("never mirrors positions the leader held before the first poll", async () => {
        const h = await ready(lp("SOL", "long", 10));
        expect(h.orders).toEqual([]);
        expect(h.store.snapshots.get(LEADER)?.positions).toHaveLength(1);
    });

    it("re-baselines a snapshot stored before positions carried their account", async () => {
        const h = harness();
        h.store.subscriptions.push(sub(1, FOLLOWER, LEADER));
        h.follower(FOLLOWER);
        h.store.snapshots.set(LEADER, { positions: [{ market: "SOL", side: "long", size: 1, entryPrice: 100 }], seq: 1 });
        h.leader(lp("BTC", "long", 1));
        await h.orch.tick();
        expect(h.orders).toEqual([]);
        expect(h.store.snapshots.get(LEADER)?.positions[0]?.subaccountIndex).toBe(1);
    });
});

describe("opens", () => {
    it("mirrors a new leader position with the follower's settings, then charges one point", async () => {
        const h = await ready();
        h.leader(lp("SOL", "long", 10, 1, 200));
        await h.orch.tick();

        expect(h.orders).toHaveLength(1);
        const o = h.orders[0]!;
        expect(o).toMatchObject({ authority: FOLLOWER, symbol: "SOL", side: "buy", transferAmountUsdc: 100_000_000, slippageBps: 100 });
        expect(o.quantity).toBeCloseTo(0.5);
        expect(o.stopLossPrice).toBe(180);
        expect(h.rows("opened")[0]).toMatchObject({ status: "done", followerPdaIndex: 0, followerSubaccountIndex: 1 });
        expect(h.store.followers.get(FOLLOWER)?.points).toBe(4);
        expect(h.notified.map((n) => n.changeType)).toEqual(["opened"]);
        expect(h.attributed).toHaveLength(1);
    });

    it("clamps settings stored beyond the caps (copyUSDC ≤ 1000, slippage ≤ 2%, stop ≤ 90%)", async () => {
        const h = harness();
        h.store.subscriptions.push(sub(1, FOLLOWER, LEADER, { copyUSDC: 50_000, maxSlippage: 0.5, stopLossRatio: 5 }));
        h.follower(FOLLOWER);
        h.leader();
        await h.orch.tick();
        h.leader(lp("SOL", "short", 10));
        await h.orch.tick();
        expect(h.orders[0]).toMatchObject({ transferAmountUsdc: 1_000_000_000, slippageBps: 200, stopLossPrice: 190 });
    });

    it("mirrors only a real increase, sized by its growth, into the copy position", async () => {
        const h = await ready();
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        h.leader(lp("SOL", "long", 5)); // a reduction: nothing
        await h.orch.tick();
        h.leader(lp("SOL", "long", 6)); // +20% over 5
        await h.orch.tick();
        expect(h.orders.map((o) => o.transferAmountUsdc)).toEqual([100_000_000, 20_000_000]);
        expect(h.rows("increased")[0]).toMatchObject({ status: "done", notionalUsdc: 20 });
    });

    it("never opens into a market where the follower already holds a position", async () => {
        const h = await ready();
        h.positions.set(FOLLOWER, [lp("SOL", "short", 3, 2)]);
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        expect(h.orders).toEqual([]);
        expect(h.rows("opened")[0]).toMatchObject({ status: "skipped", error: "follower_has_position_in_market" });
    });

    it("skips when the follower's signer is inactive or out of points", async () => {
        const h = await ready();
        h.follower(FOLLOWER, 0);
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        h.follower(FOLLOWER, 5, "revoked");
        h.leader(lp("SOL", "long", 10), lp("ETH", "long", 1, 2));
        await h.orch.tick();
        expect(h.orders).toEqual([]);
        expect(h.rows().map((r) => r.error)).toEqual(["out_of_points", "signer_inactive"]);
    });

    it("ignores self-follow subscriptions and invalid wallet addresses", async () => {
        const h = harness();
        h.store.subscriptions.push(sub(1, LEADER, LEADER), sub(2, "not-a-wallet", LEADER));
        h.follower(LEADER);
        h.leader();
        await h.orch.tick();
        h.leader(lp("SOL", "long", 1));
        await h.orch.tick();
        expect(h.reads).toEqual([]);
        expect(h.orders).toEqual([]);
    });
});

describe("caps", () => {
    it("stops at 10 mirrored opens per subscription per UTC day", async () => {
        const h = await ready();
        for (let i = 0; i < 10; i++) {
            await h.store.claim({
                subscriptionId: 1, followerWallet: FOLLOWER, leaderWallet: LEADER, market: `M${i}`, changeType: "opened",
                side: "buy", quantity: 1, notionalUsdc: 1, status: "done", changeId: `old:${i}`, positionKey: `M${i}#0:1`, leaderSide: "long",
            });
        }
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        expect(h.orders).toEqual([]);
        expect(h.rows().at(-1)).toMatchObject({ market: "SOL", status: "skipped", error: "daily_open_cap" });

        // Next UTC day the cap resets (yesterday's rows no longer count).
        h.advance(24 * 3600_000);
        h.leader(lp("SOL", "long", 10), lp("ETH", "long", 1, 2));
        await h.orch.tick();
        expect(h.orders.map((o) => o.symbol)).toEqual(["ETH"]);
    });

    it("keeps open copy collateral per follower at or under $3,000, across leaders", async () => {
        const h = await ready();
        h.store.subscriptions.push(sub(2, FOLLOWER, OTHER_LEADER, { copyUSDC: 1000 }));
        const id = await h.store.claim({
            subscriptionId: 2, followerWallet: FOLLOWER, leaderWallet: OTHER_LEADER, market: "BTC", changeType: "opened",
            side: "buy", quantity: 1, notionalUsdc: 2950, status: "done", changeId: "x", positionKey: "BTC#0:1", leaderSide: "long",
        });
        await h.store.update(id!, { followerPdaIndex: 0, followerSubaccountIndex: 7 });
        h.positions.set(FOLLOWER, [lp("BTC", "long", 1, 7)]);
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        expect(h.orders).toEqual([]);
        expect(h.rows().find((r) => r.market === "SOL")).toMatchObject({ status: "skipped", error: "collateral_cap" });
    });
});

describe("fail-closed reads", () => {
    it("skips the leader on a failed read: no orders, no snapshot write, no close", async () => {
        const h = await ready();
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        const before = structuredClone(h.store.snapshots.get(LEADER));

        h.unreadable.add(LEADER);
        for (let i = 0; i < 3; i++) await h.orch.tick();
        expect(h.store.snapshots.get(LEADER)).toEqual(before);
        expect(h.closes).toEqual([]);
        expect(h.orders).toHaveLength(1);
    });

    it("closes only after the position is gone on two consecutive reads", async () => {
        const h = await ready();
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        h.leader();
        await h.orch.tick();
        expect(h.closes).toEqual([]);
        h.leader(lp("SOL", "long", 10)); // back: the first empty read was a blip
        await h.orch.tick();
        h.leader();
        await h.orch.tick();
        expect(h.closes).toEqual([]);
        await h.orch.tick();
        expect(h.closes).toHaveLength(1);
        expect(h.closes[0]).toMatchObject({ authority: FOLLOWER, symbol: "SOL", positionSide: "long", pdaIndex: 0 });
        expect(h.closes[0]!.sizeBase).toBeCloseTo(1);
        expect(h.notified.map((n) => n.changeType)).toEqual(["opened", "closed"]);
    });

    it("never opens or closes on an unreadable follower state", async () => {
        const h = await ready();
        h.unreadable.add(FOLLOWER);
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        expect(h.orders).toEqual([]);
        expect(h.rows()[0]).toMatchObject({ status: "skipped", error: "follower_state_unavailable" });
    });
});

describe("durability", () => {
    it("never sends a change twice, even when the snapshot write fails after the order", async () => {
        const h = await ready();
        const save = h.store.saveSnapshot.bind(h.store);
        let failOnce = true;
        h.store.saveSnapshot = async (leader, ps) => {
            if (failOnce) {
                failOnce = false;
                throw new Error("db down");
            }
            return save(leader, ps);
        };
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick(); // order sent, snapshot write fails
        h.positions.set(FOLLOWER, []); // even if the copy were gone, the change is already claimed
        await h.orch.tick();
        await h.orch.tick();
        expect(h.orders).toHaveLength(1);
    });

    it("one follower's failure does not stop the others or the snapshot", async () => {
        const h = await ready();
        h.store.subscriptions.push(sub(2, OTHER_FOLLOWER, LEADER));
        h.follower(OTHER_FOLLOWER);
        h.throwing.add(FOLLOWER);
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        expect(h.orders.map((o) => o.authority)).toEqual([OTHER_FOLLOWER]);
        expect(h.store.snapshots.get(LEADER)?.positions).toHaveLength(1);
    });

    it("an open interrupted before its send was recorded is never re-sent", async () => {
        const h = await ready();
        h.orderResult = () => ({ success: false, error: "signer crashed", outcome: "unknown" });
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        expect(h.rows("opened")[0]).toMatchObject({ status: "unknown" });
        h.orderResult = null;
        await h.orch.tick();
        h.advance(BLOCKHASH_EXPIRY_MS + 1);
        await h.orch.tick();
        expect(h.orders).toHaveLength(1);
    });
});

describe("confirmation and points", () => {
    it("charges no point and sends no push when the transaction fails on chain", async () => {
        const h = await ready();
        h.confirmResult = "failed";
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        expect(h.rows("opened")[0]).toMatchObject({ status: "failed" });
        expect(h.store.followers.get(FOLLOWER)?.points).toBe(5);
        expect(h.notified).toEqual([]);
        expect(h.attributed).toEqual([]);
    });

    it("leaves an unconfirmed open pending and settles it next tick", async () => {
        const h = await ready();
        h.confirmResult = "unknown";
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        const row = h.rows("opened")[0]!;
        expect(row.status).toBe("pending");
        expect(h.store.followers.get(FOLLOWER)?.points).toBe(5);

        h.checks.set(row.txSignature!, "confirmed");
        await h.orch.tick();
        expect(h.rows("opened")[0]!.status).toBe("done");
        expect(h.store.followers.get(FOLLOWER)?.points).toBe(4);
        expect(h.notified.map((n) => n.changeType)).toEqual(["opened"]);
        await h.orch.tick();
        expect(h.store.followers.get(FOLLOWER)?.points).toBe(4); // charged once
    });

    it("marks an open failed once its signature can no longer land", async () => {
        const h = await ready();
        h.confirmResult = "unknown";
        h.fill = false;
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        await h.orch.tick();
        expect(h.rows("opened")[0]!.status).toBe("pending");
        h.advance(BLOCKHASH_EXPIRY_MS + 1);
        await h.orch.tick();
        expect(h.rows("opened")[0]).toMatchObject({ status: "failed", error: "expired: never landed" });
    });

    it("computes push context once per change, not once per follower", async () => {
        const h = await ready();
        h.store.subscriptions.push(sub(2, OTHER_FOLLOWER, LEADER));
        h.follower(OTHER_FOLLOWER);
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        expect(h.orders).toHaveLength(2);
        expect(h.contextCalls()).toBe(1);
    });
});

describe("closes", () => {
    async function withCopy() {
        const h = await ready();
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        h.leader();
        await h.orch.tick(); // first absence
        return h;
    }

    it("closes only positions the engine opened for that subscription", async () => {
        const h = await ready(lp("ETH", "long", 1, 5));
        // The follower's own ETH position, never copied; the leader closes ETH.
        h.positions.set(FOLLOWER, [lp("ETH", "long", 2, 4)]);
        h.leader();
        await h.orch.tick();
        await h.orch.tick();
        expect(h.closes).toEqual([]);
        expect(h.positions.get(FOLLOWER)).toHaveLength(1);
    });

    it("does not close a copy when the follower holds a second position in that market", async () => {
        const h = await withCopy();
        h.positions.get(FOLLOWER)!.push(lp("SOL", "long", 4, 9));
        await h.orch.tick();
        expect(h.closes).toEqual([]);
    });

    it("never sends a second close while the first may still land", async () => {
        const h = await withCopy();
        h.confirmResult = "unknown";
        h.closeResult = () => ({ success: true, txSignature: "close-1", outcome: "sent" });
        await h.orch.tick();
        expect(h.closes).toHaveLength(1);
        h.checks.set("close-1", "pending");
        await h.orch.tick();
        h.advance(60_000);
        await h.orch.tick();
        expect(h.closes).toHaveLength(1);

        // Only once it is confirmed failed does a new attempt go out.
        h.checks.set("close-1", "failed");
        h.closeResult = () => ({ success: false, error: "build failed", outcome: "not_sent" });
        await h.orch.tick();
        expect(h.closes).toHaveLength(2);
        // A failed attempt waits out the 30 s backoff before the next one.
        await h.orch.tick();
        expect(h.closes).toHaveLength(2);
        h.advance(31_000);
        h.closeResult = null;
        h.confirmResult = "confirmed";
        await h.orch.tick();
        expect(h.closes).toHaveLength(3);
        expect(h.rows("opened")[0]!.closedAt).not.toBeNull();
        expect(h.rows("closed").map((r) => r.status)).toEqual(["failed", "failed", "done"]);
    });

    it("records the copy closed without an order when it is already gone (stop loss hit)", async () => {
        const h = await withCopy();
        h.positions.set(FOLLOWER, []);
        await h.orch.tick();
        expect(h.closes).toEqual([]);
        expect(h.rows("opened")[0]!.closedAt).not.toBeNull();
    });

    it("closes the old side and opens the new one when the leader flips", async () => {
        const h = await ready();
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        h.leader(lp("SOL", "short", 10));
        await h.orch.tick();
        expect(h.closes.map((c) => c.positionSide)).toEqual(["long"]);
        expect(h.orders.map((o) => o.side)).toEqual(["buy", "sell"]);
    });

    it("stops managing a subscription's copies once copying is disabled", async () => {
        const h = await ready();
        h.leader(lp("SOL", "long", 10));
        await h.orch.tick();
        await h.orch.releaseSubscription(FOLLOWER, LEADER);
        h.leader();
        await h.orch.tick();
        await h.orch.tick();
        expect(h.closes).toEqual([]);
    });
});

describe("loop control", () => {
    it("stop() waits for the tick in flight", async () => {
        const h = await ready();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const read = h.store.activeSubscriptions.bind(h.store);
        let finished = false;
        h.store.activeSubscriptions = async () => {
            await gate;
            const rows = await read();
            finished = true;
            return rows;
        };
        void h.orch.start();
        const stopped = h.orch.stop().then(() => finished);
        release();
        expect(await stopped).toBe(true);
        expect(h.orch.running).toBe(false);
    });

    it("kick() does nothing unless this process runs the engine", async () => {
        const h = harness();
        h.store.subscriptions.push(sub(1, FOLLOWER, LEADER));
        h.orch.kick();
        await Promise.resolve();
        expect(h.reads).toEqual([]);
    });
});

describe("mirrorNotional", () => {
    it("uses copyUSDC for opens and the growth share (capped at 100%) for increases", () => {
        const base = { market: "SOL", side: "long" as const, key: "SOL#0:1", position: lp("SOL", "long", 15) };
        expect(mirrorNotional({ ...base, type: "opened" }, 100)).toBe(100);
        expect(mirrorNotional({ ...base, type: "increased", previousSize: 10 }, 100)).toBe(50);
        expect(mirrorNotional({ ...base, type: "increased", previousSize: 5 }, 100)).toBe(100);
    });
});

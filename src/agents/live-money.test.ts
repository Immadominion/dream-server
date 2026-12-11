/**
 * The live money path: what is written before an order goes out, credits,
 * confirmation, closes, own-position matching, error pushes and budgets.
 */

import { describe, expect, it } from "vitest";
import { breakout, fromCloses, H, quiet, T0 } from "./__fixtures__/candles.js";
import { harness, type Harness } from "./__fixtures__/fakes.js";
import { AgentError, type CreateInput } from "./engine.js";
import type { AgentPositionRow } from "./store.js";
import * as T from "./text.js";
import type { AgentEventJson } from "./types.js";

const OWNER = "Fq1Yxq3kzt5r3zKcLz2Dz6Y7mJvYb1Xh8WbJ3qQ9JpXo";
const NOW = T0 + 80 * H + 5 * 60_000;
const MIN = 60_000;
const liveScout: CreateInput = { kind: "scout", mode: "live", budgetUsd: 100, risk: 3, runFor: "open", confirmTrades: false };

function liveSetup(points = 5): Harness {
    const h = harness({ now: NOW, live: true });
    h.market.scoutList = ["PEARL"];
    h.market.candles.set("PEARL", breakout());
    h.market.marks.set("PEARL", 102.5);
    h.store.followers.set(OWNER, { privyWalletId: "privy-1", signerStatus: "active", points });
    return h;
}

const rows = (h: Harness): AgentPositionRow[] => [...h.store.positionRows.values()];
const points = (h: Harness) => h.store.followers.get(OWNER)!.points;
const feed = (h: Harness, id: string): Promise<AgentEventJson[]> => h.engine.events(OWNER, id, undefined, 50);

async function expectAgentError(p: Promise<unknown>, code: string, status: number): Promise<AgentError> {
    const err = await p.then(
        () => null,
        (e) => e
    );
    expect(err).toBeInstanceOf(AgentError);
    expect((err as AgentError).code).toBe(code);
    expect((err as AgentError).status).toBe(status);
    return err as AgentError;
}

/** The first store write after an order goes out throws once (`method` only, if given). */
function failFirstWriteAfterOrder(h: Harness, method?: string): void {
    const writes = ["insertPosition", "updatePosition", "transitionPosition", "insertEvent", "updateAgent", "spendCredit"] as const;
    let armed = true;
    for (const name of writes) {
        if (method && name !== method) continue;
        const real = (h.store[name] as (...a: unknown[]) => Promise<unknown>).bind(h.store);
        (h.store as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
            if (armed && h.broker.opens.length > 0) {
                armed = false;
                throw new Error(`db down (${name})`);
            }
            return real(...args);
        };
    }
}

describe("item 1: nothing trades the same candle twice", () => {
    it("whatever write fails first after the order is sent, no second order goes out", async () => {
        const h = liveSetup();
        const agent = await h.engine.create(OWNER, liveScout);
        failFirstWriteAfterOrder(h);
        await h.engine.tickAgent(agent.id).catch(() => undefined);
        for (let i = 1; i <= 3; i += 1) {
            h.clock.now = NOW + i * MIN;
            await h.engine.tickAgent(agent.id).catch(() => undefined);
        }
        expect(h.broker.opens).toHaveLength(1);
        expect(rows(h).map((p) => p.status)).toEqual(["open"]);
        expect(points(h)).toBe(4);
    });

    it("a write failing right after the order is sent never sends a second order", async () => {
        const h = liveSetup();
        const agent = await h.engine.create(OWNER, liveScout);
        failFirstWriteAfterOrder(h, "insertEvent"); // the "opened" event
        await expect(h.engine.tickAgent(agent.id)).rejects.toThrow("db down");
        expect(h.broker.opens).toHaveLength(1);
        // The candle was marked read before the order went out.
        expect(((await h.store.getAgent(agent.id))!.evalState as Record<string, number>).PEARL).toBe(breakout().at(-1)!.time);

        for (let i = 1; i <= 3; i += 1) {
            h.clock.now = NOW + i * MIN;
            await h.engine.tickAgent(agent.id);
        }
        expect(h.broker.opens).toHaveLength(1);
        expect(rows(h)).toHaveLength(1);
        expect(rows(h)[0]!.status).toBe("open");
        expect(points(h)).toBe(4);
    });

    it("an order whose row can't be marked open stays 'opening', blocks the market, and settles from its signature", async () => {
        const h = liveSetup();
        const agent = await h.engine.create(OWNER, liveScout);
        failFirstWriteAfterOrder(h, "transitionPosition");
        await expect(h.engine.tickAgent(agent.id)).rejects.toThrow("db down");
        expect(rows(h).map((p) => [p.status, p.openTx])).toEqual([["opening", "open-1"]]);

        h.clock.now = NOW + MIN;
        await h.engine.tickAgent(agent.id);
        expect(h.broker.opens).toHaveLength(1);
        expect(rows(h)[0]!.status).toBe("open");
        expect((await feed(h, agent.id))[0]!.text).toMatch(/^Phoenix confirmed my order\. I went long \$20 at 3×\./);
    });

    it("every gate counts 'opening' rows", async () => {
        const h = harness({ now: NOW, live: true });
        h.store.followers.set(OWNER, { privyWalletId: "privy-1", signerStatus: "active", points: 9 });
        h.market.majorsList = ["BTC", "ETH", "SOL", "HYPE"];
        for (const s of h.market.majorsList) {
            h.market.candles.set(s, fromCloses(quiet(80), { spread: 0.3 }));
            h.market.marks.set(s, 100);
            h.market.fundings.set(s, 0.02);
        }
        h.broker.openStatus = "unknown"; // none of the orders settles during the tick
        const agent = await h.engine.create(OWNER, { ...liveScout, kind: "carry" });
        await h.engine.tickAgent(agent.id);
        expect(rows(h).map((p) => `${p.symbol} ${p.status}`)).toEqual(["BTC opening", "ETH opening", "SOL opening"]);
        expect(h.broker.opens).toHaveLength(3);
        expect((await feed(h, agent.id))[0]!.text).toBe("HYPE set up a short, but I already hold 3 positions, my limit. I let it go.");
        // Their collateral is committed: $20 × 3 of the $100 budget.
        expect(await h.engine.list(OWNER).then((a) => a[0]!.stats.openPositions)).toBe(0);
    });
});

describe("item 2: credits", () => {
    it("takes the credit and writes an 'opening' row before the order goes out; refunds when the build fails", async () => {
        const h = liveSetup(5);
        const seen: Array<{ points: number; statuses: string[] }> = [];
        h.broker.onOpen = () => seen.push({ points: points(h), statuses: rows(h).map((p) => p.status) });
        h.broker.failOpen = true;
        const agent = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(agent.id);

        expect(seen).toEqual([{ points: 4, statuses: ["opening"] }]);
        expect(points(h)).toBe(5);
        expect(rows(h).map((p) => p.status)).toEqual(["failed"]);
        const json = (await h.engine.list(OWNER))[0]!;
        expect(json).toMatchObject({ status: "paused", pausedReason: "error", positions: [], stats: { pnlUsd: 0, trades: 0, openPositions: 0 } });
    });

    it("refuses with no_credits when the last credit is gone by the time the order is placed", async () => {
        const h = liveSetup(1);
        const agent = await h.engine.create(OWNER, { ...liveScout, confirmTrades: true });
        await h.engine.tickAgent(agent.id);
        const [proposal] = await feed(h, agent.id);
        expect(proposal!.type).toBe("proposal");
        // The proposal's check saw a credit; it is spent elsewhere before the approval.
        h.store.followers.get(OWNER)!.points = 0;
        await expectAgentError(h.engine.approve(OWNER, agent.id, proposal!.id), "no_credits", 402);
        expect(h.broker.opens).toHaveLength(0);
    });

    it("approve() applies the live checks: credits, delegation and the record gate", async () => {
        let allowed = true;
        const h = harness({ now: NOW, live: true, liveGate: async () => ({ allowed, reason: allowed ? null : "Practice only until its record is positive after fees." }) });
        h.market.scoutList = ["PEARL"];
        h.market.candles.set("PEARL", breakout());
        h.market.marks.set("PEARL", 102.5);
        h.store.followers.set(OWNER, { privyWalletId: "privy-1", signerStatus: "active", points: 2 });
        const agent = await h.engine.create(OWNER, { ...liveScout, confirmTrades: true });
        await h.engine.tickAgent(agent.id);
        const [proposal] = await feed(h, agent.id);

        allowed = false;
        await expectAgentError(h.engine.approve(OWNER, agent.id, proposal!.id), "practice_only", 409);
        allowed = true;
        h.store.followers.set(OWNER, { privyWalletId: "privy-1", signerStatus: "revoked", points: 2 });
        await expectAgentError(h.engine.approve(OWNER, agent.id, proposal!.id), "needs_delegation", 409);
        h.store.followers.set(OWNER, { privyWalletId: "privy-1", signerStatus: "active", points: 0 });
        await expectAgentError(h.engine.approve(OWNER, agent.id, proposal!.id), "no_credits", 402);
        expect(h.broker.opens).toHaveLength(0);

        h.store.followers.set(OWNER, { privyWalletId: "privy-1", signerStatus: "active", points: 2 });
        expect((await h.engine.approve(OWNER, agent.id, proposal!.id)).data.proposalStatus).toBe("approved");
        expect(h.broker.opens).toHaveLength(1);
        expect(points(h)).toBe(1);
    });
});

describe("item 3: an open counts only once its signature is confirmed", () => {
    it("a transaction that failed on chain is refunded and never booked as a trade", async () => {
        const h = liveSetup(5);
        h.broker.openStatus = "failed";
        const agent = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(agent.id);
        expect(rows(h).map((p) => p.status)).toEqual(["failed"]);
        expect(points(h)).toBe(5);

        // Well past the old 2-minute "closed by its bracket" window.
        h.clock.now = NOW + 30 * MIN;
        await h.engine.tickAgent(agent.id);
        const events = await feed(h, agent.id);
        expect(events.some((e) => e.type === "opened" || e.type === "closed")).toBe(false);
        expect(events[0]).toMatchObject({ type: "paused", text: T.openFailedText("PEARL", "long") });
        expect(h.pushes.map((p) => p.event.type)).toEqual(["paused"]);
        const json = (await h.engine.list(OWNER))[0]!;
        expect(json.stats).toEqual({ pnlUsd: 0, pnlTodayUsd: 0, trades: 0, wins: 0, openPositions: 0 });
    });

    it("an unsettled signature stays 'opening' (credit held) until the account shows the position", async () => {
        const h = liveSetup(5);
        h.broker.openStatus = "unknown";
        const agent = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(agent.id);
        expect(rows(h).map((p) => p.status)).toEqual(["opening"]);
        expect(points(h)).toBe(4);
        expect((await feed(h, agent.id)).map((e) => e.type)).toEqual(["started"]);
        expect((await h.engine.list(OWNER))[0]!.positions).toEqual([]);

        // Next tick: still no signature status, but our position is on Phoenix.
        h.clock.now = NOW + MIN;
        await h.engine.tickAgent(agent.id);
        expect(rows(h)[0]).toMatchObject({ status: "open", traderAccount: "0:1", openTx: "open-1" });
        expect((await feed(h, agent.id))[0]!.type).toBe("opened");
    });

    it("an order whose send failed without a signature is refunded once it can no longer land", async () => {
        const h = liveSetup(5);
        h.broker.sendLost = true;
        const agent = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(agent.id);
        expect(rows(h).map((p) => [p.status, p.openTx])).toEqual([["opening", null]]);
        expect(points(h)).toBe(4);

        h.clock.now = NOW + 2 * MIN;
        await h.engine.tickAgent(agent.id);
        expect(rows(h)[0]!.status).toBe("opening");

        h.clock.now = NOW + 4 * MIN;
        await h.engine.tickAgent(agent.id);
        expect(rows(h)[0]!.status).toBe("failed");
        expect(points(h)).toBe(5);
        const json = (await h.engine.list(OWNER))[0]!;
        expect(json).toMatchObject({ status: "paused", pausedReason: "error" });
        expect(json.lastEvent?.text).toBe(T.openLostText("PEARL", "long"));
        expect(h.pushes.at(-1)!.event.type).toBe("paused");
    });

    it("an order whose send failed but landed is adopted, not refunded", async () => {
        const h = liveSetup(5);
        h.broker.sendLost = true;
        h.broker.lostLands = true;
        const agent = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(agent.id);
        h.clock.now = NOW + MIN;
        await h.engine.tickAgent(agent.id);
        expect(rows(h)[0]).toMatchObject({ status: "open", traderAccount: "0:1" });
        expect(points(h)).toBe(4);
    });

    it("a stopped agent's unsettled order is still settled by the runner", async () => {
        const h = liveSetup(5);
        h.broker.sendLost = true;
        const agent = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(agent.id);
        await h.engine.stop(OWNER, agent.id, true);
        h.clock.now = NOW + 4 * MIN;
        await h.engine.tick();
        expect(rows(h)[0]!.status).toBe("failed");
        expect(points(h)).toBe(5);
        expect((await h.store.getAgent(agent.id))!.status).toBe("stopped");
    });
});

describe("item 4: closes", () => {
    async function openLive() {
        const h = liveSetup(5);
        const agent = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(agent.id);
        expect(rows(h)[0]!.status).toBe("open");
        return { h, agent };
    }

    it("never sends a second close while the last one is unsettled, and keeps its signature", async () => {
        const { h, agent } = await openLive();
        h.broker.closeStatus = "unknown";
        h.clock.now = NOW + 24 * H + MIN; // Scout's 24-hour time stop
        await h.engine.tickAgent(agent.id);
        expect(h.broker.closes).toHaveLength(1);
        expect(rows(h)[0]).toMatchObject({ status: "open", closeTx: "close-1", closeReason: "time" });
        expect(rows(h)[0]!.closeSentAt).not.toBeNull();

        for (const m of [2, 3]) {
            h.clock.now = NOW + 24 * H + m * MIN;
            await h.engine.tickAgent(agent.id);
        }
        expect(h.broker.closes).toHaveLength(1);

        // The first close is confirmed failed: now, and only now, it is sent again.
        h.broker.statuses.set("close-1", "failed");
        h.broker.closeStatus = "confirmed";
        h.clock.now = NOW + 24 * H + 4 * MIN;
        await h.engine.tickAgent(agent.id);
        expect(h.broker.closes).toHaveLength(2);
        expect(rows(h)[0]).toMatchObject({ status: "closed", closeReason: "time", closeTx: "close-2", closeSentAt: null });
        expect((await feed(h, agent.id))[0]).toMatchObject({ type: "closed", data: { reason: "time", txSignature: "close-2" } });
    });

    it("an unsettled close that landed is booked from the chain, never sent again", async () => {
        const { h, agent } = await openLive();
        h.broker.closeStatus = "unknown";
        h.clock.now = NOW + 24 * H + MIN;
        await h.engine.tickAgent(agent.id);
        // It lands; its status is still unknown to the RPC.
        h.broker.landClose({ symbol: "PEARL", side: "long" });
        h.clock.now = NOW + 24 * H + 2 * MIN;
        await h.engine.tickAgent(agent.id);
        expect(h.broker.closes).toHaveLength(1);
        expect(rows(h)[0]).toMatchObject({ status: "closed", closeReason: "time", closeTx: "close-1" });
    });

    it("run end waits for an unsettled close instead of retrying it", async () => {
        const h = liveSetup(5);
        const agent = await h.engine.create(OWNER, { ...liveScout, runFor: "1d" });
        await h.engine.tickAgent(agent.id);
        h.broker.closeStatus = "unknown";
        h.clock.now = NOW + 24 * H + MIN;
        await h.engine.tickAgent(agent.id);
        h.clock.now = NOW + 24 * H + 2 * MIN;
        await h.engine.tickAgent(agent.id);
        expect(h.broker.closes).toHaveLength(1);
        expect((await h.store.getAgent(agent.id))!.status).toBe("running");

        h.broker.statuses.set("close-1", "confirmed");
        h.broker.landClose({ symbol: "PEARL", side: "long" });
        h.clock.now = NOW + 24 * H + 3 * MIN;
        await h.engine.tickAgent(agent.id);
        expect((await h.store.getAgent(agent.id))!.status).toBe("ended");
        expect(h.broker.closes).toHaveLength(1);
    });

    it("reads the account fresh before a close: a position already gone is booked, not closed again", async () => {
        const { h, agent } = await openLive();
        h.broker.chain = []; // its stop fired a moment ago
        h.clock.now = NOW + 30 * MIN;
        const reads = h.broker.accountReads;
        const stopped = await h.engine.stop(OWNER, agent.id, true);
        expect(h.broker.accountReads).toBeGreaterThan(reads);
        expect(h.broker.closes).toHaveLength(0);
        expect(rows(h)[0]).toMatchObject({ status: "closed", closeReason: "stop" });
        expect(stopped.positions).toEqual([]);
    });
});

describe("item 5: only the agent's own Phoenix position", () => {
    it("refuses to open a market the owner already holds, and says why", async () => {
        const h = liveSetup(5);
        h.broker.chain = [{ symbol: "PEARL", side: "short", size: 3, entryPrice: 101, account: "0:0" }];
        const agent = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(agent.id);
        expect(h.broker.opens).toHaveLength(0);
        expect(points(h)).toBe(5);
        expect(rows(h)).toHaveLength(0);
        expect((await feed(h, agent.id))[0]).toMatchObject({ type: "skipped", text: T.skippedText("PEARL", "long", "owner_holds") });
        expect(T.skippedText("PEARL", "long", "owner_holds")).toBe(
            "PEARL set up a long, but you already hold PEARL on Phoenix (your own trade, a copy or another agent), so I left it alone."
        );
    });

    it("refuses a market another of the owner's agents is trading, before Phoenix shows it", async () => {
        const h = liveSetup(5);
        h.broker.openStatus = "unknown";
        const first = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(first.id);
        expect(rows(h)[0]!.status).toBe("opening");
        h.broker.chain = []; // Phoenix is slow to show the first order
        const second = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(second.id);
        expect(h.broker.opens).toHaveLength(1);
        expect((await feed(h, second.id))[0]!.text).toBe(T.skippedText("PEARL", "long", "owner_holds"));
    });

    it("tracks the account it opened: another position on the same market doesn't keep it alive or get closed", async () => {
        const h = liveSetup(5);
        const agent = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(agent.id);
        const pos = rows(h)[0]!;
        expect(pos.traderAccount).toBe("0:1");

        // The owner opens PEARL long by hand (cross account); the agent's own position takes its profit.
        h.broker.chain = [{ symbol: "PEARL", side: "long", size: 9, entryPrice: 103, account: "0:0" }];
        h.market.marks.set("PEARL", pos.takeProfitPrice!);
        h.clock.now = NOW + 10 * MIN;
        await h.engine.tickAgent(agent.id);
        expect(h.store.positionRows.get(pos.id)).toMatchObject({ status: "closed", closeReason: "take_profit" });
        expect(h.broker.closes).toHaveLength(0);
    });

    it("closes its own position at its on-chain size, not the owner's other one", async () => {
        const h = liveSetup(5);
        const agent = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(agent.id);
        h.broker.chain = [
            { symbol: "PEARL", side: "long", size: 9, entryPrice: 103, account: "0:0" },
            { symbol: "PEARL", side: "long", size: 0.58, entryPrice: 102.4, account: "0:1" },
        ];
        h.clock.now = NOW + 30 * MIN;
        await h.engine.tickAgent(agent.id);
        expect(rows(h)[0]!.entryPrice).toBe(102.4);
        await h.engine.stop(OWNER, agent.id, true);
        expect(h.broker.closes.map((c) => c.quantity)).toEqual([0.58]);
    });
});

describe("item 6: an error pause is pushed", () => {
    it("pushes the pause with a plain reason", async () => {
        const h = liveSetup(5);
        h.broker.failOpen = true;
        const agent = await h.engine.create(OWNER, liveScout);
        await h.engine.tickAgent(agent.id);
        expect(h.pushes.map((p) => [p.event.type, p.event.text])).toEqual([["paused", T.openErrorText("PEARL", "long", true)]]);

        // Trading switched off on the server: also pushed.
        const off = harness({ now: NOW, live: false });
        await off.store.insertAgent({ ...(await h.store.getAgent(agent.id))!, status: "running", pausedReason: null });
        await off.engine.tickAgent(agent.id);
        expect(off.pushes.map((p) => [p.event.type, p.event.text])).toEqual([["paused", T.liveDisabledText()]]);
    });
});

describe("item 7: budgets", () => {
    it("caps every agent's budget at $10,000", async () => {
        const h = liveSetup(5);
        await expectAgentError(h.engine.create(OWNER, { ...liveScout, mode: "practice", budgetUsd: 10_001 }), "budget_too_large", 400);
        const practice = await h.engine.create(OWNER, { ...liveScout, mode: "practice", budgetUsd: 10_000 });
        await expectAgentError(h.engine.patch(OWNER, practice.id, { budgetUsd: 20_000 }), "budget_too_large", 400);
    });

    it("checks a live budget against free Phoenix collateral plus wallet USDC at hire, raise and resume", async () => {
        const h = liveSetup(5);
        h.broker.freeCollateralUsd = 50;
        h.broker.wallet = 20;
        const err = await expectAgentError(h.engine.create(OWNER, liveScout), "insufficient_funds", 409);
        expect(err.message).toBe("Your Phoenix account and wallet have $70 free, short of the $100 this budget needs. Add funds or lower the budget.");
        h.broker.wallet = null;
        expect((await expectAgentError(h.engine.create(OWNER, liveScout), "insufficient_funds", 409)).message).toBe(
            "Your Phoenix account has $50 free, short of the $100 this budget needs. Add funds or lower the budget."
        );
        h.broker.chain = null;
        await expectAgentError(h.engine.create(OWNER, liveScout), "balance_unavailable", 503);

        h.broker.chain = [];
        h.broker.freeCollateralUsd = 100;
        const agent = await h.engine.create(OWNER, liveScout);
        await expectAgentError(h.engine.patch(OWNER, agent.id, { budgetUsd: 150 }), "insufficient_funds", 409);
        expect((await h.engine.patch(OWNER, agent.id, { budgetUsd: 90 })).budgetUsd).toBe(90);

        await h.engine.pause(OWNER, agent.id);
        h.broker.freeCollateralUsd = 10;
        await expectAgentError(h.engine.resume(OWNER, agent.id), "insufficient_funds", 409);
        h.broker.freeCollateralUsd = 90;
        expect((await h.engine.resume(OWNER, agent.id)).status).toBe("running");
    });
});

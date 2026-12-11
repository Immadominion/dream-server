import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { breakout, D, dailyCloses, dailyRise, fromCloses, H, quiet, T0 } from "./__fixtures__/candles.js";
import { harness, type Harness } from "./__fixtures__/fakes.js";
import { AgentError, type CreateInput } from "./engine.js";
import { atr, last } from "./indicators.js";
import { RosterService } from "./roster.js";
import type { AgentEventJson } from "./types.js";

const OWNER = "Fq1Yxq3kzt5r3zKcLz2Dz6Y7mJvYb1Xh8WbJ3qQ9JpXo";
/** breakout() has 80 candles from T0; the last one closed at T0 + 80h. */
const NOW = T0 + 80 * H + 5 * 60_000;

const scoutInput: CreateInput = { kind: "scout", mode: "practice", budgetUsd: 100, risk: 3, runFor: "open", confirmTrades: false };
const carryInput: CreateInput = { kind: "carry", mode: "practice", budgetUsd: 100, risk: 3, runFor: "open", confirmTrades: false };

async function feed(h: Harness, id: string): Promise<AgentEventJson[]> {
    return h.engine.events(OWNER, id, undefined, 50);
}

function scoutSetup(opts: { live?: boolean; builderFeeBps?: number } = {}) {
    const h = harness({ now: NOW, ...opts });
    h.market.scoutList = ["PEARL"];
    h.market.candles.set("PEARL", breakout());
    h.market.marks.set("PEARL", 102.5);
    return h;
}

function carrySetup(symbols = ["BTC"], spread = 0.3) {
    const h = harness({ now: NOW });
    h.market.majorsList = symbols;
    for (const s of symbols) {
        h.market.candles.set(s, fromCloses(quiet(80), { spread }));
        h.market.marks.set(s, 100);
        h.market.fundings.set(s, 0.02);
    }
    return h;
}

async function expectAgentError(p: Promise<unknown>, code: string, status: number) {
    const err = await p.then(
        () => null,
        (e) => e
    );
    expect(err).toBeInstanceOf(AgentError);
    expect((err as AgentError).code).toBe(code);
    expect((err as AgentError).status).toBe(status);
}

describe("practice: open, bracket exits, limits", () => {
    it("opens at the Phoenix mark with the risk-3 size and the ATR bracket", async () => {
        const h = scoutSetup();
        const agent = await h.engine.create(OWNER, scoutInput);
        expect(agent).toMatchObject({ kind: "scout", name: "Scout", mode: "practice", status: "running", risk: 3, budgetUsd: 100, endsAt: null });
        expect(agent.lastEvent?.type).toBe("started");

        await h.engine.tickAgent(agent.id);
        const a = last(atr(breakout(), 14));
        const [pos] = (await h.engine.list(OWNER))[0]!.positions;
        // PEARL allows 3× at most; risk 3 = 3×, 20% of $100 = $20 collateral, $60 size.
        expect(pos).toMatchObject({ symbol: "PEARL", side: "long", sizeUsd: 60, collateralUsd: 20, leverage: 3, entryPrice: 102.5 });
        expect(pos!.stopPrice).toBeCloseTo(102.5 - 1.5 * a, 9);
        expect(pos!.takeProfitPrice).toBeCloseTo(102.5 + 3 * a, 9);
        // Entry fee: $60 × 3.5 bps = $0.021 → P&L at the entry mark −$0.02.
        expect(pos!.pnlUsd).toBe(-0.02);

        const events = await feed(h, agent.id);
        expect(events.map((e) => e.type)).toEqual(["opened", "started"]);
        expect(events[0]!.text).toMatch(/^PEARL is heating up and broke its high of the last day on 3\.0× its usual volume\. I went long \$20 at 3×\. Stop \$\d+\.\d\d, target \$\d+\.\d\d\.$/);
        expect(events[0]!.data).toMatchObject({ symbol: "PEARL", side: "long", sizeUsd: 60, leverage: 3, entryPrice: 102.5 });
        expect(h.pushes.map((p) => p.event.type)).toEqual(["opened"]);

        // The same candle is not read twice.
        await h.engine.tickAgent(agent.id);
        expect((await feed(h, agent.id)).length).toBe(2);
    });

    it("closes at the target, net of taker and builder fees", async () => {
        const h = scoutSetup({ builderFeeBps: 2 });
        const agent = await h.engine.create(OWNER, scoutInput);
        await h.engine.tickAgent(agent.id);
        const pos = [...h.store.positionRows.values()][0]!;
        h.market.marks.set("PEARL", pos.takeProfitPrice + 0.01);
        h.clock.now += 10 * 60_000;
        await h.engine.tickAgent(agent.id);

        const closed = h.store.positionRows.get(pos.id)!;
        const qty = 60 / 102.5;
        const fees = 60 * 5.5e-4 + qty * pos.takeProfitPrice * 5.5e-4;
        expect(closed.status).toBe("closed");
        expect(closed.closeReason).toBe("take_profit");
        expect(closed.exitPrice).toBe(pos.takeProfitPrice);
        expect(closed.pnlUsd).toBeCloseTo(qty * (pos.takeProfitPrice - 102.5) - fees, 9);

        const json = (await h.engine.list(OWNER))[0]!;
        expect(json.stats).toMatchObject({ trades: 1, wins: 1, openPositions: 0 });
        expect(json.positions).toEqual([]);
        expect(json.lastEvent?.type).toBe("closed");
        expect(json.lastEvent?.text).toMatch(/^PEARL hit my target at \$\d+\.\d\d\. I closed the long for a \$\d+\.\d\d gain after fees\.$/);
        expect(json.lastEvent?.data.reason).toBe("take_profit");
        expect(h.pushes.map((p) => p.event.type)).toEqual(["opened", "closed"]);
    });

    it("waits 2 hours after a stop-out on that market and says so once", async () => {
        const h = scoutSetup();
        const agent = await h.engine.create(OWNER, scoutInput);
        await h.engine.tickAgent(agent.id);
        const pos = [...h.store.positionRows.values()][0]!;
        h.market.marks.set("PEARL", pos.stopPrice - 0.05);
        h.clock.now += 5 * 60_000;
        await h.engine.tickAgent(agent.id);
        expect(h.store.positionRows.get(pos.id)!.closeReason).toBe("stop");

        // A second breakout candle closes within the hour.
        const next = { time: T0 + 80 * H, open: 102, high: 104.2, low: 101.8, close: 104, volume: 400 };
        h.market.candles.set("PEARL", [...breakout(), next]);
        h.market.marks.set("PEARL", 104);
        h.clock.now = T0 + 81 * H + 60_000;
        await h.engine.tickAgent(agent.id);
        const events = await feed(h, agent.id);
        expect(events[0]!.type).toBe("skipped");
        expect(events[0]!.text).toBe("PEARL set up a long, but I was stopped out there less than 2 hours ago, so I'm waiting.");
        expect(h.store.positionRows.size).toBe(1);
        expect(h.pushes.some((p) => p.event.type === "skipped")).toBe(false);
    });

    it("holds at most 3 positions, one per market", async () => {
        const h = carrySetup(["BTC", "ETH", "SOL", "HYPE"]);
        const agent = await h.engine.create(OWNER, carryInput);
        await h.engine.tickAgent(agent.id);
        const open = [...h.store.positionRows.values()];
        expect(open.map((p) => `${p.symbol} ${p.side}`)).toEqual(["BTC short", "ETH short", "SOL short"]);
        const events = await feed(h, agent.id);
        expect(events[0]).toMatchObject({ type: "skipped", text: "HYPE set up a short, but I already hold 3 positions, my limit. I let it go." });
    });

    it("stops at 6 opens in a UTC day", async () => {
        const h = carrySetup(["BTC"]);
        const agent = await h.engine.create(OWNER, carryInput);
        const series = fromCloses(quiet(90));
        for (let i = 0; i < 7; i += 1) {
            // One new closed candle an hour; each trade is closed by its time stop... or by hand here.
            h.market.candles.set("BTC", series.slice(0, 80 + i));
            h.clock.now = T0 + (80 + i) * H + 60_000;
            await h.engine.tickAgent(agent.id);
            for (const p of h.store.positionRows.values()) {
                if (p.status === "open") await h.store.updatePosition(p.id, { status: "closed", closedAt: new Date(h.clock.now), pnlUsd: 0, closeReason: "user" });
            }
        }
        // Opens at 08:00–13:00 UTC on 13 Dec: six, then the limit.
        expect(h.store.positionRows.size).toBe(6);
        expect((await feed(h, agent.id))[0]!.text).toBe("BTC set up a short, but I've opened 6 trades today, my daily limit. I let it go.");
    });
});

describe("time stops, funding exit, daily loss, run end", () => {
    it("closes on the time stop and on Carry's funding exit", async () => {
        const h = carrySetup(["BTC", "ETH"]);
        const agent = await h.engine.create(OWNER, carryInput);
        await h.engine.tickAgent(agent.id);
        expect([...h.store.positionRows.values()].filter((p) => p.status === "open").length).toBe(2);

        h.market.fundings.set("ETH", 0.003);
        h.clock.now += 30 * 60_000;
        await h.engine.tickAgent(agent.id);
        const eth = [...h.store.positionRows.values()].find((p) => p.symbol === "ETH")!;
        expect(eth.status).toBe("closed");
        expect(eth.closeReason).toBe("time");
        expect((await feed(h, agent.id))[0]!.text).toMatch(/^Funding on ETH cooled to 0\.0030% an hour, so I closed the short at \$100\.00 for a \$0\.\d\d (gain|loss) after fees\.$/);

        h.clock.now = NOW + 24 * H + 60_000;
        await h.engine.tickAgent(agent.id);
        const btc = [...h.store.positionRows.values()].find((p) => p.symbol === "BTC")!;
        expect(btc.closeReason).toBe("time");
        expect((await feed(h, agent.id)).find((e) => e.type === "closed")!.text).toMatch(/^My 24-hour time limit on BTC ran out/);
        // Practice accrues funding: a short at +0.02%/h for 24h on $60 receives about $0.29.
        expect(btc.fundingUsd).toBeCloseTo(60 * 0.0002 * 24, 2);
    });

    it("pauses new entries at the daily loss cap and resumes at 00:00 UTC", async () => {
        // Wide candles: ATR ≈ 7.5, so the stop sits ~18.6% away (still 3× under the safety rule's 20%)
        // and the $100 daily loss shows up first.
        const h = carrySetup(["BTC"], 3.6);
        const agent = await h.engine.create(OWNER, { ...carryInput, budgetUsd: 1000, risk: 3 });
        await h.engine.tickAgent(agent.id);
        const pos = [...h.store.positionRows.values()][0]!;
        expect(pos.leverage).toBe(3);
        expect(pos.sizeUsd).toBeCloseTo(600, 9); // 20% × 3×
        expect(pos.stopPrice).toBeGreaterThan(118);

        h.market.marks.set("BTC", 117.5); // short loses 17.5% of $600 = $105 > $100 cap
        h.clock.now += 20 * 60_000;
        await h.engine.tickAgent(agent.id);
        let json = (await h.engine.list(OWNER))[0]!;
        expect(json.status).toBe("paused");
        expect(json.pausedReason).toBe("daily_loss");
        expect(json.stats.pnlTodayUsd).toBeLessThan(-100);
        expect(json.lastEvent?.text).toMatch(/^I'm \$10\d\.\d\d down today, at my \$100 daily loss limit\. I'll stop opening trades until 00:00 UTC\.$/);
        expect(h.pushes.at(-1)!.event.type).toBe("paused");
        await expectAgentError(h.engine.resume(OWNER, agent.id), "daily_loss", 409);

        // The next UTC day: summary, then trading again; the carried loss is not today's.
        h.clock.now = Date.UTC(2026, 11, 14, 0, 1);
        await h.engine.tickAgent(agent.id);
        json = (await h.engine.list(OWNER))[0]!;
        expect(json.status).toBe("running");
        expect(json.stats.pnlTodayUsd).toBe(0);
        const types = (await feed(h, agent.id)).map((e) => e.type);
        expect(types.slice(0, 2)).toEqual(["resumed", "daily_summary"]);
        expect((await feed(h, agent.id))[1]!.text).toBe("Yesterday I closed no trades. I hold 1 open position.");
    });

    it("closes everything and ends when the run is over", async () => {
        const h = scoutSetup();
        const agent = await h.engine.create(OWNER, { ...scoutInput, runFor: "1d" });
        expect(agent.endsAt).toBe(new Date(NOW + 24 * H).toISOString());
        h.clock.now += 30 * 60_000;
        await h.engine.tickAgent(agent.id);
        h.clock.now = NOW + 24 * H + 60_000;
        await h.engine.tickAgent(agent.id);
        const json = (await h.engine.list(OWNER))[0]!;
        expect(json.status).toBe("ended");
        expect(json.positions).toEqual([]);
        const events = await feed(h, agent.id);
        expect(events[0]!.type).toBe("ended");
        expect(events[0]!.text).toMatch(/^My 1-day run is over\. I made 1 trade and finished (up|down) \$\d+\.\d\d after fees\.$/);
        expect(events[1]!.data.reason).toBe("run_ended");
        expect(h.pushes.map((p) => p.event.type)).toEqual(["opened", "closed", "ended"]);
    });
});

describe("ask before each trade", () => {
    it("proposes, and opens only when approved", async () => {
        const h = scoutSetup();
        const agent = await h.engine.create(OWNER, { ...scoutInput, confirmTrades: true });
        await h.engine.tickAgent(agent.id);
        expect(h.store.positionRows.size).toBe(0);
        const [proposal] = await feed(h, agent.id);
        expect(proposal!.type).toBe("proposal");
        expect(proposal!.data).toMatchObject({ symbol: "PEARL", side: "long", proposalStatus: "pending", expiresAt: new Date(h.clock.now + 600_000).toISOString() });
        expect(proposal!.text).toMatch(/I'd go long \$20 at 3× with a stop at .* Approve within 10 minutes\?$/);
        expect(h.pushes.map((p) => p.event.type)).toEqual(["proposal"]);

        h.clock.now += 3 * 60_000;
        h.market.marks.set("PEARL", 103);
        const approved = await h.engine.approve(OWNER, agent.id, proposal!.id);
        expect(approved.data.proposalStatus).toBe("approved");
        const pos = [...h.store.positionRows.values()][0]!;
        expect(pos.entryPrice).toBe(103);
        // The bracket keeps its distances from the new fill.
        expect(pos.stopPrice).toBeCloseTo(103 - (proposal!.data.entryPrice! - proposal!.data.stopPrice!), 9);
        expect((await feed(h, agent.id))[0]!.text).toMatch(/^You approved it\. I went long \$20 at 3×\./);
        await expectAgentError(h.engine.approve(OWNER, agent.id, proposal!.id), "proposal_closed", 409);
    });

    it("expires after 10 minutes, and declines on request", async () => {
        const h = scoutSetup();
        const agent = await h.engine.create(OWNER, { ...scoutInput, confirmTrades: true });
        await h.engine.tickAgent(agent.id);
        const [proposal] = await feed(h, agent.id);
        h.clock.now += 10 * 60_000 + 1;
        await h.engine.tickAgent(agent.id);
        const events = await feed(h, agent.id);
        expect(events[0]).toMatchObject({ type: "proposal_expired", text: "You didn't answer within 10 minutes, so I let the PEARL long go." });
        expect(events.find((e) => e.id === proposal!.id)!.data.proposalStatus).toBe("expired");
        await expectAgentError(h.engine.approve(OWNER, agent.id, proposal!.id), "proposal_closed", 409);

        const h2 = scoutSetup();
        const a2 = await h2.engine.create(OWNER, { ...scoutInput, confirmTrades: true });
        await h2.engine.tickAgent(a2.id);
        const [p2] = await feed(h2, a2.id);
        expect((await h2.engine.decline(OWNER, a2.id, p2!.id)).data.proposalStatus).toBe("declined");
        expect(h2.store.positionRows.size).toBe(0);
    });
});

describe("live", () => {
    it("is refused while AGENT_LIVE_ENABLED is off", async () => {
        const h = scoutSetup();
        await expectAgentError(h.engine.create(OWNER, { ...scoutInput, mode: "live" }), "live_unavailable", 503);
    });

    it("needs a delegated wallet and credits", async () => {
        const h = scoutSetup({ live: true });
        await expectAgentError(h.engine.create(OWNER, { ...scoutInput, mode: "live" }), "needs_delegation", 409);
        h.store.followers.set(OWNER, { privyWalletId: "privy-1", signerStatus: "active", points: 0 });
        await expectAgentError(h.engine.create(OWNER, { ...scoutInput, mode: "live" }), "no_credits", 402);
    });

    it("opens an isolated order with collateral and an on-chain bracket, spending 1 credit", async () => {
        const h = scoutSetup({ live: true });
        h.store.followers.set(OWNER, { privyWalletId: "privy-1", signerStatus: "active", points: 1 });
        const agent = await h.engine.create(OWNER, { ...scoutInput, mode: "live" });
        await h.engine.tickAgent(agent.id);
        expect(h.broker.opens).toHaveLength(1);
        const order = h.broker.opens[0]!;
        expect(order).toMatchObject({ owner: OWNER, privyWalletId: "privy-1", symbol: "PEARL", side: "long", collateralUsd: 20 });
        expect(order.quantity).toBeCloseTo(60 / 102.5, 12);
        expect(order.stopPrice).toBeLessThan(102.5);
        expect(order.takeProfitPrice).toBeGreaterThan(102.5);
        expect(h.store.followers.get(OWNER)!.points).toBe(0);
        expect((await feed(h, agent.id))[0]!.data.txSignature).toBe("open-1");

        // The on-chain take profit fires: the position leaves the chain.
        const pos = [...h.store.positionRows.values()][0]!;
        h.broker.chain = [];
        h.market.marks.set("PEARL", pos.takeProfitPrice);
        h.clock.now += 5 * 60_000;
        await h.engine.tickAgent(agent.id);
        const closed = h.store.positionRows.get(pos.id)!;
        expect(closed).toMatchObject({ status: "closed", closeReason: "take_profit", exitPrice: pos.takeProfitPrice });
        expect(h.broker.closes).toHaveLength(0);

        // Out of credits: the next setup pauses the agent.
        const next = { time: T0 + 80 * H, open: 102, high: 104.2, low: 101.8, close: 104, volume: 400 };
        h.market.candles.set("PEARL", [...breakout(), next]);
        h.clock.now = T0 + 81 * H + 60_000;
        await h.engine.tickAgent(agent.id);
        const json = (await h.engine.list(OWNER))[0]!;
        expect(json).toMatchObject({ status: "paused", pausedReason: "no_credits" });
        expect(json.lastEvent?.text).toBe("I'm out of credits, so I've paused. Each live trade costs 1 credit.");
        expect(h.pushes.at(-1)!.event.type).toBe("paused");
        expect(h.broker.opens).toHaveLength(1);
    });

    it("pauses with an error when the order fails, and closes time stops on Phoenix", async () => {
        const h = scoutSetup({ live: true });
        h.store.followers.set(OWNER, { privyWalletId: "privy-1", signerStatus: "active", points: 5 });
        h.broker.failOpen = true;
        const agent = await h.engine.create(OWNER, { ...scoutInput, mode: "live" });
        await h.engine.tickAgent(agent.id);
        let json = (await h.engine.list(OWNER))[0]!;
        expect(json).toMatchObject({ status: "paused", pausedReason: "error" });
        expect(json.lastEvent?.text).toBe("I couldn't place the PEARL long order, so I've paused to be safe. Resume me to try again.");
        expect(h.store.followers.get(OWNER)!.points).toBe(5);

        const h2 = scoutSetup({ live: true });
        h2.store.followers.set(OWNER, { privyWalletId: "privy-1", signerStatus: "active", points: 5 });
        const a2 = await h2.engine.create(OWNER, { ...scoutInput, mode: "live" });
        await h2.engine.tickAgent(a2.id);
        h2.clock.now = NOW + 24 * H + 60_000;
        await h2.engine.tickAgent(a2.id);
        expect(h2.broker.closes).toEqual([
            { owner: OWNER, privyWalletId: "privy-1", symbol: "PEARL", side: "long", quantity: 60 / 102.5, clientId: [...h2.store.positionRows.keys()][0] },
        ]);
        json = (await h2.engine.list(OWNER))[0]!;
        expect(json.lastEvent?.data).toMatchObject({ reason: "time", txSignature: "close-1" });
    });
});

describe("user actions and the roster", () => {
    it("validates create and patch, pauses, resumes and stops", async () => {
        const h = scoutSetup();
        await expectAgentError(h.engine.create(OWNER, { ...scoutInput, budgetUsd: 9.99 }), "budget_too_small", 400);
        await expectAgentError(h.engine.create(OWNER, { ...scoutInput, kind: "copy" }), "invalid_request", 400);
        for (let i = 0; i < 5; i += 1) await h.engine.create(OWNER, scoutInput);
        await expectAgentError(h.engine.create(OWNER, scoutInput), "too_many_agents", 409);

        const [first] = await h.engine.list(OWNER);
        await h.engine.tickAgent(first!.id);
        const paused = await h.engine.pause(OWNER, first!.id);
        expect(paused).toMatchObject({ status: "paused", pausedReason: "user" });
        expect(h.pushes.filter((p) => p.event.type === "paused")).toHaveLength(0);
        expect((await h.engine.resume(OWNER, first!.id)).status).toBe("running");

        const patched = await h.engine.patch(OWNER, first!.id, { budgetUsd: 250, risk: 5, runFor: "3d", confirmTrades: true });
        expect(patched).toMatchObject({ budgetUsd: 250, risk: 5, runFor: "3d", confirmTrades: true, endsAt: new Date(h.clock.now + 72 * H).toISOString() });
        await expectAgentError(h.engine.patch(OWNER, first!.id, { budgetUsd: 5 }), "budget_too_small", 400);

        const stopped = await h.engine.stop(OWNER, first!.id, true);
        expect(stopped).toMatchObject({ status: "stopped", positions: [] });
        const events = await feed(h, first!.id);
        expect(events[0]!.text).toMatch(/^You stopped me\. I closed 1 position\. I finished (up|down) \$\d+\.\d\d after fees\.$/);
        expect(events[1]!.data.reason).toBe("user");
        expect(h.pushes.filter((p) => p.event.type === "closed")).toHaveLength(0);
        await expectAgentError(h.engine.pause(OWNER, first!.id), "invalid_state", 409);

        // Kept for 7 days, then dropped from the list; other wallets never see it.
        expect((await h.engine.list(OWNER)).some((a) => a.id === first!.id)).toBe(true);
        h.clock.now += 7 * 24 * H + 1;
        expect((await h.engine.list(OWNER)).some((a) => a.id === first!.id)).toBe(false);
        await expectAgentError(h.engine.events("someone-else", first!.id, undefined, 10), "not_found", 404);
    });

    it("runs one house agent per hireable kind, retires the house Snap, and gates live on the record", async () => {
        const h = scoutSetup();
        // A house Snap from before Revision 1, holding a practice position.
        await h.store.insertAgent({
            id: "old-snap",
            ownerWallet: "house",
            kind: "reversion",
            name: "Snap",
            mode: "practice",
            status: "running",
            pausedReason: null,
            risk: 3,
            budgetUsd: 1000,
            runFor: "open",
            endsAt: null,
            confirmTrades: false,
            isHouse: true,
            evalState: {},
            pausedUntil: null,
            lastSummaryDay: null,
            finishedAt: null,
            createdAt: new Date(NOW - 5 * 24 * H),
            updatedAt: new Date(NOW - 5 * 24 * H),
        } as never);
        await h.store.insertPosition({
            id: "snap-p",
            agentId: "old-snap",
            symbol: "PEARL",
            side: "long",
            status: "open",
            sizeUsd: 60,
            quantity: 60 / 100,
            collateralUsd: 20,
            leverage: 3,
            entryPrice: 100,
            stopPrice: 95,
            takeProfitPrice: 110,
            holdUntil: new Date(NOW + 12 * H),
            openedAt: new Date(NOW - H),
        } as never);
        await h.engine.ensureHouseAgents();
        await h.engine.ensureHouseAgents();
        const house = await h.store.houseAgents();
        expect(house.filter((a) => a.status === "running").map((a) => a.kind).sort()).toEqual(["carry", "scout", "trend"]);
        expect(house.find((a) => a.kind === "reversion")!.status).toBe("stopped");
        expect((await h.store.positions(["old-snap"]))[0]).toMatchObject({ status: "closed", closeReason: "user", exitPrice: 102.5 });
        expect(house.filter((a) => a.kind !== "reversion").every((a) => a.budgetUsd === 1000 && a.risk === 3 && a.mode === "practice")).toBe(true);
        expect(await h.engine.list("house")).toEqual([]);

        const dir = mkdtempSync(join(tmpdir(), "agents-bt-"));
        const file = join(dir, "bt.json");
        writeFileSync(
            file,
            JSON.stringify({
                generatedAt: "2026-12-11T00:00:00Z",
                period: { start: "2018-02-18T00:00:00Z", end: "2026-12-11T00:00:00Z", days: 3218 },
                agents: {
                    trend: { netReturnPct: 12.4, trades: 41, winRatePct: 39.02, maxDrawdownPct: 7.5, days: 3218, label: "Backtest on BTC, ETH and SOL, Feb 2018 to Dec 2026" },
                    // Positive, but under 2 years: not enough for live.
                    carry: { netReturnPct: 1.5, trades: 9, winRatePct: 50, maxDrawdownPct: 2, days: 400, curve: Array.from({ length: 60 }, (_, i) => (i === 59 ? 1.5 : i / 100)) },
                    // Retired: never listed.
                    reversion: { netReturnPct: 5, trades: 9, winRatePct: 50, maxDrawdownPct: 2, days: 3218 },
                },
                notes: { scout: "No backtest: there's no record of which coins were trending in the past." },
            })
        );
        const roster = new RosterService(h.store, file, () => h.clock.now);
        let list = await roster.roster();
        expect(list.map((r) => r.name)).toEqual(["Rider", "Scout", "Carry", "Shadow"]);
        // Backtest rows carry their curve through; a row without one has none.
        expect(list[0]!.record!.curve).toBeUndefined();
        expect(list[2]!.record!.curve).toHaveLength(60);
        expect(list[2]!.record!.curve!.at(-1)).toBe(1.5);
        expect(list[0]!).toMatchObject({
            record: { source: "backtest", days: 3218, netReturnPct: 12.4, trades: 41, winRatePct: 39.02, maxDrawdownPct: 7.5 },
            recordNote: "Backtest on BTC, ETH and SOL, Feb 2018 to Dec 2026",
            liveAllowed: true,
            liveBlockedReason: null,
        });
        // Scout has no honest backtest; the house agent started today.
        expect(list[1]!).toMatchObject({
            record: null,
            recordNote: "No backtest: there's no record of which coins were trending in the past. Practice record builds from today.",
            liveAllowed: false,
            liveBlockedReason: "Practice only until its record is positive after fees.",
        });
        expect(list[2]!).toMatchObject({ recordNote: "Backtest over 400 days, net of fees.", liveAllowed: false });
        expect(list[3]!).toMatchObject({ record: null, recordNote: "Depends on the trader you copy.", liveAllowed: true, liveBlockedReason: null });
        expect(await roster.liveGate("copy")).toEqual({ allowed: true, reason: null });
        expect(await roster.liveGate("scout")).toEqual({ allowed: false, reason: "Practice only until its record is positive after fees." });

        // The house Scout wins a trade; its practice record shows after 7 days and opens live after 30.
        const scout = house.find((a) => a.kind === "scout")!;
        await h.store.insertPosition({
            id: "p1",
            agentId: scout.id,
            symbol: "PEARL",
            side: "long",
            status: "closed",
            sizeUsd: 600,
            quantity: 6,
            collateralUsd: 200,
            leverage: 3,
            entryPrice: 100,
            stopPrice: 98,
            takeProfitPrice: 103,
            holdUntil: new Date(NOW),
            openedAt: new Date(NOW),
            closedAt: new Date(NOW + H),
            closeReason: "take_profit",
            exitPrice: 103,
            pnlUsd: 17.58,
            feesUsd: 0.42,
            fundingUsd: 0,
        } as never);
        // Three days on, Scout's record is still building, counted from its first day.
        h.clock.now += 3 * 24 * H;
        expect((await roster.roster())[1]!).toMatchObject({
            record: null,
            recordNote: "No backtest: there's no record of which coins were trending in the past. Practice record builds from 13 Dec 2026.",
        });
        h.clock.now += 5 * 24 * H;
        list = await roster.roster();
        const practiceCurve = list[1]!.record!.curve!;
        expect(practiceCurve).toHaveLength(60);
        expect(practiceCurve[0]).toBe(0);
        expect(practiceCurve[59]).toBe(1.76);
        expect(list[1]!).toMatchObject({
            record: { source: "practice", days: 8, netReturnPct: 1.76, trades: 1, winRatePct: 100, maxDrawdownPct: 0 },
            recordNote: "Dream's house practice account, $1,000 at medium risk, since 13 Dec 2026, net of fees.",
            liveAllowed: false,
        });
        // Carry's house record (no trades, 0%) is not positive: still practice only at 30 days.
        h.clock.now += 23 * 24 * H;
        list = await roster.roster();
        expect(list[1]!).toMatchObject({ liveAllowed: true, liveBlockedReason: null });
        expect(list[2]!).toMatchObject({ record: { source: "practice", netReturnPct: 0 }, liveAllowed: false });
        // The house Rider's flat practice record does not take away its backtest's yes.
        expect(list[0]!).toMatchObject({ record: { source: "practice" }, liveAllowed: true });
    });

    it("refuses Snap, and live hiring of a practice-only agent", async () => {
        const gate = async (kind: string) =>
            kind === "trend" || kind === "copy"
                ? { allowed: true, reason: null }
                : { allowed: false, reason: "Practice only until its record is positive after fees." };
        const h = harness({ now: NOW, live: true, liveGate: gate });
        await expectAgentError(h.engine.create(OWNER, { ...scoutInput, kind: "reversion" }), "invalid_request", 400);
        await expectAgentError(h.engine.create(OWNER, { ...carryInput, mode: "live" }), "practice_only", 409);
        const err = await h.engine.create(OWNER, { ...scoutInput, mode: "live" }).catch((e) => e as AgentError);
        expect(err.message).toBe("Practice only until its record is positive after fees.");
        // Practice is always open; Rider passes the gate and meets the next check.
        expect((await h.engine.create(OWNER, carryInput)).mode).toBe("practice");
        const riderLive = await h.engine.create(OWNER, { ...carryInput, kind: "trend", mode: "live" }).catch((e) => e as AgentError);
        expect(riderLive).toBeInstanceOf(AgentError);
        expect((riderLive as AgentError).code).not.toBe("practice_only");
    });
});

describe("Rider on daily candles", () => {
    const DAY10 = Date.UTC(2026, 11, 10);
    const DAY11 = Date.UTC(2026, 11, 11);
    /** 11 Dec 00:05 UTC: the 10 Dec daily candle closed five minutes ago. */
    const AT = DAY11 + 5 * 60_000;
    const riderInput: CreateInput = { kind: "trend", mode: "practice", budgetUsd: 1000, risk: 3, runFor: "open", confirmTrades: false };
    /** Up to 200, then drifting down for 31 days: above its average but down over 4 weeks, so flat. */
    const turned = () => [...Array.from({ length: 70 }, (_, i) => 100 + (100 * i) / 69), ...Array.from({ length: 31 }, (_, i) => 199.8 - (i * 4.8) / 29)];

    function riderSetup(opts: { live?: boolean } = {}) {
        const h = harness({ now: AT, live: opts.live, liveGate: async () => ({ allowed: true, reason: null }) });
        h.market.majorsList = ["BTC", "ETH"];
        h.market.daily.set("BTC", dailyCloses(dailyRise(90), DAY10));
        // ETH's 10 Dec candle is not published yet.
        h.market.daily.set("ETH", dailyCloses(dailyRise(90), DAY10 - D));
        h.market.marks.set("BTC", 189.5);
        h.market.marks.set("ETH", 190);
        return h;
    }

    it("acts once per daily close, with a stop and no target or time stop", async () => {
        const h = riderSetup();
        const agent = await h.engine.create(OWNER, riderInput);
        expect(agent.lastEvent?.text).toBe(
            "I'm on with $1,000 of practice money at medium risk, until you stop me. I check BTC, ETH, SOL and the 3 busiest crypto markets once a day."
        );
        await h.engine.tickAgent(agent.id);
        const [pos] = [...h.store.positionRows.values()];
        const a = last(atr(dailyCloses(dailyRise(90), DAY10), 14));
        expect(pos).toMatchObject({ symbol: "BTC", side: "long", entryPrice: 189.5, takeProfitPrice: null, holdUntil: null });
        expect(pos!.stopPrice).toBeCloseTo(189.5 - 3 * a, 9);
        expect((await feed(h, agent.id))[0]!.text).toBe(
            `BTC has risen over the last 4 weeks and sits above its 50-day average. I went long $200 at 3×. Stop $${(189.5 - 3 * a).toFixed(2)}.`
        );
        let state = (await h.store.getAgent(agent.id))!.evalState as Record<string, number>;
        expect(state["d:BTC"]).toBe(DAY10);
        expect(state["d:ETH"]).toBeUndefined();

        // ETH's candle appears a few minutes later: acted on then, once.
        h.market.daily.set("ETH", dailyCloses(dailyRise(90), DAY10));
        h.clock.now = AT + 10 * 60_000;
        await h.engine.tickAgent(agent.id);
        expect([...h.store.positionRows.values()].map((p) => p.symbol).sort()).toEqual(["BTC", "ETH"]);
        state = (await h.store.getAgent(agent.id))!.evalState as Record<string, number>;
        expect(state["d:ETH"]).toBe(DAY10);

        // Ticking all day: nothing new to read, no time stop, nothing closes.
        for (let m = 20; m < 24 * 60; m += 97) {
            h.clock.now = AT + m * 60_000;
            await h.engine.tickAgent(agent.id);
        }
        expect([...h.store.positionRows.values()].every((p) => p.status === "open")).toBe(true);
    });

    it("closes at the next daily check once the signal changes, and on its stop", async () => {
        const h = riderSetup();
        const agent = await h.engine.create(OWNER, riderInput);
        await h.engine.tickAgent(agent.id);
        h.market.daily.set("ETH", dailyCloses(dailyRise(90), DAY10));
        h.clock.now += 60_000;
        await h.engine.tickAgent(agent.id);
        const btc = [...h.store.positionRows.values()].find((p) => p.symbol === "BTC")!;
        const eth = [...h.store.positionRows.values()].find((p) => p.symbol === "ETH")!;

        // 12 Dec: BTC's trend has turned flat; ETH's still holds but its mark falls through the stop.
        h.market.daily.set("BTC", dailyCloses(turned(), DAY11));
        h.market.daily.set("ETH", dailyCloses(dailyRise(91), DAY11));
        h.market.marks.set("BTC", 195);
        h.market.marks.set("ETH", eth.stopPrice - 1);
        h.clock.now = DAY11 + D + 5 * 60_000;
        await h.engine.tickAgent(agent.id);
        expect(h.store.positionRows.get(btc.id)).toMatchObject({ status: "closed", closeReason: "time", exitPrice: 195 });
        expect(h.store.positionRows.get(eth.id)).toMatchObject({ status: "closed", closeReason: "stop", exitPrice: eth.stopPrice });
        const texts = (await feed(h, agent.id)).map((e) => e.text);
        expect(texts.some((t) => /^BTC's trend changed, so I closed the long at \$195\.00 for a \$\d+\.\d\d gain after fees\.$/.test(t))).toBe(true);
    });

    it("waits for the new daily candle before judging an exit", async () => {
        const h = riderSetup();
        const agent = await h.engine.create(OWNER, riderInput);
        await h.engine.tickAgent(agent.id);
        // 12 Dec 00:05: the 11 Dec candle is not out yet, so yesterday's signal stands even though this series reads flat.
        h.market.daily.set("BTC", dailyCloses(turned().slice(0, -1), DAY10));
        h.clock.now = DAY11 + D + 5 * 60_000;
        await h.engine.tickAgent(agent.id);
        expect([...h.store.positionRows.values()].find((p) => p.symbol === "BTC")!.status).toBe("open");
    });

    it("cuts leverage to keep the stop inside 60% of the way to liquidation, and shows the leverage used", async () => {
        const days = dailyCloses(dailyRise(90), DAY10);
        const stopDistance = 3 * last(atr(days, 14));
        // Fill where the stop is just inside 20% away (3× holds) and just outside (2×).
        for (const [pct, lev] of [
            [0.1999, 3],
            [0.2001, 2],
        ] as const) {
            const h = riderSetup();
            h.market.majorsList = ["BTC"];
            h.market.marks.set("BTC", stopDistance / pct);
            const agent = await h.engine.create(OWNER, riderInput);
            await h.engine.tickAgent(agent.id);
            const [pos] = [...h.store.positionRows.values()];
            expect(pos).toMatchObject({ leverage: lev, collateralUsd: 200, sizeUsd: 200 * lev });
            expect((await feed(h, agent.id))[0]!.text).toContain(`I went long $200 at ${lev}×.`);
        }
    });

    it("skips a trade whose stop would sit more than 60% away even at 1×", async () => {
        // At the fill: the mark puts the stop 61% away.
        const days = dailyCloses(dailyRise(90), DAY10);
        const h = riderSetup();
        h.market.majorsList = ["BTC"];
        h.market.marks.set("BTC", (3 * last(atr(days, 14))) / 0.61);
        const agent = await h.engine.create(OWNER, riderInput);
        await h.engine.tickAgent(agent.id);
        expect(h.store.positionRows.size).toBe(0);
        expect((await feed(h, agent.id))[0]).toMatchObject({
            type: "skipped",
            text: "BTC set up a long, but its stop would sit more than 60% away, too far to trade safely. I let it go.",
        });

        // At the decision: wild daily ranges put 3× the usual move past 60% of the price.
        const h2 = riderSetup();
        h2.market.majorsList = ["BTC"];
        h2.market.daily.set("BTC", dailyCloses(dailyRise(90), DAY10, 40));
        const a2 = await h2.engine.create(OWNER, riderInput);
        await h2.engine.tickAgent(a2.id);
        expect(h2.store.positionRows.size).toBe(0);
        expect((await feed(h2, a2.id))[0]!.type).toBe("skipped");
    });

    it("sends a live order with a stop and no take profit", async () => {
        const h = riderSetup({ live: true });
        h.store.followers.set(OWNER, { privyWalletId: "privy-1", signerStatus: "active", points: 1 });
        const agent = await h.engine.create(OWNER, { ...riderInput, mode: "live", budgetUsd: 100 });
        await h.engine.tickAgent(agent.id);
        expect(h.broker.opens).toHaveLength(1);
        expect(h.broker.opens[0]).toMatchObject({ symbol: "BTC", side: "long", takeProfitPrice: null });
        expect(h.broker.opens[0]!.stopPrice).toBeLessThan(189.5);
    });
});

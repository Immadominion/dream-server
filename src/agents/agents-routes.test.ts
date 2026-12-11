import bs58 from "bs58";
import nacl from "tweetnacl";
import { beforeEach, describe, expect, it } from "vitest";
import { buildAgentEvent } from "../engine/notification-events.js";
import { fixture } from "../intel/__fixtures__/load.js";
import type { CgDerivativesExchange } from "../intel/coingecko.js";
import type { PhoenixMarketInfo } from "../intel/phoenix-api.js";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { createAgentRoutes } from "../routes/agents.js";
import { breakout, H, T0 } from "./__fixtures__/candles.js";
import { harness, marketInfo } from "./__fixtures__/fakes.js";
import { busiestPhoenixSymbols, isCryptoMarket, majorsFrom, PhoenixAgentMarketData, phoenixSymbolsForCoins } from "./market-data.js";
import { RosterService } from "./roster.js";
import type { AgentEventJson, AgentJson, RosterAgentJson } from "./types.js";

const NOW = T0 + 80 * H + 5 * 60_000;

function wallet() {
    const kp = nacl.sign.keyPair();
    const address = bs58.encode(kp.publicKey);
    /** Real walletAuth headers: `dream-ai:<address>:<ts>` signed, base64. */
    const headers = (): Record<string, string> => {
        const ts = String(Date.now());
        const sig = nacl.sign.detached(new TextEncoder().encode(`dream-ai:${address}:${ts}`), kp.secretKey);
        return {
            "X-Wallet-Address": address,
            "X-Wallet-Signature": Buffer.from(sig).toString("base64"),
            "X-Timestamp": ts,
            "Content-Type": "application/json",
        };
    };
    return { address, headers };
}

/** `bound`: what walletAuth's authBound says (unset: the real reader, false for these legacy signatures). */
function setup(opts: { live?: boolean; engineEnabled?: boolean; rosterGate?: boolean; bound?: boolean } = {}) {
    // The runtime wires the engine's live gate to the roster; rosterGate does the same here.
    let roster: RosterService | null = null;
    const h = harness({ now: NOW, live: opts.live, engineEnabled: opts.engineEnabled, liveGate: opts.rosterGate ? (k) => roster!.liveGate(k) : undefined });
    h.market.scoutList = ["PEARL"];
    h.market.candles.set("PEARL", breakout());
    h.market.marks.set("PEARL", 102.5);
    roster = new RosterService(h.store, "does-not-exist.json", () => h.clock.now);
    let created = 0;
    const authBound = opts.bound === undefined ? undefined : () => opts.bound!;
    const app = createAgentRoutes({ engine: h.engine, roster, onCreated: () => (created += 1), authBound });
    return { ...h, app, roster, createdCount: () => created };
}

const body = (b: unknown) => JSON.stringify(b);
const practice = { kind: "scout", mode: "practice", budgetUsd: 100, risk: 3, runFor: "3d", confirmTrades: false };

beforeEach(() => resetRateLimits());

describe("GET /roster (public)", () => {
    it("lists Rider, Scout, Carry and Shadow without auth, with the live gate", async () => {
        const { app } = setup();
        const res = await app.request("/roster");
        expect(res.status).toBe(200);
        const { agents } = (await res.json()) as { agents: RosterAgentJson[] };
        expect(agents.map((a) => [a.kind, a.name])).toEqual([
            ["trend", "Rider"],
            ["scout", "Scout"],
            ["carry", "Carry"],
            ["copy", "Shadow"],
        ]);
        for (const a of agents) {
            expect(Object.keys(a).sort()).toEqual([
                "description",
                "holdTime",
                "howItDecides",
                "kind",
                "liveAllowed",
                "liveBlockedReason",
                "markets",
                "name",
                "record",
                "recordNote",
                "tagline",
                "traits",
            ]);
            // Hire sheet: exactly 3 short labels, sentence case, no full stops.
            expect(a.traits).toHaveLength(3);
            for (const t of a.traits) {
                expect(t.length).toBeLessThanOrEqual(18);
                expect(t).toMatch(/^[A-Z][^.]*$/);
            }
            expect(a.howItDecides.length).toBeGreaterThan(0);
            expect(a.record).toBeNull(); // no backtest file, no 7-day house record
            expect(typeof a.recordNote).toBe("string");
        }
        expect(agents[1]!.recordNote).toBe("No backtest: there's no record of which coins were trending in the past. Practice record builds from today.");
        expect(agents[0]!.markets).toBe("BTC, ETH, SOL and the 3 busiest crypto markets");
        expect(agents[0]!.holdTime).toBe("Days to weeks");
        expect(agents.map((a) => a.traits)).toEqual([
            ["Checks daily", "Long or short", "Stop on all trades"],
            ["Checks hourly", "Long only", "Stop and target"],
            ["Checks hourly", "Earns funding", "Stop and target"],
            ["Follows a trader", "Your copy size", "Your stop-loss"],
        ]);
        // No record anywhere: every rule agent is practice only; Shadow is always allowed.
        expect(agents.map((a) => [a.liveAllowed, a.liveBlockedReason])).toEqual([
            [false, "Practice only until its record is positive after fees."],
            [false, "Practice only until its record is positive after fees."],
            [false, "Practice only until its record is positive after fees."],
            [true, null],
        ]);
    });
});

describe("auth", () => {
    it("requires walletAuth on everything but the roster", async () => {
        const { app } = setup();
        expect((await app.request("/")).status).toBe(401);
        expect((await app.request("/", { method: "POST", body: body(practice) })).status).toBe(401);
        const w = wallet();
        const bad = { ...w.headers(), "X-Wallet-Signature": Buffer.alloc(64).toString("base64") };
        expect((await app.request("/", { headers: bad })).status).toBe(401);
        expect((await app.request("/", { headers: w.headers() })).status).toBe(200);
    });
});

describe("agents API", () => {
    it("creates a practice agent and returns the contract shape", async () => {
        const { app, engine, createdCount } = setup();
        const w = wallet();
        const res = await app.request("/", { method: "POST", headers: w.headers(), body: body(practice) });
        expect(res.status).toBe(201);
        const agent = (await res.json()) as AgentJson;
        expect(Object.keys(agent).sort()).toEqual(
            ["budgetUsd", "confirmTrades", "createdAt", "endsAt", "id", "kind", "lastEvent", "mode", "name", "pausedReason", "positions", "risk", "runFor", "stats", "status"].sort()
        );
        expect(agent).toMatchObject({ kind: "scout", name: "Scout", mode: "practice", status: "running", pausedReason: null, risk: 3, budgetUsd: 100, runFor: "3d", confirmTrades: false });
        expect(agent.endsAt).toBe(new Date(NOW + 72 * H).toISOString());
        expect(agent.stats).toEqual({ pnlUsd: 0, pnlTodayUsd: 0, trades: 0, wins: 0, openPositions: 0 });
        expect(agent.lastEvent).toMatchObject({ agentId: agent.id, type: "started", data: {} });
        expect(createdCount()).toBe(1);

        await engine.tickAgent(agent.id);
        const list = (await (await app.request("/", { headers: w.headers() })).json()) as { agents: AgentJson[] };
        expect(list.agents).toHaveLength(1);
        const [pos] = list.agents[0]!.positions;
        expect(Object.keys(pos!).sort()).toEqual(
            ["collateralUsd", "entryPrice", "leverage", "markPrice", "openedAt", "pnlUsd", "side", "sizeUsd", "stopPrice", "symbol", "takeProfitPrice"].sort()
        );
        expect(pos).toMatchObject({ symbol: "PEARL", side: "long", sizeUsd: 60, collateralUsd: 20, leverage: 3, entryPrice: 102.5, markPrice: 102.5 });

        const events = (await (await app.request(`/${agent.id}/events?limit=10`, { headers: w.headers() })).json()) as { events: AgentEventJson[] };
        expect(events.events.map((e) => e.type)).toEqual(["opened", "started"]);
        const older = (await (await app.request(`/${agent.id}/events?before=${encodeURIComponent(events.events[0]!.createdAt)}`, { headers: w.headers() })).json()) as {
            events: AgentEventJson[];
        };
        expect(older.events.map((e) => e.type)).toEqual(["started"]);

        // Another wallet can't see it.
        const other = wallet();
        expect((await app.request(`/${agent.id}/events`, { headers: other.headers() })).status).toBe(404);
        expect(((await (await app.request("/", { headers: other.headers() })).json()) as { agents: unknown[] }).agents).toEqual([]);
    });

    it("returns the contract's error codes", async () => {
        const { app } = setup({ bound: true });
        const w = wallet();
        const post = async (b: unknown) => {
            const res = await app.request("/", { method: "POST", headers: w.headers(), body: body(b) });
            return { status: res.status, json: (await res.json()) as { error: string; message: string } };
        };
        expect(await post({ ...practice, budgetUsd: 5 })).toMatchObject({ status: 400, json: { error: "budget_too_small" } });
        expect((await post({ ...practice, risk: 6 })).json.error).toBe("invalid_request");
        expect((await post({ ...practice, runFor: "2d" })).status).toBe(400);
        expect((await post({ ...practice, mode: "live" })).json).toMatchObject({ error: "live_unavailable" });
        for (let i = 0; i < 5; i += 1) expect((await post(practice)).status).toBe(201);
        const tooMany = await post(practice);
        expect(tooMany).toMatchObject({ status: 409, json: { error: "too_many_agents" } });
        expect(typeof tooMany.json.message).toBe("string");
    });

    it("refuses Snap (400) and live hiring of a practice-only agent (409 practice_only)", async () => {
        const { app } = setup({ live: true, rosterGate: true, bound: true });
        const w = wallet();
        const post = async (b: unknown) => {
            const res = await app.request("/", { method: "POST", headers: w.headers(), body: body(b) });
            return { status: res.status, json: (await res.json()) as { error: string; message: string } };
        };
        expect(await post({ ...practice, kind: "reversion" })).toMatchObject({ status: 400, json: { error: "invalid_request" } });
        expect(await post({ ...practice, mode: "live" })).toMatchObject({
            status: 409,
            json: { error: "practice_only", message: "Practice only until its record is positive after fees." },
        });
        expect((await post({ ...practice, kind: "trend", mode: "live" })).json.error).toBe("practice_only");
        expect((await post(practice)).status).toBe(201);
    });

    it("maps live-mode refusals to needs_delegation (409) and no_credits (402)", async () => {
        const { app, store } = setup({ live: true, bound: true });
        const w = wallet();
        const live = { ...practice, mode: "live" };
        let res = await app.request("/", { method: "POST", headers: w.headers(), body: body(live) });
        expect(res.status).toBe(409);
        expect(((await res.json()) as { error: string }).error).toBe("needs_delegation");
        store.followers.set(w.address, { privyWalletId: "privy-1", signerStatus: "active", points: 0 });
        res = await app.request("/", { method: "POST", headers: w.headers(), body: body(live) });
        expect(res.status).toBe(402);
        expect(((await res.json()) as { error: string }).error).toBe("no_credits");
        store.followers.set(w.address, { privyWalletId: "privy-1", signerStatus: "active", points: 3 });
        res = await app.request("/", { method: "POST", headers: w.headers(), body: body(live) });
        expect(res.status).toBe(201);
        expect(((await res.json()) as AgentJson).mode).toBe("live");
    });

    it("live money actions need a fresh signature bound to the request; practice keeps the plain one", async () => {
        const { app, engine, store, roster, clock } = setup({ live: true });
        const signed = createAgentRoutes({ engine, roster, authBound: () => true });
        const w = wallet();
        store.followers.set(w.address, { privyWalletId: "privy-1", signerStatus: "active", points: 3 });
        const send = async (a: typeof app, path: string, method: string, b?: unknown) => {
            const res = await a.request(path, { method, headers: w.headers(), body: b === undefined ? undefined : body(b) });
            return { status: res.status, json: (await res.json()) as AgentJson & { error?: string; message?: string } };
        };
        const fresh = { status: 401, json: { error: "fresh_signature_required", message: "Sign again to continue." } };

        // Hire: a live agent needs the bound signature (walletAuth's legacy signature isn't).
        expect(await send(app, "/", "POST", { ...practice, mode: "live", confirmTrades: true })).toMatchObject(fresh);
        expect(store.agents.size).toBe(0);
        const live = (await send(signed, "/", "POST", { ...practice, mode: "live", confirmTrades: true })).json;
        expect(live.mode).toBe("live");

        // Change, resume and approve a live agent: bound only.
        expect(await send(app, `/${live.id}`, "PATCH", { risk: 1 })).toMatchObject(fresh);
        expect((await send(signed, `/${live.id}`, "PATCH", { risk: 2 })).json.risk).toBe(2);
        expect((await send(app, `/${live.id}/pause`, "POST")).json.status).toBe("paused");
        expect(await send(app, `/${live.id}/resume`, "POST")).toMatchObject(fresh);
        expect((await send(signed, `/${live.id}/resume`, "POST")).json.status).toBe("running");
        await engine.tickAgent(live.id);
        const [proposal] = await engine.events(w.address, live.id, undefined, 1);
        expect(proposal!.type).toBe("proposal");
        clock.now += 60_000;
        expect(await send(app, `/${live.id}/proposals/${proposal!.id}/approve`, "POST")).toMatchObject(fresh);
        const approved = await signed.request(`/${live.id}/proposals/${proposal!.id}/approve`, { method: "POST", headers: w.headers() });
        expect(approved.status).toBe(200);
        // An unknown id is still a 404, not a signature prompt.
        expect((await send(app, "/nope/resume", "POST")).status).toBe(404);

        // Practice: the plain signature does everything.
        const p = (await send(app, "/", "POST", practice)).json;
        expect(p.mode).toBe("practice");
        expect((await send(app, `/${p.id}`, "PATCH", { risk: 1 })).json.risk).toBe(1);
        expect((await send(app, `/${p.id}/pause`, "POST")).json.status).toBe("paused");
        expect((await send(app, `/${p.id}/resume`, "POST")).json.status).toBe("running");
    });

    it("refuses new agents while the engine is off", async () => {
        const { app } = setup({ engineEnabled: false });
        const w = wallet();
        const res = await app.request("/", { method: "POST", headers: w.headers(), body: body(practice) });
        expect(res.status).toBe(503);
        expect(((await res.json()) as { error: string }).error).toBe("agents_unavailable");
    });

    it("patches, pauses, resumes and stops", async () => {
        const { app } = setup();
        const w = wallet();
        const agent = (await (await app.request("/", { method: "POST", headers: w.headers(), body: body(practice) })).json()) as AgentJson;
        const call = async (path: string, method: string, b?: unknown) => {
            const res = await app.request(path, { method, headers: w.headers(), body: b === undefined ? undefined : body(b) });
            return { status: res.status, json: (await res.json()) as AgentJson & { error?: string } };
        };
        expect((await call(`/${agent.id}`, "PATCH", { risk: 5, budgetUsd: 300, confirmTrades: true })).json).toMatchObject({ risk: 5, budgetUsd: 300, confirmTrades: true });
        expect((await call(`/${agent.id}`, "PATCH", { budgetUsd: 1 })).json.error).toBe("budget_too_small");
        expect((await call(`/${agent.id}`, "PATCH", { kind: "trend" })).json.error).toBe("invalid_request");
        expect((await call(`/${agent.id}/pause`, "POST")).json).toMatchObject({ status: "paused", pausedReason: "user" });
        expect((await call(`/${agent.id}/resume`, "POST")).json).toMatchObject({ status: "running", pausedReason: null });
        expect((await call(`/${agent.id}/stop`, "POST", { closePositions: true })).json).toMatchObject({ status: "stopped" });
        expect((await call(`/${agent.id}/resume`, "POST")).status).toBe(409);
        expect((await call(`/nope/pause`, "POST")).json.error).toBe("not_found");
    });

    it("approves and declines proposals", async () => {
        const { app, engine, clock } = setup();
        const w = wallet();
        const agent = (await (await app.request("/", { method: "POST", headers: w.headers(), body: body({ ...practice, confirmTrades: true }) })).json()) as AgentJson;
        await engine.tickAgent(agent.id);
        const { events } = (await (await app.request(`/${agent.id}/events`, { headers: w.headers() })).json()) as { events: AgentEventJson[] };
        const proposal = events[0]!;
        expect(proposal.type).toBe("proposal");
        expect(proposal.data.proposalStatus).toBe("pending");

        clock.now += 60_000;
        let res = await app.request(`/${agent.id}/proposals/${proposal.id}/approve`, { method: "POST", headers: w.headers() });
        expect(res.status).toBe(200);
        expect(((await res.json()) as AgentEventJson).data.proposalStatus).toBe("approved");
        res = await app.request(`/${agent.id}/proposals/${proposal.id}/decline`, { method: "POST", headers: w.headers() });
        expect(res.status).toBe(409);
        expect(((await res.json()) as { error: string }).error).toBe("proposal_closed");
        res = await app.request(`/${agent.id}/proposals/not-an-event/approve`, { method: "POST", headers: w.headers() });
        expect(res.status).toBe(404);
    });

    it("validates the events query", async () => {
        const { app } = setup();
        const w = wallet();
        const agent = (await (await app.request("/", { method: "POST", headers: w.headers(), body: body(practice) })).json()) as AgentJson;
        expect((await app.request(`/${agent.id}/events?limit=51`, { headers: w.headers() })).status).toBe(400);
        expect((await app.request(`/${agent.id}/events?before=yesterday`, { headers: w.headers() })).status).toBe(400);
        expect((await app.request(`/${agent.id}/events?limit=50`, { headers: w.headers() })).status).toBe(200);
    });
});

describe("universes", () => {
    it("majors are BTC, ETH, SOL plus the busiest crypto Phoenix markets by CoinGecko 24h volume", () => {
        const ex = fixture<CgDerivativesExchange>("cg-derivatives-phoenix.json");
        const markets = fixture<PhoenixMarketInfo[]>("phoenix-markets.json");
        // AAPL (equities) is busier than most coins but never a "major".
        expect(busiestPhoenixSymbols(ex, markets)).toEqual(["BTC", "SOL"]);
        expect(majorsFrom(["BTC", "HYPE", "SOL", "ZEC", "XRP", "SUI"])).toEqual(["BTC", "ETH", "SOL", "HYPE", "ZEC", "XRP"]);
    });

    // Shapes as Phoenix serves them (11 Dec 2026): FX has no asset class, ANT
    // (Anthropic) is equities, KLAC is a tokenized stock with a CoinGecko id,
    // GOLD is a commodity with a CoinGecko id.
    const meta = (assetClass: string | null, coinGeckoId: string | null) => ({ name: "x", coinGeckoId, assetClass });
    const mixed: PhoenixMarketInfo[] = [
        { ...marketInfo("EURUSD"), metadata: meta(null, null) },
        { ...marketInfo("ANT"), metadata: meta("equities", null) },
        { ...marketInfo("KLAC"), metadata: meta("equities", "klac-xstock") },
        { ...marketInfo("GOLD"), metadata: meta("commodities", "tether-gold") },
        { ...marketInfo("HYPE"), metadata: meta("crypto", "hyperliquid") },
        { ...marketInfo("ZEC"), metadata: meta("crypto", "zcash") },
        { ...marketInfo("OLD"), marketStatus: "closed", metadata: meta("crypto", "old-coin") },
        marketInfo("BTC"),
    ];

    it("only crypto markets count: FX, equities, pre-IPO, tokenized stocks and commodities are left out", () => {
        expect(mixed.filter(isCryptoMarket).map((m) => m.symbol)).toEqual(["HYPE", "ZEC", "BTC"]);
        const usd = (base: string, v: number, coin_id?: string) => ({ base, target: "USD", coin_id, converted_volume: { usd: v } });
        const ex = {
            name: "phoenix",
            tickers: [usd("EURUSD", 9e9), usd("ANT", 8e9), usd("KLAC", 7e9, "klac-xstock"), usd("GOLD", 6e9, "tether-gold"), usd("ZEC", 5e8), usd("BTC", 4e8), usd("HYPE", 3e8)],
        } as unknown as CgDerivativesExchange;
        expect(majorsFrom(busiestPhoenixSymbols(ex, mixed))).toEqual(["BTC", "ETH", "SOL", "ZEC", "HYPE"]);
    });

    it("Scout's markets are crypto Phoenix coins on the trending or gainers lists", () => {
        const markets = [marketInfo("BTC"), marketInfo("MON"), marketInfo("SUI"), ...mixed];
        expect(phoenixSymbolsForCoins(["predict-fun", "btc", "sui", "btc"], markets)).toEqual(["BTC", "SUI"]);
        expect(phoenixSymbolsForCoins(["klac-xstock", "tether-gold", "hyperliquid", "old-coin"], markets)).toEqual(["HYPE"]);
    });

    it("fetches candles once per closed hour and keeps only closed ones", async () => {
        let calls = 0;
        const rows = breakout(81).map((c) => ({ ...c }));
        let t = T0 + 80 * H + 5 * 60_000;
        const phoenix = {
            markets: async () => [],
            liveMarket: async () => null,
            ohlcv: async () => {
                calls += 1;
                return rows;
            },
        };
        const cg = { configured: true, trendingCoinIds: async () => [], topGainerIds: async () => [], derivativesExchange: async () => ({ name: "phoenix" }) };
        const md = new PhoenixAgentMarketData(phoenix, cg, () => t);
        const first = await md.closedCandles("SOL", t);
        expect(first).toHaveLength(80); // the 81st candle (08:00) is still open at 08:05
        await md.closedCandles("SOL", t);
        expect(calls).toBe(1);
        t += 30_000;
        await md.closedCandles("SOL", t); // waiting for 08:00 to close: at most once a minute
        expect(calls).toBe(1);
        t = T0 + 81 * H + 10_000;
        expect(await md.closedCandles("SOL", t)).toHaveLength(81);
        expect(calls).toBe(2);
        expect(await md.mark("SOL")).toBe(rows[80]!.close); // no live feed: the last close
    });
});

describe("agent push", () => {
    it("titles the push with the agent's name and uses the event text as the body", () => {
        const row = buildAgentEvent({
            wallet: "W",
            agentId: "a1",
            agentName: "Rider",
            eventId: "e1",
            eventType: "opened",
            text: "SOL turned up. I went long $40 at 3×. Stop $182.10, target $196.40.",
            symbol: "SOL",
        });
        expect(row).toMatchObject({
            source_event_id: "agent:e1",
            event_type: "agent_opened",
            title: "Rider",
            body: "SOL turned up. I went long $40 at 3×. Stop $182.10, target $196.40.",
            channels: ["push"],
        });
        expect(Object.values(row.payload).every((v) => typeof v === "string")).toBe(true);
        expect(row.payload).toMatchObject({ route: "agents", agentId: "a1", eventId: "e1", eventType: "opened", symbol: "SOL" });
    });
});

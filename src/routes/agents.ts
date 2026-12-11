/**
 * Dream Agents API (contract: dream-longtail/docs/AGENTS.md).
 *
 *   GET  /v1/agents/roster                         public
 *   GET  /v1/agents                                walletAuth (all below)
 *   POST /v1/agents
 *   PATCH /v1/agents/:id
 *   POST /v1/agents/:id/pause | /resume | /stop
 *   GET  /v1/agents/:id/events?before=<iso>&limit=<n≤50>
 *   POST /v1/agents/:id/proposals/:eventId/approve | /decline
 *
 * Errors are `{ error: code, message }`.
 *
 * Anything that can trade real money (hiring a live agent, and changing,
 * resuming or approving a trade for one) needs a fresh signature bound to the
 * request's method and path (`authBound`, set by walletAuth); otherwise 401
 * `fresh_signature_required`. Practice actions keep the plain signature.
 */

import { Hono, type Context } from "hono";
import { z } from "zod";
import { AgentError, type AgentEngine } from "../agents/engine.js";
import type { RosterService } from "../agents/roster.js";
import { logger } from "../logger.js";
import { walletAuth, type WalletAuthEnv } from "../middleware/wallet-auth.js";
import { rateLimit } from "../middleware/rate-limit.js";

const log = logger.child({ module: "agent-routes" });

export interface AgentRouteDeps {
    engine: AgentEngine;
    roster: RosterService;
    /** Called after an agent is created so it acts without waiting a full tick. */
    onCreated?: () => void;
    /** Whether the request carried a fresh signature bound to it (default: walletAuth's `authBound`). */
    authBound?: (c: Context) => boolean;
}

/** walletAuth sets `authBound` only for a fresh signature bound to the method and path; missing is false. */
const readAuthBound = (c: Context): boolean => c.get("authBound" as never) === true;

function freshSignatureRequired(c: Context) {
    return c.json({ error: "fresh_signature_required", message: "Sign again to continue." }, 401);
}

const runFor = z.enum(["1d", "3d", "7d", "open"]);
const risk = z.number().int().min(1).max(5);
const budget = z.number().finite();

const createSchema = z.object({
    kind: z.string().min(1),
    mode: z.enum(["live", "practice"]).default("practice"),
    budgetUsd: budget,
    risk: risk.default(3),
    runFor: runFor.default("open"),
    confirmTrades: z.boolean().default(false),
});

const patchSchema = z
    .object({
        budgetUsd: budget.optional(),
        risk: risk.optional(),
        confirmTrades: z.boolean().optional(),
        runFor: runFor.optional(),
    })
    .strict();

const stopSchema = z.object({ closePositions: z.boolean().default(true) });

const eventsQuery = z.object({
    before: z
        .string()
        .refine((v) => !Number.isNaN(Date.parse(v)), "before must be an ISO time")
        .optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
});

function invalid(c: Context, err: z.ZodError) {
    const first = err.issues[0];
    const where = first?.path.join(".") || "body";
    return c.json({ error: "invalid_request", message: `${where}: ${first?.message ?? "invalid"}` }, 400);
}

async function readJson(c: Context): Promise<unknown> {
    const text = await c.req.text();
    if (!text.trim()) return {};
    try {
        return JSON.parse(text);
    } catch {
        return Symbol.for("bad-json");
    }
}

function fail(c: Context, err: unknown) {
    if (err instanceof AgentError) return c.json({ error: err.code, message: err.message }, err.status);
    throw err;
}

export function createAgentRoutes(deps: AgentRouteDeps): Hono<WalletAuthEnv> {
    const app = new Hono<WalletAuthEnv>();
    const { engine } = deps;
    const bound = deps.authBound ?? readAuthBound;
    /** A live agent's money actions need a bound signature. */
    const liveNeedsBound = async (c: Context<WalletAuthEnv>): Promise<boolean> =>
        !bound(c) && (await engine.owned(c.get("walletAddress"), c.req.param("id")!)).mode === "live";

    // Public, registered before walletAuth.
    app.get("/roster", rateLimit("agents-roster", { windowMs: 60_000, perIp: 60 }), async (c) => {
        const agents = await deps.roster.roster();
        c.header("Cache-Control", "public, max-age=60");
        return c.json({ agents });
    });

    app.use("*", walletAuth);

    app.get("/", async (c) => {
        try {
            return c.json({ agents: await engine.list(c.get("walletAddress")) });
        } catch (err) {
            return fail(c, err);
        }
    });

    app.post("/", rateLimit("agents-create", { windowMs: 60_000, perIp: 20, perWallet: 10 }), async (c) => {
        const body = await readJson(c);
        if (typeof body === "symbol") return c.json({ error: "invalid_request", message: "Body must be JSON." }, 400);
        const parsed = createSchema.safeParse(body);
        if (!parsed.success) return invalid(c, parsed.error);
        if (parsed.data.mode === "live" && !bound(c)) return freshSignatureRequired(c);
        try {
            const agent = await engine.create(c.get("walletAddress"), parsed.data);
            log.info({ owner: c.get("walletAddress"), id: agent.id, kind: agent.kind, mode: agent.mode }, "agent created");
            deps.onCreated?.();
            return c.json(agent, 201);
        } catch (err) {
            return fail(c, err);
        }
    });

    app.patch("/:id", async (c) => {
        const body = await readJson(c);
        if (typeof body === "symbol") return c.json({ error: "invalid_request", message: "Body must be JSON." }, 400);
        const parsed = patchSchema.safeParse(body);
        if (!parsed.success) return invalid(c, parsed.error);
        try {
            if (await liveNeedsBound(c)) return freshSignatureRequired(c);
            return c.json(await engine.patch(c.get("walletAddress"), c.req.param("id"), parsed.data));
        } catch (err) {
            return fail(c, err);
        }
    });

    app.post("/:id/pause", async (c) => {
        try {
            return c.json(await engine.pause(c.get("walletAddress"), c.req.param("id")));
        } catch (err) {
            return fail(c, err);
        }
    });

    app.post("/:id/resume", async (c) => {
        try {
            if (await liveNeedsBound(c)) return freshSignatureRequired(c);
            return c.json(await engine.resume(c.get("walletAddress"), c.req.param("id")));
        } catch (err) {
            return fail(c, err);
        }
    });

    app.post("/:id/stop", async (c) => {
        const body = await readJson(c);
        if (typeof body === "symbol") return c.json({ error: "invalid_request", message: "Body must be JSON." }, 400);
        const parsed = stopSchema.safeParse(body);
        if (!parsed.success) return invalid(c, parsed.error);
        try {
            return c.json(await engine.stop(c.get("walletAddress"), c.req.param("id"), parsed.data.closePositions));
        } catch (err) {
            return fail(c, err);
        }
    });

    app.get("/:id/events", async (c) => {
        const parsed = eventsQuery.safeParse(c.req.query());
        if (!parsed.success) return invalid(c, parsed.error);
        try {
            const before = parsed.data.before ? new Date(parsed.data.before) : undefined;
            const events = await engine.events(c.get("walletAddress"), c.req.param("id"), before, parsed.data.limit);
            return c.json({ events });
        } catch (err) {
            return fail(c, err);
        }
    });

    app.post("/:id/proposals/:eventId/approve", async (c) => {
        try {
            if (await liveNeedsBound(c)) return freshSignatureRequired(c);
            return c.json(await engine.approve(c.get("walletAddress"), c.req.param("id"), c.req.param("eventId")));
        } catch (err) {
            return fail(c, err);
        }
    });

    app.post("/:id/proposals/:eventId/decline", async (c) => {
        try {
            return c.json(await engine.decline(c.get("walletAddress"), c.req.param("id"), c.req.param("eventId")));
        } catch (err) {
            return fail(c, err);
        }
    });

    return app;
}

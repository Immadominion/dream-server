/**
 * Dream Server — main entry point.
 *
 * Hono on Node.js server providing the always-on copy-trading backend.
 *
 * Responsibilities:
 *  - Dreams (V2): needs feed, verified USDC contributions, Meteora DBC coins
 *  - Analytics / Telegram relay
 *  - Smart Copy intel (/v1/intel): trader index, wallet report, market check
 *  - Copy trading: only when COPY_ENGINE_ENABLED=true
 *  - Dream Agents (/v1/agents): rule-based traders; the runner loop only when
 *    AGENT_ENGINE_ENABLED=true, live orders only when AGENT_LIVE_ENABLED=true
 *  - /v1/rpc: allowlisted Solana RPC proxy for the app (no key in the APK)
 *
 * The copy orchestrator and the agent runner place real orders, so they run
 * in ONE process only: the one holding the Postgres engine lock
 * (src/engine/engine-lock.ts), and only after migrations.
 */

process.stdout.write(`[boot] dream-server starting (pid=${process.pid}, node=${process.version})\n`);
process.on("uncaughtException", (err) => {
    // State is unknown after an uncaught throw: exit so Railway restarts a
    // clean process (the engine lock is released with the DB session).
    process.stdout.write(`[boot] FATAL uncaughtException: ${err?.stack ?? err}\n`);
    process.exit(1);
});
process.on("unhandledRejection", (reason) => {
    process.stdout.write(
        `[boot] FATAL unhandledRejection: ${reason instanceof Error ? reason.stack : String(reason)}\n`
    );
});

import { serve } from "@hono/node-server";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { Hono } from "hono";
import { logger as honoLogger } from "hono/logger";
import { requestId } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";
import config from "./config.js";
import { closeDatabase, pool, runMigrations } from "./db/index.js";
import { EngineLock, pgLockConnection } from "./engine/engine-lock.js";
import { orchestrator } from "./engine/orchestrator.js";
import { errorHandler } from "./middleware/error.js";
import { logger } from "./logger.js";
import copyRoutes from "./routes/copy.js";
import dreamsRoutes from "./routes/dreams.js";
import healthRoutes from "./routes/health.js";
import { broadcastersPublic, broadcastersAuth } from "./routes/broadcasters.js";
import { analyticsRoutes, telegramRoutes } from "./routes/analytics.js";
import rpcRoutes from "./routes/rpc.js";
import { defaultIntelRoutes } from "./routes/intel.js";
import { startIntel, stopIntel, traderIndex } from "./intel/runtime.js";
import { createAgentRoutes } from "./routes/agents.js";
import { AgentRunner, agentEngine, agentsWillRun, rosterService, startAgents } from "./agents/runtime.js";

process.stdout.write(`[boot] config loaded (PORT=${config.PORT}, NODE_ENV=${config.NODE_ENV})\n`);

function parseCorsOrigins(raw: string): string | string[] {
    if (raw === "*") return "*";
    return raw
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
        .map((value) => new URL(value).origin);
}

const app = new Hono();
app.onError(errorHandler);

app.use("*", requestId());
app.use("*", secureHeaders());
app.use("*", bodyLimit({ maxSize: 1024 * 1024 }));
app.use("*", honoLogger((message) => logger.info(message)));
app.use(
    "*",
    cors({
        origin: parseCorsOrigins(config.CORS_ORIGINS),
        allowHeaders: [
            "Authorization",
            "Content-Type",
            "X-Wallet-Address",
            "X-Wallet-Signature",
            "X-Timestamp",
            "X-Wallet-Auth",
        ],
        allowMethods: ["GET", "POST", "PATCH", "OPTIONS"],
    })
);

app.route("/health", healthRoutes);
app.route("/v1/dreams", dreamsRoutes);
if (config.COPY_ENGINE_ENABLED) {
    app.route("/v1/copy", copyRoutes);
    app.route("/v1/broadcasters", broadcastersPublic);
    app.route("/v1/broadcasters", broadcastersAuth);
}
// Smart Copy intel is read-only and independent of the copy engine.
app.route("/v1/intel", defaultIntelRoutes(traderIndex));
// Agents: roster is public, the rest behind walletAuth. Mounted whether or
// not the runner is on (create is refused while it is off).
app.route(
    "/v1/agents",
    createAgentRoutes({ engine: agentEngine, roster: rosterService, onCreated: () => AgentRunner.getInstance().kick() })
);
app.route("/v1/rpc", rpcRoutes);
app.route("/v1/analytics", analyticsRoutes);
app.route("/v1/telegram", telegramRoutes);

const copyEngineWillRun = (): boolean => config.COPY_ENGINE_ENABLED && config.NODE_ENV !== "test";

/** The engines start and stop only with the engine lock. */
const engineLock = new EngineLock({
    connect: async () => pgLockConnection(await pool.connect()),
    onAcquired: async () => {
        if (copyEngineWillRun()) await orchestrator.start();
        await startAgents();
    },
    onLost: async () => {
        // Both stop() calls wait for the tick in flight to finish.
        await orchestrator.stop();
        await AgentRunner.getInstance().stop();
    },
});

async function bootstrap(): Promise<void> {
    // Start the HTTP server FIRST so the /health endpoint can answer the
    // platform healthcheck immediately. Migrations and the engines are
    // brought up afterwards — they must not block the server from listening
    // (otherwise the healthcheck fails before the app is ever reachable).
    const server = serve({
        fetch: app.fetch,
        port: config.PORT,
    });

    process.stdout.write(`[boot] server listening on :${config.PORT}\n`);

    let shuttingDown = false;
    const shutdown = async (signal: string): Promise<void> => {
        if (shuttingDown) return;
        shuttingDown = true;
        process.stdout.write(`[boot] ${signal}: shutting down\n`);
        // Hard stop if something hangs past the platform's grace period.
        setTimeout(() => process.exit(1), 25_000).unref();
        try {
            server.close();
            // Stops the engines, awaiting their in-flight ticks, then releases the lock.
            await engineLock.stop();
            stopIntel();
            await closeDatabase();
        } catch (err) {
            process.stdout.write(`[boot] shutdown error: ${err instanceof Error ? err.stack : String(err)}\n`);
        } finally {
            process.exit(0);
        }
    };

    process.on("SIGINT", () => {
        void shutdown("SIGINT");
    });
    process.on("SIGTERM", () => {
        void shutdown("SIGTERM");
    });

    // Bring up persistence, then the engines. A failure here is fatal — exit
    // so the platform restarts the container rather than serving a DB-less app.
    try {
        await runMigrations();
        await startIntel();
        const enginesWanted = copyEngineWillRun() || agentsWillRun();
        if (enginesWanted) engineLock.start();
        process.stdout.write(
            `[boot] migrations applied; copy engine ${copyEngineWillRun() ? "enabled" : "disabled"}; agents ${agentsWillRun() ? "enabled" : "disabled"}${config.AGENT_LIVE_ENABLED ? " (live on)" : ""}${enginesWanted ? "; engines start once the engine lock is held" : ""}\n`
        );
    } catch (err) {
        process.stdout.write(
            `[boot] FATAL init error: ${err instanceof Error ? err.stack : String(err)}\n`
        );
        process.exit(1);
    }
}

void bootstrap();

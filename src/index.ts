/**
 * Dream Server — main entry point.
 *
 * Hono on Node.js server providing the always-on copy-trading backend.
 *
 * Responsibilities:
 *  - Dreams (V2): needs feed, verified USDC contributions, Meteora DBC coins
 *  - Analytics / Telegram relay
 *  - Smart Copy intel (/v1/intel): trader index, wallet report, market check
 *  - Copy trading (V1, retired): only when COPY_ENGINE_ENABLED=true
 *  - Dream Agents (/v1/agents): rule-based traders; the runner loop only when
 *    AGENT_ENGINE_ENABLED=true, live orders only when AGENT_LIVE_ENABLED=true
 */

process.stdout.write(`[boot] dream-server starting (pid=${process.pid}, node=${process.version})\n`);
process.on("uncaughtException", (err) => {
    process.stdout.write(`[boot] FATAL uncaughtException: ${err?.stack ?? err}\n`);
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
import { closeDatabase, runMigrations } from "./db/index.js";
import { orchestrator } from "./engine/orchestrator.js";
import { errorHandler } from "./middleware/error.js";
import { logger } from "./logger.js";
import copyRoutes from "./routes/copy.js";
import dreamsRoutes from "./routes/dreams.js";
import healthRoutes from "./routes/health.js";
import { broadcastersPublic, broadcastersAuth } from "./routes/broadcasters.js";
import { analyticsRoutes, telegramRoutes } from "./routes/analytics.js";
import { defaultIntelRoutes } from "./routes/intel.js";
import { startIntel, stopIntel, traderIndex } from "./intel/runtime.js";
import { createAgentRoutes } from "./routes/agents.js";
import { AgentRunner, agentEngine, rosterService, startAgents, stopAgents } from "./agents/runtime.js";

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
app.route("/v1/analytics", analyticsRoutes);
app.route("/v1/telegram", telegramRoutes);

async function bootstrap(): Promise<void> {
    // Start the HTTP server FIRST so the /health endpoint can answer the
    // platform healthcheck immediately. Migrations and the always-on
    // orchestrator are brought up afterwards in the background — they must not
    // block the server from listening (otherwise the healthcheck fails before
    // the app is ever reachable).
    const server = serve({
        fetch: app.fetch,
        port: config.PORT,
    });

    process.stdout.write(`[boot] server listening on :${config.PORT}\n`);

    const shutdown = async (): Promise<void> => {
        if (config.COPY_ENGINE_ENABLED) orchestrator.stop();
        stopAgents();
        stopIntel();
        await closeDatabase();
        server.close();
    };

    process.on("SIGINT", () => {
        void shutdown();
    });
    process.on("SIGTERM", () => {
        void shutdown();
    });

    // Bring up persistence + the copy engine. A failure here is fatal — exit so
    // the platform restarts the container rather than serving a DB-less app.
    try {
        await runMigrations();
        if (config.COPY_ENGINE_ENABLED) await orchestrator.start();
        await startIntel();
        await startAgents();
        process.stdout.write(
            `[boot] migrations applied; copy engine ${config.COPY_ENGINE_ENABLED ? "started" : "disabled"}; agents ${config.AGENT_ENGINE_ENABLED ? "started" : "disabled"}${config.AGENT_LIVE_ENABLED ? " (live on)" : ""}\n`
        );
    } catch (err) {
        process.stdout.write(
            `[boot] FATAL init error: ${err instanceof Error ? err.stack : String(err)}\n`
        );
        process.exit(1);
    }
}

void bootstrap();

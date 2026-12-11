/**
 * Process-wide agent wiring: one engine, one runner loop, the roster.
 *
 * The runner only starts when AGENT_ENGINE_ENABLED is true (never under
 * NODE_ENV=test). The live broker only exists when AGENT_LIVE_ENABLED is
 * true, so without it no live order can be built or signed.
 */

import config from "../config.js";
import db from "../db/index.js";
import { enqueueAgentNotification } from "../engine/notification-events.js";
import { coingecko } from "../intel/coingecko.js";
import { phoenixApi } from "../intel/phoenix-api.js";
import { logger } from "../logger.js";
import { AgentEngine } from "./engine.js";
import { PhoenixLiveBroker } from "./live.js";
import { PhoenixAgentMarketData } from "./market-data.js";
import { RosterService } from "./roster.js";
import { PgAgentStore } from "./store.js";

const log = logger.child({ module: "agent-runner" });

export const agentStore = new PgAgentStore(db);
export const agentMarketData = new PhoenixAgentMarketData(phoenixApi, coingecko);

export const rosterService = new RosterService(agentStore, config.AGENT_BACKTEST_PATH);

export const agentEngine = new AgentEngine({
    store: agentStore,
    market: agentMarketData,
    // Reads the owner's Phoenix account fresh, never through phoenixApi's 60 s cache.
    live: config.AGENT_LIVE_ENABLED ? new PhoenixLiveBroker() : null,
    builderFeeBps: config.AGENT_BUILDER_FEE_BPS,
    engineEnabled: config.AGENT_ENGINE_ENABLED,
    // Practice first (Revision 1): the same gate the roster shows.
    liveGate: (kind) => rosterService.liveGate(kind),
    notify: (agent, event) =>
        enqueueAgentNotification({
            wallet: agent.ownerWallet,
            agentId: agent.id,
            agentName: agent.name,
            eventId: event.id,
            eventType: event.type,
            text: event.text,
            symbol: event.data.symbol ?? null,
        }),
});


/** What the runner needs from the engine. */
export interface RunnerEngine {
    tick(): Promise<{ agents: number; errors: number }>;
    ensureHouseAgents(): Promise<void>;
}

/**
 * Singleton loop in the pattern of CopyOrchestrator. Ticks never overlap in
 * one process; start() is idempotent; stop() resolves once any tick in
 * progress has finished, and a stopped runner starts no new tick.
 */
export class AgentRunner {
    private static instance: AgentRunner | null = null;
    private interval: NodeJS.Timeout | null = null;
    private kickTimer: NodeJS.Timeout | null = null;
    /** The tick in progress. */
    private current: Promise<void> | null = null;
    private starting: Promise<void> | null = null;
    /** Bumped by stop(), so a start() still setting up backs out. */
    private generation = 0;

    constructor(private readonly engine: RunnerEngine) {}

    static getInstance(): AgentRunner {
        AgentRunner.instance ??= new AgentRunner(agentEngine);
        return AgentRunner.instance;
    }

    get running(): boolean {
        return this.interval !== null;
    }

    start(intervalMs = config.AGENT_TICK_INTERVAL_MS): Promise<void> {
        if (this.interval) return Promise.resolve();
        if (this.starting) return this.starting;
        const generation = this.generation;
        this.starting = (async () => {
            await this.engine.ensureHouseAgents();
            if (generation !== this.generation || this.interval) return;
            this.interval = setInterval(() => void this.tickNow(), intervalMs);
            log.info({ intervalMs, live: config.AGENT_LIVE_ENABLED, builderFeeBps: config.AGENT_BUILDER_FEE_BPS }, "agent runner started");
            void this.tickNow();
        })().finally(() => {
            this.starting = null;
        });
        return this.starting;
    }

    /** Stop ticking; resolves after the tick in progress (if any) has finished. */
    async stop(): Promise<void> {
        this.generation += 1;
        if (this.interval) clearInterval(this.interval);
        if (this.kickTimer) clearTimeout(this.kickTimer);
        this.interval = null;
        this.kickTimer = null;
        await this.starting?.catch(() => undefined);
        await this.current;
        log.info("agent runner stopped");
    }

    /** Run a tick soon (after a new agent), coalescing bursts. */
    kick(delayMs = 1_000): void {
        if (!this.interval || this.kickTimer) return;
        this.kickTimer = setTimeout(() => {
            this.kickTimer = null;
            void this.tickNow();
        }, delayMs);
        this.kickTimer.unref?.();
    }

    /** One tick while running; joins the tick in progress instead of starting a second. */
    tickNow(): Promise<void> {
        if (this.current) return this.current;
        if (!this.interval) return Promise.resolve();
        const started = Date.now();
        this.current = (async () => {
            try {
                const r = await this.engine.tick();
                const line = { ...r, ms: Date.now() - started, coingeckoCalls: coingecko.calls };
                if (r.errors > 0) log.warn(line, "agent tick done with errors");
                else log.info(line, "agent tick done");
            } catch (err) {
                log.error({ err: err instanceof Error ? err.stack : String(err) }, "agent tick failed");
            }
        })().finally(() => {
            this.current = null;
        });
        return this.current;
    }
}

export const agentsWillRun = (): boolean => config.AGENT_ENGINE_ENABLED && config.NODE_ENV !== "test";

export async function startAgents(): Promise<void> {
    if (!agentsWillRun()) {
        log.info("agent runner disabled (AGENT_ENGINE_ENABLED=false)");
        return;
    }
    await AgentRunner.getInstance().start();
}

/** Resolves once the tick in progress (if any) has finished. */
export function stopAgents(): Promise<void> {
    return AgentRunner.getInstance().stop();
}

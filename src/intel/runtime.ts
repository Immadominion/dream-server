/**
 * Process-wide intel wiring: one trader index, one indexer.
 *
 * The index is served from memory. When the indexer is enabled it is hydrated
 * from Postgres after migrations, then refreshed in the background. The
 * indexer never runs under NODE_ENV=test.
 */

import config from "../config.js";
import { logger } from "../logger.js";
import { coingecko } from "./coingecko.js";
import { helius } from "./helius.js";
import { TraderIndexer } from "./indexer.js";
import { phoenixApi } from "./phoenix-api.js";
import { seekerChecker } from "./seeker.js";
import { createPgPersistence, loadActiveBroadcasters, TraderIndex, type IndexPersistence } from "./store.js";

const log = logger.child({ module: "intel" });

let pg: IndexPersistence | null = null;
const lazyPg: IndexPersistence = {
    async load() {
        pg ??= await createPgPersistence();
        return pg.load();
    },
    async save(records, state) {
        pg ??= await createPgPersistence();
        return pg.save(records, state);
    },
};

export const traderIndex = new TraderIndex(lazyPg);

export const traderIndexer = new TraderIndexer({
    index: traderIndex,
    phoenix: phoenixApi,
    chain: helius,
    coingecko,
    loadBroadcasters: loadActiveBroadcasters,
    seeker: seekerChecker,
    usage: () => ({ coingeckoCalls: coingecko.calls, heliusCalls: helius.calls }),
});

export const indexerWillRun = (): boolean => config.INTEL_INDEXER_ENABLED && config.NODE_ENV !== "test";

/**
 * Call after migrations. Loads the saved index (so a replica with the indexer
 * off still serves the last list), then starts the indexer if enabled.
 */
export async function startIntel(): Promise<void> {
    if (config.NODE_ENV === "test") return;
    try {
        await traderIndex.hydrate();
        log.info({ traders: traderIndex.records.size }, "trader index loaded");
    } catch (err) {
        log.warn({ err: String(err) }, "trader index load failed; starting empty");
    }
    if (!indexerWillRun()) {
        log.info("trader indexer disabled");
        return;
    }
    if (!helius.configured) log.warn("HELIUS_API_KEY is not set: only broadcasters will be indexed");
    traderIndexer.start(config.INTEL_INDEXER_INTERVAL_MS);
}

export function stopIntel(): void {
    log.info({ coingeckoCalls: coingecko.calls, heliusCalls: helius.calls }, "intel stopping");
    traderIndexer.stop();
    phoenixApi.closeFeed();
}

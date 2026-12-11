/**
 * Background trader indexer.
 *
 * Each cycle:
 *  1. Reads recent transactions on a set of Phoenix market accounts from the
 *     chain (busiest markets by 24 h volume, plus a rotating slice of the
 *     rest), from each market's last slot cursor forward.
 *  2. Records the signers of order transactions and what they did.
 *  3. Adds active Dream broadcasters.
 *  4. Refreshes the Phoenix record (state, PnL, fills) of the stalest
 *     traders, scores and classifies them.
 *  5. Saves changed records.
 *
 * Sign-ups are not required: anyone trading on Phoenix shows up.
 */

import config from "../config.js";
import { logger } from "../logger.js";
import { aggregateTxs } from "./chain-scan.js";
import { classifyTrader } from "./classify.js";
import type { CoinGeckoApi } from "./coingecko.js";
import type { ChainSource } from "./helius.js";
import type { PhoenixApi, PhoenixMarketInfo } from "./phoenix-api.js";
import { SEEKER_TTL_MS, type SeekerApi } from "./seeker.js";
import { loadTraderProfile } from "./trader-profile.js";
import type { TraderIndex, TraderRecord } from "./store.js";

const log = logger.child({ module: "intel-indexer" });

export interface IndexerDeps {
    index: TraderIndex;
    phoenix: PhoenixApi;
    chain: ChainSource;
    coingecko: CoinGeckoApi;
    loadBroadcasters: () => Promise<Map<string, string | null>>;
    /** Seeker Genesis Token check for listed traders (daily). */
    seeker?: SeekerApi | null;
    seekerPerCycle?: number;
    marketsPerCycle?: number;
    pagesPerMarket?: number;
    enrichPerCycle?: number;
    enrichTtlMs?: number;
    now?: () => number;
    /** Upstream call counters, logged with each cycle (credit burn). */
    usage?: () => Record<string, number>;
}

export interface CycleReport {
    marketsScanned: number;
    txsRead: number;
    orderTxs: number;
    newSigners: number;
    enriched: number;
    seekerChecked: number;
    errors: number;
}

export class TraderIndexer {
    private timer: NodeJS.Timeout | null = null;
    private running = false;

    constructor(private readonly deps: IndexerDeps) {}

    private get now(): number {
        return (this.deps.now ?? Date.now)();
    }

    start(intervalMs = config.INTEL_INDEXER_INTERVAL_MS): void {
        if (this.timer) return;
        const tick = () => {
            void this.runCycle().catch((err) => log.error({ err }, "indexer cycle failed"));
        };
        tick();
        this.timer = setInterval(tick, intervalMs);
        this.timer.unref?.();
        log.info({ intervalMs }, "trader indexer started");
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    /** Markets to scan this cycle: busiest half by volume, then a rotating slice. */
    async pickMarkets(markets: PhoenixMarketInfo[]): Promise<PhoenixMarketInfo[]> {
        const budget = this.deps.marketsPerCycle ?? config.INTEL_INDEXER_MARKETS_PER_CYCLE;
        const volume = new Map<string, number>();
        try {
            const ex = await this.deps.coingecko.derivativesExchange("phoenix");
            for (const t of ex.tickers ?? []) {
                volume.set(t.base.toUpperCase(), Number(t.converted_volume?.usd ?? 0) || 0);
            }
        } catch (err) {
            log.warn({ err: String(err) }, "volume ranking unavailable; using market order");
        }
        const ranked = [...markets].sort(
            (a, b) => (volume.get(b.symbol.toUpperCase()) ?? 0) - (volume.get(a.symbol.toUpperCase()) ?? 0)
        );
        const topCount = Math.min(ranked.length, Math.ceil(budget / 2));
        const top = ranked.slice(0, topCount);
        const rest = ranked.slice(topCount);
        const picked = [...top];
        const state = this.deps.index.state;
        for (let i = 0; i < budget - topCount && rest.length > 0; i += 1) {
            picked.push(rest[(state.rotation + i) % rest.length]!);
        }
        if (rest.length > 0) state.rotation = (state.rotation + (budget - topCount)) % rest.length;
        return picked;
    }

    async runCycle(): Promise<CycleReport> {
        if (this.running) {
            return { marketsScanned: 0, txsRead: 0, orderTxs: 0, newSigners: 0, enriched: 0, seekerChecked: 0, errors: 0 };
        }
        this.running = true;
        const started = this.now;
        const report: CycleReport = {
            marketsScanned: 0,
            txsRead: 0,
            orderTxs: 0,
            newSigners: 0,
            enriched: 0,
            seekerChecked: 0,
            errors: 0,
        };
        const { index, phoenix, chain } = this.deps;
        try {
            // 1–2. Chain discovery.
            if (chain.configured) {
                const markets = (await phoenix.markets()).filter((m) => m.marketStatus === "active" && m.marketPubkey);
                const picked = await this.pickMarkets(markets);
                const pages = this.deps.pagesPerMarket ?? config.INTEL_INDEXER_PAGES_PER_MARKET;
                await Promise.all(
                    picked.map(async (m) => {
                        try {
                            const cursor = index.state.cursors[m.marketPubkey] ?? 0;
                            const txs = await chain.recentTransactions(m.marketPubkey, cursor, pages);
                            const batch = aggregateTxs(txs, m.symbol, this.now);
                            report.marketsScanned += 1;
                            report.txsRead += txs.length;
                            report.orderTxs += batch.orderTxs;
                            index.state.sampledOrderTxs += batch.orderTxs;
                            if (batch.newestSlot > cursor) index.state.cursors[m.marketPubkey] = batch.newestSlot;
                            for (const [signer, activity] of batch.bySigner) {
                                if (!index.get(signer)) report.newSigners += 1;
                                index.addActivity(signer, activity);
                            }
                        } catch (err) {
                            report.errors += 1;
                            log.warn({ market: m.symbol, err: String(err) }, "market scan failed");
                        }
                    })
                );
            }

            // 3. Broadcasters keep their badge.
            try {
                const broadcasters = await this.deps.loadBroadcasters();
                for (const [address, label] of broadcasters) index.upsertBroadcaster(address, label);
                index.demoteBroadcastersExcept(new Set(broadcasters.keys()));
            } catch (err) {
                log.warn({ err: String(err) }, "broadcaster list unavailable");
            }

            // 4. Enrichment.
            const due = this.dueForEnrichment();
            await Promise.all(
                due.map(async (rec) => {
                    try {
                        await this.enrich(rec);
                        report.enriched += 1;
                    } catch (err) {
                        report.errors += 1;
                        log.warn({ address: rec.address, err: String(err) }, "enrichment failed");
                    }
                })
            );

            // 4b. Seeker badge for listed traders, once a day each.
            report.seekerChecked = await this.checkSeekers(report);

            // 5. Persist.
            index.lastCycleAt = this.now;
            try {
                await index.flush();
            } catch (err) {
                log.warn({ err: String(err) }, "index save failed; kept in memory");
            }
            log.info(
                {
                    ...report,
                    ms: this.now - started,
                    traders: index.records.size,
                    sampled: index.state.sampledOrderTxs,
                    ...(this.deps.usage?.() ?? {}),
                },
                "indexer cycle done"
            );
            return report;
        } finally {
            this.running = false;
        }
    }

    private dueForEnrichment(): TraderRecord[] {
        const ttl = this.deps.enrichTtlMs ?? config.INTEL_ENRICH_TTL_MS;
        const limit = this.deps.enrichPerCycle ?? config.INTEL_ENRICH_PER_CYCLE;
        const now = this.now;
        const candidates = [...this.deps.index.records.values()].filter((r) => {
            if (r.notTrader && r.source !== "broadcaster") {
                // Re-check signers without an account once a day (new sign-ups).
                return r.enrichedAt === null || now - r.enrichedAt > 24 * 3_600_000;
            }
            // Crank-only keepers never trade; classify them without API calls.
            if (r.activity && r.activity.orderTxs === 0 && r.activity.crankTxs > 0 && r.source === "chain") {
                if (r.kind !== "bot") this.classifyOnly(r);
                return false;
            }
            return r.enrichedAt === null || now - r.enrichedAt > ttl;
        });
        candidates.sort((a, b) => {
            const pri = (r: TraderRecord) => (r.source === "broadcaster" ? 0 : r.enrichedAt === null ? 1 : 2);
            return pri(a) - pri(b) || (a.enrichedAt ?? 0) - (b.enrichedAt ?? 0) || (b.activity?.orderTxs ?? 0) - (a.activity?.orderTxs ?? 0);
        });
        return candidates.slice(0, limit);
    }

    private async checkSeekers(report: CycleReport): Promise<number> {
        const seeker = this.deps.seeker;
        if (!seeker?.configured) return 0;
        const now = this.now;
        const due = [...this.deps.index.records.values()]
            .filter((r) => this.deps.index.isListed(r) && (r.seekerCheckedAt === null || now - r.seekerCheckedAt > SEEKER_TTL_MS))
            .sort((a, b) => (a.seekerCheckedAt ?? 0) - (b.seekerCheckedAt ?? 0))
            .slice(0, this.deps.seekerPerCycle ?? 60);
        let checked = 0;
        await Promise.all(
            due.map(async (rec) => {
                try {
                    const result = await seeker.check(rec.address, { background: true });
                    rec.seeker = result.seeker;
                    rec.seekerCheckedAt = now;
                    this.deps.index.touch(rec.address);
                    checked += 1;
                } catch (err) {
                    // An RPC failure is not "no SGT": keep the last answer.
                    report.errors += 1;
                    log.warn({ address: rec.address, err: String(err) }, "seeker check failed");
                }
            })
        );
        return checked;
    }

    private classifyOnly(rec: TraderRecord): void {
        const c = classifyTrader({
            chain: rec.activity ? { activity: rec.activity, sampledOrderTxs: this.deps.index.state.sampledOrderTxs } : null,
        });
        rec.kind = c.kind;
        rec.kindReasons = c.reasons;
        this.deps.index.touch(rec.address);
    }

    async enrich(rec: TraderRecord): Promise<void> {
        const profile = await loadTraderProfile(this.deps.phoenix, rec.address, this.now, { background: true });
        rec.profile = profile;
        rec.enrichedAt = this.now;
        rec.notTrader = !profile.state.found;
        const c = classifyTrader({
            chain: rec.activity ? { activity: rec.activity, sampledOrderTxs: this.deps.index.state.sampledOrderTxs } : null,
            state: profile.state,
            fills: profile.fills,
        });
        rec.kind = c.kind;
        rec.kindReasons = c.reasons;
        this.deps.index.touch(rec.address);
    }
}

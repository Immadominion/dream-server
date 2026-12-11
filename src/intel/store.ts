/**
 * The trader index: in memory for serving, mirrored to Postgres so a restart
 * does not lose what the indexer has found. Postgres failures are logged and
 * never break the endpoints.
 */

import { eq, sql } from "drizzle-orm";
import type { ChainActivity } from "./chain-scan.js";
import { mergeActivity } from "./chain-scan.js";
import type { TraderProfile } from "./trader-profile.js";
import { round } from "./scoring.js";
import type { TraderKind, TraderListItem, TraderSource } from "./types.js";

export interface TraderRecord {
    address: string;
    source: TraderSource;
    label: string | null;
    activity: ChainActivity | null;
    profile: TraderProfile | null;
    kind: TraderKind;
    kindReasons: string[];
    notTrader: boolean;
    enrichedAt: number | null;
    /** Holds a verified Seeker Genesis Token. */
    seeker: boolean;
    seekerCheckedAt: number | null;
}

export interface IndexState {
    sampledOrderTxs: number;
    /** marketPubkey → newest slot already read. */
    cursors: Record<string, number>;
    rotation: number;
}

export interface IndexPersistence {
    load(): Promise<{ records: TraderRecord[]; state: IndexState | null }>;
    save(records: TraderRecord[], state: IndexState): Promise<void>;
}

export const noPersistence: IndexPersistence = {
    load: async () => ({ records: [], state: null }),
    save: async () => undefined,
};

export type TraderSort = "pnl7d" | "pnl30d" | "winRate";

/** Win rates from fewer closes than this do not rank. */
export const MIN_CLOSES_FOR_WIN_RATE = 5;
const MAX_RECORDS = 20_000;

export class TraderIndex {
    readonly records = new Map<string, TraderRecord>();
    state: IndexState = { sampledOrderTxs: 0, cursors: {}, rotation: 0 };
    lastCycleAt: number | null = null;
    private readonly dirty = new Set<string>();

    constructor(private readonly persistence: IndexPersistence = noPersistence) {}

    async hydrate(): Promise<void> {
        const { records, state } = await this.persistence.load();
        for (const r of records) this.records.set(r.address, r);
        if (state) this.state = state;
    }

    async flush(): Promise<void> {
        const changed = [...this.dirty].map((a) => this.records.get(a)).filter((r): r is TraderRecord => !!r);
        this.dirty.clear();
        await this.persistence.save(changed, this.state);
    }

    get(address: string): TraderRecord | undefined {
        return this.records.get(address);
    }

    touch(address: string): void {
        this.dirty.add(address);
    }

    addActivity(address: string, activity: ChainActivity): TraderRecord {
        let rec = this.records.get(address);
        if (!rec) {
            if (this.records.size >= MAX_RECORDS) this.evictOne();
            rec = {
                address,
                source: "chain",
                label: null,
                activity: { ...activity, markets: [...activity.markets] },
                profile: null,
                kind: "unknown",
                kindReasons: [],
                notTrader: false,
                enrichedAt: null,
                seeker: false,
                seekerCheckedAt: null,
            };
            this.records.set(address, rec);
        } else {
            rec.activity = rec.activity ? mergeActivity(rec.activity, activity) : { ...activity };
        }
        this.dirty.add(address);
        return rec;
    }

    upsertBroadcaster(address: string, label: string | null): TraderRecord {
        let rec = this.records.get(address);
        if (!rec) {
            rec = {
                address,
                source: "broadcaster",
                label,
                activity: null,
                profile: null,
                kind: "unknown",
                kindReasons: [],
                notTrader: false,
                enrichedAt: null,
                seeker: false,
                seekerCheckedAt: null,
            };
            this.records.set(address, rec);
            this.dirty.add(address);
        } else if (rec.source !== "broadcaster" || rec.label !== label) {
            rec.source = "broadcaster";
            rec.label = label;
            this.dirty.add(address);
        }
        return rec;
    }

    /** Broadcasters no longer active go back to plain chain records. */
    demoteBroadcastersExcept(active: Set<string>): void {
        for (const rec of this.records.values()) {
            if (rec.source === "broadcaster" && !active.has(rec.address)) {
                rec.source = "chain";
                rec.label = null;
                this.dirty.add(rec.address);
            }
        }
    }

    private evictOne(): void {
        let victim: TraderRecord | undefined;
        for (const rec of this.records.values()) {
            if (rec.source === "broadcaster") continue;
            const seen = rec.activity?.lastSeenAt ?? 0;
            if (!victim || seen < (victim.activity?.lastSeenAt ?? 0)) victim = rec;
        }
        if (victim) this.records.delete(victim.address);
    }

    /** Records shown in /v1/intel/traders (before the bot and Seeker filters). */
    isListed(rec: TraderRecord): boolean {
        const p = rec.profile;
        if (!p || !p.state.found) return false;
        return rec.source === "broadcaster" || (!rec.notTrader && p.fills.trades30d > 0);
    }

    /** Ranked list for /v1/intel/traders. */
    list(sort: TraderSort, limit: number, includeBots = false, seekerOnly = false): TraderListItem[] {
        const items: Array<{ item: TraderListItem; key: number | null }> = [];
        for (const rec of this.records.values()) {
            const p = rec.profile;
            if (!p || !this.isListed(rec)) continue;
            if (!includeBots && rec.source !== "broadcaster" && rec.kind === "bot") continue;
            if (seekerOnly && !rec.seeker) continue;
            const item = toListItem(rec);
            const key =
                sort === "pnl30d"
                    ? item.pnl30dUsd
                    : sort === "winRate"
                      ? p.fills.closes30d >= MIN_CLOSES_FOR_WIN_RATE
                          ? item.winRatePct
                          : null
                      : item.pnl7dUsd;
            items.push({ item, key });
        }
        items.sort((a, b) => {
            if (a.key === null && b.key === null) return (b.item.trades30d ?? 0) - (a.item.trades30d ?? 0);
            if (a.key === null) return 1;
            if (b.key === null) return -1;
            return b.key - a.key;
        });
        return items.slice(0, limit).map((x) => x.item);
    }
}

export function toListItem(rec: TraderRecord): TraderListItem {
    const p = rec.profile;
    return {
        address: rec.address,
        source: rec.source,
        label: rec.label,
        kind: rec.kind,
        seeker: rec.seeker,
        pnl7dUsd: p?.pnl.pnl7dUsd ?? null,
        pnl30dUsd: p?.pnl.pnl30dUsd ?? null,
        winRatePct: p?.fills.winRatePct ?? null,
        trades30d: p?.fills.trades30d ?? 0,
        maxDrawdownPct: p?.pnl.maxDrawdownPct ?? null,
        collateralUsd: round(p?.state.collateralUsd ?? 0, 2),
        lastTradeAt: p?.fills.lastTradeAt ?? null,
        openPositions: p?.state.openPositions ?? [],
    };
}

// ── Postgres persistence ───────────────────────────────────────────────────

export async function createPgPersistence(): Promise<IndexPersistence> {
    const [{ default: db }, schema] = await Promise.all([import("../db/index.js"), import("../db/schema.js")]);
    const { intelTraders, intelIndexState } = schema;
    return {
        async load() {
            const rows = await db.select().from(intelTraders);
            const [stateRow] = await db.select().from(intelIndexState).where(eq(intelIndexState.id, "main")).limit(1);
            return {
                records: rows.map((r) => ({
                    address: r.address,
                    source: r.source === "broadcaster" ? "broadcaster" : "chain",
                    label: r.label,
                    activity: (r.activity as ChainActivity | null) ?? null,
                    profile: (r.profile as TraderProfile | null) ?? null,
                    kind: (["person", "bot", "unknown"].includes(r.kind) ? r.kind : "unknown") as TraderKind,
                    kindReasons: Array.isArray(r.kindReasons) ? (r.kindReasons as string[]) : [],
                    notTrader: r.notTrader,
                    enrichedAt: r.enrichedAt ? r.enrichedAt.getTime() : null,
                    seeker: r.seeker,
                    seekerCheckedAt: r.seekerCheckedAt ? r.seekerCheckedAt.getTime() : null,
                })),
                state: stateRow
                    ? {
                          sampledOrderTxs: stateRow.sampledOrderTxs,
                          cursors: (stateRow.cursors as Record<string, number>) ?? {},
                          rotation: stateRow.rotation,
                      }
                    : null,
            };
        },
        async save(records, state) {
            const now = new Date();
            for (let i = 0; i < records.length; i += 200) {
                const batch = records.slice(i, i + 200).map((r) => ({
                    address: r.address,
                    source: r.source,
                    label: r.label,
                    activity: r.activity,
                    profile: r.profile,
                    kind: r.kind,
                    kindReasons: r.kindReasons,
                    notTrader: r.notTrader,
                    enrichedAt: r.enrichedAt ? new Date(r.enrichedAt) : null,
                    seeker: r.seeker,
                    seekerCheckedAt: r.seekerCheckedAt ? new Date(r.seekerCheckedAt) : null,
                    updatedAt: now,
                }));
                await db
                    .insert(intelTraders)
                    .values(batch)
                    .onConflictDoUpdate({
                        target: intelTraders.address,
                        set: {
                            source: sqlExcluded("source"),
                            label: sqlExcluded("label"),
                            activity: sqlExcluded("activity"),
                            profile: sqlExcluded("profile"),
                            kind: sqlExcluded("kind"),
                            kindReasons: sqlExcluded("kind_reasons"),
                            notTrader: sqlExcluded("not_trader"),
                            enrichedAt: sqlExcluded("enriched_at"),
                            seeker: sqlExcluded("seeker"),
                            seekerCheckedAt: sqlExcluded("seeker_checked_at"),
                            updatedAt: now,
                        },
                    });
            }
            await db
                .insert(intelIndexState)
                .values({ id: "main", ...state, updatedAt: now })
                .onConflictDoUpdate({
                    target: intelIndexState.id,
                    set: {
                        sampledOrderTxs: state.sampledOrderTxs,
                        cursors: state.cursors,
                        rotation: state.rotation,
                        updatedAt: now,
                    },
                });
        },
    };
}

const sqlExcluded = (column: string) => sql.raw(`excluded.${column}`);

/** Active broadcasters (address → display name) from the existing store. */
export async function loadActiveBroadcasters(): Promise<Map<string, string | null>> {
    const [{ default: db }, { broadcasters }] = await Promise.all([
        import("../db/index.js"),
        import("../db/schema.js"),
    ]);
    const rows = await db
        .select({ address: broadcasters.address, displayName: broadcasters.displayName })
        .from(broadcasters)
        .where(eq(broadcasters.isActive, true));
    return new Map(rows.map((r) => [r.address, r.displayName ?? null]));
}


/**
 * CopyOrchestrator — always-on copy-trading loop.
 *
 * Every tick, for each leader with active followers:
 *  1. Read the leader's Phoenix state. A failed read (null) skips the leader
 *     for this tick: no diff, no snapshot write, no orders.
 *  2. Settle earlier opens that were broadcast but not yet confirmed.
 *  3. Diff against the stored snapshot (./diff.ts). A close needs the
 *     position gone on two consecutive successful reads.
 *  4. Closes: close every copy position the engine opened for a subscription
 *     whose leader position is gone (or flipped) — reduce-only, in the
 *     follower account recorded at open, after a fresh follower read. Never
 *     the follower's own positions; never a re-send while an earlier attempt
 *     might still land.
 *  5. Opens/increases: checks and caps, then claim the change under its
 *     idempotency key (mirror_executions, status pending) BEFORE sending,
 *     then confirm on chain. Points, attribution and the push only follow a
 *     confirmed transaction.
 *  6. Write the snapshot. Each follower's work is wrapped on its own, so one
 *     failure never stops the snapshot from advancing.
 *
 * Only the process holding the engine lock runs ticks (src/engine/
 * engine-lock.ts). The first poll for a leader BASELINES current positions:
 * positions open before the follower enabled copying are never mirrored.
 */

import config from "../config.js";
import db from "../db/index.js";
import type { CopySubscriptionRow } from "../db/schema.js";
import { leaderTradeContext, type LeaderTradeContext } from "../intel/push-check.js";
import { logger } from "../logger.js";
import {
    checkSignature,
    confirmSignature,
    type ConfirmResult,
    type SignatureCheck,
} from "../phoenix/confirm.js";
import {
    closePosition,
    placeMarketOrder,
    type OrderResult,
    type PlaceOrderParams,
} from "../phoenix/order-service.js";
import { fetchTraderPositions } from "../phoenix/trader-state.js";
import { isSolanaAddress, normalizeCopySettings, type LeaderPosition } from "../phoenix/types.js";
import { recordCopyAttribution, type AttributionEvent } from "./attribution.js";
import { PgCopyStore, type CopyStore, type ExecRecord, type NewExec } from "./copy-store.js";
import {
    isLegacySnapshot,
    positionKey,
    reconcileSnapshot,
    type PositionChange,
    type SnapshotPosition,
} from "./diff.js";
import {
    enqueueCopyExecutionNotification,
    type CopyExecutionNotification,
} from "./notification-events.js";

const log = logger.child({ module: "copy-orchestrator" });

/** Limits that hold whatever a subscription's settings say. */
export const COPY_CAPS = {
    /** Mirrored opens + increases per subscription per UTC day. */
    maxOpensPerSubscriptionPerDay: 10,
    /** Collateral in open copy positions per follower, across all leaders. */
    maxOpenCollateralPerFollowerUsd: 3000,
    /** Smallest order the engine sends (an increase can be smaller than copyUSDC). */
    minNotionalUsd: 1,
};

/** After this a blockhash has expired: an unseen transaction can no longer land. */
export const BLOCKHASH_EXPIRY_MS = 3 * 60_000;
const CLOSE_RETRY_BACKOFF_MS = 30_000;
const MAX_CLOSE_ATTEMPTS = 10;
/** A copy position missing from the follower's state this long after opening is gone, not lagging. */
const PRUNE_MIN_AGE_MS = 2 * 60_000;
/** Pending/unknown opens count toward the collateral cap for this long. */
const UNSETTLED_CAP_WINDOW_MS = 60 * 60_000;
const DAY_MS = 86_400_000;

export interface CloseOrderParams {
    privyWalletId: string;
    authority: string;
    symbol: string;
    positionSide: "long" | "short";
    sizeBase: number;
    pdaIndex?: number;
}

export interface TradeContextInput {
    leader: string;
    symbol: string;
    side: "long" | "short";
    sizeUsd: number;
    leverage: number | null | undefined;
}

export interface OrchestratorDeps {
    store: CopyStore;
    /** Fresh, uncached, fail-closed read: null on any failure. */
    readPositions(authority: string): Promise<LeaderPosition[] | null>;
    placeOrder(params: PlaceOrderParams): Promise<OrderResult>;
    closeOrder(params: CloseOrderParams): Promise<OrderResult>;
    confirm(signature: string): Promise<ConfirmResult>;
    checkSignature(signature: string): Promise<SignatureCheck>;
    tradeContext(input: TradeContextInput): Promise<LeaderTradeContext>;
    notify(input: CopyExecutionNotification): Promise<void>;
    attribute(event: AttributionEvent): Promise<void>;
    now(): number;
    intervalMs: number;
}

function defaultDeps(): OrchestratorDeps {
    return {
        store: new PgCopyStore(db),
        readPositions: (authority) => fetchTraderPositions(authority, { priority: "position" }),
        placeOrder: (params) => placeMarketOrder(params),
        closeOrder: (params) => closePosition(params),
        confirm: (signature) => confirmSignature(signature, { timeoutMs: 30_000 }),
        checkSignature: (signature) => checkSignature(signature),
        tradeContext: (input) => leaderTradeContext(input),
        notify: (input) => enqueueCopyExecutionNotification(input),
        attribute: (event) => recordCopyAttribution(event),
        now: () => Date.now(),
        intervalMs: config.LEADER_POLL_INTERVAL_MS,
    };
}

type Location = { pdaIndex: number; subaccountIndex: number };

const utcDayStart = (ms: number) => new Date(Math.floor(ms / DAY_MS) * DAY_MS);
const round2 = (n: number) => Math.round(n * 100) / 100;
const roundPrice = (p: number) => Number(p.toPrecision(6));
const locationOf = (r: ExecRecord): Location | null =>
    r.followerPdaIndex !== null && r.followerSubaccountIndex !== null
        ? { pdaIndex: r.followerPdaIndex, subaccountIndex: r.followerSubaccountIndex }
        : null;
const at = (p: LeaderPosition, loc: Location) =>
    (p.pdaIndex ?? 0) === loc.pdaIndex && (p.subaccountIndex ?? 0) === loc.subaccountIndex;

/** Collateral to mirror for a change: copyUSDC for an open, its share for an increase. */
export function mirrorNotional(change: PositionChange, copyUSDC: number): number {
    if (change.type !== "increased" || !change.previousSize || change.previousSize <= 0) return copyUSDC;
    const growth = (change.position.size - change.previousSize) / change.previousSize;
    return round2(copyUSDC * Math.min(1, Math.max(0, growth)));
}

type ContextFor = (market: string, side: "long" | "short", sizeUsd: number, leverage: number | null | undefined) => Promise<LeaderTradeContext>;

export class CopyOrchestrator {
    private static instance: CopyOrchestrator | null = null;
    private interval: NodeJS.Timeout | null = null;
    private inflight: Promise<void> | null = null;
    /** Set by stop(): the tick in flight finishes its current leader, then ends. */
    private stopRequested = false;

    constructor(private readonly deps: OrchestratorDeps) {}

    static getInstance(): CopyOrchestrator {
        CopyOrchestrator.instance ??= new CopyOrchestrator(defaultDeps());
        return CopyOrchestrator.instance;
    }

    get running(): boolean {
        return this.interval !== null;
    }

    /** Start the polling loop and do one immediate sync. Only the lock holder calls this. */
    async start(): Promise<void> {
        if (this.interval) return;
        this.stopRequested = false;
        this.interval = setInterval(() => {
            void this.syncNow();
        }, this.deps.intervalMs);
        log.info({ intervalMs: this.deps.intervalMs }, "orchestrator started");
        await this.syncNow();
    }

    /** Stop the loop and wait for the tick in flight to finish. */
    async stop(): Promise<void> {
        this.stopRequested = true;
        if (this.interval) {
            clearInterval(this.interval);
            this.interval = null;
            log.info("orchestrator stopped");
        }
        if (this.inflight) await this.inflight;
    }

    /** Ask for a tick soon. A no-op unless this process runs the engine. */
    kick(): void {
        if (this.running) void this.syncNow();
    }

    /** Run one tick; while one is running, returns that one. */
    syncNow(): Promise<void> {
        if (this.inflight) return this.inflight;
        const run = (async () => {
            try {
                await this.tick();
            } catch (err) {
                log.error({ err }, "sync tick failed");
            } finally {
                this.inflight = null;
            }
        })();
        this.inflight = run;
        return run;
    }

    /** One pass over every leader. Exposed for tests; use syncNow() elsewhere. */
    async tick(): Promise<void> {
        const rows = await this.deps.store.activeSubscriptions();
        const grouped = new Map<string, CopySubscriptionRow[]>();
        for (const row of rows) {
            if (!isSolanaAddress(row.leaderWallet) || !isSolanaAddress(row.followerWallet)) {
                log.warn({ id: row.id }, "subscription with an invalid wallet address — ignored");
                continue;
            }
            if (row.leaderWallet === row.followerWallet) {
                log.warn({ id: row.id }, "self-follow subscription — ignored");
                continue;
            }
            grouped.set(row.leaderWallet, [...(grouped.get(row.leaderWallet) ?? []), row]);
        }
        for (const [leaderWallet, subscriptions] of grouped) {
            if (this.stopRequested && !this.interval) break;
            try {
                await this.processLeader(leaderWallet, subscriptions);
            } catch (err) {
                log.error({ leaderWallet, err }, "leader sync failed");
            }
        }
    }

    private async processLeader(leaderWallet: string, subscriptions: CopySubscriptionRow[]): Promise<void> {
        const { store } = this.deps;
        const current = await this.deps.readPositions(leaderWallet);
        if (current === null) {
            log.warn({ leaderWallet }, "leader state unavailable — skipping this tick");
            return;
        }
        const contextFor = this.contextMemo(leaderWallet);

        // Settle what earlier ticks left unconfirmed before acting again.
        for (const sub of subscriptions) {
            await this.isolate(sub, "reconcile", () => this.reconcileOpens(sub, contextFor));
        }

        const snapshot = await store.getSnapshot(leaderWallet);
        if (!snapshot || isLegacySnapshot(snapshot.positions)) {
            await store.saveSnapshot(leaderWallet, current);
            log.info({ leaderWallet, positions: current.length }, "leader baseline snapshot created");
            return;
        }

        const { changes, next } = reconcileSnapshot(snapshot.positions, current);
        if (changes.length > 0) {
            log.info({ leaderWallet, changes: changes.map((c) => `${c.type}:${c.key}`) }, "leader changes detected");
        }

        // Closes first, so a flip closes the old side before the new one opens.
        for (const sub of subscriptions) {
            await this.isolate(sub, "closes", () => this.syncCloses(sub, next));
        }
        for (const change of changes) {
            if (change.type === "closed") continue; // syncCloses acts on confirmed absences
            for (const sub of subscriptions) {
                await this.isolate(sub, change.type, () => this.mirrorOpen(sub, change, snapshot.seq, contextFor));
            }
        }

        await store.saveSnapshot(leaderWallet, next);
    }

    /** One follower's failure is logged and never stops the others or the snapshot write. */
    private async isolate(sub: CopySubscriptionRow, what: string, work: () => Promise<void>): Promise<void> {
        try {
            await work();
        } catch (err) {
            log.error({ follower: sub.followerWallet, leader: sub.leaderWallet, what, err }, "follower mirror failed");
        }
    }

    /** Push context, computed once per (leader, market, side, size) per tick. */
    private contextMemo(leader: string): ContextFor {
        const memo = new Map<string, Promise<LeaderTradeContext>>();
        return (market, side, sizeUsd, leverage) => {
            const key = `${market}:${side}:${sizeUsd}`;
            let hit = memo.get(key);
            if (!hit) {
                hit = this.deps
                    .tradeContext({ leader, symbol: market, side, sizeUsd, leverage })
                    .catch(() => ({ checkLine: null, leverage: leverage ?? null, label: null }));
                memo.set(key, hit);
            }
            return hit;
        };
    }

    // ── Opens and increases ─────────────────────────────────────────────

    private async mirrorOpen(
        sub: CopySubscriptionRow,
        change: PositionChange,
        seq: number,
        contextFor: ContextFor
    ): Promise<void> {
        const { store } = this.deps;
        const now = this.deps.now();
        const settings = normalizeCopySettings(sub.settings);
        const follower = sub.followerWallet;
        const openSide = change.side === "long" ? "buy" : "sell";
        const notional = mirrorNotional(change, settings.copyUSDC);
        const base: NewExec = {
            subscriptionId: sub.id,
            followerWallet: follower,
            leaderWallet: sub.leaderWallet,
            market: change.market,
            changeType: change.type,
            side: openSide,
            quantity: 0,
            notionalUsdc: notional,
            status: "skipped",
            changeId: `${seq}:${change.type}:${change.key}`,
            positionKey: change.key,
            leaderSide: change.side,
        };
        const skip = async (reason: string) => {
            if ((await store.claim({ ...base, error: reason })) !== null) {
                log.info({ follower, leader: sub.leaderWallet, market: change.market, type: change.type, reason }, "mirror skipped");
            }
        };

        const entry = change.position.entryPrice;
        if (!(entry > 0)) return skip("no_entry_price");
        if (notional < COPY_CAPS.minNotionalUsd) return skip("increase_too_small");
        const signer = await store.follower(follower);
        if (!signer || signer.signerStatus !== "active") return skip("signer_inactive");
        if (signer.points <= 0) return skip("out_of_points");
        const today = await store.countOpensSince(follower, sub.leaderWallet, utcDayStart(now));
        if (today >= COPY_CAPS.maxOpensPerSubscriptionPerDay) return skip("daily_open_cap");

        const state = await this.deps.readPositions(follower);
        if (state === null) return skip("follower_state_unavailable");
        const records = await this.refreshRecords(follower, state, now);
        const inMarket = state.filter((p) => p.market === change.market);
        if (change.type === "opened") {
            // Never mix a copy into a position the follower (or another copy) holds.
            if (inMarket.length > 0) return skip("follower_has_position_in_market");
        } else {
            const own = records.find(
                (r) => r.subscriptionId === sub.id && r.positionKey === change.key && r.status === "done" && locationOf(r)
            );
            const loc = own ? locationOf(own) : null;
            if (!loc || inMarket.length !== 1 || !at(inMarket[0]!, loc) || inMarket[0]!.side !== change.side) {
                return skip("no_copy_position_to_increase");
            }
        }
        const committed = records
            .filter((r) => r.status === "done" || now - r.createdAt.getTime() < UNSETTLED_CAP_WINDOW_MS)
            .reduce((sum, r) => sum + r.notionalUsdc, 0);
        if (committed + notional > COPY_CAPS.maxOpenCollateralPerFollowerUsd) return skip("collateral_cap");

        // Claim BEFORE sending: a crash after this line can never re-send it.
        const id = await store.claim({ ...base, status: "pending" });
        if (id === null) return; // this change was already handled
        const quantity = notional / entry;
        const stopLossPrice = roundPrice(
            entry * (change.side === "long" ? 1 - settings.stopLossRatio : 1 + settings.stopLossRatio)
        );
        const result = await this.deps.placeOrder({
            privyWalletId: sub.privyWalletId,
            authority: follower,
            symbol: change.market,
            side: openSide,
            quantity,
            transferAmountUsdc: Math.round(notional * 1e6),
            stopLossPrice,
            slippageBps: Math.round(settings.maxSlippage * 10_000),
        });

        if (!result.success || !result.txSignature) {
            const status = result.outcome === "unknown" ? "unknown" : "failed";
            await store.update(id, { status, error: result.error ?? "order failed" });
            if (status === "unknown") log.error({ follower, market: change.market, id }, "open may have been sent — not retried");
            return;
        }
        await store.update(id, { txSignature: result.txSignature, quantity });
        const confirmed = await this.deps.confirm(result.txSignature);
        if (confirmed === "failed") {
            await store.update(id, { status: "failed", error: "transaction failed on chain" });
            return;
        }
        if (confirmed === "unknown") {
            log.warn({ follower, market: change.market, id }, "open not confirmed yet — settles next tick");
            return;
        }
        await this.finalizeOpen(sub, { id, market: change.market, changeType: change.type, side: openSide, leaderSide: change.side, notionalUsdc: notional, txSignature: result.txSignature, leverage: change.position.leverage }, contextFor);
    }

    /** A confirmed open: record it, then charge, attribute and notify. */
    private async finalizeOpen(
        sub: CopySubscriptionRow,
        rec: {
            id: number;
            market: string;
            changeType: string;
            side: string;
            leaderSide: "long" | "short";
            notionalUsdc: number;
            txSignature: string;
            leverage?: number | null;
        },
        contextFor: ContextFor
    ): Promise<void> {
        const { store } = this.deps;
        const follower = sub.followerWallet;
        const loc = await this.captureLocation(follower, rec.market, rec.leaderSide);
        // Done first: a crash after this can cost a point, never charge twice.
        await store.update(rec.id, {
            status: "done",
            error: null,
            followerPdaIndex: loc?.pdaIndex ?? null,
            followerSubaccountIndex: loc?.subaccountIndex ?? null,
        });
        const points = await store.debitPoint(follower);
        if (points === null) log.warn({ follower, id: rec.id }, "no copy point left to charge for a confirmed open");

        await this.deps.attribute({
            walletAddress: follower,
            broadcasterAddress: sub.leaderWallet,
            market: rec.market,
            side: rec.side,
            notionalUsdc: rec.notionalUsdc,
            eventType: rec.changeType,
        });
        const changeType = rec.changeType === "increased" ? "increased" : "opened";
        const context = changeType === "opened" ? await contextFor(rec.market, rec.leaderSide, rec.notionalUsdc, rec.leverage) : null;
        await this.deps.notify({
            followerWallet: follower,
            leaderWallet: sub.leaderWallet,
            market: rec.market,
            leaderSide: rec.leaderSide,
            changeType,
            notionalUsdc: rec.notionalUsdc,
            txSignature: rec.txSignature,
            leaderLeverage: context?.leverage ?? rec.leverage ?? null,
            checkLine: context?.checkLine ?? null,
            leaderLabel: context?.label ?? null,
        });
    }

    /** Settle opens broadcast in earlier ticks that never confirmed in time. */
    private async reconcileOpens(sub: CopySubscriptionRow, contextFor: ContextFor): Promise<void> {
        const { store } = this.deps;
        const now = this.deps.now();
        for (const row of await store.unsettledOpens(sub.followerWallet, sub.leaderWallet)) {
            const age = now - row.createdAt.getTime();
            if (!row.txSignature) {
                // Claimed, but the send never reported back (crash, or a signer
                // error after a possible broadcast). Never re-sent.
                if (row.status === "pending" && age > BLOCKHASH_EXPIRY_MS) {
                    await store.update(row.id, { status: "unknown", error: "interrupted before the send was recorded; not retried" });
                    log.error({ follower: sub.followerWallet, id: row.id }, "open interrupted mid-send — check the follower's account");
                }
                continue;
            }
            const check = await this.deps.checkSignature(row.txSignature);
            if (check === "confirmed") {
                await this.finalizeOpen(
                    sub,
                    {
                        id: row.id,
                        market: row.market,
                        changeType: row.changeType,
                        side: row.side,
                        leaderSide: row.leaderSide ?? (row.side === "buy" ? "long" : "short"),
                        notionalUsdc: row.notionalUsdc,
                        txSignature: row.txSignature,
                    },
                    contextFor
                );
            } else if (check === "failed") {
                await store.update(row.id, { status: "failed", error: "transaction failed on chain" });
            } else if (check === "not_found" && age > BLOCKHASH_EXPIRY_MS) {
                await store.update(row.id, { status: "failed", error: "expired: never landed" });
            }
        }
    }

    /** The follower account holding a just-opened copy: the only position in that market on that side. */
    private async captureLocation(follower: string, market: string, side: "long" | "short"): Promise<Location | null> {
        const state = await this.deps.readPositions(follower);
        if (state === null) return null;
        const hits = state.filter((p) => p.market === market && p.side === side);
        return hits.length === 1 ? { pdaIndex: hits[0]!.pdaIndex ?? 0, subaccountIndex: hits[0]!.subaccountIndex ?? 0 } : null;
    }

    /**
     * The follower's live copy records against a fresh state: fill in
     * locations not captured at open, and mark closed the copy positions that
     * are gone (stop loss, liquidation, closed by hand).
     */
    private async refreshRecords(follower: string, state: LeaderPosition[], now: number): Promise<ExecRecord[]> {
        const { store } = this.deps;
        const records = await store.openCopyRecords(follower);
        const claimed = new Set(records.map(locationOf).filter(Boolean).map((l) => `${l!.pdaIndex}:${l!.subaccountIndex}`));
        for (const r of records) {
            if (r.status !== "done" || locationOf(r) || !r.leaderSide) continue;
            const hits = state.filter(
                (p) => p.market === r.market && p.side === r.leaderSide && !claimed.has(`${p.pdaIndex ?? 0}:${p.subaccountIndex ?? 0}`)
            );
            if (hits.length !== 1) continue;
            r.followerPdaIndex = hits[0]!.pdaIndex ?? 0;
            r.followerSubaccountIndex = hits[0]!.subaccountIndex ?? 0;
            await store.update(r.id, { followerPdaIndex: r.followerPdaIndex, followerSubaccountIndex: r.followerSubaccountIndex });
        }
        const gone = records.filter((r) => {
            const loc = locationOf(r);
            if (r.status !== "done" || !loc || now - r.createdAt.getTime() < PRUNE_MIN_AGE_MS) return false;
            return !state.some((p) => p.market === r.market && at(p, loc) && p.side === r.leaderSide);
        });
        if (gone.length > 0) {
            await store.markClosed(gone.map((r) => r.id), new Date(now));
            log.info({ follower, ids: gone.map((r) => r.id) }, "copy positions closed outside the engine");
        }
        const goneIds = new Set(gone.map((r) => r.id));
        return records.filter((r) => !goneIds.has(r.id));
    }

    // ── Closes ──────────────────────────────────────────────────────────

    /** Close this subscription's copy positions whose leader position is gone or flipped. */
    private async syncCloses(sub: CopySubscriptionRow, leaderNow: SnapshotPosition[]): Promise<void> {
        const leaderByKey = new Map(leaderNow.map((p) => [positionKey(p), p]));
        const records = (await this.deps.store.openCopyRecords(sub.followerWallet)).filter(
            (r) => r.subscriptionId === sub.id && r.leaderWallet === sub.leaderWallet && r.status === "done"
        );
        const stale = records.filter((r) => {
            const lp = leaderByKey.get(r.positionKey ?? "");
            return !lp || lp.side !== r.leaderSide;
        });
        if (stale.length === 0) return;

        const groups = new Map<string, ExecRecord[]>();
        for (const r of stale) {
            const loc = locationOf(r);
            const key = `${r.market}|${loc ? `${loc.pdaIndex}:${loc.subaccountIndex}` : `?${r.positionKey}`}`;
            groups.set(key, [...(groups.get(key) ?? []), r]);
        }
        let state: LeaderPosition[] | null | undefined;
        const readState = async () => {
            if (state === undefined) state = await this.deps.readPositions(sub.followerWallet);
            return state;
        };
        for (const group of groups.values()) {
            await this.closeGroup(sub, group, readState);
        }
    }

    private async closeGroup(
        sub: CopySubscriptionRow,
        group: ExecRecord[],
        readState: () => Promise<LeaderPosition[] | null>
    ): Promise<void> {
        const { store } = this.deps;
        const now = this.deps.now();
        const follower = sub.followerWallet;
        const head = group[0]!;
        const copySide = head.leaderSide ?? (head.side === "buy" ? "long" : "short");
        const ctx = { follower, leader: sub.leaderWallet, market: head.market, openId: head.id };

        const attempts = await store.closeAttempts(follower, sub.leaderWallet, head.market, head.id);
        const last = attempts[0];
        let lastSendUnresolved = false;
        if (last && (last.status === "pending" || last.status === "unknown")) {
            const age = now - last.createdAt.getTime();
            if (last.txSignature) {
                const check = await this.deps.checkSignature(last.txSignature);
                if (check === "confirmed") {
                    await store.update(last.id, { status: "done" });
                    await this.closed(sub, group, copySide, last.txSignature);
                    return;
                }
                if (check === "failed") {
                    await store.update(last.id, { status: "failed", error: "transaction failed on chain" });
                } else if (check === "not_found" && age > BLOCKHASH_EXPIRY_MS) {
                    await store.update(last.id, { status: "failed", error: "expired: never landed" });
                } else {
                    return; // may still land: never send another close on top of it
                }
            } else {
                if (age <= BLOCKHASH_EXPIRY_MS) return; // wait until it can no longer land
                lastSendUnresolved = true; // decided below from a fresh read
            }
        } else if (last && last.status === "failed" && now - last.createdAt.getTime() < CLOSE_RETRY_BACKOFF_MS) {
            return;
        }
        if (attempts.filter((a) => a.status === "failed").length >= MAX_CLOSE_ATTEMPTS) {
            log.error(ctx, "copy close failed too many times — needs a manual close");
            return;
        }

        const state = await readState();
        if (state === null) return; // fail closed: try again next tick

        const loc = locationOf(head);
        if (!loc) {
            log.error(ctx, "copy position's follower account unknown — not closing");
            return;
        }
        const pos = state.find((p) => p.market === head.market && at(p, loc));
        if (!pos || pos.side !== copySide) {
            if (lastSendUnresolved && last) await store.update(last.id, { status: "done", error: "position gone after an unconfirmed send" });
            await store.markClosed(group.map((r) => r.id), new Date(now));
            log.info(ctx, "copy position already gone — nothing to close");
            return;
        }
        if (lastSendUnresolved && last) {
            await store.update(last.id, { status: "failed", error: "expired: never landed (position unchanged)" });
        }
        if (state.filter((p) => p.market === head.market).length > 1) {
            // A reduce-only order names a market, not an account: with two
            // positions there, it could shrink the follower's own one.
            log.error(ctx, "follower holds several positions in this market — not closing the copy");
            return;
        }

        const id = await store.claim({
            subscriptionId: sub.id,
            followerWallet: follower,
            leaderWallet: sub.leaderWallet,
            market: head.market,
            changeType: "closed",
            side: copySide === "long" ? "sell" : "buy",
            quantity: pos.size,
            notionalUsdc: 0,
            status: "pending",
            changeId: `close:${head.id}:${attempts.length + 1}`,
            positionKey: head.positionKey ?? "",
            leaderSide: copySide,
        });
        if (id === null) return;
        const result = await this.deps.closeOrder({
            privyWalletId: sub.privyWalletId,
            authority: follower,
            symbol: head.market,
            positionSide: pos.side,
            sizeBase: pos.size,
            pdaIndex: pos.pdaIndex,
        });
        if (!result.success || !result.txSignature) {
            await store.update(id, {
                status: result.outcome === "unknown" ? "unknown" : "failed",
                error: result.error ?? "close failed",
            });
            return;
        }
        await store.update(id, { txSignature: result.txSignature });
        const confirmed = await this.deps.confirm(result.txSignature);
        if (confirmed === "confirmed") {
            await store.update(id, { status: "done" });
            await this.closed(sub, group, copySide, result.txSignature);
        } else if (confirmed === "failed") {
            await store.update(id, { status: "failed", error: "transaction failed on chain" });
        } // unknown: stays pending and is checked before any new attempt
    }

    private async closed(sub: CopySubscriptionRow, group: ExecRecord[], side: "long" | "short", txSignature: string): Promise<void> {
        await this.deps.store.markClosed(group.map((r) => r.id), new Date(this.deps.now()));
        await this.deps.notify({
            followerWallet: sub.followerWallet,
            leaderWallet: sub.leaderWallet,
            market: group[0]!.market,
            leaderSide: side,
            changeType: "closed",
            notionalUsdc: 0,
            txSignature,
        });
    }

    // ── Route helpers ───────────────────────────────────────────────────

    /** Clear a leader snapshot once nobody actively follows them anymore. */
    async clearLeaderSnapshotIfUnused(leaderWallet: string): Promise<void> {
        await this.deps.store.deleteSnapshotIfUnused(leaderWallet);
    }

    /** Copying disabled: the engine stops managing that subscription's copy positions. */
    async releaseSubscription(followerWallet: string, leaderWallet: string): Promise<void> {
        await this.deps.store.releaseSubscription(followerWallet, leaderWallet, new Date(this.deps.now()));
    }
}

export const orchestrator = CopyOrchestrator.getInstance();
export default orchestrator;

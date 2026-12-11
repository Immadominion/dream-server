/**
 * Position diffing — detects what a leader changed between two snapshots.
 *
 * Rules (each one is a money decision):
 *  - Positions are keyed by market AND the trader account that holds them
 *    (`pdaIndex:subaccountIndex`), so two isolated positions in one market
 *    never overwrite each other.
 *  - opened:    a key present now but not before.
 *  - increased: same key, same side, size grew by MORE than 10%
 *               (curr.size > prev.size × 1.1). Reductions are never mirrored.
 *  - flip:      same key, other side → closed (old side) + opened (new side).
 *  - closed:    a key gone from the read. Only reported after it is gone on
 *               TWO consecutive successful reads; the first absence keeps the
 *               position in the snapshot marked `pendingClose`. One bad read
 *               (a partial body, a stale cache) can therefore never close a
 *               follower's position.
 */

import type { LeaderPosition } from "../phoenix/types.js";

export type ChangeType = "opened" | "increased" | "closed";

export interface PositionChange {
    market: string;
    side: "long" | "short";
    type: ChangeType;
    position: LeaderPosition;
    /** Stable key of the leader position (market + account). */
    key: string;
    /** increased: size before the increase. */
    previousSize?: number;
}

/** A snapshot entry: a position, possibly awaiting its second absent read. */
export type SnapshotPosition = LeaderPosition & { pendingClose?: boolean };

/** Increase threshold: more than 10% larger. */
export const INCREASE_RATIO = 1.1;

/** Key of a position: market plus the account (portfolio:subaccount) holding it. */
export function positionKey(p: Pick<LeaderPosition, "market" | "pdaIndex" | "subaccountIndex">): string {
    return `${p.market}#${p.pdaIndex ?? 0}:${p.subaccountIndex ?? 0}`;
}

/** Snapshots written before positions carried their account cannot be keyed. */
export function isLegacySnapshot(positions: SnapshotPosition[]): boolean {
    return positions.some((p) => p.subaccountIndex === undefined || p.pdaIndex === undefined);
}

/**
 * Diff a stored snapshot against a fresh successful read. Returns the changes
 * to mirror and the snapshot to store next.
 */
export function reconcileSnapshot(
    previous: SnapshotPosition[],
    current: LeaderPosition[]
): { changes: PositionChange[]; next: SnapshotPosition[] } {
    const changes: PositionChange[] = [];
    const next: SnapshotPosition[] = [];
    const prevMap = new Map(previous.map((p) => [positionKey(p), p]));
    const currKeys = new Set<string>();

    for (const curr of current) {
        const key = positionKey(curr);
        if (currKeys.has(key)) continue; // one position per account and market
        currKeys.add(key);
        const { pendingClose: _drop, ...clean } = curr as SnapshotPosition;
        next.push(clean);

        const prev = prevMap.get(key);
        if (!prev) {
            changes.push({ market: curr.market, side: curr.side, type: "opened", position: curr, key });
        } else if (prev.side !== curr.side) {
            changes.push({ market: prev.market, side: prev.side, type: "closed", position: prev, key });
            changes.push({ market: curr.market, side: curr.side, type: "opened", position: curr, key });
        } else if (prev.size > 0 && curr.size > prev.size * INCREASE_RATIO) {
            changes.push({
                market: curr.market,
                side: curr.side,
                type: "increased",
                position: curr,
                key,
                previousSize: prev.size,
            });
        }
    }

    for (const prev of previous) {
        const key = positionKey(prev);
        if (currKeys.has(key)) continue;
        if (prev.pendingClose) {
            // Second consecutive successful read without it: a real close.
            const { pendingClose: _drop, ...clean } = prev;
            changes.push({ market: prev.market, side: prev.side, type: "closed", position: clean, key });
        } else {
            // First read without it: hold the position, confirm next read.
            next.push({ ...prev, pendingClose: true });
        }
    }

    return { changes, next };
}

/**
 * Stateless diff of two reads (no close confirmation). Kept for callers that
 * only need opened/increased/closed between two snapshots.
 */
export function detectPositionChanges(
    previous: LeaderPosition[],
    current: LeaderPosition[]
): PositionChange[] {
    const confirmed = previous.map((p) => ({ ...p, pendingClose: true }));
    return reconcileSnapshot(confirmed, current).changes;
}

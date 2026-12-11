import { describe, expect, it } from "vitest";
import type { LeaderPosition } from "../phoenix/types.js";
import { detectPositionChanges, isLegacySnapshot, positionKey, reconcileSnapshot, type SnapshotPosition } from "./diff.js";

const pos = (market: string, side: "long" | "short", size: number, sub = 1, pda = 0): LeaderPosition => ({
    market,
    side,
    size,
    entryPrice: 100,
    leverage: 2,
    pdaIndex: pda,
    subaccountIndex: sub,
});

const types = (changes: Array<{ type: string; market: string }>) => changes.map((c) => `${c.type}:${c.market}`);

describe("detectPositionChanges (stateless diff rules)", () => {
    it("mirrors a real increase only: same side, more than 10% larger", () => {
        expect(types(detectPositionChanges([pos("SOL", "long", 10)], [pos("SOL", "long", 11.5)]))).toEqual(["increased:SOL"]);
        expect(detectPositionChanges([pos("SOL", "long", 10)], [pos("SOL", "long", 11)])).toEqual([]); // exactly 10%: no
    });

    it("never treats a reduction as an increase", () => {
        expect(detectPositionChanges([pos("SOL", "long", 10)], [pos("SOL", "long", 5)])).toEqual([]);
        expect(detectPositionChanges([pos("SOL", "long", 10)], [pos("SOL", "long", 0.5)])).toEqual([]);
    });

    it("turns a side flip into close + open", () => {
        const changes = detectPositionChanges([pos("SOL", "long", 10)], [pos("SOL", "short", 10)]);
        expect(changes.map((c) => `${c.type}:${c.side}`)).toEqual(["closed:long", "opened:short"]);
    });

    it("keys positions by account, so two subaccounts in one market never overwrite each other", () => {
        const prev = [pos("SOL", "long", 10, 1), pos("SOL", "short", 4, 2)];
        // Only subaccount 2 went away; subaccount 1 is unchanged.
        const changes = detectPositionChanges(prev, [pos("SOL", "long", 10, 1)]);
        expect(changes.map((c) => `${c.type}:${c.key}`)).toEqual(["closed:SOL#0:2"]);
        // A new position in a third subaccount is an open, not an increase of the first.
        const opened = detectPositionChanges(prev, [...prev, pos("SOL", "long", 1, 3)]);
        expect(opened.map((c) => `${c.type}:${c.key}`)).toEqual(["opened:SOL#0:3"]);
    });
});

describe("reconcileSnapshot (close confirmation)", () => {
    it("needs the same absence on two consecutive reads before reporting a close", () => {
        const first = reconcileSnapshot([pos("SOL", "long", 10)], []);
        expect(first.changes).toEqual([]);
        expect(first.next).toEqual([{ ...pos("SOL", "long", 10), pendingClose: true }]);

        const second = reconcileSnapshot(first.next, []);
        expect(types(second.changes)).toEqual(["closed:SOL"]);
        expect(second.next).toEqual([]);
    });

    it("cancels a pending close when the position is back on the next read", () => {
        const first = reconcileSnapshot([pos("SOL", "long", 10)], []);
        const second = reconcileSnapshot(first.next, [pos("SOL", "long", 10)]);
        expect(second.changes).toEqual([]);
        expect(second.next).toEqual([pos("SOL", "long", 10)]);
    });

    it("reports opens immediately and records the previous size on increases", () => {
        const r = reconcileSnapshot([pos("ETH", "short", 2)], [pos("ETH", "short", 3), pos("BTC", "long", 1)]);
        expect(types(r.changes)).toEqual(["increased:ETH", "opened:BTC"]);
        expect(r.changes[0]!.previousSize).toBe(2);
    });

    it("spots snapshots stored before positions carried their account", () => {
        const legacy = [{ market: "SOL", side: "long", size: 1, entryPrice: 1 }] as SnapshotPosition[];
        expect(isLegacySnapshot(legacy)).toBe(true);
        expect(isLegacySnapshot([pos("SOL", "long", 1)])).toBe(false);
        expect(positionKey(pos("SOL", "long", 1, 4, 0))).toBe("SOL#0:4");
    });
});

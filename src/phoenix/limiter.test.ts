import { describe, expect, it } from "vitest";
import { PriorityGate } from "./limiter.js";

describe("PriorityGate", () => {
    it("holds every new start during a 429 cool-down", async () => {
        const gate = new PriorityGate(4, 0);
        const t0 = Date.now();
        await gate.run("order", async () => undefined);
        expect(Date.now() - t0).toBeLessThan(50);

        gate.coolDown(200);
        const started: number[] = [];
        await Promise.all(
            (["indexer", "order"] as const).map((p) => gate.run(p, async () => started.push(Date.now() - t0)))
        );
        expect(Math.min(...started)).toBeGreaterThanOrEqual(190);
    });

    it("never cools down for more than ten seconds", () => {
        const gate = new PriorityGate(4, 0);
        gate.coolDown(60_000);
        expect((gate as unknown as { nextStartAt: number }).nextStartAt - Date.now()).toBeLessThanOrEqual(10_000);
    });
});

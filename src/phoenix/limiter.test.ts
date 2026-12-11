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

    it("runs indexer requests one at a time, spaced, without holding up orders", async () => {
        const gate = new PriorityGate(4, 0, 100);
        const t0 = Date.now();
        let inFlight = 0;
        let maxInFlight = 0;
        const starts: number[] = [];
        const bg = () =>
            gate.run("indexer", async () => {
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                starts.push(Date.now() - t0);
                await new Promise((r) => setTimeout(r, 20));
                inFlight -= 1;
            });
        const background = Promise.all([bg(), bg(), bg()]);
        let orderAt = -1;
        await gate.run("order", async () => {
            orderAt = Date.now() - t0;
        });
        await background;
        expect(maxInFlight).toBe(1);
        expect(starts[2]! - starts[0]!).toBeGreaterThanOrEqual(2 * 100 + 2 * 20 - 10);
        expect(orderAt).toBeLessThan(50);
    });

    it("never cools down for more than ten seconds", () => {
        const gate = new PriorityGate(4, 0);
        gate.coolDown(60_000);
        expect((gate as unknown as { nextStartAt: number }).nextStartAt - Date.now()).toBeLessThanOrEqual(10_000);
    });
});

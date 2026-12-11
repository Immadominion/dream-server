import { afterEach, describe, expect, it } from "vitest";
import { AgentRunner, type RunnerEngine } from "./runtime.js";

/** An engine whose ticks and set-up finish only when the test says so. */
function slowEngine() {
    const ticks: Array<() => void> = [];
    const setups: Array<() => void> = [];
    let ticking = 0;
    let maxTicking = 0;
    const engine: RunnerEngine = {
        tick: () =>
            new Promise((resolve) => {
                ticking += 1;
                maxTicking = Math.max(maxTicking, ticking);
                ticks.push(() => {
                    ticking -= 1;
                    resolve({ agents: 0, errors: 0 });
                });
            }),
        ensureHouseAgents: () => new Promise<void>((resolve) => setups.push(resolve)),
    };
    return { engine, ticks, setups, maxTicking: () => maxTicking };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const runners: AgentRunner[] = [];
const runner = (engine: RunnerEngine) => {
    const r = new AgentRunner(engine);
    runners.push(r);
    return r;
};

afterEach(async () => {
    for (const r of runners.splice(0)) await r.stop().catch(() => undefined);
});

describe("AgentRunner", () => {
    it("start() is idempotent, also while it is still starting", async () => {
        const e = slowEngine();
        const r = runner(e.engine);
        const a = r.start(60_000);
        const b = r.start(60_000);
        expect(e.setups).toHaveLength(1);
        e.setups[0]!();
        await Promise.all([a, b]);
        await r.start(60_000);
        expect(e.setups).toHaveLength(1);
        expect(r.running).toBe(true);
        expect(e.ticks).toHaveLength(1); // the first tick, started once
        e.ticks[0]!();
    });

    it("never runs two ticks at once", async () => {
        const e = slowEngine();
        const r = runner(e.engine);
        const started = r.start(60_000);
        e.setups[0]!();
        await started;
        const first = r.tickNow();
        const second = r.tickNow();
        await flush();
        expect(e.ticks).toHaveLength(1);
        e.ticks[0]!();
        await Promise.all([first, second]);
        void r.tickNow();
        await flush();
        expect(e.ticks).toHaveLength(2);
        e.ticks[1]!();
        expect(e.maxTicking()).toBe(1);
    });

    it("stop() resolves only after the tick in progress has finished, and no tick starts after it", async () => {
        const e = slowEngine();
        const r = runner(e.engine);
        const started = r.start(60_000);
        e.setups[0]!();
        await started;
        let stopped = false;
        const stopping = r.stop().then(() => (stopped = true));
        await flush();
        expect(stopped).toBe(false);
        e.ticks[0]!();
        await stopping;
        expect(stopped).toBe(true);
        expect(r.running).toBe(false);
        await r.tickNow();
        r.kick(0);
        await flush();
        expect(e.ticks).toHaveLength(1);
    });

    it("a stop() during start() keeps it from starting", async () => {
        const e = slowEngine();
        const r = runner(e.engine);
        const started = r.start(60_000);
        const stopping = r.stop();
        e.setups[0]!();
        await Promise.all([started, stopping]);
        expect(r.running).toBe(false);
        expect(e.ticks).toHaveLength(0);
    });
});

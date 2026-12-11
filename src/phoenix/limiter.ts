/**
 * One limiter for every HTTP call this process makes to Phoenix's API.
 *
 * Phoenix answers bursts with 429 + `retry-after: 2`, and the copy engine,
 * the agents, the intel routes and the trader indexer all share the same
 * budget. Requests queue by priority, then in arrival order:
 *
 *   order    — order builds (a follower's money is waiting on these)
 *   position — trader-state reads for the copy engine (leaders, followers)
 *   intel    — user-facing reads (intel routes, agents' market data)
 *   indexer  — background trader indexing
 *
 * Four requests in flight at most, at most four starts a second. Indexer
 * requests go one at a time, a second apart: at full speed the indexer alone
 * drew 429s that blocked the copy engine for two minutes per cycle. A 429
 * holds every start for its retry-after. Per process, like the rate limiter.
 */

import { sleep } from "../intel/http.js";

export type PhoenixPriority = "order" | "position" | "intel" | "indexer";

const RANK: Record<PhoenixPriority, number> = { order: 0, position: 1, intel: 2, indexer: 3 };

export class PriorityGate {
    private active = 0;
    private nextStartAt = 0;
    private readonly queues: Array<Array<() => void>> = [[], [], [], []];
    private backgroundChain: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly limit = 4,
        private readonly minIntervalMs = 250,
        /** Indexer requests run one at a time, this far apart (0 = no limit). */
        private readonly backgroundGapMs = 0
    ) {}

    /**
     * The upstream answered 429: hold every new start until `ms` has passed,
     * so the whole process backs off together instead of hammering it.
     */
    coolDown(ms: number): void {
        this.nextStartAt = Math.max(this.nextStartAt, Date.now() + Math.min(Math.max(ms, 0), 10_000));
    }

    /** Tasks waiting for a slot, per priority (for tests and diagnostics). */
    get waiting(): number[] {
        return this.queues.map((q) => q.length);
    }

    run<T>(priority: PhoenixPriority, task: () => Promise<T>): Promise<T> {
        if (priority !== "indexer" || this.backgroundGapMs <= 0) return this.runNow(priority, task);
        // Background work takes one slot at most, spaced, so the copy engine
        // and users keep most of Phoenix's budget (it 429s otherwise).
        const turn = this.backgroundChain.then(() => this.runNow(priority, task));
        const gap = () => sleep(this.backgroundGapMs);
        this.backgroundChain = turn.then(gap, gap);
        return turn;
    }

    private async runNow<T>(priority: PhoenixPriority, task: () => Promise<T>): Promise<T> {
        if (this.active >= this.limit) {
            // Wait for a finishing task to hand its slot over (active unchanged).
            await new Promise<void>((resolve) => this.queues[RANK[priority]]!.push(resolve));
        } else {
            this.active += 1;
        }
        try {
            // Spaced starts, and none during a 429 cool-down.
            const now = Date.now();
            const startAt = Math.max(now, this.nextStartAt);
            this.nextStartAt = startAt + this.minIntervalMs;
            if (startAt > now) await sleep(startAt - now);
            return await task();
        } finally {
            const next = this.queues.find((q) => q.length > 0)?.shift();
            if (next) next();
            else this.active -= 1;
        }
    }
}

/** The process-wide Phoenix limiter. */
export const phoenixLimiter = new PriorityGate(4, 250, 1_000);

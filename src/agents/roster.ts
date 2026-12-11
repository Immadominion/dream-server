/**
 * The roster: who each agent is, how it decides, its public record, and
 * whether it may be hired live.
 *
 * The record is net of fees. It comes from the house practice agent of that
 * kind once it has run 7 days; before that, from the roster section of the
 * backtest file (scripts/agents-backtest-rider.ts, agents-backtest-long.ts).
 * With neither, it is null (never made up). `recordNote` says which.
 *
 * Practice first (Revision 1): live is allowed only when a backtest covering
 * at least 2 years is positive after fees, or the house practice record
 * covers at least 30 days and is positive after fees. Shadow is always
 * allowed (the user picks the trader). The engine enforces the same gate.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { logger } from "../logger.js";
import { cents, riskWord } from "./format.js";
import { DAY_MS, equityCurvePct, maxDrawdownPct } from "./risk.js";
import type { AgentPositionRow, AgentRow, AgentStore } from "./store.js";
import { RULE_KINDS, type AgentKind, type AgentRecord, type RosterAgentJson, type RuleKind } from "./types.js";

const log = logger.child({ module: "agent-roster" });

export const PRACTICE_RECORD_MIN_DAYS = 7;
export const LIVE_MIN_BACKTEST_DAYS = 730;
export const LIVE_MIN_PRACTICE_DAYS = 30;
export const PRACTICE_ONLY_REASON = "Practice only until its record is positive after fees.";

/** Why Scout has no backtest (the trending lists keep no history). */
export const SCOUT_NO_BACKTEST = "No backtest: there's no record of which coins were trending in the past.";

/*
 * User-facing copy: no vendor or rail names, no indicator acronyms, one short
 * line per bullet. The rules behind each line (strategies.ts):
 *  - Rider (daily, Revision 1): long when close > EMA(50d) and the 28-day return > 0, short the mirror,
 *    else flat; stop 3×ATR(14d), no target, no time stop; exits when the daily signal changes.
 *  - Snap: ADX < 20; RSI(14) < 28 below the lower Bollinger(20,2) band (short mirrors, > 72 above the upper);
 *    stop 1.5×ATR, target the middle band (≥ 1×ATR); 12h.
 *  - Scout: trending/top-gainer coins; close above the prior 24h high on ≥ 1.5× average volume; long only;
 *    stop 1.5×ATR, target 3×ATR; 24h.
 *  - Carry: |funding| ≥ 0.01%/h, take the receiving side unless price is > 2×ATR from EMA50 against it;
 *    stop 2.5×ATR, target 2×ATR; 24h or when the funding received drops below 0.005%/h.
 */
const MAJORS_TEXT = "BTC, ETH, SOL and the 3 busiest crypto markets";
const SCOUT_MARKETS = "Coins that are trending or gaining fast";
const SCOUT_CHECKS = "the coins that are trending or gaining fast";

type Profile = Omit<RosterAgentJson, "record" | "recordNote" | "liveAllowed" | "liveBlockedReason" | "traits">;

/** Hire-sheet labels: exactly 3, ≤ 18 characters, sentence case, no full stops. */
export const TRAITS: Record<AgentKind, [string, string, string]> = {
    // "Stop on every trade" is 19 characters; this keeps the meaning in 18.
    trend: ["Checks daily", "Long or short", "Stop on all trades"],
    reversion: ["Checks hourly", "Long or short", "Stop and target"],
    scout: ["Checks hourly", "Long only", "Stop and target"],
    carry: ["Checks hourly", "Earns funding", "Stop and target"],
    copy: ["Follows a trader", "Your copy size", "Your stop-loss"],
};

export const PROFILES: Record<AgentKind, Profile> = {
    trend: {
        kind: "trend",
        name: "Rider",
        tagline: "Rides strong trends on the big coins",
        description: "Rider follows the trend on the biggest coins. It checks once a day and holds while the trend lasts, with a stop set the moment it enters.",
        markets: MAJORS_TEXT,
        holdTime: "Days to weeks",
        howItDecides: [
            "Checks once a day.",
            "Goes long when a coin has risen over the last 4 weeks and sits above its 50-day average. Shorts the mirror image.",
            "Holds until that changes.",
            "Every trade has a stop at 3× the coin's usual daily move.",
        ],
    },
    reversion: {
        kind: "reversion",
        name: "Snap",
        tagline: "Buys sharp dips, sells sharp spikes",
        description: "Snap works quiet, sideways markets. When price stretches far outside its normal range, it bets on a snap back toward the middle.",
        markets: MAJORS_TEXT,
        holdTime: "Up to 12 hours",
        howItDecides: [
            "Trades only calm, sideways markets.",
            "Goes long when a coin drops far below its usual range. Shorts when it spikes far above.",
            "Every trade has a stop at 1.5× the coin's usual hourly move and a target back in the middle of the range.",
            "Closes any trade still open after 12 hours.",
        ],
    },
    scout: {
        kind: "scout",
        name: "Scout",
        tagline: "Catches coins that are heating up",
        description: "Scout watches the coins that are trending or gaining fast, and trades them only when price breaks out on real volume.",
        markets: SCOUT_MARKETS,
        holdTime: "Up to a day",
        howItDecides: [
            "Watches the coins that are trending or gaining fast right now.",
            "Goes long when one breaks its high of the last day on at least 1.5× its usual volume. Never shorts.",
            "Every trade has a stop at 1.5× the coin's usual hourly move and a target at 3×.",
            "Closes any trade still open after 24 hours.",
        ],
    },
    carry: {
        kind: "carry",
        name: "Carry",
        tagline: "Gets paid funding when the crowd leans too far",
        description: "When one side of a market pays the other a high funding rate, Carry takes the side that gets paid, unless price is running hard against it.",
        markets: MAJORS_TEXT,
        holdTime: "Up to a day",
        howItDecides: [
            "When one side pays the other 0.01% an hour or more in funding, takes the side that gets paid.",
            "Skips it when price is already running hard against that side.",
            "Every trade has a stop at 2.5× the coin's usual hourly move and a target at 2×.",
            "Closes after 24 hours, or sooner once the payments drop below 0.005% an hour.",
        ],
    },
    copy: {
        kind: "copy",
        name: "Shadow",
        tagline: "Copies a trader you pick",
        description: "Shadow mirrors a trader you choose in Smart Copy, at the size and stop you set.",
        markets: "Whatever the leader trades",
        holdTime: "As long as the leader holds",
        howItDecides: [
            "You pick a trader in Smart Copy.",
            "When they open or close a trade, Shadow does the same at your copy size.",
            "Your stop-loss applies to every copied trade.",
        ],
    },
};

/** Snap ("reversion") is retired from the roster (Revision 1); its profile stays for old agents. */
export const ROSTER_ORDER: AgentKind[] = ["trend", "scout", "carry", "copy"];

export function agentName(kind: string): string {
    return PROFILES[kind as AgentKind]?.name ?? kind;
}

/** What the agent says it checks, in its "started" line. */
export function checksPhrase(kind: string): string {
    if (kind === "scout") return `${SCOUT_CHECKS} each hour`;
    if (kind === "trend") return `${MAJORS_TEXT} once a day`;
    return `${MAJORS_TEXT} each hour`;
}

/** The record of a house practice agent from its positions. */
export function practiceRecord(agent: AgentRow, positions: AgentPositionRow[], now: number): AgentRecord {
    const closed = positions
        .filter((p) => p.status === "closed" && p.closedAt)
        .sort((a, b) => a.closedAt!.getTime() - b.closedAt!.getTime());
    const open = positions.filter((p) => p.status === "open");
    const unrealized = open.reduce((s, p) => {
        const m = p.lastMark ?? p.entryPrice;
        return s + (p.side === "long" ? 1 : -1) * p.quantity * (m - p.entryPrice) - p.feesUsd + p.fundingUsd;
    }, 0);
    let equity = agent.budgetUsd;
    const curve = [equity];
    for (const p of closed) {
        equity += p.pnlUsd ?? 0;
        curve.push(equity);
    }
    curve.push(equity + unrealized);
    const wins = closed.filter((p) => (p.pnlUsd ?? 0) > 0).length;
    const netReturnPct = cents(((equity + unrealized - agent.budgetUsd) / agent.budgetUsd) * 100);
    return {
        source: "practice",
        days: Math.floor((now - agent.createdAt.getTime()) / DAY_MS),
        netReturnPct,
        trades: closed.length,
        winRatePct: closed.length > 0 ? cents((wins / closed.length) * 100) : 0,
        maxDrawdownPct: cents(maxDrawdownPct(curve)),
        curve: equityCurvePct(
            closed.map((p) => ({ closedAt: p.closedAt!.getTime(), pnlUsd: p.pnlUsd ?? 0 })),
            agent.budgetUsd,
            agent.createdAt.getTime(),
            now,
            netReturnPct
        ),
    };
}

/** The roster section of the backtest file (scripts/agents-backtest-long.ts). Other sections are ignored here. */
export interface BacktestFile {
    generatedAt: string;
    period: { start: string; end: string; days: number };
    agents: Partial<
        Record<
            RuleKind,
            { netReturnPct: number; trades: number; winRatePct: number; maxDrawdownPct: number; days: number; label?: string; curve?: number[] }
        >
    >;
    /** Why a kind has no backtest record. */
    notes?: Partial<Record<RuleKind, string>>;
}

export interface RecordWithNote {
    record: AgentRecord | null;
    note: string | null;
    liveAllowed: boolean;
    liveBlockedReason: string | null;
}

const fmtDay = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** "today" on the house agent's first UTC day, else its date. */
function sinceText(createdAt: number | null, now: number): string {
    if (createdAt === null || Math.floor(createdAt / DAY_MS) === Math.floor(now / DAY_MS)) return "today";
    return fmtDay(createdAt);
}

export class RosterService {
    private cached: { file: BacktestFile | null; mtimeMs: number; checkedAt: number } | null = null;

    constructor(
        private readonly store: AgentStore | null,
        private readonly backtestPath: string,
        private readonly now: () => number = Date.now
    ) {}

    private backtest(): BacktestFile | null {
        const t = this.now();
        if (this.cached && t - this.cached.checkedAt < 60_000) return this.cached.file;
        const path = resolve(process.cwd(), this.backtestPath);
        try {
            if (!existsSync(path)) {
                this.cached = { file: null, mtimeMs: 0, checkedAt: t };
                return null;
            }
            const mtimeMs = statSync(path).mtimeMs;
            if (this.cached && this.cached.mtimeMs === mtimeMs) {
                this.cached.checkedAt = t;
                return this.cached.file;
            }
            const file = JSON.parse(readFileSync(path, "utf8")) as BacktestFile;
            this.cached = { file, mtimeMs, checkedAt: t };
            return file;
        } catch (err) {
            log.warn({ path, err: String(err) }, "backtest file unreadable");
            this.cached = { file: null, mtimeMs: 0, checkedAt: t };
            return null;
        }
    }

    async records(): Promise<Record<RuleKind, RecordWithNote>> {
        const now = this.now();
        const bt = this.backtest();
        let house: AgentRow[] = [];
        let positions: AgentPositionRow[] = [];
        if (this.store) {
            try {
                house = await this.store.houseAgents();
                positions = await this.store.positions(house.map((a) => a.id));
            } catch (err) {
                log.warn({ err: String(err) }, "house records unavailable");
            }
        }
        const out = {} as Record<RuleKind, RecordWithNote>;
        for (const kind of RULE_KINDS) {
            const agent = house.find((a) => a.kind === kind) ?? null;
            const since = sinceText(agent ? agent.createdAt.getTime() : null, now);
            const houseDays = agent ? (now - agent.createdAt.getTime()) / DAY_MS : 0;
            const practice = agent ? practiceRecord(agent, positions.filter((p) => p.agentId === agent.id), now) : null;
            const r = bt?.agents?.[kind];

            // Practice first: a 2-year backtest or a 30-day house record, positive after fees.
            const backtestOk = !!r && r.days >= LIVE_MIN_BACKTEST_DAYS && r.netReturnPct > 0;
            const practiceOk = !!practice && houseDays >= LIVE_MIN_PRACTICE_DAYS && practice.netReturnPct > 0;
            const liveAllowed = backtestOk || practiceOk;
            const gate = { liveAllowed, liveBlockedReason: liveAllowed ? null : PRACTICE_ONLY_REASON };

            if (agent && practice && houseDays >= PRACTICE_RECORD_MIN_DAYS) {
                out[kind] = {
                    record: practice,
                    note: `Dream's house practice account, $1,000 at ${riskWord(agent.risk)} risk, since ${fmtDay(agent.createdAt.getTime())}, net of fees.`,
                    ...gate,
                };
                continue;
            }
            if (r) {
                out[kind] = {
                    record: {
                        source: "backtest",
                        days: r.days,
                        netReturnPct: r.netReturnPct,
                        trades: r.trades,
                        winRatePct: r.winRatePct,
                        maxDrawdownPct: r.maxDrawdownPct,
                        ...(r.curve ? { curve: [...r.curve] } : {}),
                    },
                    note: r.label ?? `Backtest over ${r.days} days, net of fees.`,
                    ...gate,
                };
                continue;
            }
            const why = bt?.notes?.[kind] ?? (kind === "scout" ? SCOUT_NO_BACKTEST : "No backtest yet.");
            out[kind] = { record: null, note: `${why} Practice record builds from ${since}.`, ...gate };
        }
        return out;
    }

    /** May this kind be hired live? Shadow always; rule agents per the practice-first gate. */
    async liveGate(kind: string): Promise<{ allowed: boolean; reason: string | null }> {
        if (kind === "copy") return { allowed: true, reason: null };
        const r = (await this.records())[kind as RuleKind];
        if (!r) return { allowed: false, reason: PRACTICE_ONLY_REASON };
        return { allowed: r.liveAllowed, reason: r.liveBlockedReason };
    }

    async roster(): Promise<RosterAgentJson[]> {
        const records = await this.records();
        return ROSTER_ORDER.map((kind) => {
            const r = kind === "copy" ? null : records[kind as RuleKind];
            return {
                ...PROFILES[kind],
                howItDecides: [...PROFILES[kind].howItDecides],
                traits: [...TRAITS[kind]],
                record: r?.record ?? null,
                recordNote: kind === "copy" ? "Depends on the trader you copy." : (r?.note ?? null),
                // Shadow is always allowed: the user picks the trader.
                liveAllowed: kind === "copy" ? true : (r?.liveAllowed ?? false),
                liveBlockedReason: kind === "copy" ? null : r ? r.liveBlockedReason : PRACTICE_ONLY_REASON,
            };
        });
    }
}

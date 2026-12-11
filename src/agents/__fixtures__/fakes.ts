/** Fakes for agent engine and route tests. Test-only. */

import type { PhoenixMarketInfo } from "../../intel/phoenix-api.js";
import { AgentEngine, type BrokerResult, type ChainPosition, type LiveBroker } from "../engine.js";
import type { AgentMarketData } from "../market-data.js";
import { MemoryAgentStore, type AgentRow } from "../store.js";
import type { AgentEventJson, Candle } from "../types.js";
import { D, H } from "./candles.js";

export function marketInfo(symbol: string, maxLeverage = 20, takerFee = 0.00035): PhoenixMarketInfo {
    return {
        symbol,
        marketStatus: "active",
        marketPubkey: `${symbol}-pubkey`,
        baseLotsDecimals: 2,
        takerFee,
        makerFee: 0.00005,
        leverageTiers: [{ maxLeverage, maxSizeBaseLots: 1e9 }],
        fundingIntervalSeconds: 3600,
        fundingPeriodSeconds: 28800,
        metadata: { name: symbol, coinGeckoId: symbol.toLowerCase(), assetClass: "crypto" },
    };
}

export class FakeMarket implements AgentMarketData {
    candles = new Map<string, Candle[]>();
    daily = new Map<string, Candle[]>();
    dailyCalls = 0;
    marks = new Map<string, number>();
    fundings = new Map<string, number>();
    majorsList = ["BTC", "ETH", "SOL"];
    scoutList: string[] = [];
    list: PhoenixMarketInfo[] = ["BTC", "ETH", "SOL", "PEARL", "HYPE"].map((s) => marketInfo(s, s === "PEARL" ? 3 : 20));

    async markets() {
        return this.list;
    }
    async closedCandles(symbol: string, now: number) {
        return (this.candles.get(symbol) ?? []).filter((c) => c.time + H <= now);
    }
    async closedDailyCandles(symbol: string, now: number) {
        this.dailyCalls += 1;
        return (this.daily.get(symbol) ?? []).filter((c) => c.time + D <= now);
    }
    async mark(symbol: string) {
        return this.marks.get(symbol) ?? null;
    }
    async funding(symbol: string) {
        return this.fundings.get(symbol) ?? null;
    }
    async majors() {
        return this.majorsList;
    }
    async scoutUniverse() {
        return this.scoutList;
    }
}

export class FakeBroker implements LiveBroker {
    opens: Array<Parameters<LiveBroker["open"]>[0]> = [];
    closes: Array<Parameters<LiveBroker["close"]>[0]> = [];
    chain: ChainPosition[] | null = [];
    failOpen = false;

    async open(p: Parameters<LiveBroker["open"]>[0]): Promise<BrokerResult> {
        this.opens.push(p);
        if (this.failOpen) return { ok: false, error: "Phoenix order build failed (500)" };
        this.chain?.push({ symbol: p.symbol, side: p.side, size: p.quantity, entryPrice: 0 });
        return { ok: true, txSignature: `open-${this.opens.length}` };
    }
    async close(p: Parameters<LiveBroker["close"]>[0]): Promise<BrokerResult> {
        this.closes.push(p);
        if (this.chain) this.chain = this.chain.filter((c) => !(c.symbol === p.symbol && c.side === p.side));
        return { ok: true, txSignature: `close-${this.closes.length}` };
    }
    async positions(): Promise<ChainPosition[] | null> {
        return this.chain ? [...this.chain] : null;
    }
}

export interface Harness {
    store: MemoryAgentStore;
    market: FakeMarket;
    broker: FakeBroker;
    engine: AgentEngine;
    pushes: Array<{ agent: AgentRow; event: AgentEventJson }>;
    clock: { now: number };
}

export function harness(opts: {
    now: number;
    live?: boolean;
    builderFeeBps?: number;
    engineEnabled?: boolean;
    liveGate?: (kind: string) => Promise<{ allowed: boolean; reason: string | null }>;
}): Harness {
    const store = new MemoryAgentStore();
    const market = new FakeMarket();
    const broker = new FakeBroker();
    const pushes: Harness["pushes"] = [];
    const clock = { now: opts.now };
    const engine = new AgentEngine({
        store,
        market,
        live: opts.live ? broker : null,
        builderFeeBps: opts.builderFeeBps ?? 0,
        engineEnabled: opts.engineEnabled ?? true,
        liveGate: opts.liveGate,
        now: () => clock.now,
        notify: async (agent, event) => {
            pushes.push({ agent, event });
        },
    });
    return { store, market, broker, engine, pushes, clock };
}

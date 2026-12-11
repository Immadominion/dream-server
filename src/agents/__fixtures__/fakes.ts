/** Fakes for agent engine and route tests. Test-only. */

import type { PhoenixMarketInfo } from "../../intel/phoenix-api.js";
import { AgentEngine, type BrokerResult, type ChainAccount, type ChainPosition, type LiveBroker, type TxStatus } from "../engine.js";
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
    /** The owner's Phoenix positions; null: the account can't be read. */
    chain: ChainPosition[] | null = [];
    /** False: Phoenix has no trader account for the wallet. */
    exists = true;
    freeCollateralUsd = 1_000_000;
    wallet: number | null = null;
    /** The order build fails: nothing is sent. */
    failOpen = false;
    /** Signing/sending throws: no signature, unknown whether it went out (and whether it lands: `lostLands`). */
    sendLost = false;
    lostLands = false;
    /** How the next open / close signature settles. */
    openStatus: TxStatus = "confirmed";
    closeStatus: TxStatus = "confirmed";
    /** Every signature's current status (tests may change it later). */
    statuses = new Map<string, TxStatus>();
    /** Runs as an order is sent, to look at the store at that moment. */
    onOpen: ((p: Parameters<LiveBroker["open"]>[0]) => void) | null = null;
    accountReads = 0;
    private nextAccount = 1;
    private readonly ours = new Set<string>();

    async open(p: Parameters<LiveBroker["open"]>[0]): Promise<BrokerResult> {
        this.opens.push(p);
        this.onOpen?.(p);
        if (this.failOpen) return { ok: false, error: "Phoenix order build failed (500)", notSent: true };
        const account = `0:${this.nextAccount++}`;
        const land = () => {
            this.ours.add(account);
            this.chain?.push({ symbol: p.symbol, side: p.side, size: p.quantity, entryPrice: 0, account });
        };
        if (this.sendLost) {
            if (this.lostLands) land();
            return { ok: false, error: "Privy request timed out" };
        }
        const sig = `open-${this.opens.length}`;
        this.statuses.set(sig, this.openStatus);
        if (this.openStatus !== "failed") land();
        return { ok: true, txSignature: sig };
    }
    async close(p: Parameters<LiveBroker["close"]>[0]): Promise<BrokerResult> {
        this.closes.push(p);
        const sig = `close-${this.closes.length}`;
        this.statuses.set(sig, this.closeStatus);
        if (this.closeStatus === "confirmed") this.landClose(p);
        return { ok: true, txSignature: sig };
    }
    /** The close lands: the agent's own position on that market leaves the chain. */
    landClose(p: { symbol: string; side: string }): void {
        if (!this.chain) return;
        const i = this.chain.findIndex((c) => c.symbol === p.symbol && c.side === p.side && this.ours.has(c.account));
        if (i >= 0) this.chain.splice(i, 1);
    }
    async account(): Promise<ChainAccount | null> {
        this.accountReads += 1;
        if (!this.chain) return null;
        return { exists: this.exists, positions: this.chain.map((c) => ({ ...c })), freeCollateralUsd: this.freeCollateralUsd };
    }
    async walletUsdc(): Promise<number | null> {
        return this.wallet;
    }
    async confirm(signature: string): Promise<TxStatus> {
        return this.statuses.get(signature) ?? "unknown";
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

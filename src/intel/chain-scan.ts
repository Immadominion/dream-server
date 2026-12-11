/**
 * Turns raw Phoenix transactions into per-signer activity.
 *
 * Every Phoenix instruction logs `Program log: Phoenix Eternal: <name>`, so the
 * instruction mix of a transaction can be read from its logs without decoding
 * instruction data. Signers are the first `numRequiredSignatures` static keys.
 */

export const PHOENIX_PROGRAM_ID = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";

/** A transaction as returned by getTransactionsForAddress (encoding "json"). */
export interface RawChainTx {
    slot: number;
    blockTime: number | null;
    transaction: {
        signatures?: string[];
        message: {
            accountKeys: string[];
            header: { numRequiredSignatures: number };
        };
    };
    meta: { err: unknown; logMessages?: string[] | null } | null;
}

export type InstructionKind =
    | "taker"
    | "limit"
    | "multiLimit"
    | "cancelAll"
    | "cancel"
    | "conditional"
    | "crank"
    | "account"
    | "other";

export function instructionKind(name: string): InstructionKind {
    const n = name.toLowerCase().replace(/[^a-z]/g, "");
    if (n.includes("crank")) return "crank";
    if (n === "placemarketorder") return "taker";
    if (n === "placemultilimitorder") return "multiLimit";
    if (n === "placelimitorder") return "limit";
    if (n === "cancelall") return "cancelAll";
    if (n.startsWith("cancel")) return "cancel";
    if (n.includes("conditional")) return "conditional";
    if (/register|deposit|withdraw|transfer|create|close|activate/.test(n)) return "account";
    return "other";
}

export interface ChainTxSummary {
    signature: string;
    slot: number;
    blockTime: number | null;
    signers: string[];
    kinds: InstructionKind[];
    /** Places at least one order (market, limit or multi-limit). */
    isOrderTx: boolean;
}

const LOG_PREFIX = "Program log: Phoenix Eternal: ";

export function summarizeTx(tx: RawChainTx): ChainTxSummary | null {
    if (!tx?.transaction?.message || tx.meta?.err) return null;
    const { accountKeys, header } = tx.transaction.message;
    const signers = accountKeys.slice(0, Math.max(0, header?.numRequiredSignatures ?? 0));
    const kinds: InstructionKind[] = [];
    for (const line of tx.meta?.logMessages ?? []) {
        if (line.startsWith(LOG_PREFIX)) kinds.push(instructionKind(line.slice(LOG_PREFIX.length)));
    }
    if (kinds.length === 0) return null;
    return {
        signature: tx.transaction.signatures?.[0] ?? "",
        slot: tx.slot,
        blockTime: tx.blockTime,
        signers,
        kinds,
        isOrderTx: kinds.some((k) => k === "taker" || k === "limit" || k === "multiLimit"),
    };
}

/** Running per-signer counts. Serialisable (stored as JSON in Postgres). */
export interface ChainActivity {
    orderTxs: number;
    takerTxs: number;
    limitTxs: number;
    multiLimitTxs: number;
    cancelAllTxs: number;
    crankTxs: number;
    markets: string[];
    firstSeenAt: number;
    lastSeenAt: number;
}

export function emptyActivity(now = Date.now()): ChainActivity {
    return {
        orderTxs: 0,
        takerTxs: 0,
        limitTxs: 0,
        multiLimitTxs: 0,
        cancelAllTxs: 0,
        crankTxs: 0,
        markets: [],
        firstSeenAt: now,
        lastSeenAt: now,
    };
}

const MAX_MARKETS_TRACKED = 50;

/** Fold one transaction into a signer's activity. */
export function addTx(activity: ChainActivity, tx: ChainTxSummary, market: string): void {
    const at = (tx.blockTime ?? Math.floor(Date.now() / 1000)) * 1000;
    activity.firstSeenAt = Math.min(activity.firstSeenAt, at);
    activity.lastSeenAt = Math.max(activity.lastSeenAt, at);
    if (tx.isOrderTx) activity.orderTxs += 1;
    if (tx.kinds.includes("taker")) activity.takerTxs += 1;
    if (tx.kinds.includes("limit")) activity.limitTxs += 1;
    if (tx.kinds.includes("multiLimit")) activity.multiLimitTxs += 1;
    if (tx.kinds.includes("cancelAll")) activity.cancelAllTxs += 1;
    if (tx.kinds.includes("crank")) activity.crankTxs += 1;
    if (!activity.markets.includes(market) && activity.markets.length < MAX_MARKETS_TRACKED) {
        activity.markets.push(market);
    }
}

export interface ScanResult {
    /** Order transactions seen in this batch (the denominator for share). */
    orderTxs: number;
    bySigner: Map<string, ChainActivity>;
    newestSlot: number;
}

/** Aggregate a batch of transactions from one market. */
export function aggregateTxs(txs: RawChainTx[], market: string, now = Date.now()): ScanResult {
    const bySigner = new Map<string, ChainActivity>();
    let orderTxs = 0;
    let newestSlot = 0;
    for (const raw of txs) {
        newestSlot = Math.max(newestSlot, raw.slot ?? 0);
        const tx = summarizeTx(raw);
        if (!tx) continue;
        if (tx.isOrderTx) orderTxs += 1;
        // Only signers of order or crank transactions are interesting; account
        // housekeeping alone (deposits, transfers) is not trading.
        if (!tx.isOrderTx && !tx.kinds.includes("crank")) continue;
        for (const signer of tx.signers) {
            let act = bySigner.get(signer);
            if (!act) {
                act = emptyActivity(now);
                act.firstSeenAt = Number.POSITIVE_INFINITY;
                act.lastSeenAt = 0;
                bySigner.set(signer, act);
            }
            addTx(act, tx, market);
        }
    }
    for (const act of bySigner.values()) {
        if (!Number.isFinite(act.firstSeenAt)) act.firstSeenAt = now;
        if (act.lastSeenAt === 0) act.lastSeenAt = now;
    }
    return { orderTxs, bySigner, newestSlot };
}

/** Merge batch counts into a stored record. */
export function mergeActivity(into: ChainActivity, from: ChainActivity): ChainActivity {
    into.orderTxs += from.orderTxs;
    into.takerTxs += from.takerTxs;
    into.limitTxs += from.limitTxs;
    into.multiLimitTxs += from.multiLimitTxs;
    into.cancelAllTxs += from.cancelAllTxs;
    into.crankTxs += from.crankTxs;
    into.firstSeenAt = Math.min(into.firstSeenAt, from.firstSeenAt);
    into.lastSeenAt = Math.max(into.lastSeenAt, from.lastSeenAt);
    for (const m of from.markets) {
        if (!into.markets.includes(m) && into.markets.length < MAX_MARKETS_TRACKED) into.markets.push(m);
    }
    return into;
}

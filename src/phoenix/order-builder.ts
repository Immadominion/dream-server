/**
 * PhoenixOrderBuilder — requests order instructions from the Phoenix API and
 * compiles them into a Solana VersionedTransaction ready for signing.
 *
 * Server-side port of the Dream client's `PhoenixOrderService`, with one
 * simplification: instead of hand-serializing the legacy message, we build the
 * transaction with `@solana/web3.js` and hand it to Privy to sign + broadcast.
 */

import {
    Connection,
    PublicKey,
    TransactionInstruction,
    TransactionMessage,
    VersionedTransaction,
} from "@solana/web3.js";
import config from "../config.js";
import { sleep } from "../intel/http.js";
import { logger } from "../logger.js";
import { phoenixLimiter } from "./limiter.js";
import type {
    PhoenixEnhancedOrderResponse,
    PhoenixInstruction,
} from "./types.js";

const log = logger.child({ module: "phoenix-order-builder" });

const connection = new Connection(config.SOLANA_RPC_URL, "confirmed");

export interface BuildMarketOrderParams {
    authority: string;
    symbol: string;
    side: "buy" | "sell";
    quantity: number;
    transferAmountUsdc?: number;
    stopLossPrice?: number;
    takeProfitPrice?: number;
    slippageBps?: number;
    /** Closes: the order may only shrink an existing position. */
    isReduceOnly?: boolean;
    /** Phoenix portfolio (trader PDA) index; omitted = Phoenix's default (0). */
    pdaIndex?: number;
}

export interface BuiltOrder {
    transaction: VersionedTransaction;
    estimatedLiquidationPrice?: number;
}

/** Strip the `-PERP` suffix the API does not expect. */
function toApiSymbol(symbol: string): string {
    return symbol.endsWith("-PERP") ? symbol.slice(0, -5) : symbol;
}

/**
 * Room between a stop's trigger and its execution price. Phoenix places the
 * triggered stop as an IOC at `stopLossExecutionPrice`; pinning that to the
 * trigger means a stop that gaps through its trigger does not fill at all.
 * 3% past the trigger (Phoenix's own UI default is 10%).
 */
export const STOP_EXECUTION_ROOM = 0.03;

/** Six significant digits: enough precision, no float noise in the request. */
const roundPrice = (p: number) => Number(p.toPrecision(6));

/**
 * TP/SL bracket for an opening order on `side`. The stop closes the
 * position, so for a buy (long) it sells: execution BELOW the trigger; for a
 * sell (short) it buys: execution ABOVE it.
 */
export function buildTpSl(
    side: "buy" | "sell",
    stopLoss?: number,
    takeProfit?: number
): Record<string, number> | undefined {
    if (stopLoss == null && takeProfit == null) return undefined;
    const tpSl: Record<string, number> = {};
    if (stopLoss != null) {
        tpSl.stopLossTriggerPrice = stopLoss;
        tpSl.stopLossExecutionPrice = roundPrice(
            side === "buy" ? stopLoss * (1 - STOP_EXECUTION_ROOM) : stopLoss * (1 + STOP_EXECUTION_ROOM)
        );
    }
    if (takeProfit != null) {
        tpSl.takeProfitTriggerPrice = takeProfit;
        tpSl.takeProfitExecutionPrice = takeProfit;
    }
    return tpSl;
}

/** Request body for /v1/ix/place-isolated-market-order-enhanced. */
export function marketOrderBody(params: BuildMarketOrderParams): Record<string, unknown> {
    const slippageBps = params.slippageBps ?? 50;
    const body: Record<string, unknown> = {
        authority: params.authority,
        symbol: toApiSymbol(params.symbol),
        side: params.side,
        quantity: params.quantity,
    };
    if (params.isReduceOnly) {
        // Never adds collateral, never carries a bracket: it can only shrink.
        body.isReduceOnly = true;
    } else if (params.transferAmountUsdc && params.transferAmountUsdc > 0) {
        body.transferAmount = params.transferAmountUsdc;
    }
    if (params.pdaIndex != null) body.pdaIndex = params.pdaIndex;
    if (config.FLIGHT_BUILDER_AUTHORITY) {
        body.flightBuilderAuthority = config.FLIGHT_BUILDER_AUTHORITY;
    }
    if (slippageBps !== 50) body.slippageBps = slippageBps;
    if (!params.isReduceOnly) {
        const tpSl = buildTpSl(params.side, params.stopLossPrice, params.takeProfitPrice);
        if (tpSl) body.tpSl = tpSl;
    }
    return body;
}

/** Attempts for an order build. Retrying is safe: nothing is signed yet. */
const BUILD_ATTEMPTS = 4;

/**
 * Request enhanced market-order instructions from Phoenix. Retries on 429,
 * 5xx and network errors with backoff — building is side-effect free, so a
 * retry here can never double an order (signing happens later, once).
 */
export async function requestMarketOrderInstructions(
    params: BuildMarketOrderParams,
    fetchImpl: typeof fetch = fetch
): Promise<PhoenixEnhancedOrderResponse> {
    const body = marketOrderBody(params);
    let lastError: Error = new Error("Phoenix order build failed");
    for (let attempt = 0; attempt < BUILD_ATTEMPTS; attempt += 1) {
        let retryAfterMs = 500 * 2 ** attempt;
        const outcome = await phoenixLimiter.run("order", async () => {
            let res: Response;
            try {
                res = await fetchImpl(`${config.PHOENIX_API_URL}/v1/ix/place-isolated-market-order-enhanced`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Accept: "application/json" },
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(20_000),
                });
            } catch (err) {
                lastError = new Error(`Phoenix order build failed: ${err instanceof Error ? err.message : String(err)}`);
                return "retry" as const;
            }
            if (res.ok) return (await res.json()) as PhoenixEnhancedOrderResponse;
            const text = await res.text().catch(() => "");
            lastError = new Error(`Phoenix order build failed (${res.status}): ${text.slice(0, 300)}`);
            if (res.status !== 429 && res.status < 500) throw lastError;
            const ra = Number(res.headers.get("retry-after"));
            if (Number.isFinite(ra) && ra > 0) retryAfterMs = Math.min(ra * 1000, 10_000);
            return "retry" as const;
        });
        if (outcome !== "retry") {
            if (!outcome.instructions || outcome.instructions.length === 0) {
                throw new Error("Phoenix returned no instructions");
            }
            return outcome;
        }
        if (attempt < BUILD_ATTEMPTS - 1) await sleep(retryAfterMs);
    }
    throw lastError;
}

/** Compile Phoenix instructions into a signable VersionedTransaction. */
async function compileTransaction(
    instructions: PhoenixInstruction[],
    feePayer: string
): Promise<VersionedTransaction> {
    for (const ix of instructions) {
        if (!Array.isArray(ix.data) || !ix.data.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
            throw new Error("Phoenix returned malformed instruction data");
        }
    }
    const { blockhash } = await connection.getLatestBlockhash("confirmed");

    const web3Instructions = instructions.map(
        (ix) =>
            new TransactionInstruction({
                programId: new PublicKey(ix.programId),
                keys: ix.keys.map((k) => ({
                    pubkey: new PublicKey(k.pubkey),
                    isSigner: k.isSigner,
                    isWritable: k.isWritable,
                })),
                data: Buffer.from(ix.data),
            })
    );

    const message = new TransactionMessage({
        payerKey: new PublicKey(feePayer),
        recentBlockhash: blockhash,
        instructions: web3Instructions,
    }).compileToV0Message();

    return new VersionedTransaction(message);
}

/** Build a fully-formed (unsigned) market-order transaction. */
export async function buildMarketOrder(
    params: BuildMarketOrderParams,
    deps: { fetchImpl?: typeof fetch } = {}
): Promise<BuiltOrder> {
    log.info(
        { side: params.side, qty: params.quantity, symbol: params.symbol, reduceOnly: params.isReduceOnly === true },
        "building market order"
    );
    const resp = await requestMarketOrderInstructions(params, deps.fetchImpl);
    const transaction = await compileTransaction(resp.instructions, params.authority);
    return { transaction, estimatedLiquidationPrice: resp.estimatedLiquidationPrice };
}

/**
 * PhoenixOrderService — builds an order and executes it on the follower's
 * behalf by signing + broadcasting through Privy's server signer.
 *
 * This is the single entry point the copy engine and live agents use to
 * place orders. It never touches private keys: the transaction is signed by
 * the user's embedded wallet via Privy, constrained by the Phoenix-only
 * policy, and only after the signing guard (./tx-guard.ts) has accepted it.
 *
 * Nothing here retries after signing: a broadcast order is never re-sent.
 */

import type { VersionedTransaction } from "@solana/web3.js";
import { logger } from "../logger.js";
import { privySigner, SignerBindingError, SignerNotConfiguredError } from "../privy/privy-signer.js";
import { buildMarketOrder, type BuildMarketOrderParams, type BuiltOrder } from "./order-builder.js";
import { assertSafePhoenixTransaction } from "./tx-guard.js";

const log = logger.child({ module: "phoenix-order-service" });

export interface PlaceOrderParams {
    /** Privy wallet id used to sign on the follower's behalf. */
    privyWalletId: string;
    /** Follower wallet address (Phoenix authority + fee payer). */
    authority: string;
    symbol: string;
    side: "buy" | "sell";
    quantity: number;
    transferAmountUsdc?: number;
    stopLossPrice?: number;
    /** On-chain take profit, set with the stop as the order's tpSl bracket. */
    takeProfitPrice?: number;
    slippageBps?: number;
    /** Closes: the order may only shrink an existing position. */
    isReduceOnly?: boolean;
    /** Phoenix portfolio (trader PDA) index of the position. */
    pdaIndex?: number;
}

/**
 * Where an order got to:
 *  - not_sent: failed while building or in the signing guard; nothing left
 *    the server, so it is safe to try again;
 *  - sent: broadcast, `txSignature` set (not yet confirmed — see confirm.ts);
 *  - unknown: the signer call failed after the transaction may have been
 *    broadcast. Treat as possibly landed: never re-send until it is shown
 *    not to have (the blockhash expired and the position is unchanged).
 */
export type OrderOutcome = "not_sent" | "sent" | "unknown";

export interface OrderResult {
    success: boolean;
    txSignature?: string;
    error?: string;
    estimatedLiquidationPrice?: number;
    outcome?: OrderOutcome;
}

export interface OrderDeps {
    build?: (params: BuildMarketOrderParams) => Promise<BuiltOrder>;
    sign?: (privyWalletId: string, tx: VersionedTransaction) => Promise<string>;
}

/** Build → guard → sign → broadcast a market order. Returns a structured result. */
export async function placeMarketOrder(
    params: PlaceOrderParams,
    deps: OrderDeps = {}
): Promise<OrderResult> {
    const build = deps.build ?? ((p: BuildMarketOrderParams) => buildMarketOrder(p));
    const sign = deps.sign ?? ((id: string, tx: VersionedTransaction) => privySigner.signAndSendTransaction(id, tx));

    let built: BuiltOrder;
    try {
        built = await build({
            authority: params.authority,
            symbol: params.symbol,
            side: params.side,
            quantity: params.quantity,
            transferAmountUsdc: params.transferAmountUsdc,
            stopLossPrice: params.stopLossPrice,
            takeProfitPrice: params.takeProfitPrice,
            slippageBps: params.slippageBps,
            isReduceOnly: params.isReduceOnly,
            pdaIndex: params.pdaIndex,
        });
        assertSafePhoenixTransaction(built.transaction, params.authority);
    } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        log.error({ authority: params.authority, symbol: params.symbol, error }, "order not sent");
        return { success: false, error, outcome: "not_sent" };
    }

    try {
        const txSignature = await sign(params.privyWalletId, built.transaction);
        log.info(
            { authority: params.authority, symbol: params.symbol, txSignature, reduceOnly: params.isReduceOnly === true },
            "order submitted"
        );
        return {
            success: true,
            txSignature,
            estimatedLiquidationPrice: built.estimatedLiquidationPrice,
            outcome: "sent",
        };
    } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        if (err instanceof SignerNotConfiguredError || err instanceof SignerBindingError) {
            log.error({ authority: params.authority, symbol: params.symbol, error }, "order not sent");
            return { success: false, error, outcome: "not_sent" };
        }
        log.error({ authority: params.authority, symbol: params.symbol, error }, "order signing failed — outcome unknown");
        return { success: false, error, outcome: "unknown" };
    }
}

/**
 * Close an open position with a reduce-only reverse market order (free).
 * Reduce-only means it can shrink the position to zero but never open the
 * other side, whatever size it carries.
 */
export async function closePosition(
    params: {
        privyWalletId: string;
        authority: string;
        symbol: string;
        positionSide: "long" | "short";
        sizeBase: number;
        pdaIndex?: number;
    },
    deps: OrderDeps = {}
): Promise<OrderResult> {
    const closeSide = params.positionSide === "long" ? "sell" : "buy";
    return placeMarketOrder(
        {
            privyWalletId: params.privyWalletId,
            authority: params.authority,
            symbol: params.symbol,
            side: closeSide,
            quantity: params.sizeBase,
            isReduceOnly: true,
            pdaIndex: params.pdaIndex,
        },
        deps
    );
}

/**
 * The live broker: agent orders on Phoenix through the copy engine's path.
 *
 * Open = one isolated market order (`/v1/ix/place-isolated-market-order-
 * enhanced`) with transferAmount = the trade's collateral, an on-chain stop
 * and take profit (tpSl), and Dream's Flight builder authority; signed by the
 * user's Privy wallet through the server signer under the Phoenix-only
 * policy. Close = a reverse market order for the position size.
 *
 * Only constructed when AGENT_LIVE_ENABLED is true (see runtime.ts).
 */

import { toNumber } from "../phoenix/amount.js";
import { closePosition, placeMarketOrder } from "../phoenix/order-service.js";
import type { PhoenixApi } from "../intel/phoenix-api.js";
import type { BrokerResult, ChainPosition, LiveBroker } from "./engine.js";

/** Six significant digits: enough precision, no float noise in the request. */
export const roundPrice = (p: number) => Number(p.toPrecision(6));

export class PhoenixLiveBroker implements LiveBroker {
    constructor(private readonly phoenix: Pick<PhoenixApi, "traderState">) {}

    async open(p: {
        owner: string;
        privyWalletId: string;
        symbol: string;
        side: "long" | "short";
        quantity: number;
        collateralUsd: number;
        stopPrice: number;
        takeProfitPrice: number | null;
    }): Promise<BrokerResult> {
        const res = await placeMarketOrder({
            privyWalletId: p.privyWalletId,
            authority: p.owner,
            symbol: p.symbol,
            side: p.side === "long" ? "buy" : "sell",
            quantity: p.quantity,
            transferAmountUsdc: Math.round(p.collateralUsd * 1e6),
            stopLossPrice: roundPrice(p.stopPrice),
            // Rider sets no target: stop only.
            takeProfitPrice: p.takeProfitPrice === null ? undefined : roundPrice(p.takeProfitPrice),
        });
        return { ok: res.success, txSignature: res.txSignature, error: res.error };
    }

    async close(p: { owner: string; privyWalletId: string; symbol: string; side: "long" | "short"; quantity: number }): Promise<BrokerResult> {
        const res = await closePosition({
            privyWalletId: p.privyWalletId,
            authority: p.owner,
            symbol: p.symbol,
            positionSide: p.side,
            sizeBase: p.quantity,
        });
        return { ok: res.success, txSignature: res.txSignature, error: res.error };
    }

    /** Open positions across every subaccount (isolated positions sit in their own). */
    async positions(owner: string): Promise<ChainPosition[] | null> {
        let state;
        try {
            state = await this.phoenix.traderState(owner);
        } catch {
            return null;
        }
        // No trader account at all is not "no positions": treat it as unknown
        // so an API hiccup can never mark live positions closed.
        if (!state) return null;
        const out: ChainPosition[] = [];
        for (const trader of state.traders ?? []) {
            for (const raw of trader.positions ?? []) {
                const signed = toNumber(raw.positionSize);
                if (signed === 0) continue;
                out.push({
                    symbol: (raw.symbol ?? "").replace(/-PERP$/i, ""),
                    side: signed > 0 ? "long" : "short",
                    size: Math.abs(signed),
                    entryPrice: toNumber(raw.entryPrice),
                });
            }
        }
        return out;
    }
}

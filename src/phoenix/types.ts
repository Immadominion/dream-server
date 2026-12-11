/**
 * Shared Phoenix types for the copy engine (server-side port of the Dream
 * client models — only the fields the engine needs to diff + mirror).
 */

import bs58 from "bs58";

/** A leader's open position, normalised for diffing. */
export interface LeaderPosition {
    market: string;
    side: "long" | "short";
    size: number;
    entryPrice: number;
    /**
     * Effective leverage: |position value| / equity of the subaccount that
     * holds it (isolated positions sit alone in their own subaccount).
     * Optional so snapshots stored before it existed still parse.
     */
    leverage?: number | null;
    /**
     * Which trader account holds it: Phoenix `traderPdaIndex` (portfolio) and
     * `traderSubaccountIndex` (0 = cross, >0 = one isolated position each).
     * Optional so snapshots stored before they existed still parse.
     */
    pdaIndex?: number;
    subaccountIndex?: number;
}

/** Copy settings persisted per subscription. */
export interface CopySettings {
    copyUSDC: number;
    maxSlippage: number; // e.g. 0.005 = 0.5%
    stopLossRatio: number; // e.g. 0.20 = 20%
}

export const defaultCopySettings: CopySettings = {
    copyUSDC: 50,
    maxSlippage: 0.005,
    stopLossRatio: 0.2,
};

/**
 * Hard limits on copy settings. The routes reject values outside them; the
 * engine clamps again, so a row written before the limits (or by hand) can
 * never size an order past them.
 */
export const COPY_LIMITS = {
    copyUSDC: { min: 1, max: 1000 },
    maxSlippage: { min: 0, max: 0.02 },
    stopLossRatio: { min: 0.01, max: 0.9 },
} as const;

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** Coerce unknown JSON/DB payloads into valid copy settings: defaults, then limits. */
export function normalizeCopySettings(input: unknown): CopySettings {
    if (!input || typeof input !== "object") {
        return { ...defaultCopySettings };
    }

    const raw = input as Record<string, unknown>;
    const copyUSDC = Number(raw.copyUSDC);
    const maxSlippage = Number(raw.maxSlippage);
    const stopLossRatio = Number(raw.stopLossRatio);
    const L = COPY_LIMITS;

    return {
        copyUSDC: clamp(
            Number.isFinite(copyUSDC) && copyUSDC > 0 ? copyUSDC : defaultCopySettings.copyUSDC,
            L.copyUSDC.min,
            L.copyUSDC.max
        ),
        maxSlippage: clamp(
            Number.isFinite(maxSlippage) && maxSlippage >= 0 ? maxSlippage : defaultCopySettings.maxSlippage,
            L.maxSlippage.min,
            L.maxSlippage.max
        ),
        stopLossRatio: clamp(
            Number.isFinite(stopLossRatio) && stopLossRatio >= 0 ? stopLossRatio : defaultCopySettings.stopLossRatio,
            L.stopLossRatio.min,
            L.stopLossRatio.max
        ),
    };
}

/** A single Phoenix instruction as returned by the order-build endpoint. */
export interface PhoenixInstruction {
    programId: string;
    keys: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
    data: number[];
}

export interface PhoenixEnhancedOrderResponse {
    instructions: PhoenixInstruction[];
    estimatedLiquidationPrice?: number;
}

/** A base58 string that decodes to a 32-byte public key. */
export function isSolanaAddress(value: unknown): value is string {
    if (typeof value !== "string" || value.length < 32 || value.length > 44) return false;
    try {
        return bs58.decode(value).length === 32;
    } catch {
        return false;
    }
}

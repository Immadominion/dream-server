/**
 * Signing guard for transactions built from Phoenix's HTTP API.
 *
 * The server signs, with a follower's wallet, whatever instructions
 * perp-api.phoenix.trade returns. A compromised or buggy API must not be able
 * to make it sign anything but a Phoenix order, so before every signature the
 * compiled transaction is decoded and refused unless:
 *
 *  - every instruction's program is Phoenix perps, Phoenix Flight (builder
 *    fees) or ComputeBudget;
 *  - the only signer is the authority, and the authority is the fee payer;
 *  - it loads no address lookup tables (we compile without them, so any is
 *    foreign);
 *  - ComputeBudget instructions are limit/price/heap/data-size only, with the
 *    unit price at or below the cap and the unit limit at or below 1.4M.
 *
 * The Privy policy enforces the same program allowlist server-side
 * (scripts/update-signer-policy.ts); this check runs first, in-process, and
 * also covers signers, fee payer and fees, which the policy does not.
 */

import { PublicKey, type VersionedTransaction } from "@solana/web3.js";
import config from "../config.js";

export const PHOENIX_PERPS_PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
export const PHOENIX_FLIGHT_PROGRAM = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W";
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";

export const ALLOWED_PROGRAMS: ReadonlySet<string> = new Set([
    PHOENIX_PERPS_PROGRAM,
    PHOENIX_FLIGHT_PROGRAM,
    COMPUTE_BUDGET_PROGRAM,
]);

/** Solana's per-transaction compute ceiling. */
export const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;

export class UnsafeTransactionError extends Error {
    constructor(message: string) {
        super(`Refused to sign: ${message}`);
        this.name = "UnsafeTransactionError";
    }
}

function readU32(data: Uint8Array, offset: number): number {
    return Buffer.from(data).readUInt32LE(offset);
}

function readU64(data: Uint8Array, offset: number): bigint {
    return Buffer.from(data).readBigUInt64LE(offset);
}

function checkComputeBudget(data: Uint8Array, maxPrice: bigint): void {
    const kind = data[0];
    switch (kind) {
        case 1: // RequestHeapFrame(u32)
        case 4: // SetLoadedAccountsDataSizeLimit(u32)
            if (data.length !== 5) throw new UnsafeTransactionError("malformed ComputeBudget instruction");
            return;
        case 2: {
            // SetComputeUnitLimit(u32)
            if (data.length !== 5) throw new UnsafeTransactionError("malformed ComputeBudget instruction");
            const units = readU32(data, 1);
            if (units > MAX_COMPUTE_UNIT_LIMIT) {
                throw new UnsafeTransactionError(`compute unit limit ${units} above ${MAX_COMPUTE_UNIT_LIMIT}`);
            }
            return;
        }
        case 3: {
            // SetComputeUnitPrice(u64 micro-lamports)
            if (data.length !== 9) throw new UnsafeTransactionError("malformed ComputeBudget instruction");
            const price = readU64(data, 1);
            if (price > maxPrice) {
                throw new UnsafeTransactionError(`compute unit price ${price} above cap ${maxPrice}`);
            }
            return;
        }
        default:
            throw new UnsafeTransactionError(`ComputeBudget instruction ${kind} not allowed`);
    }
}

/**
 * Throws UnsafeTransactionError unless `tx` is a Phoenix-only transaction
 * signed and paid for by `authority` alone.
 */
export function assertSafePhoenixTransaction(
    tx: VersionedTransaction,
    authority: string,
    opts: { maxCuPriceMicroLamports?: number } = {}
): void {
    const maxPrice = BigInt(opts.maxCuPriceMicroLamports ?? config.PHOENIX_MAX_CU_PRICE_MICROLAMPORTS);
    const message = tx.message;
    const keys = message.staticAccountKeys;
    const authorityKey = new PublicKey(authority);

    if (message.addressTableLookups.length > 0) {
        throw new UnsafeTransactionError("address lookup tables are not allowed");
    }
    if (message.header.numRequiredSignatures !== 1) {
        throw new UnsafeTransactionError(
            `${message.header.numRequiredSignatures} signers required; only the authority may sign`
        );
    }
    if (keys.length === 0 || !keys[0]!.equals(authorityKey)) {
        throw new UnsafeTransactionError("fee payer is not the authority");
    }
    if (message.compiledInstructions.length === 0) {
        throw new UnsafeTransactionError("no instructions");
    }

    let phoenixInstructions = 0;
    for (const ix of message.compiledInstructions) {
        const program = keys[ix.programIdIndex];
        if (!program) throw new UnsafeTransactionError("instruction program is not a static key");
        const programId = program.toBase58();
        if (!ALLOWED_PROGRAMS.has(programId)) {
            throw new UnsafeTransactionError(`program ${programId} is not allowed`);
        }
        if (programId === COMPUTE_BUDGET_PROGRAM) checkComputeBudget(ix.data, maxPrice);
        else phoenixInstructions += 1;
    }
    if (phoenixInstructions === 0) {
        throw new UnsafeTransactionError("no Phoenix instruction");
    }
}

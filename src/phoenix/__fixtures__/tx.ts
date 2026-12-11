import {
    ComputeBudgetProgram,
    Keypair,
    PublicKey,
    TransactionInstruction,
    TransactionMessage,
    VersionedTransaction,
} from "@solana/web3.js";
import { PHOENIX_FLIGHT_PROGRAM, PHOENIX_PERPS_PROGRAM } from "../tx-guard.js";

const BLOCKHASH = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";

/** A Phoenix-shaped instruction: authority signs, a market account is written. */
export function phoenixIx(authority: PublicKey, program = PHOENIX_PERPS_PROGRAM): TransactionInstruction {
    return new TransactionInstruction({
        programId: new PublicKey(program),
        keys: [
            { pubkey: authority, isSigner: true, isWritable: true },
            { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
        ],
        data: Buffer.from([7, 1, 2, 3]),
    });
}

export function phoenixFlightIx(authority: PublicKey): TransactionInstruction {
    return phoenixIx(authority, PHOENIX_FLIGHT_PROGRAM);
}

export function cuPrice(microLamports: number): TransactionInstruction {
    return ComputeBudgetProgram.setComputeUnitPrice({ microLamports });
}

export function cuLimit(units: number): TransactionInstruction {
    return ComputeBudgetProgram.setComputeUnitLimit({ units });
}

export function tx(payer: PublicKey, instructions: TransactionInstruction[]): VersionedTransaction {
    const message = new TransactionMessage({ payerKey: payer, recentBlockhash: BLOCKHASH, instructions }).compileToV0Message();
    return new VersionedTransaction(message);
}

/** What Phoenix's order builder returns: budget + order instructions, paid by the authority. */
export function phoenixOrderTx(authority: PublicKey): VersionedTransaction {
    return tx(authority, [cuLimit(400_000), cuPrice(50_000), phoenixIx(authority)]);
}

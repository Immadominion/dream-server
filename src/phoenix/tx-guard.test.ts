import { Keypair, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { cuLimit, cuPrice, phoenixFlightIx, phoenixIx, phoenixOrderTx, tx } from "./__fixtures__/tx.js";
import { assertSafePhoenixTransaction, UnsafeTransactionError } from "./tx-guard.js";

const authority = Keypair.generate().publicKey;
const A = authority.toBase58();
const cap = { maxCuPriceMicroLamports: 1_000_000 };

const refused = (fn: () => void, match: RegExp) => {
    expect(fn).toThrow(UnsafeTransactionError);
    expect(fn).toThrow(match);
};

describe("assertSafePhoenixTransaction", () => {
    it("accepts a Phoenix order: compute budget + Phoenix/Flight instructions, authority pays and signs", () => {
        expect(() => assertSafePhoenixTransaction(phoenixOrderTx(authority), A, cap)).not.toThrow();
        expect(() => assertSafePhoenixTransaction(tx(authority, [cuPrice(1), phoenixFlightIx(authority), phoenixIx(authority)]), A, cap)).not.toThrow();
    });

    it("refuses any other program (a SOL transfer out of the follower's wallet)", () => {
        const drain = SystemProgram.transfer({ fromPubkey: authority, toPubkey: Keypair.generate().publicKey, lamports: 1_000_000_000 });
        refused(() => assertSafePhoenixTransaction(tx(authority, [phoenixIx(authority), drain]), A, cap), /program 11111111111111111111111111111111 is not allowed/);
    });

    it("refuses a second signer", () => {
        const other = Keypair.generate().publicKey;
        const ix = phoenixIx(authority);
        ix.keys.push({ pubkey: other, isSigner: true, isWritable: false });
        refused(() => assertSafePhoenixTransaction(tx(authority, [ix]), A, cap), /2 signers required/);
    });

    it("refuses a fee payer other than the authority", () => {
        const payer = Keypair.generate().publicKey;
        const ix = new TransactionInstruction({ ...phoenixIx(authority), keys: [{ pubkey: payer, isSigner: true, isWritable: true }] });
        refused(() => assertSafePhoenixTransaction(tx(payer, [ix]), A, cap), /fee payer is not the authority/);
    });

    it("refuses a compute unit price above the cap", () => {
        refused(() => assertSafePhoenixTransaction(tx(authority, [cuPrice(1_000_001), phoenixIx(authority)]), A, cap), /compute unit price 1000001 above cap/);
        expect(() => assertSafePhoenixTransaction(tx(authority, [cuPrice(1_000_000), phoenixIx(authority)]), A, cap)).not.toThrow();
    });

    it("refuses an oversized compute unit limit", () => {
        refused(() => assertSafePhoenixTransaction(tx(authority, [cuLimit(1_400_001), phoenixIx(authority)]), A, cap), /compute unit limit/);
    });

    it("refuses a transaction with no Phoenix instruction", () => {
        refused(() => assertSafePhoenixTransaction(tx(authority, [cuPrice(1)]), A, cap), /no Phoenix instruction/);
    });
});

import { Keypair, SystemProgram } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { phoenixIx, phoenixOrderTx, tx } from "./__fixtures__/tx.js";
import { PriorityGate } from "./limiter.js";
import { buildTpSl, marketOrderBody, requestMarketOrderInstructions, type BuildMarketOrderParams } from "./order-builder.js";
import { closePosition, placeMarketOrder } from "./order-service.js";
import { SignerNotConfiguredError } from "../privy/privy-signer.js";

const authority = Keypair.generate().publicKey;
const A = authority.toBase58();
const okBody = { instructions: [{ programId: "x", keys: [], data: [1] }] };

describe("order body", () => {
    it("closes are reduce-only: isReduceOnly true, no collateral, no bracket", () => {
        const body = marketOrderBody({ authority: A, symbol: "SOL-PERP", side: "sell", quantity: 2, isReduceOnly: true, transferAmountUsdc: 5, stopLossPrice: 90, pdaIndex: 0 });
        expect(body).toMatchObject({ authority: A, symbol: "SOL", side: "sell", quantity: 2, isReduceOnly: true, pdaIndex: 0 });
        expect(body).not.toHaveProperty("transferAmount");
        expect(body).not.toHaveProperty("tpSl");
    });

    it("opens carry collateral and a stop whose execution price leaves 3% room past the trigger", () => {
        const body = marketOrderBody({ authority: A, symbol: "SOL", side: "buy", quantity: 1, transferAmountUsdc: 100_000_000, stopLossPrice: 100 });
        expect(body).toMatchObject({ transferAmount: 100_000_000, tpSl: { stopLossTriggerPrice: 100, stopLossExecutionPrice: 97 } });
        expect(body).not.toHaveProperty("isReduceOnly");
        expect(buildTpSl("sell", 100)).toEqual({ stopLossTriggerPrice: 100, stopLossExecutionPrice: 103 });
    });
});

describe("order build retries", () => {
    const params: BuildMarketOrderParams = { authority: A, symbol: "SOL", side: "buy", quantity: 1 };

    it("retries a 429 (honouring retry-after) — building is side-effect free", async () => {
        let calls = 0;
        const fetchImpl = (async () => {
            calls += 1;
            if (calls < 3) return new Response("slow down", { status: 429, headers: { "retry-after": "0.01" } });
            return new Response(JSON.stringify(okBody));
        }) as typeof fetch;
        const res = await requestMarketOrderInstructions(params, fetchImpl);
        expect(res.instructions).toHaveLength(1);
        expect(calls).toBe(3);
    });

    it("does not retry a 4xx rejection", async () => {
        let calls = 0;
        const fetchImpl = (async () => {
            calls += 1;
            return new Response("bad symbol", { status: 400 });
        }) as typeof fetch;
        await expect(requestMarketOrderInstructions(params, fetchImpl)).rejects.toThrow(/400/);
        expect(calls).toBe(1);
    });
});

describe("placeMarketOrder", () => {
    const order = { privyWalletId: "w", authority: A, symbol: "SOL", side: "buy" as const, quantity: 1 };

    it("signs a guarded Phoenix transaction once and reports it sent", async () => {
        let signed = 0;
        const res = await placeMarketOrder(order, {
            build: async () => ({ transaction: phoenixOrderTx(authority) }),
            sign: async () => {
                signed += 1;
                return "sig";
            },
        });
        expect(res).toMatchObject({ success: true, txSignature: "sig", outcome: "sent" });
        expect(signed).toBe(1);
    });

    it("never signs a transaction the guard refuses", async () => {
        let signed = 0;
        const drain = SystemProgram.transfer({ fromPubkey: authority, toPubkey: Keypair.generate().publicKey, lamports: 1 });
        const res = await placeMarketOrder(order, {
            build: async () => ({ transaction: tx(authority, [phoenixIx(authority), drain]) }),
            sign: async () => {
                signed += 1;
                return "sig";
            },
        });
        expect(res).toMatchObject({ success: false, outcome: "not_sent" });
        expect(res.error).toMatch(/Refused to sign/);
        expect(signed).toBe(0);
    });

    it("never retries after signing: a signer error is 'unknown', sent once", async () => {
        let signed = 0;
        const res = await placeMarketOrder(order, {
            build: async () => ({ transaction: phoenixOrderTx(authority) }),
            sign: async () => {
                signed += 1;
                throw new Error("socket hang up");
            },
        });
        expect(res).toMatchObject({ success: false, outcome: "unknown" });
        expect(signed).toBe(1);
    });

    it("a missing signer is 'not_sent'", async () => {
        const res = await placeMarketOrder(order, {
            build: async () => ({ transaction: phoenixOrderTx(authority) }),
            sign: async () => {
                throw new SignerNotConfiguredError();
            },
        });
        expect(res.outcome).toBe("not_sent");
    });

    it("closePosition sends a reduce-only reverse order", async () => {
        let built: BuildMarketOrderParams | undefined;
        await closePosition(
            { privyWalletId: "w", authority: A, symbol: "SOL", positionSide: "long", sizeBase: 3, pdaIndex: 0 },
            {
                build: async (p) => {
                    built = p;
                    return { transaction: phoenixOrderTx(authority) };
                },
                sign: async () => "sig",
            }
        );
        expect(built).toMatchObject({ side: "sell", quantity: 3, isReduceOnly: true, pdaIndex: 0 });
    });
});

describe("PriorityGate", () => {
    it("hands a free slot to order builds before position reads, intel and indexer calls", async () => {
        const gate = new PriorityGate(1, 0);
        const ran: string[] = [];
        let release!: () => void;
        const first = gate.run("indexer", () => new Promise<void>((r) => (release = r)));
        const queued = [
            gate.run("indexer", async () => void ran.push("indexer")),
            gate.run("intel", async () => void ran.push("intel")),
            gate.run("position", async () => void ran.push("position")),
            gate.run("order", async () => void ran.push("order")),
        ];
        expect(gate.waiting).toEqual([1, 1, 1, 1]);
        release();
        await Promise.all([first, ...queued]);
        expect(ran).toEqual(["order", "position", "intel", "indexer"]);
        expect(gate.waiting).toEqual([0, 0, 0, 0]);
    });
});

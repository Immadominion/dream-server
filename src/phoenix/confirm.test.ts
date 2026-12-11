import type { SignatureStatus } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { checkSignature, confirmSignature, type SignatureStatusSource } from "./confirm.js";

const status = (s: Partial<SignatureStatus>): SignatureStatus => ({ slot: 1, confirmations: null, err: null, ...s });

function rpc(seq: Array<SignatureStatus | null | Error>): SignatureStatusSource & { calls: number } {
    const src = {
        calls: 0,
        async getSignatureStatuses() {
            const next = seq[Math.min(src.calls, seq.length - 1)];
            src.calls += 1;
            if (next instanceof Error) throw next;
            return { value: [next ?? null] };
        },
    };
    return src;
}

describe("checkSignature", () => {
    it("reads one status", async () => {
        expect(await checkSignature("s", rpc([null]))).toBe("not_found");
        expect(await checkSignature("s", rpc([status({ confirmationStatus: "processed" })]))).toBe("pending");
        expect(await checkSignature("s", rpc([status({ confirmationStatus: "confirmed" })]))).toBe("confirmed");
        expect(await checkSignature("s", rpc([status({ confirmationStatus: "finalized" })]))).toBe("confirmed");
        expect(await checkSignature("s", rpc([status({ confirmationStatus: "confirmed", err: { InstructionError: [0, "Custom"] } })]))).toBe("failed");
        expect(await checkSignature("s", rpc([new Error("rpc down")]))).toBe("error");
    });
});

describe("confirmSignature", () => {
    it("polls until the transaction lands", async () => {
        const src = rpc([null, status({ confirmationStatus: "processed" }), status({ confirmationStatus: "confirmed" })]);
        expect(await confirmSignature("s", { rpc: src, pollMs: 1, timeoutMs: 1000 })).toBe("confirmed");
        expect(src.calls).toBe(3);
    });

    it("reports a transaction that landed with an error as failed", async () => {
        const src = rpc([status({ confirmationStatus: "confirmed", err: "InsufficientFundsForFee" })]);
        expect(await confirmSignature("s", { rpc: src, pollMs: 1, timeoutMs: 1000 })).toBe("failed");
    });

    it("says unknown — never failed — when it sees neither in time", async () => {
        expect(await confirmSignature("s", { rpc: rpc([null]), pollMs: 5, timeoutMs: 20 })).toBe("unknown");
        expect(await confirmSignature("s", { rpc: rpc([new Error("down")]), pollMs: 5, timeoutMs: 20 })).toBe("unknown");
    });
});

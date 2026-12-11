/**
 * Transaction confirmation for server-signed orders.
 *
 * Privy's signAndSendTransaction returns once the transaction is broadcast,
 * not once it lands. A broadcast transaction can still fail on chain or
 * expire, so nothing is charged or reported as done until its signature
 * reaches `confirmed` (or `finalized`) without an error.
 */

import { Connection, type SignatureStatus } from "@solana/web3.js";
import config from "../config.js";
import { sleep } from "../intel/http.js";

export type ConfirmResult = "confirmed" | "failed" | "unknown";

/** One status read: `not_found` is a definite "the cluster does not know it". */
export type SignatureCheck = "confirmed" | "failed" | "pending" | "not_found" | "error";

export interface SignatureStatusSource {
    getSignatureStatuses(
        signatures: string[],
        config?: { searchTransactionHistory: boolean }
    ): Promise<{ value: Array<SignatureStatus | null> }>;
}

let defaultSource: SignatureStatusSource | null = null;
function source(): SignatureStatusSource {
    defaultSource ??= new Connection(config.SOLANA_RPC_URL, "confirmed");
    return defaultSource;
}

/** Read a signature's status once (with history, so old signatures are found). */
export async function checkSignature(
    signature: string,
    rpc: SignatureStatusSource = source()
): Promise<SignatureCheck> {
    try {
        const res = await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true });
        const status = res.value[0];
        if (!status) return "not_found";
        const level = status.confirmationStatus;
        const landed = level === "confirmed" || level === "finalized";
        if (status.err) return landed ? "failed" : "pending";
        return landed ? "confirmed" : "pending";
    } catch {
        return "error";
    }
}

/**
 * Poll a signature until it is confirmed or failed, or the timeout passes.
 * `unknown` means neither was seen in time: the caller must not treat the
 * order as done or as failed, and must re-check later.
 */
export async function confirmSignature(
    signature: string,
    opts: { timeoutMs?: number; pollMs?: number; rpc?: SignatureStatusSource } = {}
): Promise<ConfirmResult> {
    const deadline = Date.now() + (opts.timeoutMs ?? 45_000);
    const pollMs = opts.pollMs ?? 1_500;
    for (;;) {
        const check = await checkSignature(signature, opts.rpc);
        if (check === "confirmed" || check === "failed") return check;
        if (Date.now() + pollMs > deadline) return "unknown";
        await sleep(pollMs);
    }
}

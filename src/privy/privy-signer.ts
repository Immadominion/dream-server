/**
 * PrivyServerSigner — signs + broadcasts Solana transactions on behalf of a
 * user's embedded wallet WITHOUT the user's device, using a Privy
 * authorization key.
 *
 * This is what makes copy trading work while the user's app is closed:
 *  1. The user (on-device) delegates signing to the server by adding the
 *     server's authorization key as an owner/signer on their embedded wallet.
 *  2. The server holds the matching authorization PRIVATE key (env var) and
 *     uses it as the `authorizationContext` for every wallet action.
 *  3. A Phoenix-only policy on the wallet constrains what the key can sign, so
 *     the server can only ever place Phoenix perp orders — never move funds.
 *
 * The actual sign+broadcast happens via Privy's wallet API
 * (`walletApi.solana.signAndSendTransaction`), which signs with the user's
 * embedded wallet and submits to the configured Solana cluster.
 */

import { PrivyClient, type SolanaCaip2ChainId } from "@privy-io/server-auth";
import type { VersionedTransaction } from "@solana/web3.js";
import config from "../config.js";
import { logger } from "../logger.js";

const log = logger.child({ module: "privy-signer" });

/** Thrown before any network call: nothing was signed or sent. */
export class SignerNotConfiguredError extends Error {
    constructor() {
        super("PrivyServerSigner is not configured (missing app id/secret/authorization key)");
        this.name = "SignerNotConfiguredError";
    }
}

/** The wallet's Dream signer is missing or not under the Phoenix policy: nothing was signed. */
export class SignerBindingError extends Error {
    constructor(readonly reason: string) {
        super(`Automatic trading is not set up for this wallet (${reason})`);
        this.name = "SignerBindingError";
    }
}

/** A verified binding is trusted this long; a refusal is remembered for a minute. */
const BINDING_OK_MS = 10 * 60_000;
const BINDING_REFUSED_MS = 60_000;

/** The fields of a Privy wallet the binding check reads. */
export interface PrivyWalletInfo {
    address: string;
    chainType: string;
    additionalSigners?: Array<{ signerId: string; overridePolicyIds?: string[] }>;
}

export type WalletBindingResult = { ok: true } | { ok: false; reason: string };

/**
 * Does this Privy wallet belong to `walletAddress`, with Dream's server
 * signer attached under exactly the Phoenix-only policy? Pure, for tests.
 */
export function checkWalletBinding(
    wallet: PrivyWalletInfo,
    expected: { walletAddress: string; signerId: string; policyId: string }
): WalletBindingResult {
    if (wallet.chainType !== "solana") return { ok: false, reason: "privy_wallet_not_solana" };
    if (wallet.address !== expected.walletAddress) return { ok: false, reason: "privy_wallet_address_mismatch" };
    if (!expected.signerId || !expected.policyId) return { ok: false, reason: "signer_not_configured" };
    const signer = (wallet.additionalSigners ?? []).find((s) => s.signerId === expected.signerId);
    if (!signer) return { ok: false, reason: "server_signer_not_attached" };
    const policies = signer.overridePolicyIds ?? [];
    if (policies.length !== 1 || policies[0] !== expected.policyId) {
        return { ok: false, reason: "server_signer_policy_mismatch" };
    }
    return { ok: true };
}

export class PrivyServerSigner {
    private static instance: PrivyServerSigner | null = null;

    private readonly client: PrivyClient;
    private readonly authorizationKey: string;
    private readonly bindings = new Map<string, { ok: boolean; reason: string; until: number }>();

    private constructor() {
        if (!config.PRIVY_APP_ID || !config.PRIVY_APP_SECRET) {
            log.warn("Privy app credentials are not set — server signing will fail");
        }
        this.authorizationKey = config.PRIVY_AUTHORIZATION_KEY;
        this.client = new PrivyClient(config.PRIVY_APP_ID, config.PRIVY_APP_SECRET, {
            walletApi: {
                authorizationPrivateKey: this.authorizationKey,
            },
        });
    }

    static getInstance(): PrivyServerSigner {
        if (!PrivyServerSigner.instance) {
            PrivyServerSigner.instance = new PrivyServerSigner();
        }
        return PrivyServerSigner.instance;
    }

    /** True when the signer has the credentials required to execute trades. */
    get isConfigured(): boolean {
        return Boolean(
            config.PRIVY_APP_ID && config.PRIVY_APP_SECRET && this.authorizationKey
        );
    }

    /**
     * Sign and broadcast a Phoenix transaction with the user's embedded wallet.
     *
     * @param privyWalletId Privy wallet id of the follower's embedded wallet.
     * @param transaction   A fully-built (unsigned) VersionedTransaction.
     * @returns The broadcast transaction signature.
     */
    async signAndSendTransaction(
        privyWalletId: string,
        transaction: VersionedTransaction
    ): Promise<string> {
        if (!this.isConfigured) {
            throw new SignerNotConfiguredError();
        }
        // Sign only for a wallet whose Dream signer sits under the Phoenix
        // policy, whenever it was registered. The fee payer is the owner
        // (the signing guard enforces that).
        await this.assertBinding(privyWalletId, transaction.message.staticAccountKeys[0]?.toBase58() ?? "");

        const result = await this.client.walletApi.solana.signAndSendTransaction({
            walletId: privyWalletId,
            caip2: config.SOLANA_CAIP2 as SolanaCaip2ChainId,
            transaction,
        });

        const signature = (result as { hash?: string; signature?: string; data?: { hash?: string } }).hash ??
            (result as { signature?: string }).signature ??
            (result as { data?: { hash?: string } }).data?.hash;
        if (!signature) {
            throw new Error("Privy did not return a transaction signature");
        }
        return signature;
    }

    private async assertBinding(privyWalletId: string, owner: string): Promise<void> {
        const key = `${privyWalletId}:${owner}`;
        const now = Date.now();
        let known = this.bindings.get(key);
        if (!known || known.until <= now) {
            const res = await this.verifyWalletBinding(privyWalletId, owner);
            known = res.ok
                ? { ok: true, reason: "", until: now + BINDING_OK_MS }
                : { ok: false, reason: res.reason, until: now + BINDING_REFUSED_MS };
            this.bindings.set(key, known);
            if (!res.ok) log.warn({ privyWalletId, owner, reason: res.reason }, "refused to sign: signer binding check failed");
        }
        if (!known.ok) throw new SignerBindingError(known.reason);
    }

    /** Read a wallet's address and signers from Privy. */
    async getWallet(privyWalletId: string): Promise<PrivyWalletInfo> {
        if (!config.PRIVY_APP_ID || !config.PRIVY_APP_SECRET) throw new SignerNotConfiguredError();
        return this.client.walletApi.getWallet({ id: privyWalletId });
    }

    /**
     * Verify with Privy's API that `privyWalletId` is `walletAddress`'s
     * Solana wallet and carries Dream's signer (PRIVY_SIGNER_ID) with exactly
     * the Phoenix policy (PRIVY_PHOENIX_POLICY_ID). Any lookup failure is a
     * refusal.
     */
    async verifyWalletBinding(privyWalletId: string, walletAddress: string): Promise<WalletBindingResult> {
        let wallet: PrivyWalletInfo;
        try {
            wallet = await this.getWallet(privyWalletId);
        } catch (err) {
            log.warn({ err: err instanceof Error ? err.message : String(err) }, "privy wallet lookup failed");
            return { ok: false, reason: "privy_wallet_lookup_failed" };
        }
        return checkWalletBinding(wallet, {
            walletAddress,
            signerId: config.PRIVY_SIGNER_ID,
            policyId: config.PRIVY_PHOENIX_POLICY_ID,
        });
    }
}

export const privySigner = PrivyServerSigner.getInstance();
export default privySigner;

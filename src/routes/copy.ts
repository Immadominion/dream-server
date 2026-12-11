import { zValidator } from "@hono/zod-validator";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import config from "../config.js";
import db from "../db/index.js";
import { copySubscriptions, followerWallets } from "../db/schema.js";
import { orchestrator } from "../engine/orchestrator.js";
import {
    PointsCreditError,
    verifyAndCreditPoints,
} from "../engine/points-credit.js";
import {
    requireBoundAuthForWrites,
    walletAuth,
    type WalletAuthEnv,
} from "../middleware/wallet-auth.js";
import {
    COPY_LIMITS,
    defaultCopySettings,
    isSolanaAddress,
    normalizeCopySettings,
} from "../phoenix/types.js";
import { privySigner, type WalletBindingResult } from "../privy/privy-signer.js";

/**
 * Free copy-points granted once, the first time a follower registers the server
 * signer. Points are a GLOBAL per-follower balance (Postgres is the source of
 * truth); opens consume one point across all followed leaders, closes are free.
 * The same points are the paid credits for live agents, so the grant is small.
 */
export const FREE_POINTS_GRANT = 20;

const solanaAddress = z
    .string()
    .refine((v) => isSolanaAddress(v), { message: "must be a Solana address (base58, 32 bytes)" });

const registerSignerSchema = z.object({
    privyWalletId: z.string().min(1).max(128),
});

const L = COPY_LIMITS;
const enableSchema = z.object({
    leaderWallet: solanaAddress,
    privyWalletId: z.string().min(1).max(128).optional(),
    settings: z
        .object({
            copyUSDC: z.number().min(L.copyUSDC.min).max(L.copyUSDC.max).optional(),
            maxSlippage: z.number().min(L.maxSlippage.min).max(L.maxSlippage.max).optional(),
            stopLossRatio: z.number().min(L.stopLossRatio.min).max(L.stopLossRatio.max).optional(),
        })
        .optional(),
});

const disableSchema = z.object({
    leaderWallet: solanaAddress,
});

const creditSchema = z.object({
    txSignature: z.string().min(1),
});

export interface CopyRouteDeps {
    /** Privy: does this wallet id belong to the caller, with Dream's signer under the Phoenix policy? */
    verifyWallet(privyWalletId: string, walletAddress: string): Promise<WalletBindingResult>;
    engine: {
        kick(): void;
        clearLeaderSnapshotIfUnused(leaderWallet: string): Promise<void>;
        releaseSubscription(followerWallet: string, leaderWallet: string): Promise<void>;
    };
}

const defaultDeps: CopyRouteDeps = {
    verifyWallet: (id, address) => privySigner.verifyWalletBinding(id, address),
    engine: orchestrator,
};

export function createCopyRoutes(deps: CopyRouteDeps = defaultDeps): Hono<WalletAuthEnv> {
    const copy = new Hono<WalletAuthEnv>();
    copy.use("*", walletAuth);
    // Every write needs a fresh signature bound to its method and path.
    copy.use("*", requireBoundAuthForWrites);

    /**
     * Tells the client which signer to attach on-device via Privy `addSigner`.
     * The client must attach this signer (scoped by the Phoenix policy) and then
     * call /register-signer so the server can sign mirrors while offline.
     * Never answers without a policy: a signer attached with none could sign anything.
     */
    copy.get("/signer-config", (c) => {
        if (!config.PRIVY_SIGNER_ID || !config.PRIVY_PHOENIX_POLICY_ID) {
            return c.json({ error: "signer_not_configured" }, 503);
        }
        return c.json({
            signerId: config.PRIVY_SIGNER_ID,
            policyIds: [config.PRIVY_PHOENIX_POLICY_ID],
            policyScope: "phoenix-only",
        });
    });

    copy.get("/subscriptions", async (c) => {
        const walletAddress = c.get("walletAddress");
        const rows = await db
            .select()
            .from(copySubscriptions)
            .where(eq(copySubscriptions.followerWallet, walletAddress));

        return c.json({ subscriptions: rows });
    });

    /** Current global copy-points balance for the authenticated follower. */
    copy.get("/points", async (c) => {
        const walletAddress = c.get("walletAddress");
        const rows = await db
            .select({ points: followerWallets.points })
            .from(followerWallets)
            .where(eq(followerWallets.followerWallet, walletAddress))
            .limit(1);

        return c.json({ points: rows[0]?.points ?? 0 });
    });

    /**
     * Credit copy-points from a verified on-chain SOL payment. The server fully
     * re-verifies the payment (amount, source, destination, finality) and is the
     * sole authority on how many points are granted — the client only supplies the
     * tx signature. Idempotent per signature (replay-safe).
     */
    copy.post("/points/credit", zValidator("json", creditSchema), async (c) => {
        const walletAddress = c.get("walletAddress");
        const { txSignature } = c.req.valid("json");

        try {
            const result = await verifyAndCreditPoints({
                txSignature,
                followerWallet: walletAddress,
            });
            return c.json({ ok: true, ...result });
        } catch (err) {
            if (err instanceof PointsCreditError) {
                return c.json({ error: err.message }, err.statusCode);
            }
            throw err;
        }
    });

    copy.post("/register-signer", zValidator("json", registerSignerSchema), async (c) => {
        const walletAddress = c.get("walletAddress");
        const { privyWalletId } = c.req.valid("json");

        const binding = await deps.verifyWallet(privyWalletId, walletAddress);
        if (!binding.ok) return c.json({ error: binding.reason }, 403);

        // Grant the free points pool only the first time this follower registers.
        const existing = await db
            .select({ points: followerWallets.points })
            .from(followerWallets)
            .where(eq(followerWallets.followerWallet, walletAddress))
            .limit(1);
        const isFirstRegistration = existing.length === 0;

        await db
            .insert(followerWallets)
            .values({
                followerWallet: walletAddress,
                privyWalletId,
                signerStatus: "active",
                points: FREE_POINTS_GRANT,
                lastConsentAt: new Date(),
                updatedAt: new Date(),
            })
            .onConflictDoUpdate({
                target: followerWallets.followerWallet,
                // Points are never touched here: existing balances stay as they are.
                set: {
                    privyWalletId,
                    signerStatus: "active",
                    lastConsentAt: new Date(),
                    updatedAt: new Date(),
                },
            });

        const points = isFirstRegistration
            ? FREE_POINTS_GRANT
            : existing[0]?.points ?? 0;

        return c.json({
            ok: true,
            walletAddress,
            privyWalletId,
            points,
            // Returned so the mobile consent flow knows which policies to attach.
            policyScope: "phoenix-only",
        });
    });

    copy.post("/enable", zValidator("json", enableSchema), async (c) => {
        const walletAddress = c.get("walletAddress");
        const body = c.req.valid("json");
        if (body.leaderWallet === walletAddress) {
            return c.json({ error: "cannot_copy_self" }, 400);
        }
        const settings = normalizeCopySettings({ ...defaultCopySettings, ...body.settings });

        const existingSigner = await db
            .select()
            .from(followerWallets)
            .where(
                and(
                    eq(followerWallets.followerWallet, walletAddress),
                    eq(followerWallets.signerStatus, "active")
                )
            )
            .limit(1);

        const privyWalletId = body.privyWalletId ?? existingSigner[0]?.privyWalletId;
        if (!privyWalletId) {
            return c.json(
                {
                    error:
                        "No active signer registration found. Call /register-signer first or include privyWalletId.",
                },
                400
            );
        }

        // Whichever wallet id will sign, Privy must confirm it is the caller's.
        const binding = await deps.verifyWallet(privyWalletId, walletAddress);
        if (!binding.ok) return c.json({ error: binding.reason }, 403);

        if (body.privyWalletId) {
            await db
                .insert(followerWallets)
                .values({
                    followerWallet: walletAddress,
                    privyWalletId,
                    signerStatus: "active",
                    lastConsentAt: new Date(),
                    updatedAt: new Date(),
                })
                .onConflictDoUpdate({
                    target: followerWallets.followerWallet,
                    set: {
                        privyWalletId,
                        signerStatus: "active",
                        updatedAt: new Date(),
                    },
                });
        }

        await db
            .insert(copySubscriptions)
            .values({
                followerWallet: walletAddress,
                privyWalletId,
                leaderWallet: body.leaderWallet,
                settings,
                status: "active",
                updatedAt: new Date(),
            })
            .onConflictDoUpdate({
                target: [copySubscriptions.followerWallet, copySubscriptions.leaderWallet],
                set: {
                    privyWalletId,
                    settings,
                    status: "active",
                    updatedAt: new Date(),
                },
            });

        deps.engine.kick();

        return c.json({
            ok: true,
            leaderWallet: body.leaderWallet,
            settings,
        });
    });

    copy.post("/disable", zValidator("json", disableSchema), async (c) => {
        const walletAddress = c.get("walletAddress");
        const { leaderWallet } = c.req.valid("json");

        await db
            .update(copySubscriptions)
            .set({
                status: "paused",
                updatedAt: new Date(),
            })
            .where(
                and(
                    eq(copySubscriptions.followerWallet, walletAddress),
                    eq(copySubscriptions.leaderWallet, leaderWallet)
                )
            );

        // The copy positions stay open and become the follower's to manage.
        await deps.engine.releaseSubscription(walletAddress, leaderWallet);
        await deps.engine.clearLeaderSnapshotIfUnused(leaderWallet);
        deps.engine.kick();

        return c.json({ ok: true, leaderWallet, status: "paused" });
    });

    return copy;
}

export default createCopyRoutes();

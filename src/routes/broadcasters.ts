/**
 * Broadcaster marketplace routes.
 *
 * Public:
 *   GET  /v1/broadcasters          — paginated, sorted broadcaster list
 *
 * Authenticated (wallet signature required):
 *   GET  /v1/broadcasters/me       — own profile
 *   GET  /v1/broadcasters/earnings — earnings history + stats
 *   POST /v1/broadcasters/register — register or update profile
 *   POST /v1/broadcasters/payout   — request payout of claimable balance
 *                                    (needs a v1 bound signature)
 *
 * Attribution (earnings per copied trade) is recorded only by the copy
 * engine (src/engine/attribution.ts), never from a client request.
 */

import { zValidator } from "@hono/zod-validator";
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import config from "../config.js";
import db from "../db/index.js";
import {
    broadcasterEarnings,
    broadcasterPayouts,
    broadcasters,
} from "../db/schema.js";
import { requireBoundAuth, walletAuth, type WalletAuthEnv } from "../middleware/wallet-auth.js";
import { logger } from "../logger.js";
import { escapeMarkdown, sendTelegram } from "./analytics.js";

const log = logger.child({ module: "broadcasters" });

const EARNINGS_PAGE_SIZE = 100;

// ── Helpers ──────────────────────────────────────────────────────────────────

function sanitizeDisplayName(v: unknown): string | null {
    if (typeof v !== "string") return null;
    const s = v.trim().replace(/[<>&"']/g, "").slice(0, 40);
    return s.length >= 1 ? s : null;
}

function sanitizeStrategy(v: unknown): string | undefined {
    if (typeof v !== "string") return undefined;
    return v.trim().slice(0, 120) || undefined;
}

function sanitizeTwitter(v: unknown): string | undefined {
    if (typeof v !== "string") return undefined;
    const s = v.trim().replace(/^@/, "").slice(0, 40);
    return s || undefined;
}

function safeFixed(n: number, dp: number): number {
    return Number(n.toFixed(dp));
}

// ── Public router (no auth) ──────────────────────────────────────────────────

export const broadcastersPublic = new Hono();

broadcastersPublic.get("/", async (c) => {
    const limit = Math.min(
        Math.max(Number.parseInt(c.req.query("limit") ?? "50", 10) || 50, 1),
        100
    );
    const sort = (c.req.query("sort") ?? "earnings").toLowerCase();

    const rows = await db
        .select()
        .from(broadcasters)
        .where(eq(broadcasters.isActive, true))
        .orderBy(
            sort === "copiers"
                ? desc(broadcasters.copierCount)
                : sort === "volume"
                    ? desc(broadcasters.volumeUsd)
                    : sort === "newest"
                        ? desc(broadcasters.createdAt)
                        : desc(broadcasters.lifetimeUsd)
        )
        .limit(limit);

    const result = rows.map((r) => ({
        address: r.address,
        displayName: r.displayName,
        strategy: r.strategy ?? undefined,
        twitter: r.twitter ?? undefined,
        copierCount: r.copierCount,
        lifetimeUsd: safeFixed(r.lifetimeUsd, 6),
        volumeUsd: safeFixed(r.volumeUsd, 2),
        fillsCount: r.fillsCount,
        revenueShareBps: r.revenueShareBps,
    }));

    return c.json({ broadcasters: result, total: result.length });
});

// ── Authenticated router ─────────────────────────────────────────────────────

export const broadcastersAuth = new Hono<WalletAuthEnv>();
broadcastersAuth.use("*", walletAuth);

broadcastersAuth.get("/me", async (c) => {
    const address = c.get("walletAddress");
    const [broadcaster] = await db
        .select()
        .from(broadcasters)
        .where(and(eq(broadcasters.address, address), eq(broadcasters.isActive, true)))
        .limit(1);

    if (!broadcaster) return c.json({ error: "Broadcaster not found" }, 404);

    return c.json({ broadcaster: sanitizeForClient(broadcaster) });
});

broadcastersAuth.get("/earnings", async (c) => {
    const address = c.get("walletAddress");
    const [broadcaster] = await db
        .select()
        .from(broadcasters)
        .where(and(eq(broadcasters.address, address), eq(broadcasters.isActive, true)))
        .limit(1);

    if (!broadcaster) return c.json({ error: "Broadcaster not found" }, 404);

    const now = Date.now();
    const DAY = 24 * 60 * 60 * 1000;

    const history = await db
        .select()
        .from(broadcasterEarnings)
        .where(eq(broadcasterEarnings.broadcasterAddress, address))
        .orderBy(desc(broadcasterEarnings.createdAt))
        .limit(EARNINGS_PAGE_SIZE);

    const payouts = await db
        .select()
        .from(broadcasterPayouts)
        .where(eq(broadcasterPayouts.broadcasterAddress, address))
        .orderBy(desc(broadcasterPayouts.createdAt));

    const copyEvents = history.filter((e) => e.type === "copy");
    const since = (ms: number) =>
        copyEvents
            .filter((e) => now - e.createdAt.getTime() <= ms)
            .reduce((sum, e) => sum + (e.earnedUsd || 0), 0);

    return c.json({
        stats: {
            lifetimeUsd: safeFixed(broadcaster.lifetimeUsd, 6),
            claimableUsd: safeFixed(broadcaster.claimableUsd, 6),
            paidOutUsd: safeFixed(broadcaster.paidOutUsd, 6),
            last7dUsd: safeFixed(since(7 * DAY), 6),
            last30dUsd: safeFixed(since(30 * DAY), 6),
            copierCount: broadcaster.copierCount,
            fillsCount: broadcaster.fillsCount,
            volumeUsd: safeFixed(broadcaster.volumeUsd, 2),
            revenueShareBps: broadcaster.revenueShareBps,
            payoutMinUsd: config.PAYOUT_MIN_USD,
        },
        history: history.map((e) => ({
            ts: e.createdAt.getTime(),
            type: e.type,
            copier: e.copierAddress ?? undefined,
            market: e.market ?? undefined,
            side: e.side ?? undefined,
            notionalUsd: e.notionalUsd,
            builderFeeUsd: e.builderFeeUsd,
            earnedUsd: e.earnedUsd,
        })),
        payouts: payouts.map((p) => ({
            ts: p.createdAt.getTime(),
            amountUsd: p.amountUsd,
            status: p.status,
        })),
    });
});

const registerSchema = z.object({
    displayName: z.string().min(1).max(40),
    strategy: z.string().max(120).optional(),
    twitter: z.string().max(40).optional(),
});

broadcastersAuth.post("/register", zValidator("json", registerSchema), async (c) => {
    const address = c.get("walletAddress");
    const body = c.req.valid("json");

    const displayName = sanitizeDisplayName(body.displayName);
    if (!displayName) return c.json({ error: "Invalid displayName" }, 400);

    const now = new Date();
    const [current] = await db
        .select()
        .from(broadcasters)
        .where(eq(broadcasters.address, address))
        .limit(1);

    await db
        .insert(broadcasters)
        .values({
            address,
            displayName,
            strategy: sanitizeStrategy(body.strategy),
            twitter: sanitizeTwitter(body.twitter),
            revenueShareBps: config.BROADCASTER_SHARE_BPS,
            isActive: true,
            createdAt: current?.createdAt ?? now,
            updatedAt: now,
        })
        .onConflictDoUpdate({
            target: broadcasters.address,
            set: {
                displayName,
                strategy: sanitizeStrategy(body.strategy),
                twitter: sanitizeTwitter(body.twitter),
                isActive: true,
                updatedAt: now,
            },
        });

    const [updated] = await db
        .select()
        .from(broadcasters)
        .where(eq(broadcasters.address, address))
        .limit(1);

    return c.json({ ok: true, broadcaster: sanitizeForClient(updated!) });
});

broadcastersAuth.post("/payout", requireBoundAuth, async (c) => {
    const address = c.get("walletAddress");
    const now = new Date();

    // One statement takes the whole claimable balance: it locks the row,
    // zeroes it and returns what was there, so two concurrent requests can
    // never pay the same balance twice.
    const amount = await db.transaction(async (tx) => {
        const taken = await tx.execute<{ amount: number }>(sql`
            UPDATE ${broadcasters} AS b
            SET claimable_usd = 0,
                paid_out_usd = b.paid_out_usd + o.claimable_usd,
                updated_at = ${now}
            FROM (
                SELECT address, claimable_usd FROM ${broadcasters}
                WHERE address = ${address} AND is_active = true
                FOR UPDATE
            ) AS o
            WHERE b.address = o.address AND o.claimable_usd >= ${config.PAYOUT_MIN_USD}
            RETURNING o.claimable_usd AS amount
        `);
        const row = taken.rows[0];
        if (!row) return null;
        const paid = Number(row.amount);

        await tx.insert(broadcasterPayouts).values({
            broadcasterAddress: address,
            amountUsd: paid,
            status: "requested",
            createdAt: now,
        });

        await tx.insert(broadcasterEarnings).values({
            broadcasterAddress: address,
            type: "payout",
            earnedUsd: -paid,
            createdAt: now,
        });
        return paid;
    });

    const [current] = await db
        .select()
        .from(broadcasters)
        .where(and(eq(broadcasters.address, address), eq(broadcasters.isActive, true)))
        .limit(1);
    if (!current) return c.json({ error: "Broadcaster not found" }, 404);

    if (amount === null) {
        const claimable = safeFixed(current.claimableUsd, 6);
        return c.json(
            { error: "Below minimum payout", claimableUsd: claimable, payoutMinUsd: config.PAYOUT_MIN_USD },
            400
        );
    }

    if (config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_CHAT_ID) {
        void sendTelegram(
            `💸 *Payout requested*\n${escapeMarkdown(current.displayName)} \`${shortAddr(address)}\`\n` +
            `Amount: $${amount.toFixed(2)} USDC`
        );
    }

    log.info({ broadcaster: address, amountUsd: amount }, "payout requested");

    return c.json({
        ok: true,
        amountUsd: safeFixed(amount, 6),
        paidOutUsd: safeFixed(current.paidOutUsd, 6),
        claimableUsd: 0,
    });
});

// ── Private helpers ───────────────────────────────────────────────────────────

function sanitizeForClient(r: typeof broadcasters.$inferSelect) {
    return {
        address: r.address,
        displayName: r.displayName,
        strategy: r.strategy ?? undefined,
        twitter: r.twitter ?? undefined,
        copierCount: r.copierCount,
        lifetimeUsd: safeFixed(r.lifetimeUsd, 6),
        claimableUsd: safeFixed(r.claimableUsd, 6),
        paidOutUsd: safeFixed(r.paidOutUsd, 6),
        volumeUsd: safeFixed(r.volumeUsd, 2),
        fillsCount: r.fillsCount,
        revenueShareBps: r.revenueShareBps,
        isActive: r.isActive,
        createdAt: r.createdAt.getTime(),
    };
}

function shortAddr(addr: string): string {
    return addr.length > 10 ? `${addr.slice(0, 6)}...${addr.slice(-4)}` : addr;
}

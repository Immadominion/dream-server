/**
 * Smart Copy intel (public, read-only):
 *
 *   GET /v1/intel/traders?sort=pnl7d|pnl30d|winRate&limit=50[&includeBots=true][&seeker=true]
 *   GET /v1/intel/wallet/:address
 *   GET /v1/intel/market/:symbol?side=long|short&sizeUsd=20&leverage=5
 *
 * Shapes: dream-longtail/docs/LONGTAIL-SMART-COPY.md. Mounted whether or not
 * the copy engine runs. Upstream failures return 502/503 with a reason, never
 * made-up numbers.
 */

import bs58 from "bs58";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { logger } from "../logger.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { coingecko, type CoinGeckoApi } from "../intel/coingecko.js";
import { HttpError } from "../intel/http.js";
import { MarketIntelService } from "../intel/market-intel.js";
import { phoenixApi, resolveSymbol, type PhoenixApi } from "../intel/phoenix-api.js";
import { readLines, type ReadLineService } from "../intel/read-lines.js";
import { seekerChecker, type SeekerApi } from "../intel/seeker.js";
import type { TraderIndex } from "../intel/store.js";
import { ATTRIBUTION, type TradersResponse } from "../intel/types.js";
import { WalletIntelService } from "../intel/wallet-intel.js";

const log = logger.child({ module: "intel-routes" });

export interface IntelRouteDeps {
    coingecko: CoinGeckoApi;
    phoenix: PhoenixApi;
    reads: ReadLineService;
    index: TraderIndex | null;
    seeker?: SeekerApi | null;
    now?: () => number;
}

/** A Solana address: base58 that decodes to exactly 32 bytes. */
export function isSolanaAddress(value: string): boolean {
    if (value.length < 32 || value.length > 44) return false;
    try {
        return bs58.decode(value).length === 32;
    } catch {
        return false;
    }
}

const tradersQuery = z.object({
    sort: z.enum(["pnl7d", "pnl30d", "winRate"]).default("pnl7d"),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    includeBots: z
        .enum(["true", "false", "1", "0"])
        .optional()
        .transform((v) => v === "true" || v === "1"),
    // Only traders holding a Seeker Genesis Token.
    seeker: z
        .enum(["true", "false", "1", "0"])
        .optional()
        .transform((v) => v === "true" || v === "1"),
});

const marketQuery = z.object({
    side: z.enum(["long", "short"]).default("long"),
    sizeUsd: z.coerce.number().positive().max(10_000_000).default(20),
    leverage: z.coerce.number().min(1).max(100).default(5),
});

function badRequest(c: Context, error: string, details?: unknown) {
    return c.json({ error, ...(details ? { details } : {}) }, 400);
}

function upstreamError(c: Context, err: unknown, what: string) {
    const status = err instanceof HttpError ? err.status : 0;
    log.warn({ what, status, err: err instanceof Error ? err.message : String(err) }, "intel upstream failed");
    return c.json({ error: `${what} is unavailable right now. Try again shortly.` }, 502);
}

export function createIntelRoutes(deps: IntelRouteDeps): Hono {
    const now = deps.now ?? Date.now;
    const market = new MarketIntelService(deps.coingecko, deps.phoenix, deps.reads, now);
    const wallet = new WalletIntelService(deps.coingecko, deps.phoenix, deps.reads, deps.index, now, deps.seeker ?? null);
    const app = new Hono();

    app.get("/traders", rateLimit("intel-traders", { windowMs: 60_000, perIp: 60 }), (c) => {
        const parsed = tradersQuery.safeParse(c.req.query());
        if (!parsed.success) return badRequest(c, "Invalid query", parsed.error.flatten().fieldErrors);
        const { sort, limit, includeBots, seeker } = parsed.data;
        if (!deps.index) {
            return c.json({ error: "The trader index is not running." }, 503);
        }
        const body: TradersResponse = {
            traders: deps.index.list(sort, limit, includeBots, seeker),
            updatedAt: new Date(deps.index.lastCycleAt ?? now()).toISOString(),
            attribution: ATTRIBUTION,
        };
        c.header("Cache-Control", "public, max-age=30");
        return c.json(body);
    });

    app.get("/wallet/:address", rateLimit("intel-wallet", { windowMs: 60_000, perIp: 10, total: 60 }), async (c) => {
        const address = c.req.param("address").trim();
        if (!isSolanaAddress(address)) return badRequest(c, "Not a Solana address");
        try {
            const body = await wallet.build(address);
            c.header("Cache-Control", "public, max-age=60");
            return c.json(body);
        } catch (err) {
            return upstreamError(c, err, "Perps data");
        }
    });

    app.get("/market/:symbol", rateLimit("intel-market", { windowMs: 60_000, perIp: 60 }), async (c) => {
        const parsed = marketQuery.safeParse(c.req.query());
        if (!parsed.success) return badRequest(c, "Invalid query", parsed.error.flatten().fieldErrors);
        let markets;
        try {
            markets = await deps.phoenix.markets();
        } catch (err) {
            return upstreamError(c, err, "The market list");
        }
        const info = resolveSymbol(c.req.param("symbol"), markets);
        if (!info) return c.json({ error: "Unknown market" }, 404);
        const maxLeverage = info.leverageTiers?.[0]?.maxLeverage ?? 1;
        if (parsed.data.leverage > maxLeverage) {
            return badRequest(c, `Leverage on ${info.symbol} is at most ${maxLeverage}x`);
        }
        try {
            const body = await market.build(info, parsed.data);
            c.header("Cache-Control", "public, max-age=15");
            return c.json(body);
        } catch (err) {
            return upstreamError(c, err, "Market data");
        }
    });

    return app;
}

/** Production wiring; the index is attached once the indexer starts. */
export function defaultIntelRoutes(index: TraderIndex | null): Hono {
    return createIntelRoutes({ coingecko, phoenix: phoenixApi, reads: readLines, index, seeker: seekerChecker });
}

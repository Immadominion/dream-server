/**
 * Dream Server — environment configuration with Zod validation.
 *
 * All env vars are validated at startup. Missing/invalid values exit the
 * process immediately with a clear message. Production adds extra guards so
 * the always-on signer never runs with unsafe defaults.
 */

import { z } from "zod";
import dotenv from "dotenv";

dotenv.config();

const envSchema = z.object({
    PORT: z.coerce.number().default(3002),
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    LOG_LEVEL: z
        .enum(["fatal", "error", "warn", "info", "debug", "trace"])
        .default("info"),
    CORS_ORIGINS: z.string().default("*"),

    DATABASE_URL: z
        .string()
        .default("postgresql://localhost:5432/dream_dev"),

    SOLANA_RPC_URL: z.string().url().default("https://api.mainnet-beta.solana.com"),
    SOLANA_CAIP2: z
        .string()
        .default("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"),

    PHOENIX_API_URL: z.string().url().default("https://perp-api.phoenix.trade"),
    FLIGHT_BUILDER_AUTHORITY: z.string().default(""),
    PHOENIX_PROGRAM_IDS: z.string().default(""),

    PRIVY_APP_ID: z.string().default(""),
    PRIVY_APP_SECRET: z.string().default(""),
    PRIVY_AUTHORIZATION_KEY: z.string().default(""),
    // Key-quorum ID the client attaches as an additional signer (on-device
    // consent via Privy `addSigner`). Paired with the authorization key above.
    PRIVY_SIGNER_ID: z.string().default(""),
    // Policy ID restricting the additional signer to Phoenix-only actions.
    PRIVY_PHOENIX_POLICY_ID: z.string().default(""),

    LEADER_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(6000),
    // Signing guard: the highest ComputeBudget price (micro-lamports per CU)
    // the server will sign on a Phoenix-built transaction.
    PHOENIX_MAX_CU_PRICE_MICROLAMPORTS: z.coerce.number().int().min(0).default(2_000_000),
    DREAM_WORKER_URL: z.string().default(""),

    // Optional Supabase admin credentials used to enqueue copy-trade push
    // notifications into Dream's existing notification backend.
    SUPABASE_URL: z.string().default(""),
    SUPABASE_SERVICE_ROLE_KEY: z.string().default(""),
    NOTIFICATION_DISPATCH_SECRET: z.string().default(""),

    // Treasury wallet that receives SOL micropayments for copy-point top-ups.
    // The credit route verifies on-chain that the payment landed here before
    // crediting Postgres points.
    DREAM_TREASURY_ADDRESS: z.string().default(""),

    // Telegram bot integration (optional — analytics + slash commands).
    TELEGRAM_BOT_TOKEN: z.string().default(""),
    TELEGRAM_CHAT_ID: z.string().default(""),
    TELEGRAM_WEBHOOK_SECRET: z.string().default(""),

    // Real-money economics (basis points).
    // Builder fee = notional * BUILDER_FEE_BPS / 10_000
    // Broadcaster earns = builder_fee * BROADCASTER_SHARE_BPS / 10_000
    BUILDER_FEE_BPS: z.coerce.number().int().min(0).max(10000).default(10),
    BROADCASTER_SHARE_BPS: z.coerce.number().int().min(0).max(10000).default(3000),
    PAYOUT_MIN_USD: z.coerce.number().default(5),

    // ── Copy trading (V1, retired in V2) ────────────────────────────────
    // The always-on copy engine and its routes only run when explicitly
    // enabled. V2 ships with it off; flip to "true" to bring it back.
    COPY_ENGINE_ENABLED: z
        .enum(["true", "false"])
        .default("false")
        .transform((v) => v === "true"),

    // ── Dreams (V2) ─────────────────────────────────────────────────────
    // Public origin this server is reachable at. Coin metadata URIs are
    // written on-chain and are immutable, so this must be a stable domain
    // you control (e.g. https://api.trydream.fun), not a Railway hostname.
    PUBLIC_BASE_URL: z.string().url().default("http://localhost:3002"),
    USDC_MINT: z.string().default("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
    // Meteora DBC config account created by scripts/create-dream-dbc-config.ts.
    // Empty disables coin launches (the rest of Dreams still works).
    DREAM_DBC_CONFIG: z.string().default(""),
    // Default coin image when a dream has none (must be a permanent URL).
    DREAM_COIN_IMAGE_URL: z.string().url().default("https://trydream.fun/coin.png"),
    // Priority fee for server-built transactions (micro-lamports per CU).
    PRIORITY_FEE_MICROLAMPORTS: z.coerce.number().int().min(0).default(50_000),
    // A dream is hidden from the public feed once this many distinct
    // wallets report it, pending manual review.
    DREAM_REPORT_HIDE_THRESHOLD: z.coerce.number().int().min(1).default(5),
    // Max simultaneously open dreams per wallet (anti-spam).
    DREAM_MAX_OPEN_PER_WALLET: z.coerce.number().int().min(1).default(3),
    // A prepared launch older than this has an expired blockhash: it either
    // landed already or never will, so it gets reconciled against the chain.
    DREAM_STALE_LAUNCH_SECONDS: z.coerce.number().int().min(1).default(180),
    // HMAC secret for Dreams session tokens (≥32 chars). Required in production.
    DREAM_SESSION_SECRET: z.string().default(""),
    // Operator token for moderation endpoints (hide/unhide). Empty disables them.
    ADMIN_API_TOKEN: z.string().default(""),
    // Proxy entries at the end of X-Forwarded-For after the real client.
    // Railway (verified 2026-11-15) discards the client's header and sends
    // "<client>, <edge>" with a per-connection edge IP, so the client is the
    // 2nd entry from the right. Used to key rate limits.
    TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(2),

    // ── Smart Copy intel (CoinGecko Long Tail) ──────────────────────────
    // CoinGecko Pro key (Analyst plan). Sent as `x-cg-pro-api-key`; never
    // leaves the server. Empty disables every CoinGecko-backed field.
    COINGECKO_PRO_API_KEY: z.string().default(""),
    COINGECKO_API_URL: z.string().url().default("https://pro-api.coingecko.com/api/v3"),
    // Helius key for the chain trader indexer (getTransactionsForAddress).
    // Empty disables on-chain discovery; broadcasters are still indexed.
    HELIUS_API_KEY: z.string().default(""),
    // Anthropic key for the plain-English `read` lines. Empty → template
    // sentences built from the same numbers.
    ANTHROPIC_API_KEY: z.string().default(""),
    INTEL_READ_MODEL: z.string().default("claude-haiku-5-5"),
    // Background trader indexer. Always off under NODE_ENV=test.
    INTEL_INDEXER_ENABLED: z
        .enum(["true", "false"])
        .default("true")
        .transform((v) => v === "true"),
    INTEL_INDEXER_INTERVAL_MS: z.coerce.number().int().min(30_000).default(300_000),
    // Markets scanned per cycle (highest 24h volume first, then rotating).
    INTEL_INDEXER_MARKETS_PER_CYCLE: z.coerce.number().int().min(1).max(200).default(12),
    // Pages of 100 transactions read per market per cycle (newest first).
    INTEL_INDEXER_PAGES_PER_MARKET: z.coerce.number().int().min(1).max(20).default(3),
    // Traders whose Phoenix record is refreshed per cycle.
    INTEL_ENRICH_PER_CYCLE: z.coerce.number().int().min(1).max(500).default(40),
    // A trader's Phoenix record is considered fresh for this long.
    INTEL_ENRICH_TTL_MS: z.coerce.number().int().min(60_000).default(900_000),
    // ── Dream Agents (rule-based traders, docs/AGENTS.md) ───────────────
    // The agent runner loop. Off by default; routes are mounted either way
    // (roster, lists and events work), but new agents are refused while off.
    AGENT_ENGINE_ENABLED: z
        .enum(["true", "false"])
        .default("false")
        .transform((v) => v === "true"),
    // Live agents place real Phoenix orders through the Privy server signer.
    // Nothing live is ever sent unless this is "true".
    AGENT_LIVE_ENABLED: z
        .enum(["true", "false"])
        .default("false")
        .transform((v) => v === "true"),
    // Dream's Flight builder fee in bps, charged on every agent fill. Phoenix
    // sets it per builder at Flight registration; 0 until the real value is
    // confirmed, so practice P&L never carries a guessed fee.
    AGENT_BUILDER_FEE_BPS: z.coerce.number().min(0).max(100).default(0),
    AGENT_TICK_INTERVAL_MS: z.coerce.number().int().min(5_000).default(60_000),
    // Backtest file the roster reads until the house agents have 7 days.
    AGENT_BACKTEST_PATH: z.string().default("data/agents-backtest.json"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
    console.error("❌ Invalid environment variables:");
    console.error(parsed.error.format());
    process.exit(1);
}

if (parsed.data.NODE_ENV === "production") {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (
        parsed.data.DATABASE_URL.includes("localhost") ||
        parsed.data.DATABASE_URL.includes("127.0.0.1")
    ) {
        errors.push("DATABASE_URL points to localhost — set your production Postgres URL");
    }
    const copyEnabled = parsed.data.COPY_ENGINE_ENABLED;
    if (copyEnabled && (!parsed.data.PRIVY_APP_ID || !parsed.data.PRIVY_APP_SECRET)) {
        errors.push("PRIVY_APP_ID / PRIVY_APP_SECRET are required to sign server-side");
    }
    if (copyEnabled && !parsed.data.PRIVY_AUTHORIZATION_KEY) {
        errors.push(
            "PRIVY_AUTHORIZATION_KEY is required — the always-on signer cannot execute without it"
        );
    }
    if (copyEnabled && !parsed.data.PRIVY_SIGNER_ID) {
        errors.push(
            "PRIVY_SIGNER_ID is required — clients cannot attach the server signer without it"
        );
    }
    if ((copyEnabled || parsed.data.AGENT_LIVE_ENABLED) && !parsed.data.PRIVY_PHOENIX_POLICY_ID) {
        errors.push(
            "PRIVY_PHOENIX_POLICY_ID is required — without it the server signer is not limited to Phoenix"
        );
    }
    if (!parsed.data.DREAM_TREASURY_ADDRESS) {
        warnings.push(
            "DREAM_TREASURY_ADDRESS is unset — paid copy-point top-ups will be rejected"
        );
    }
    if (parsed.data.CORS_ORIGINS === "*") {
        warnings.push("CORS_ORIGINS is '*' — restrict to your app origins");
    }
    if (parsed.data.SOLANA_RPC_URL.includes("api.mainnet-beta.solana.com")) {
        warnings.push("SOLANA_RPC_URL is a public endpoint — use Helius/Triton for reliability");
    }
    if (!parsed.data.SUPABASE_URL || !parsed.data.SUPABASE_SERVICE_ROLE_KEY) {
        warnings.push(
            "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY unset — mirrored copy-trade push notifications are disabled"
        );
    }

    if (parsed.data.PUBLIC_BASE_URL.includes("localhost")) {
        errors.push("PUBLIC_BASE_URL is localhost — coin metadata URIs would be unreachable");
    }
    if (parsed.data.PUBLIC_BASE_URL.includes(".up.railway.app")) {
        warnings.push(
            "PUBLIC_BASE_URL is a Railway hostname — coin metadata URIs are permanent; use your own domain"
        );
    }
    if (parsed.data.DREAM_SESSION_SECRET.length < 32) {
        errors.push("DREAM_SESSION_SECRET must be set (≥32 random chars) — Dreams auth tokens depend on it");
    }
    if (parsed.data.ADMIN_API_TOKEN && parsed.data.ADMIN_API_TOKEN.length < 32) {
        errors.push("ADMIN_API_TOKEN must be ≥32 random chars when set");
    }
    if (!parsed.data.COINGECKO_PRO_API_KEY) {
        warnings.push("COINGECKO_PRO_API_KEY unset — /v1/intel market and spot data are unavailable");
    }
    if (parsed.data.INTEL_INDEXER_ENABLED && !parsed.data.HELIUS_API_KEY) {
        warnings.push("HELIUS_API_KEY unset — the trader indexer only covers Dream broadcasters");
    }
    if (!parsed.data.ANTHROPIC_API_KEY) {
        warnings.push("ANTHROPIC_API_KEY unset — intel `read` lines use the template fallback");
    }
    if (
        parsed.data.AGENT_LIVE_ENABLED &&
        (!parsed.data.PRIVY_APP_ID || !parsed.data.PRIVY_APP_SECRET || !parsed.data.PRIVY_AUTHORIZATION_KEY)
    ) {
        errors.push("AGENT_LIVE_ENABLED needs PRIVY_APP_ID, PRIVY_APP_SECRET and PRIVY_AUTHORIZATION_KEY to sign agent orders");
    }
    if (parsed.data.AGENT_LIVE_ENABLED && !parsed.data.FLIGHT_BUILDER_AUTHORITY) {
        warnings.push("FLIGHT_BUILDER_AUTHORITY unset — live agent orders will not carry Dream's builder fee");
    }
    if (!parsed.data.DREAM_DBC_CONFIG) {
        warnings.push("DREAM_DBC_CONFIG unset — dream coin launches are disabled");
    }

    for (const w of warnings) console.warn(`⚠️  ${w}`);
    if (errors.length > 0) {
        console.error("❌ Production configuration errors:");
        for (const e of errors) console.error(`   • ${e}`);
        process.exit(1);
    }
}

/** Phoenix program ids the server signer is allowed to touch (custody guard). */
export const phoenixProgramIds = parsed.data.PHOENIX_PROGRAM_IDS.split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

export type Config = z.infer<typeof envSchema>;
export const config: Config = parsed.data;
export default config;

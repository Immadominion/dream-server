/**
 * Solana RPC proxy for the app: POST /v1/rpc.
 *
 * The app reads chain state and sends user-signed transactions through here,
 * so no RPC key ships in the APK. It is open (no wallet auth), so it only
 * forwards an allowlist of methods, at most 10 per batch, 256 KB per body,
 * rate limited per IP and in total. The upstream URL carries the Helius key:
 * it is never logged and never returned.
 */

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import config from "../config.js";
import { logger } from "../logger.js";
import { rateLimit } from "../middleware/rate-limit.js";

const log = logger.child({ module: "rpc-proxy" });

export const RPC_ALLOWED_METHODS: ReadonlySet<string> = new Set([
    "getAccountInfo",
    "getBalance",
    "getBlockHeight",
    "getEpochInfo",
    "getFeeForMessage",
    "getHealth",
    "getLatestBlockhash",
    "getMinimumBalanceForRentExemption",
    "getMultipleAccounts",
    "getRecentPrioritizationFees",
    "getSignatureStatuses",
    "getSignaturesForAddress",
    "getSlot",
    "getTokenAccountBalance",
    "getTokenAccountsByOwner",
    "getTokenSupply",
    "getTransaction",
    "getVersion",
    "isBlockhashValid",
    "sendTransaction",
    "simulateTransaction",
    // Helius extensions
    "getPriorityFeeEstimate",
    "getAsset",
    "getAssetsByOwner",
]);

export const RPC_MAX_BATCH = 10;
export const RPC_MAX_BODY_BYTES = 256 * 1024;
const SIGNATURES_MAX_LIMIT = 100;

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
    jsonrpc: "2.0";
    id?: JsonRpcId;
    method: string;
    params?: unknown;
}

function rpcError(id: JsonRpcId, code: number, message: string) {
    return { jsonrpc: "2.0" as const, id, error: { code, message } };
}

/**
 * Validate one request. Returns the (possibly adjusted) request to forward,
 * or a JSON-RPC error. getSignaturesForAddress is capped at 100 results; a
 * request without a limit gets limit 100 (Solana's default is 1000).
 */
export function checkRpcRequest(input: unknown): { ok: true; request: JsonRpcRequest } | { ok: false; error: ReturnType<typeof rpcError> } {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
        return { ok: false, error: rpcError(null, -32600, "Invalid request") };
    }
    const req = input as Record<string, unknown>;
    const id = typeof req.id === "string" || typeof req.id === "number" ? req.id : null;
    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
        return { ok: false, error: rpcError(id, -32600, "Invalid request") };
    }
    if (!RPC_ALLOWED_METHODS.has(req.method)) {
        return { ok: false, error: rpcError(id, -32601, `Method not allowed: ${req.method.slice(0, 64)}`) };
    }
    if (req.params !== undefined && typeof req.params !== "object") {
        return { ok: false, error: rpcError(id, -32602, "Invalid params") };
    }
    const request: JsonRpcRequest = { jsonrpc: "2.0", method: req.method };
    if ("id" in req) request.id = id;
    if (req.params !== undefined) request.params = req.params;

    if (req.method === "getSignaturesForAddress") {
        if (!Array.isArray(req.params) || typeof req.params[0] !== "string") {
            return { ok: false, error: rpcError(id, -32602, "Invalid params") };
        }
        const opts = req.params[1];
        if (opts !== undefined && (opts === null || typeof opts !== "object" || Array.isArray(opts))) {
            return { ok: false, error: rpcError(id, -32602, "Invalid params") };
        }
        const o = { ...((opts as Record<string, unknown> | undefined) ?? {}) };
        if (o.limit === undefined) o.limit = SIGNATURES_MAX_LIMIT;
        if (typeof o.limit !== "number" || !Number.isInteger(o.limit) || o.limit < 1 || o.limit > SIGNATURES_MAX_LIMIT) {
            return { ok: false, error: rpcError(id, -32602, `limit must be 1-${SIGNATURES_MAX_LIMIT}`) };
        }
        request.params = [req.params[0], o, ...req.params.slice(2)];
    }
    return { ok: true, request };
}

export interface RpcRouteOptions {
    /** Upstream JSON-RPC endpoint. Default: Helius with HELIUS_API_KEY, else SOLANA_RPC_URL. */
    upstreamUrl?: () => string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
}

function defaultUpstream(): string {
    return config.HELIUS_API_KEY
        ? `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(config.HELIUS_API_KEY)}`
        : config.SOLANA_RPC_URL;
}

export function createRpcRoutes(opts: RpcRouteOptions = {}): Hono {
    const upstreamUrl = opts.upstreamUrl ?? defaultUpstream;
    const fetchImpl = opts.fetchImpl ?? fetch;
    const rpc = new Hono();

    rpc.post(
        "/",
        rateLimit("rpc", { windowMs: 60_000, perIp: 300, total: 3000 }),
        bodyLimit({
            maxSize: RPC_MAX_BODY_BYTES,
            onError: (c) => c.json(rpcError(null, -32600, "Request too large"), 413),
        }),
        async (c) => {
            let body: unknown;
            try {
                body = await c.req.json();
            } catch {
                return c.json(rpcError(null, -32700, "Parse error"), 400);
            }

            const batch = Array.isArray(body);
            const items = batch ? (body as unknown[]) : [body];
            if (items.length === 0 || items.length > RPC_MAX_BATCH) {
                return c.json(rpcError(null, -32600, `Batch must hold 1-${RPC_MAX_BATCH} requests`), 400);
            }
            const forward: JsonRpcRequest[] = [];
            for (const item of items) {
                const checked = checkRpcRequest(item);
                if (!checked.ok) return c.json(batch ? [checked.error] : checked.error, 400);
                forward.push(checked.request);
            }

            const methods = forward.map((r) => r.method);
            let upstream: Response;
            try {
                upstream = await fetchImpl(upstreamUrl(), {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Accept: "application/json" },
                    body: JSON.stringify(batch ? forward : forward[0]),
                    signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
                });
            } catch (err) {
                // Never log the URL: it holds the API key.
                log.warn({ methods, err: err instanceof Error ? err.name : "error" }, "rpc upstream unreachable");
                return c.json(rpcError(null, -32603, "Upstream unavailable"), 502);
            }

            const text = await upstream.text();
            let json: unknown;
            try {
                json = JSON.parse(text);
            } catch {
                log.warn({ methods, status: upstream.status }, "rpc upstream returned non-JSON");
                return c.json(rpcError(null, -32603, "Upstream error"), 502);
            }
            if (!upstream.ok) log.warn({ methods, status: upstream.status }, "rpc upstream error status");
            return c.json(json as object, upstream.status as 200);
        }
    );

    return rpc;
}

export default createRpcRoutes();

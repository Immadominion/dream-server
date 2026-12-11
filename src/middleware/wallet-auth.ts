/**
 * Wallet auth middleware.
 *
 * Two message formats, both signed (Ed25519, base64) by the wallet:
 *
 *  legacy (the Dream worker scheme):
 *    `dream-ai:<walletAddress>:<timestampMs>`, timestamp within ±5 minutes.
 *    Proves who is calling, but one signature works for any route for ten
 *    minutes, so it never authorizes a money-moving request.
 *
 *  v1 (bound), signalled by `X-Wallet-Auth: v1`:
 *    `dream-server:v1:<walletAddress>:<timestampMs>:<METHOD>:<path>:<sha256hex(body)>`
 *    METHOD uppercase, path = URL pathname without the query
 *    (e.g. `/v1/copy/enable`), timestamp within [now − 120 s, now + 30 s].
 *    A signature for this exact method and path sets `authBound`.
 *
 * Headers:
 *   X-Wallet-Address
 *   X-Wallet-Signature  (base64 Ed25519)
 *   X-Timestamp         (ms)
 *   X-Wallet-Auth       (optional, "v1")
 *
 * Routes that move money, points or signer rights add `requireBoundAuth`.
 */

import { createHash } from "node:crypto";
import { createMiddleware } from "hono/factory";
import bs58 from "bs58";
import nacl from "tweetnacl";

export type WalletAuthEnv = {
    Variables: {
        walletAddress: string;
        /** True only when a v1 signature for this exact method and path verified. */
        authBound: boolean;
    };
};

const LEGACY_WINDOW_MS = 5 * 60 * 1000;
const V1_PAST_MS = 120 * 1000;
const V1_FUTURE_MS = 30 * 1000;

export function legacyAuthMessage(address: string, timestamp: string): string {
    return `dream-ai:${address}:${timestamp}`;
}

export function boundAuthMessage(address: string, timestamp: string, method: string, path: string, bodySha256Hex: string): string {
    return `dream-server:v1:${address}:${timestamp}:${method.toUpperCase()}:${path}:${bodySha256Hex}`;
}

/** SHA-256 of the exact request body bytes, lowercase hex (empty body included). */
export function bodyHash(body: Uint8Array | string): string {
    return createHash("sha256").update(body).digest("hex");
}

/** Verify the Dream wallet-signature headers and expose walletAddress / authBound. */
export const walletAuth = createMiddleware<WalletAuthEnv>(async (c, next) => {
    const address = c.req.header("X-Wallet-Address");
    const signature = c.req.header("X-Wallet-Signature");
    const timestamp = c.req.header("X-Timestamp");
    const scheme = c.req.header("X-Wallet-Auth");

    if (!address || !signature || !timestamp) {
        return c.json({ error: "Missing auth headers" }, 401);
    }
    if (scheme !== undefined && scheme !== "v1") {
        return c.json({ error: "Unsupported auth scheme" }, 401);
    }
    const bound = scheme === "v1";

    if (bound && !/^\d{1,16}$/.test(timestamp)) {
        return c.json({ error: "Timestamp expired or invalid" }, 401);
    }
    const ts = Number.parseInt(timestamp, 10);
    const now = Date.now();
    const fresh =
        Number.isFinite(ts) &&
        (bound ? ts >= now - V1_PAST_MS && ts <= now + V1_FUTURE_MS : Math.abs(now - ts) <= LEGACY_WINDOW_MS);
    if (!fresh) {
        return c.json({ error: "Timestamp expired or invalid" }, 401);
    }

    let pubkeyBytes: Uint8Array;
    let signatureBytes: Uint8Array;
    try {
        pubkeyBytes = bs58.decode(address);
        signatureBytes = Uint8Array.from(Buffer.from(signature, "base64"));
    } catch {
        return c.json({ error: "Invalid auth encoding" }, 401);
    }

    // v1 covers the body too, so a captured signature can't carry other settings.
    // Hono caches the body, so handlers can still read it.
    const text = bound
        ? boundAuthMessage(address, timestamp, c.req.method, new URL(c.req.url).pathname, bodyHash(new Uint8Array(await c.req.arrayBuffer())))
        : legacyAuthMessage(address, timestamp);
    const message = new TextEncoder().encode(text);
    let valid = false;
    try {
        valid =
            pubkeyBytes.length === 32 &&
            signatureBytes.length === 64 &&
            nacl.sign.detached.verify(message, signatureBytes, pubkeyBytes);
    } catch {
        valid = false;
    }
    if (!valid) {
        return c.json({ error: "Signature verification failed" }, 401);
    }
    // A bound signature authorises one request: a captured one can't be replayed.
    if (bound && !claimBoundSignature(signature, now)) {
        return c.json({ error: "fresh_signature_required", message: "Sign again to continue." }, 401);
    }

    c.set("walletAddress", address);
    c.set("authBound", bound);
    await next();
});

/** v1 signatures already used, until they could no longer pass the time check. */
const usedBound = new Map<string, number>();

function claimBoundSignature(signature: string, now: number): boolean {
    if (usedBound.size > 10_000) {
        for (const [sig, until] of usedBound) if (until <= now) usedBound.delete(sig);
    }
    const until = usedBound.get(signature);
    if (until !== undefined && until > now) return false;
    usedBound.set(signature, now + V1_PAST_MS + V1_FUTURE_MS);
    return true;
}

/** Refuse unless walletAuth verified a v1 signature for this exact method and path. */
export const requireBoundAuth = createMiddleware<WalletAuthEnv>(async (c, next) => {
    if (c.get("authBound") !== true) {
        return c.json({ error: "fresh_signature_required" }, 401);
    }
    await next();
});

/** requireBoundAuth for every method except GET/HEAD/OPTIONS. */
export const requireBoundAuthForWrites = createMiddleware<WalletAuthEnv>(async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && c.get("authBound") !== true) {
        return c.json({ error: "fresh_signature_required" }, 401);
    }
    await next();
});

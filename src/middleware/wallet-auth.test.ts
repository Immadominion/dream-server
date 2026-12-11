import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { testWallet } from "./__fixtures__/wallet.js";
import { requireBoundAuth, walletAuth, type WalletAuthEnv } from "./wallet-auth.js";

function app() {
    const a = new Hono<WalletAuthEnv>();
    a.use("*", walletAuth);
    a.get("/v1/copy/points", (c) => c.json({ wallet: c.get("walletAddress"), bound: c.get("authBound") }));
    a.post("/v1/copy/enable", requireBoundAuth, (c) => c.json({ ok: true, wallet: c.get("walletAddress") }));
    a.post("/v1/copy/disable", requireBoundAuth, (c) => c.json({ ok: true }));
    return a;
}

const post = (path: string, headers: Record<string, string>) => app().request(path, { method: "POST", headers, body: "" });

describe("walletAuth", () => {
    it("still accepts the legacy signature (±5 min), without binding", async () => {
        const w = testWallet();
        const res = await app().request("/v1/copy/points", { headers: w.legacy(Date.now() - 4 * 60_000) });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ wallet: w.address, bound: false });
        expect((await app().request("/v1/copy/points", { headers: w.legacy(Date.now() - 6 * 60_000) })).status).toBe(401);
    });

    it("refuses a legacy signature on a money route", async () => {
        const res = await post("/v1/copy/enable", testWallet().legacy());
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "fresh_signature_required" });
    });

    it("accepts a v1 signature for this exact method and path", async () => {
        const w = testWallet();
        const res = await post("/v1/copy/enable", w.bound("POST", "/v1/copy/enable"));
        expect(res.status).toBe(200);
        // The query string is not part of the signed path.
        expect((await post("/v1/copy/enable?x=1", w.bound("post", "/v1/copy/enable", Date.now() - 1_000))).status).toBe(200);
    });

    it("binds v1 to the body: the same signature with other settings is refused", async () => {
        const w = testWallet();
        const signed = JSON.stringify({ copyUSDC: 10 });
        const ok = await app().request("/v1/copy/enable", { method: "POST", headers: w.bound("POST", "/v1/copy/enable", Date.now() - 3_000, signed), body: signed });
        expect(ok.status).toBe(200);
        const tampered = await app().request("/v1/copy/enable", {
            method: "POST",
            headers: w.bound("POST", "/v1/copy/enable", Date.now() - 4_000, signed),
            body: JSON.stringify({ copyUSDC: 1000 }),
        });
        expect(tampered.status).toBe(401);
    });

    it("accepts each v1 signature once: a captured one can't be replayed", async () => {
        const w = testWallet();
        const headers = w.bound("POST", "/v1/copy/enable", Date.now() - 2_000);
        expect((await post("/v1/copy/enable", headers)).status).toBe(200);
        const again = await post("/v1/copy/enable", headers);
        expect(again.status).toBe(401);
        expect(await again.json()).toMatchObject({ error: "fresh_signature_required" });
    });

    it("refuses a v1 signature replayed on another path or method", async () => {
        const w = testWallet();
        expect((await post("/v1/copy/enable", w.bound("POST", "/v1/copy/disable"))).status).toBe(401);
        expect((await post("/v1/copy/enable", w.bound("GET", "/v1/copy/enable"))).status).toBe(401);
    });

    it("keeps v1 signatures fresh: at most 120 s old, 30 s ahead", async () => {
        const w = testWallet();
        const now = Date.now();
        expect((await post("/v1/copy/enable", w.bound("POST", "/v1/copy/enable", now - 110_000))).status).toBe(200);
        expect((await post("/v1/copy/enable", w.bound("POST", "/v1/copy/enable", now - 125_000))).status).toBe(401);
        expect((await post("/v1/copy/enable", w.bound("POST", "/v1/copy/enable", now + 20_000))).status).toBe(200);
        expect((await post("/v1/copy/enable", w.bound("POST", "/v1/copy/enable", now + 40_000))).status).toBe(401);
    });

    it("refuses a signature from another wallet and unknown schemes", async () => {
        const a = testWallet();
        const b = testWallet();
        expect((await post("/v1/copy/enable", { ...a.bound("POST", "/v1/copy/enable"), "X-Wallet-Address": b.address })).status).toBe(401);
        expect((await post("/v1/copy/enable", { ...a.bound("POST", "/v1/copy/enable"), "X-Wallet-Auth": "v2" })).status).toBe(401);
    });
});

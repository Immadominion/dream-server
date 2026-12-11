import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { testWallet } from "../middleware/__fixtures__/wallet.js";
import { checkWalletBinding } from "../privy/privy-signer.js";
import { codeSpanText, escapeMarkdown, formatAnalyticsEvent } from "./analytics.js";
import { broadcastersAuth } from "./broadcasters.js";

describe("broadcaster routes", () => {
    const app = new Hono().route("/v1/broadcasters", broadcastersAuth);

    it("no longer accepts client-reported attributions", async () => {
        const w = testWallet();
        const attribution = { broadcasterAddress: w.address, market: "SOL", side: "buy", notionalUsdc: 1e9 };
        const res = await app.request("/v1/broadcasters/attribution", {
            method: "POST",
            headers: w.bound("POST", "/v1/broadcasters/attribution", Date.now(), JSON.stringify(attribution)),
            body: JSON.stringify(attribution),
        });
        expect(res.status).toBe(404);
    });

    it("payout needs a signature bound to POST /v1/broadcasters/payout", async () => {
        const w = testWallet();
        const res = await app.request("/v1/broadcasters/payout", { method: "POST", headers: w.legacy(), body: "{}" });
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "fresh_signature_required" });
    });
});

describe("analytics Telegram formatting", () => {
    it("escapes Markdown in client strings", () => {
        expect(escapeMarkdown("a_b*c`d[e")).toBe("a\\_b\\*c\\`d\\[e");
        expect(codeSpanText("SOL`](http://evil)")).toBe("SOL](http://evil)");
    });

    it("keeps a hostile event inside its code spans and link", () => {
        const text = formatAnalyticsEvent({
            type: "order_opened",
            data: {
                wallet: "W`*bold*",
                symbol: "SOL` [click](http://evil.example)`",
                side: "buy",
                leverage: 5,
                txSignature: "abc)[x](http://evil.example",
            },
        } as Parameters<typeof formatAnalyticsEvent>[0]);
        expect(text).not.toBeNull();
        // Every backtick the formatter emits is its own: an even count, none from the client.
        expect((text!.match(/`/g) ?? []).length % 2).toBe(0);
        // The hostile symbol stays inert inside one code span.
        expect(text).toContain("`SOL [click](http://evil.example)`");
        // The signature can only be base58: it cannot close the link early.
        expect(text).toMatch(/\[View TX\]\(https:\/\/solscan\.io\/tx\/[1-9A-HJ-NP-Za-km-z]*\)$/);
    });
});

describe("checkWalletBinding", () => {
    const expected = { walletAddress: "W1", signerId: "S", policyId: "P" };
    const wallet = { address: "W1", chainType: "solana", additionalSigners: [{ signerId: "S", overridePolicyIds: ["P"] }] };

    it("accepts the caller's wallet with Dream's signer under exactly the Phoenix policy", () => {
        expect(checkWalletBinding(wallet, expected)).toEqual({ ok: true });
    });

    it.each([
        [{ ...wallet, address: "W2" }, "privy_wallet_address_mismatch"],
        [{ ...wallet, chainType: "ethereum" }, "privy_wallet_not_solana"],
        [{ ...wallet, additionalSigners: [] }, "server_signer_not_attached"],
        [{ ...wallet, additionalSigners: [{ signerId: "S" }] }, "server_signer_policy_mismatch"],
        [{ ...wallet, additionalSigners: [{ signerId: "S", overridePolicyIds: ["P", "Q"] }] }, "server_signer_policy_mismatch"],
    ])("refuses %j", (w, reason) => {
        expect(checkWalletBinding(w, expected)).toEqual({ ok: false, reason });
    });

    it("refuses when the server has no signer or policy configured", () => {
        expect(checkWalletBinding(wallet, { ...expected, policyId: "" })).toEqual({ ok: false, reason: "signer_not_configured" });
    });
});

import bs58 from "bs58";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import config from "../config.js";
import { testWallet } from "../middleware/__fixtures__/wallet.js";
import type { WalletBindingResult } from "../privy/privy-signer.js";
import { createCopyRoutes, FREE_POINTS_GRANT } from "./copy.js";

const LEADER = bs58.encode(new Uint8Array(32).fill(9));

function setup(binding: WalletBindingResult = { ok: true }) {
    const verified: Array<[string, string]> = [];
    const routes = createCopyRoutes({
        verifyWallet: async (id, address) => {
            verified.push([id, address]);
            return binding;
        },
        engine: { kick: () => {}, clearLeaderSnapshotIfUnused: async () => {}, releaseSubscription: async () => {} },
    });
    const app = new Hono().route("/v1/copy", routes);
    return { app, verified };
}

const saved = { signer: config.PRIVY_SIGNER_ID, policy: config.PRIVY_PHOENIX_POLICY_ID };
afterEach(() => {
    config.PRIVY_SIGNER_ID = saved.signer;
    config.PRIVY_PHOENIX_POLICY_ID = saved.policy;
});

const send = (app: Hono, path: string, headers: Record<string, string>, body: unknown) =>
    app.request(path, { method: "POST", headers, body: JSON.stringify(body) });

describe("copy routes: bound auth", () => {
    it("refuses every write signed with the legacy scheme", async () => {
        const { app } = setup();
        const w = testWallet();
        for (const path of ["/v1/copy/enable", "/v1/copy/disable", "/v1/copy/register-signer", "/v1/copy/points/credit"]) {
            const res = await send(app, path, w.legacy(), { leaderWallet: LEADER, privyWalletId: "p", txSignature: "s" });
            expect(res.status, path).toBe(401);
            expect(await res.json()).toEqual({ error: "fresh_signature_required" });
        }
    });
});

describe("POST /v1/copy/enable validation", () => {
    const enable = (body: unknown) => {
        const { app } = setup();
        const w = testWallet();
        return { w, res: send(app, "/v1/copy/enable", w.bound("POST", "/v1/copy/enable", Date.now(), JSON.stringify(body)), body) };
    };

    it.each([
        [{ copyUSDC: 1001 }],
        [{ copyUSDC: 0.5 }],
        [{ maxSlippage: 0.03 }],
        [{ stopLossRatio: 0.95 }],
        [{ stopLossRatio: 0.001 }],
    ])("rejects settings outside the caps: %j", async (settings) => {
        expect((await enable({ leaderWallet: LEADER, settings }).res).status).toBe(400);
    });

    it("rejects a leader that is not a Solana address", async () => {
        expect((await enable({ leaderWallet: "not-a-wallet" }).res).status).toBe(400);
        expect((await enable({ leaderWallet: bs58.encode(new Uint8Array(31).fill(1)) }).res).status).toBe(400);
    });

    it("rejects copying yourself", async () => {
        const { app } = setup();
        const w = testWallet();
        const res = await send(app, "/v1/copy/enable", w.bound("POST", "/v1/copy/enable", Date.now(), JSON.stringify({ leaderWallet: w.address })), { leaderWallet: w.address });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "cannot_copy_self" });
    });
});

describe("POST /v1/copy/register-signer", () => {
    it("refuses a Privy wallet that is not the caller's, before writing anything", async () => {
        const { app, verified } = setup({ ok: false, reason: "privy_wallet_address_mismatch" });
        const w = testWallet();
        const res = await send(app, "/v1/copy/register-signer", w.bound("POST", "/v1/copy/register-signer", Date.now(), JSON.stringify({ privyWalletId: "someone-else" })), { privyWalletId: "someone-else" });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "privy_wallet_address_mismatch" });
        expect(verified).toEqual([["someone-else", w.address]]);
    });

    it("grants 20 free points to a new wallet", () => {
        expect(FREE_POINTS_GRANT).toBe(20);
    });
});

describe("GET /v1/copy/signer-config", () => {
    it("never answers without a policy", async () => {
        const { app } = setup();
        const w = testWallet();
        config.PRIVY_SIGNER_ID = "signer-1";
        config.PRIVY_PHOENIX_POLICY_ID = "";
        const res = await app.request("/v1/copy/signer-config", { headers: w.legacy() });
        expect(res.status).toBe(503);
    });

    it("returns the signer with exactly the Phoenix policy", async () => {
        const { app } = setup();
        const w = testWallet();
        config.PRIVY_SIGNER_ID = "signer-1";
        config.PRIVY_PHOENIX_POLICY_ID = "policy-1";
        const res = await app.request("/v1/copy/signer-config", { headers: w.legacy() });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ signerId: "signer-1", policyIds: ["policy-1"] });
    });
});

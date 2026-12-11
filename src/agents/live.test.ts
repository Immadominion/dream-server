import { SignerBindingError } from "../privy/privy-signer.js";
import type { VersionedTransaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import type { RawTraderState } from "../intel/phoenix-api.js";
import { PhoenixLiveBroker, readAccount, type LiveBrokerDeps, type SignatureStatus } from "./live.js";

const amt = (ui: number) => ({ value: Math.round(ui * 1e6), decimals: 6, ui: ui.toFixed(6) });
const size = (ui: number) => ({ value: Math.round(ui * 100), decimals: 2, ui: ui.toFixed(2) });

const order = {
    owner: "Owner1111111111111111111111111111111111111",
    privyWalletId: "privy-1",
    symbol: "SOL",
    side: "long" as const,
    quantity: 1.5,
    collateralUsd: 20,
    stopPrice: 120.123456789,
    takeProfitPrice: null,
    clientId: "pos-1",
};

function broker(deps: Partial<LiveBrokerDeps>) {
    const calls = { sent: 0, sleeps: 0 };
    const b = new PhoenixLiveBroker({
        build: async () => ({ transaction: {} as VersionedTransaction }),
        guard: () => {},
        signAndSend: async () => {
            calls.sent += 1;
            return "sig-1";
        },
        sleep: async () => {
            calls.sleeps += 1;
        },
        confirmWaitMs: 10_000,
        ...deps,
    });
    return { b, calls };
}

describe("PhoenixLiveBroker", () => {
    it("knows when nothing was sent: a build failure is 'notSent', a signing failure is not", async () => {
        let built: unknown;
        const ok = broker({
            build: async (p) => {
                built = p;
                return { transaction: {} as VersionedTransaction };
            },
        });
        expect(await ok.b.open(order)).toEqual({ ok: true, txSignature: "sig-1" });
        expect(built).toMatchObject({ authority: order.owner, side: "buy", quantity: 1.5, transferAmountUsdc: 20_000_000, stopLossPrice: 120.123, takeProfitPrice: undefined });

        const noBuild = broker({ build: async () => Promise.reject(new Error("Phoenix order build failed (500)")) });
        expect(await noBuild.b.open(order)).toEqual({ ok: false, error: "Phoenix order build failed (500)", notSent: true });
        expect(noBuild.calls.sent).toBe(0);

        const lost = broker({ signAndSend: async () => Promise.reject(new Error("Privy request timed out")) });
        expect(await lost.b.open(order)).toEqual({ ok: false, error: "Privy request timed out" });
    });

    it("never signs a transaction the signing guard rejects", async () => {
        const unsafe = broker({
            guard: () => {
                throw new Error("instruction for a program outside Phoenix");
            },
        });
        expect(await unsafe.b.open(order)).toEqual({ ok: false, error: "instruction for a program outside Phoenix", notSent: true });
        expect(unsafe.calls.sent).toBe(0);
    });

    it("treats a signer-binding refusal as not sent", async () => {
        const refused = broker({ signAndSend: async () => Promise.reject(new SignerBindingError("server_signer_policy_mismatch")) });
        expect(await refused.b.open(order)).toMatchObject({ ok: false, notSent: true });
    });

    it("confirms a signature from its status: confirmed, failed, or unknown when it doesn't settle", async () => {
        const seq = (...s: Array<SignatureStatus | null | Error>) => {
            let i = 0;
            return async () => {
                const v = s[Math.min(i++, s.length - 1)]!;
                if (v instanceof Error) throw v;
                return v;
            };
        };
        const confirmed = broker({ signatureStatus: seq(null, { err: null, confirmationStatus: "processed" }, { err: null, confirmationStatus: "confirmed" }) });
        expect(await confirmed.b.confirm("s")).toBe("confirmed");
        expect(confirmed.calls.sleeps).toBe(2);
        expect(await broker({ signatureStatus: seq(new Error("429"), { err: { InstructionError: [0, "Custom"] } }) }).b.confirm("s")).toBe("failed");
        const never = broker({ signatureStatus: seq(null) });
        expect(await never.b.confirm("s")).toBe("unknown");
        expect(never.calls.sleeps).toBe(5); // 10 s of 2 s polls
        const once = broker({ signatureStatus: seq(null, { err: null, confirmationStatus: "finalized" }) });
        expect(await once.b.confirm("s", { waitMs: 0 })).toBe("unknown");
        expect(once.calls.sleeps).toBe(0);
    });

    it("reads each position with its account, and the collateral free for a new isolated position", async () => {
        const state: RawTraderState = {
            traders: [
                {
                    traderPdaIndex: 0,
                    traderSubaccountIndex: 0,
                    collateralBalance: amt(500),
                    portfolioValue: amt(520),
                    positions: [{ symbol: "BTC-PERP", positionSize: size(-0.5), entryPrice: amt(90_000), positionInitialMargin: amt(120) }],
                },
                { traderPdaIndex: 0, traderSubaccountIndex: 3, collateralBalance: amt(20), positions: [{ symbol: "SOL", positionSize: size(1.5), entryPrice: amt(130) }] },
                { traderPdaIndex: 0, traderSubaccountIndex: 4, collateralBalance: amt(7), positions: [{ symbol: "ETH", positionSize: size(0) }] },
            ],
        };
        expect(readAccount(state)).toEqual({
            exists: true,
            positions: [
                { symbol: "BTC", side: "short", size: 0.5, entryPrice: 90_000, account: "0:0" },
                { symbol: "SOL", side: "long", size: 1.5, entryPrice: 130, account: "0:3" },
            ],
            freeCollateralUsd: 400 + 7,
        });
        expect(readAccount(null)).toEqual({ exists: false, positions: [], freeCollateralUsd: 0 });

        expect(await broker({ traderState: async () => state }).b.account("o")).toMatchObject({ exists: true, freeCollateralUsd: 407 });
        expect(await broker({ traderState: async () => Promise.reject(new Error("timeout")) }).b.account("o")).toBeNull();
        expect(await broker({ walletUsdc: async () => Promise.reject(new Error("rpc")) }).b.walletUsdc("o")).toBeNull();
    });
});

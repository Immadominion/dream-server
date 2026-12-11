/**
 * The live broker: agent orders on Phoenix through the copy engine's path.
 *
 * Open = one isolated market order (`/v1/ix/place-isolated-market-order-
 * enhanced`) with transferAmount = the trade's collateral, an on-chain stop
 * and take profit (tpSl), and Dream's Flight builder authority; signed by the
 * user's Privy wallet through the server signer under the Phoenix-only
 * policy. The order is built and then signed as two steps (the same builder
 * and signer the order service uses), so a failure before signing is known to
 * have sent nothing. Close = the order service's reverse market order for the
 * position's on-chain size.
 *
 * The account is always read fresh from Phoenix (never the 60 s intel cache),
 * and signatures are checked on the Solana RPC.
 *
 * Only constructed when AGENT_LIVE_ENABLED is true (see runtime.ts).
 */

import { Connection, PublicKey, type VersionedTransaction } from "@solana/web3.js";
import config from "../config.js";
import { fetchJson, HttpError, sleep } from "../intel/http.js";
import type { RawTraderState } from "../intel/phoenix-api.js";
import { logger } from "../logger.js";
import { toNumber } from "../phoenix/amount.js";
import { phoenixLimiter } from "../phoenix/limiter.js";
import { buildMarketOrder } from "../phoenix/order-builder.js";
import { closePosition } from "../phoenix/order-service.js";
import { assertSafePhoenixTransaction } from "../phoenix/tx-guard.js";
import { privySigner, SignerBindingError, SignerNotConfiguredError } from "../privy/privy-signer.js";
import type { BrokerResult, ChainAccount, ChainPosition, LiveBroker, TxStatus } from "./engine.js";

const log = logger.child({ module: "agent-live" });

/** Six significant digits: enough precision, no float noise in the request. */
export const roundPrice = (p: number) => Number(p.toPrecision(6));

/** How long an order is waited on before it is left to the next tick. */
const CONFIRM_WAIT_MS = 30_000;
const CONFIRM_POLL_MS = 2_000;

export interface SignatureStatus {
    err: unknown;
    confirmationStatus?: string | null;
}

export interface LiveBrokerDeps {
    /** Phoenix trader state, uncached; null when the wallet has no trader account. Throws when unreadable. */
    traderState: (owner: string) => Promise<RawTraderState | null>;
    /** Build the order transaction. Throws before anything is signed. */
    build: typeof buildMarketOrder;
    /** The signing guard; throws when the transaction is not a plain Phoenix order for the owner. */
    guard: (tx: VersionedTransaction, owner: string) => void;
    /** Sign with the owner's Privy wallet and broadcast; the signature. */
    signAndSend: (privyWalletId: string, tx: VersionedTransaction) => Promise<string>;
    close: typeof closePosition;
    /** One signature's status, searching history; null when the cluster has no record of it. */
    signatureStatus: (signature: string) => Promise<SignatureStatus | null>;
    /** USDC in the wallet (all its USDC token accounts). */
    walletUsdc: (owner: string) => Promise<number>;
    sleep: (ms: number) => Promise<void>;
    confirmWaitMs: number;
}

let rpc: Connection | null = null;
const connection = () => (rpc ??= new Connection(config.SOLANA_RPC_URL, "confirmed"));

const defaultDeps = (): LiveBrokerDeps => ({
    traderState: async (owner) => {
        try {
            // Through the shared Phoenix limiter, so indexer traffic can't starve it.
            const state = await phoenixLimiter.run("position", () =>
                fetchJson<RawTraderState>(`${config.PHOENIX_API_URL}/trader/${owner}/state`, { timeoutMs: 15_000, retries: 2, onRateLimited: (ms) => phoenixLimiter.coolDown(ms) })
            );
            return state?.traders && state.traders.length > 0 ? state : null;
        } catch (err) {
            if (err instanceof HttpError && err.status === 404) return null;
            throw err;
        }
    },
    build: buildMarketOrder,
    guard: (tx, owner) => assertSafePhoenixTransaction(tx, owner),
    signAndSend: (privyWalletId, tx) => privySigner.signAndSendTransaction(privyWalletId, tx),
    close: closePosition,
    signatureStatus: async (signature) => {
        const res = await connection().getSignatureStatuses([signature], { searchTransactionHistory: true });
        return res.value[0] ?? null;
    },
    walletUsdc: async (owner) => {
        const res = await connection().getParsedTokenAccountsByOwner(new PublicKey(owner), { mint: new PublicKey(config.USDC_MINT) });
        return res.value.reduce((s, a) => s + (Number(a.account.data.parsed?.info?.tokenAmount?.uiAmount) || 0), 0);
    },
    sleep: (ms) => sleep(ms).then(() => undefined),
    confirmWaitMs: CONFIRM_WAIT_MS,
});

/** "pdaIndex:subaccountIndex": the trader account a position sits in. */
const accountKey = (t: { traderPdaIndex?: number; traderSubaccountIndex?: number }) => `${t.traderPdaIndex ?? 0}:${t.traderSubaccountIndex ?? 0}`;

/**
 * Positions per trader account, and the collateral free for a new isolated
 * position: the cross account's equity above the initial margin its own
 * positions use, plus collateral idle in isolated accounts with no position.
 */
export function readAccount(state: RawTraderState | null): ChainAccount {
    if (!state) return { exists: false, positions: [], freeCollateralUsd: 0 };
    const positions: ChainPosition[] = [];
    let free = 0;
    for (const trader of state.traders ?? []) {
        const account = accountKey(trader);
        let held = 0;
        let margin = 0;
        for (const raw of trader.positions ?? []) {
            const signed = toNumber(raw.positionSize);
            if (signed === 0) continue;
            held += 1;
            margin += toNumber(raw.positionInitialMargin ?? raw.initialMargin);
            positions.push({
                symbol: (raw.symbol ?? "").replace(/-PERP$/i, ""),
                side: signed > 0 ? "long" : "short",
                size: Math.abs(signed),
                entryPrice: toNumber(raw.entryPrice),
                account,
            });
        }
        if ((trader.traderSubaccountIndex ?? 0) === 0) {
            free += Math.max(0, toNumber(trader.portfolioValue ?? trader.collateralBalance) - margin);
        } else if (held === 0) {
            free += Math.max(0, toNumber(trader.collateralBalance));
        }
    }
    return { exists: true, positions, freeCollateralUsd: free };
}

export class PhoenixLiveBroker implements LiveBroker {
    private readonly deps: LiveBrokerDeps;

    constructor(deps: Partial<LiveBrokerDeps> = {}) {
        this.deps = { ...defaultDeps(), ...deps };
    }

    async open(p: {
        owner: string;
        privyWalletId: string;
        symbol: string;
        side: "long" | "short";
        quantity: number;
        collateralUsd: number;
        stopPrice: number;
        takeProfitPrice: number | null;
        clientId: string;
    }): Promise<BrokerResult> {
        let tx: VersionedTransaction;
        try {
            ({ transaction: tx } = await this.deps.build({
                authority: p.owner,
                symbol: p.symbol,
                side: p.side === "long" ? "buy" : "sell",
                quantity: p.quantity,
                transferAmountUsdc: Math.round(p.collateralUsd * 1e6),
                stopLossPrice: roundPrice(p.stopPrice),
                // Rider sets no target: stop only.
                takeProfitPrice: p.takeProfitPrice === null ? undefined : roundPrice(p.takeProfitPrice),
            }));
            // Same signing guard as the order service: only Phoenix, Flight and
            // ComputeBudget, the owner as sole signer and fee payer.
            this.deps.guard(tx, p.owner);
        } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            log.warn({ clientId: p.clientId, symbol: p.symbol, error }, "agent order build failed; nothing sent");
            return { ok: false, error, notSent: true };
        }
        try {
            const txSignature = await this.deps.signAndSend(p.privyWalletId, tx);
            log.info({ clientId: p.clientId, symbol: p.symbol, txSignature }, "agent order sent");
            return { ok: true, txSignature };
        } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            log.error({ clientId: p.clientId, symbol: p.symbol, error }, "agent order sign/send failed");
            // Refused before signing: nothing left the server.
            if (err instanceof SignerNotConfiguredError || err instanceof SignerBindingError) return { ok: false, error, notSent: true };
            // Otherwise Privy may or may not have broadcast it: the caller settles it from the chain.
            return { ok: false, error };
        }
    }

    async close(p: { owner: string; privyWalletId: string; symbol: string; side: "long" | "short"; quantity: number; clientId: string }): Promise<BrokerResult> {
        const res = await this.deps.close({
            privyWalletId: p.privyWalletId,
            authority: p.owner,
            symbol: p.symbol,
            positionSide: p.side,
            sizeBase: p.quantity,
        });
        log.info({ clientId: p.clientId, symbol: p.symbol, ok: res.success, txSignature: res.txSignature, error: res.error }, "agent close sent");
        return { ok: res.success, txSignature: res.txSignature, error: res.error };
    }

    /** The owner's Phoenix account, read fresh; null when it can't be read. */
    async account(owner: string): Promise<ChainAccount | null> {
        try {
            return readAccount(await this.deps.traderState(owner));
        } catch (err) {
            log.warn({ err: String(err) }, "trader state unreadable");
            return null;
        }
    }

    async walletUsdc(owner: string): Promise<number | null> {
        try {
            return await this.deps.walletUsdc(owner);
        } catch {
            return null;
        }
    }

    /**
     * Poll the signature until it is confirmed or failed, for up to `waitMs`
     * (0: look once). "unknown" when it hasn't settled or the RPC can't say.
     */
    async confirm(signature: string, opts: { waitMs?: number } = {}): Promise<TxStatus> {
        const looks = 1 + Math.floor((opts.waitMs ?? this.deps.confirmWaitMs) / CONFIRM_POLL_MS);
        for (let i = 0; i < looks; i += 1) {
            if (i > 0) await this.deps.sleep(CONFIRM_POLL_MS);
            try {
                const s = await this.deps.signatureStatus(signature);
                if (s?.err) return "failed";
                if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return "confirmed";
            } catch (err) {
                log.warn({ txSignature: signature, err: String(err) }, "signature status unreadable");
            }
        }
        return "unknown";
    }
}

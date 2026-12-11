/**
 * Helius client for the trader indexer.
 *
 * Uses `getTransactionsForAddress` (Helius-only RPC) to read a Phoenix market
 * account's transactions, newest first, 100 full transactions per call. The
 * key returned 429 at 8 concurrent requests, so calls go through a gate of 2
 * with exponential backoff.
 */

import config from "../config.js";
import { logger } from "../logger.js";
import type { RawChainTx } from "./chain-scan.js";
import { fetchJson, Gate } from "./http.js";

const log = logger.child({ module: "helius" });

interface GtfaResult {
    data: RawChainTx[];
    paginationToken?: string | null;
}

/** Token-2022 reads used by the Seeker Genesis Token check. */
export interface TokenRpc {
    readonly configured: boolean;
    /** Parsed Token-2022 token accounts owned by `owner` (all pages). */
    token2022Accounts(owner: string, opts?: { background?: boolean }): Promise<ParsedTokenAccount[]>;
    /** Parsed accounts in input order (null where missing), batched by 100. */
    parsedAccounts(addresses: string[], opts?: { background?: boolean }): Promise<Array<ParsedAccount | null>>;
}

export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export interface ParsedAccount {
    owner: string;
    data: { program?: string; parsed?: { type?: string; info?: Record<string, unknown> } } | unknown;
}

export interface ParsedTokenAccount {
    pubkey: string;
    account: ParsedAccount;
}

export interface ChainSource {
    readonly configured: boolean;
    /** Successful transactions on `address` newer than `afterSlot`, newest first. */
    recentTransactions(address: string, afterSlot: number, maxPages: number): Promise<RawChainTx[]>;
}

export class HeliusClient implements ChainSource, TokenRpc {
    private readonly gate = new Gate(2);
    calls = 0;

    constructor(private readonly apiKey = config.HELIUS_API_KEY) {}

    get configured(): boolean {
        return this.apiKey.length > 0;
    }

    private async page(address: string, token: string | null): Promise<GtfaResult> {
        const options: Record<string, unknown> = {
            transactionDetails: "full",
            encoding: "json",
            // Version 1 transactions appear on Phoenix markets (same header and
            // accountKeys layout as v0); asking for 0 fails the whole page.
            maxSupportedTransactionVersion: 1,
            sortOrder: "desc",
            limit: 100,
            filters: { status: "succeeded" },
        };
        if (token) options.paginationToken = token;
        const res = await this.gate.run(() =>
            fetchJson<{ result?: GtfaResult; error?: { message?: string } }>(
                `https://mainnet.helius-rpc.com/?api-key=${this.apiKey}`,
                {
                    method: "POST",
                    body: {
                        jsonrpc: "2.0",
                        id: 1,
                        method: "getTransactionsForAddress",
                        params: [address, options],
                    },
                    timeoutMs: 60_000,
                    retries: 4,
                    onAttempt: () => {
                        this.calls += 1;
                    },
                }
            ),
            // Only the indexer reads market history: user lookups go first.
            { background: true }
        );
        if (res.error || !res.result) {
            throw new Error(`getTransactionsForAddress failed: ${res.error?.message ?? "no result"}`);
        }
        return res.result;
    }

    private async call<T>(method: string, params: unknown[], opts: { background?: boolean } = {}): Promise<T> {
        const res = await this.gate.run(
            () =>
                fetchJson<{ result?: T; error?: { message?: string } }>(
                    `https://mainnet.helius-rpc.com/?api-key=${this.apiKey}`,
                    {
                        method: "POST",
                        body: { jsonrpc: "2.0", id: 1, method, params },
                        timeoutMs: 30_000,
                        retries: 3,
                        onAttempt: () => {
                            this.calls += 1;
                        },
                    }
                ),
            opts
        );
        if (res.error || res.result === undefined) {
            throw new Error(`${method} failed: ${res.error?.message ?? "no result"}`);
        }
        return res.result;
    }

    async token2022Accounts(owner: string, opts: { background?: boolean } = {}): Promise<ParsedTokenAccount[]> {
        if (!this.configured) throw new Error("HELIUS_API_KEY is not set");
        const out: ParsedTokenAccount[] = [];
        let paginationKey: string | null = null;
        // Capped so an endpoint that repeats a key cannot loop forever.
        for (let page = 0; page < 10; page += 1) {
            const config: Record<string, unknown> = { encoding: "jsonParsed", limit: 1000 };
            if (paginationKey) config.paginationKey = paginationKey;
            const res: { value?: { accounts?: ParsedTokenAccount[]; paginationKey?: string | null } } = await this.call(
                "getTokenAccountsByOwnerV2",
                [owner, { programId: TOKEN_2022_PROGRAM_ID }, config],
                opts
            );
            out.push(...(res.value?.accounts ?? []));
            const next = res.value?.paginationKey ?? null;
            if (!next || next === paginationKey) break;
            paginationKey = next;
        }
        return out;
    }

    async parsedAccounts(addresses: string[], opts: { background?: boolean } = {}): Promise<Array<ParsedAccount | null>> {
        if (!this.configured) throw new Error("HELIUS_API_KEY is not set");
        const out: Array<ParsedAccount | null> = [];
        for (let i = 0; i < addresses.length; i += 100) {
            const res = await this.call<{ value?: Array<ParsedAccount | null> }>(
                "getMultipleAccounts",
                [addresses.slice(i, i + 100), { encoding: "jsonParsed" }],
                opts
            );
            out.push(...(res.value ?? []));
        }
        return out;
    }

    async recentTransactions(address: string, afterSlot: number, maxPages: number): Promise<RawChainTx[]> {
        if (!this.configured) return [];
        const out: RawChainTx[] = [];
        let token: string | null = null;
        for (let i = 0; i < maxPages; i += 1) {
            const { data, paginationToken } = await this.page(address, token);
            let reachedCursor = false;
            for (const tx of data) {
                if (tx.slot <= afterSlot) {
                    reachedCursor = true;
                    break;
                }
                out.push(tx);
            }
            token = paginationToken ?? null;
            if (reachedCursor || !token || data.length === 0) break;
        }
        log.debug({ address, txs: out.length, afterSlot }, "market transactions read");
        return out;
    }
}

export const helius = new HeliusClient();

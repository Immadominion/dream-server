/**
 * Seeker Genesis Token (SGT) check.
 *
 * An SGT is a Token-2022 mint, one per Seeker device. A wallet "is a Seeker"
 * when it holds a non-zero balance of a mint that passes all four checks from
 * Solana Mobile's verification reference (solana-mobile-dev-skill,
 * skills/seeker-genesis-token/references/sgt-verification.md):
 *   1. mint authority            = GT2zu…p3A4
 *   2. metadata pointer authority = GT2zu…p3A4
 *   3. metadata pointer address   = GT22s…99Te
 *   4. token group member group   = GT22s…99Te
 * Fewer checks is a bypass: anyone can mint a Token-2022 token that points at
 * the SGT metadata. The mint must also be owned by the Token-2022 program and
 * the group member record must name the mint itself.
 *
 * Results are cached per wallet for a day (an SGT only moves when its owner
 * changes their primary Seed Vault account). RPC failures are not cached and
 * never read as "not a Seeker".
 */

import { logger } from "../logger.js";
import { helius, TOKEN_2022_PROGRAM_ID, type ParsedAccount, type TokenRpc } from "./helius.js";
import { TtlCache } from "./http.js";

const log = logger.child({ module: "seeker" });

export const SGT_MINT_AUTHORITY = "GT2zuHVaZQYZSyQMgJPLzvkmyztfyXg2NJunqFp4p3A4";
export const SGT_METADATA_ADDRESS = "GT22s89nU4iWFkNXj1Bw6uYhJJWDRPpShHt4Bk8f99Te";
export const SGT_GROUP_ADDRESS = "GT22s89nU4iWFkNXj1Bw6uYhJJWDRPpShHt4Bk8f99Te";

export const SEEKER_TTL_MS = 24 * 3_600_000;

interface Extension {
    extension?: string;
    state?: Record<string, unknown>;
}

function parsedInfo(account: ParsedAccount | null | undefined): Record<string, unknown> | null {
    const data = account?.data as { program?: string; parsed?: { type?: string; info?: Record<string, unknown> } } | undefined;
    if (!data || typeof data !== "object" || !data.parsed?.info) return null;
    return { ...data.parsed.info, __program: data.program, __type: data.parsed.type };
}

/** True only if `account` is the Token-2022 mint `mint` and passes all four SGT checks. */
export function isSeekerGenesisMint(mint: string, account: ParsedAccount | null | undefined): boolean {
    if (!account || account.owner !== TOKEN_2022_PROGRAM_ID) return false;
    const info = parsedInfo(account);
    if (!info || info.__program !== "spl-token-2022" || info.__type !== "mint") return false;
    if (info.mintAuthority !== SGT_MINT_AUTHORITY) return false;
    const extensions = Array.isArray(info.extensions) ? (info.extensions as Extension[]) : [];
    const ext = (name: string) => extensions.find((e) => e.extension === name)?.state;
    const pointer = ext("metadataPointer");
    if (pointer?.authority !== SGT_MINT_AUTHORITY || pointer?.metadataAddress !== SGT_METADATA_ADDRESS) return false;
    const member = ext("tokenGroupMember");
    if (member?.group !== SGT_GROUP_ADDRESS || member?.mint !== mint) return false;
    return true;
}

export interface SeekerResult {
    seeker: boolean;
    /** The SGT mints held (a device identity; one wallet can hold several). */
    mints: string[];
}

export interface SeekerApi {
    readonly configured: boolean;
    check(wallet: string, opts?: { background?: boolean }): Promise<SeekerResult>;
}

export class SeekerChecker implements SeekerApi {
    private readonly cache = new TtlCache(20_000);

    constructor(
        private readonly rpc: TokenRpc,
        private readonly ttlMs = SEEKER_TTL_MS
    ) {}

    get configured(): boolean {
        return this.rpc.configured;
    }

    check(wallet: string, opts: { background?: boolean } = {}): Promise<SeekerResult> {
        return this.cache.get(`sgt:${wallet}`, this.ttlMs, async () => {
            const accounts = await this.rpc.token2022Accounts(wallet, opts);
            // An SGT is a 0-decimal token with balance 1. Zero balances stay
            // behind after an SGT moves to another account of the same user.
            const candidates = new Set<string>();
            for (const a of accounts) {
                const info = parsedInfo(a.account);
                const amount = (info?.tokenAmount as { amount?: string; decimals?: number } | undefined) ?? {};
                if (info?.owner !== wallet || typeof info?.mint !== "string") continue;
                if (amount.decimals !== 0 || !(Number(amount.amount) > 0)) continue;
                candidates.add(info.mint);
            }
            if (candidates.size === 0) return { seeker: false, mints: [] };
            const mints = [...candidates];
            const mintAccounts = await this.rpc.parsedAccounts(mints, opts);
            const held = mints.filter((m, i) => isSeekerGenesisMint(m, mintAccounts[i]));
            log.debug({ wallet, candidates: mints.length, sgt: held.length }, "seeker check");
            return { seeker: held.length > 0, mints: held };
        });
    }
}

export const seekerChecker = new SeekerChecker(helius);

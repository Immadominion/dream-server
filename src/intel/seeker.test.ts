import { describe, expect, it } from "vitest";
import type { ParsedAccount } from "./helius.js";
import { isSeekerGenesisMint, SeekerChecker, SGT_GROUP_ADDRESS, SGT_MINT_AUTHORITY } from "./seeker.js";
import { FakeTokenRpc, SEEKER } from "./__fixtures__/load.js";

const SGT_MINT = Object.keys(SEEKER.mints)[0]!;
const OTHER = "11111111111111111111111111111111";

/** The recorded SGT mint with one field changed. */
function tampered(edit: (info: Record<string, any>) => void, owner?: string): ParsedAccount {
    const copy = structuredClone(SEEKER.mints[SGT_MINT]!) as ParsedAccount & { data: { parsed: { info: Record<string, any> } } };
    edit(copy.data.parsed.info);
    if (owner) copy.owner = owner;
    return copy;
}
const ext = (info: Record<string, any>, name: string) => info.extensions.find((e: any) => e.extension === name).state;

describe("isSeekerGenesisMint", () => {
    it("accepts the recorded Seeker Genesis Token mint", () => {
        expect(isSeekerGenesisMint(SGT_MINT, SEEKER.mints[SGT_MINT])).toBe(true);
    });

    it("rejects a mint that fails any one of the four checks", () => {
        expect(isSeekerGenesisMint(SGT_MINT, tampered((i) => (i.mintAuthority = OTHER)))).toBe(false);
        expect(isSeekerGenesisMint(SGT_MINT, tampered((i) => (ext(i, "metadataPointer").authority = OTHER)))).toBe(false);
        expect(isSeekerGenesisMint(SGT_MINT, tampered((i) => (ext(i, "metadataPointer").metadataAddress = OTHER)))).toBe(false);
        expect(isSeekerGenesisMint(SGT_MINT, tampered((i) => (ext(i, "tokenGroupMember").group = OTHER)))).toBe(false);
    });

    it("rejects a lookalike: wrong program, missing extensions, or a member record for another mint", () => {
        expect(isSeekerGenesisMint(SGT_MINT, tampered(() => undefined, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"))).toBe(false);
        expect(isSeekerGenesisMint(SGT_MINT, tampered((i) => (i.extensions = [])))).toBe(false);
        expect(isSeekerGenesisMint(OTHER, SEEKER.mints[SGT_MINT])).toBe(false);
        expect(isSeekerGenesisMint(SGT_MINT, null)).toBe(false);
    });

    it("uses the published addresses", () => {
        expect(SGT_MINT_AUTHORITY).toBe("GT2zuHVaZQYZSyQMgJPLzvkmyztfyXg2NJunqFp4p3A4");
        expect(SGT_GROUP_ADDRESS).toBe("GT22s89nU4iWFkNXj1Bw6uYhJJWDRPpShHt4Bk8f99Te");
    });
});

describe("SeekerChecker on recorded wallets", () => {
    it("finds the SGT a holder owns", async () => {
        const rpc = new FakeTokenRpc();
        expect(await new SeekerChecker(rpc).check(SEEKER.holder)).toEqual({ seeker: true, mints: [SGT_MINT] });
    });

    it("ignores the zero-balance account left after an SGT moved out", async () => {
        const rpc = new FakeTokenRpc();
        expect(await new SeekerChecker(rpc).check(SEEKER.formerHolder)).toEqual({ seeker: false, mints: [] });
        // No candidate mints, so no second RPC call.
        expect(rpc.calls).toEqual([`accounts:${SEEKER.formerHolder}`]);
    });

    it("is false for a wallet with no Token-2022 accounts", async () => {
        expect((await new SeekerChecker(new FakeTokenRpc()).check(SEEKER.noToken2022)).seeker).toBe(false);
    });

    it("caches answers but not failures", async () => {
        const rpc = new FakeTokenRpc();
        const checker = new SeekerChecker(rpc);
        await checker.check(SEEKER.holder);
        await checker.check(SEEKER.holder);
        expect(rpc.calls.filter((c) => c.startsWith("accounts:"))).toHaveLength(1);

        rpc.failFor.add(SEEKER.noToken2022);
        await expect(checker.check(SEEKER.noToken2022)).rejects.toThrow("rpc down");
        rpc.failFor.clear();
        expect((await checker.check(SEEKER.noToken2022)).seeker).toBe(false);
    });
});

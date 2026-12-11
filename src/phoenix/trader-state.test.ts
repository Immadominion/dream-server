import { describe, expect, it } from "vitest";
import { fetchTraderPositions, parseTraderPositions, type FetchLike } from "./trader-state.js";

const AUTH = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";

const state = {
    traders: [
        {
            traderPdaIndex: 0,
            traderSubaccountIndex: 0,
            portfolioValue: "1000",
            positions: [],
        },
        {
            traderPdaIndex: 0,
            traderSubaccountIndex: 2,
            portfolioValue: { ui: "100" },
            positions: [
                { symbol: "SOL", positionSize: { ui: "-1.5" }, positionValue: "300", entryPrice: "200" },
                { symbol: "ETH", positionSize: "0", positionValue: "0", entryPrice: "0" },
            ],
        },
    ],
};

const respond = (body: unknown, status = 200): FetchLike => async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

describe("parseTraderPositions", () => {
    it("reads open positions with the account that holds them", () => {
        expect(parseTraderPositions(state)).toEqual([
            { market: "SOL", side: "short", size: 1.5, entryPrice: 200, leverage: 3, pdaIndex: 0, subaccountIndex: 2 },
        ]);
    });

    it("treats a state with no traders as unreadable, not as 'no positions'", () => {
        expect(parseTraderPositions({ traders: [] })).toBeNull();
        expect(parseTraderPositions({})).toBeNull();
        expect(parseTraderPositions(null)).toBeNull();
    });

    it("treats a malformed position as unreadable", () => {
        const bad = structuredClone(state);
        (bad.traders[1]!.positions[0] as Record<string, unknown>).symbol = undefined;
        expect(parseTraderPositions(bad)).toBeNull();
        const badIndex = structuredClone(state);
        (badIndex.traders[1] as Record<string, unknown>).traderSubaccountIndex = -1;
        expect(parseTraderPositions(badIndex)).toBeNull();
    });
});

describe("fetchTraderPositions fails closed", () => {
    it("returns positions on a good read", async () => {
        const got = await fetchTraderPositions(AUTH, { fetchImpl: respond(state), baseUrl: "http://phoenix.test" });
        expect(got).toHaveLength(1);
    });

    it("returns null — never [] — on an error status, a bad body or a network error", async () => {
        const opts = { baseUrl: "http://phoenix.test" };
        expect(await fetchTraderPositions(AUTH, { ...opts, fetchImpl: respond({ error: "rate limited" }, 429) })).toBeNull();
        expect(await fetchTraderPositions(AUTH, { ...opts, fetchImpl: respond({ error: "x" }, 500) })).toBeNull();
        expect(await fetchTraderPositions(AUTH, { ...opts, fetchImpl: respond("<html>") })).toBeNull();
        expect(
            await fetchTraderPositions(AUTH, {
                ...opts,
                fetchImpl: async () => {
                    throw new Error("ECONNRESET");
                },
            })
        ).toBeNull();
    });

    it("asks for an uncached read", async () => {
        let headers: HeadersInit | undefined;
        await fetchTraderPositions(AUTH, {
            baseUrl: "http://phoenix.test",
            fetchImpl: async (_url, init) => {
                headers = init?.headers;
                return new Response(JSON.stringify(state));
            },
        });
        expect(headers).toMatchObject({ "Cache-Control": "no-cache" });
    });
});

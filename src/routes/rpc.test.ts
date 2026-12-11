import { beforeEach, describe, expect, it } from "vitest";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { checkRpcRequest, createRpcRoutes, RPC_MAX_BODY_BYTES } from "./rpc.js";

const UPSTREAM = "https://rpc.test/?api-key=SECRET";

function setup(reply: (body: unknown) => Response = (b) => new Response(JSON.stringify(Array.isArray(b) ? b.map(() => ({ jsonrpc: "2.0", id: 1, result: 1 })) : { jsonrpc: "2.0", id: 1, result: 1 }))) {
    const sent: unknown[] = [];
    const urls: string[] = [];
    const app = createRpcRoutes({
        upstreamUrl: () => UPSTREAM,
        fetchImpl: (async (url: string, init?: RequestInit) => {
            urls.push(url);
            const body = JSON.parse(String(init?.body));
            sent.push(body);
            return reply(body);
        }) as typeof fetch,
    });
    const call = (body: unknown, ip = "1.1.1.1") =>
        app.request("/", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Forwarded-For": `${ip}, 10.0.0.1` },
            body: typeof body === "string" ? body : JSON.stringify(body),
        });
    return { call, sent, urls };
}

const req = (method: string, params?: unknown, id: number | string = 1) => ({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });

beforeEach(() => resetRateLimits());

describe("POST /v1/rpc", () => {
    it("forwards an allowlisted call and returns the upstream body and status", async () => {
        const { call, sent, urls } = setup();
        const res = await call(req("getLatestBlockhash", [{ commitment: "confirmed" }]));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: 1 });
        expect(sent).toEqual([req("getLatestBlockhash", [{ commitment: "confirmed" }])]);
        expect(urls).toEqual([UPSTREAM]);
    });

    it("passes upstream errors through with their status", async () => {
        const { call } = setup(() => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 429, message: "rate" } }), { status: 429 }));
        const res = await call(req("getBalance", ["x"]));
        expect(res.status).toBe(429);
        expect(await res.json()).toMatchObject({ error: { code: 429 } });
    });

    it("refuses methods outside the allowlist, alone or inside a batch", async () => {
        const { call, sent } = setup();
        for (const m of ["requestAirdrop", "getProgramAccounts", "getLargestAccounts", "minimumLedgerSlot"]) {
            const res = await call(req(m, []));
            expect(res.status, m).toBe(400);
            expect(await res.json()).toMatchObject({ error: { code: -32601 } });
        }
        expect((await call([req("getSlot"), req("getProgramAccounts", ["x"])])).status).toBe(400);
        expect(sent).toEqual([]);
    });

    it("forwards batches of up to 10, refuses 11 and empty", async () => {
        const { call, sent } = setup();
        const ten = Array.from({ length: 10 }, (_, i) => req("getSlot", undefined, i));
        expect((await call(ten)).status).toBe(200);
        expect((await call([...ten, req("getSlot")])).status).toBe(400);
        expect((await call([])).status).toBe(400);
        expect(sent).toHaveLength(1);
    });

    it("caps getSignaturesForAddress at 100", async () => {
        const { call, sent } = setup();
        expect((await call(req("getSignaturesForAddress", ["addr", { limit: 1000 }]))).status).toBe(400);
        expect((await call(req("getSignaturesForAddress", ["addr", { limit: 50 }]))).status).toBe(200);
        expect((await call(req("getSignaturesForAddress", ["addr"]))).status).toBe(200);
        expect(sent).toEqual([
            req("getSignaturesForAddress", ["addr", { limit: 50 }]),
            req("getSignaturesForAddress", ["addr", { limit: 100 }]),
        ]);
    });

    it("refuses bodies over 256 KB and malformed JSON", async () => {
        const { call } = setup();
        const big = JSON.stringify(req("sendTransaction", ["A".repeat(RPC_MAX_BODY_BYTES)]));
        expect((await call(big)).status).toBe(413);
        expect((await call("{nope")).status).toBe(400);
    });

    it("rate limits 300/min per IP", async () => {
        const { call } = setup();
        for (let i = 0; i < 300; i++) expect((await call(req("getSlot"), "2.2.2.2")).status).toBe(200);
        expect((await call(req("getSlot"), "2.2.2.2")).status).toBe(429);
        expect((await call(req("getSlot"), "3.3.3.3")).status).toBe(200);
    });

    it("answers 502 without the upstream URL when the upstream is down", async () => {
        const { call } = setup(() => {
            throw new Error(`connect ECONNREFUSED ${UPSTREAM}`);
        });
        const res = await call(req("getSlot"));
        expect(res.status).toBe(502);
        expect(await res.text()).not.toContain("SECRET");
    });
});

describe("checkRpcRequest", () => {
    it("rejects non-2.0 and non-object requests", () => {
        expect(checkRpcRequest({ id: 1, method: "getSlot" }).ok).toBe(false);
        expect(checkRpcRequest("getSlot").ok).toBe(false);
        expect(checkRpcRequest(req("getSlot")).ok).toBe(true);
    });
});

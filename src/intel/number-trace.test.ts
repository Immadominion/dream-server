import { describe, expect, it } from "vitest";
import { checkLine, extractNumbers, numbersIn, traceNumbers } from "./number-trace.js";
import { ReadLineService, validateLines, type LineWriter } from "./read-lines.js";

describe("extractNumbers", () => {
    it("reads currency, percent, separators, suffixes and decimals", () => {
        const got = extractNumbers("Up $1,234.56 (2.5%) on 12k volume, -3 trades, $1.2M OI").map((n) => [n.mantissa, n.decimals, n.multiplier]);
        expect(got).toEqual([
            [1234.56, 2, 1],
            [2.5, 1, 1],
            [12, 0, 1000],
            [3, 0, 1],
            [1.2, 1, 1e6],
        ]);
    });

    it("treats symbols with digits as names when told to", () => {
        expect(extractNumbers("1INCH and 2Z moved", ["1INCH", "2Z"])).toEqual([]);
        expect(extractNumbers("1INCH moved").map((n) => n.mantissa)).toEqual([1]);
    });

    it("does not read the x in a leverage as a suffix or a word as a number", () => {
        expect(extractNumbers("at 5x leverage").map((n) => n.mantissa)).toEqual([5]);
    });
});

describe("traceNumbers", () => {
    const facts = [1234.5678, -0.0293, 47.2, 5.77, 11.5];

    it("accepts input numbers as written, rounded or truncated", () => {
        expect(traceNumbers("PnL $1,234.57, also 1,234.5 and 1.2k", facts).ok).toBe(true);
        expect(traceNumbers("Funding $0.03 a day (-0.0293)", facts).ok).toBe(true);
        expect(traceNumbers("Wins 47% of trades, moves 5.8% a day", facts).ok).toBe(true);
    });

    it("always allows the window lengths", () => {
        expect(traceNumbers("over 7 days, 24 hours and 30 days", []).ok).toBe(true);
    });

    it("rejects sums, ratios and invented figures", () => {
        // 47.2 + 5.77 = 52.97; 11.5 × 2 = 23.
        const r = traceNumbers("That is 52.97 points, or 23% at most, and 99 trades", facts);
        expect(r.ok).toBe(false);
        expect(r.unmatched).toEqual(["52.97", "23", "99"]);
    });

    it("rejects false precision", () => {
        expect(traceNumbers("moves 5.770 a day", [5.77]).ok).toBe(true);
        expect(traceNumbers("moves 5.78 a day", [5.77]).ok).toBe(false);
    });
});

describe("checkLine", () => {
    it("rejects advice language and vendor names", () => {
        expect(checkLine("You should copy this trader.", []).problems).toContain("advice language");
        expect(checkLine("We recommend a stop.", []).problems).toContain("advice language");
        expect(checkLine("Funding on Phoenix is low.", []).problems).toContain("vendor name");
        expect(checkLine("Funding is low and longs are not crowded.", []).ok).toBe(true);
    });
});

describe("numbersIn", () => {
    it("collects nested numbers and skips nulls", () => {
        expect(numbersIn({ a: 1, b: [2, { c: 3 }], d: null, e: "4" })).toEqual([1, 2, 3]);
    });
});

describe("ReadLineService", () => {
    const facts = { symbol: "SOL", change24hPct: -4.2, fundingPerDayUsdAtThisSize: 0.0293, leverage: 5 };
    const fallback = () => ["template one", "template two"];
    const writer = (lines: string[] | null | Error, available = true): LineWriter & { calls: number } => ({
        available,
        calls: 0,
        async write() {
            this.calls += 1;
            if (lines instanceof Error) throw lines;
            return lines;
        },
    });

    it("uses model lines that trace", async () => {
        const w = writer(["SOL is down 4.2% in a day.", "Funding is about $0.03 a day at 5x."]);
        const r = await new ReadLineService(w).lines({ topic: "market", facts, count: 2, fallback });
        expect(r).toEqual({ source: "model", lines: ["SOL is down 4.2% in a day.", "Funding is about $0.03 a day at 5x."] });
    });

    it("falls back when any number is made up", async () => {
        const w = writer(["SOL is down 4.2% in a day.", "Funding is about $0.15 a day at 5x."]);
        const r = await new ReadLineService(w).lines({ topic: "market", facts, count: 2, fallback });
        expect(r).toEqual({ source: "template", lines: fallback() });
    });

    it("falls back on the wrong number of lines, errors and no key", async () => {
        const svc = (w: LineWriter) => new ReadLineService(w).lines({ topic: "market", facts, count: 2, fallback });
        expect((await svc(writer(["only one line"]))).source).toBe("template");
        expect((await svc(writer(new Error("overloaded")))).source).toBe("template");
        expect((await svc(writer(null))).source).toBe("template");
        const offline = writer(["x", "y"], false);
        expect((await svc(offline)).source).toBe("template");
        expect(offline.calls).toBe(0);
    });

    it("caches accepted lines by facts", async () => {
        const w = writer(["SOL is down 4.2% in a day.", "Leverage is 5x."]);
        const svc = new ReadLineService(w);
        await svc.lines({ topic: "market", facts, count: 2, fallback });
        await svc.lines({ topic: "market", facts, count: 2, fallback });
        expect(w.calls).toBe(1);
    });

    it("validates symbols with digits as names", () => {
        expect(validateLines(["1INCH funding is flat."], { symbol: "1INCH" }, 1)).toEqual(["1INCH funding is flat."]);
    });
});

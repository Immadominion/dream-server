import { describe, expect, it } from "vitest";
import { fmtLeverage, fmtPrice, fmtUsd, riskWord } from "./format.js";
import { checksPhrase, PROFILES } from "./roster.js";
import * as T from "./text.js";

const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
const HYPE = /\b(moon|huge|massive|insane|amazing|rocket|guaranteed|crushing|epic)\b|!/i;

describe("formatting", () => {
    it("formats money, prices and leverage for people", () => {
        expect(fmtUsd(182.1)).toBe("$182.10");
        expect(fmtUsd(-3.1)).toBe("$3.10");
        expect(fmtUsd(1000)).toBe("$1,000");
        expect(fmtUsd(40)).toBe("$40");
        expect(fmtUsd(0.004)).toBe("$0");
        expect(fmtPrice(97412.5)).toBe("$97,412.50");
        expect(fmtPrice(196.4)).toBe("$196.40");
        expect(fmtPrice(0.004512)).toBe("$0.004512");
        expect(fmtPrice(0.4512)).toBe("$0.4512");
        expect(fmtLeverage(3)).toBe("3×");
        expect(fmtLeverage(2.5)).toBe("2.5×");
    });
});

describe("agent sentences", () => {
    const trade = { symbol: "SOL", side: "long" as const, collateralUsd: 40, leverage: 3, stopPrice: 182.1, takeProfitPrice: 196.4 };

    it("matches the spec's example for an open", () => {
        expect(T.openedText("SOL broke out with strong volume.", trade)).toBe(
            "SOL broke out with strong volume. I went long $40 at 3×. Stop $182.10, target $196.40."
        );
    });

    it("leaves the target out when there is none (Rider), and says when the trend changed", () => {
        const rider = { ...trade, takeProfitPrice: null };
        expect(T.openedText("SOL has risen over the last 4 weeks and sits above its 50-day average.", rider)).toBe(
            "SOL has risen over the last 4 weeks and sits above its 50-day average. I went long $40 at 3×. Stop $182.10."
        );
        expect(T.proposalText("SOL has risen.", rider)).toBe("SOL has risen. I'd go long $40 at 3× with a stop at $182.10. Approve within 10 minutes?");
        expect(T.closedText({ symbol: "SOL", side: "long", exitPrice: 190, pnlUsd: 12.5, reason: "time", trendChanged: true })).toBe(
            "SOL's trend changed, so I closed the long at $190.00 for a $12.50 gain after fees."
        );
    });

    it("says how each close happened, with P&L after fees", () => {
        const base = { symbol: "SOL", side: "long" as const, exitPrice: 196.4 };
        expect(T.closedText({ ...base, pnlUsd: 6.2, reason: "take_profit" })).toBe(
            "SOL hit my target at $196.40. I closed the long for a $6.20 gain after fees."
        );
        expect(T.closedText({ ...base, exitPrice: 182.1, pnlUsd: -3.1, reason: "stop" })).toBe(
            "SOL hit my stop at $182.10. I closed the long for a $3.10 loss after fees."
        );
        expect(T.closedText({ ...base, pnlUsd: 1, reason: "time", holdHours: 48 })).toBe(
            "My 48-hour time limit on SOL ran out, so I closed the long at $196.40 for a $1 gain after fees."
        );
        expect(T.closedText({ ...base, side: "short", pnlUsd: 0.5, reason: "time", fundingPctPerHour: 0.004 })).toBe(
            "Funding on SOL cooled to 0.0040% an hour, so I closed the short at $196.40 for a $0.50 gain after fees."
        );
        expect(T.closedText({ ...base, side: "short", pnlUsd: -0.5, reason: "time", fundingPctPerHour: -0.02 })).toBe(
            "Funding on SOL flipped: shorts now pay 0.0200% an hour, so I closed the short at $196.40 for a $0.50 loss after fees."
        );
        expect(T.closedText({ ...base, pnlUsd: 0, reason: "run_ended" })).toBe(
            "My run is over, so I closed the SOL long at $196.40 for no gain or loss after fees."
        );
    });

    it("explains limits, pauses, proposals and summaries", () => {
        expect(T.skippedText("ETH", "short", "max_open")).toBe("ETH set up a short, but I already hold 3 positions, my limit. I let it go.");
        expect(T.skippedText("ETH", "long", "cooldown")).toBe("ETH set up a long, but I was stopped out there less than 2 hours ago, so I'm waiting.");
        expect(T.pausedText("daily_loss", { lossUsd: 101.5, capUsd: 100 })).toBe(
            "I'm $101.50 down today, at my $100 daily loss limit. I'll stop opening trades until 00:00 UTC."
        );
        expect(T.proposalText("SOL broke out with strong volume.", trade)).toBe(
            "SOL broke out with strong volume. I'd go long $40 at 3× with a stop at $182.10 and a target at $196.40. Approve within 10 minutes?"
        );
        expect(T.dailySummaryText({ closed: 3, wins: 2, pnlUsd: 4.2, open: 1 })).toBe(
            "Yesterday I closed 3 trades: 2 wins and 1 loss, up $4.20 after fees. I hold 1 open position."
        );
        expect(T.dailySummaryText({ closed: 1, wins: 0, pnlUsd: -2, open: 0 })).toBe(
            "Yesterday I closed 1 trade: 0 wins and 1 loss, down $2 after fees."
        );
        expect(T.endedText({ runFor: "3d", trades: 7, pnlUsd: 12.4 })).toBe("My 3-day run is over. I made 7 trades and finished up $12.40 after fees.");
        expect(T.stoppedText({ closed: 2, leftOpen: 0, pnlUsd: -1.25 })).toBe("You stopped me. I closed 2 positions. I finished down $1.25 after fees.");
        expect(T.startedText({ mode: "practice", budgetUsd: 1000, risk: 3, runFor: "open", markets: "BTC, ETH, SOL each hour", confirmTrades: true })).toBe(
            "I'm on with $1,000 of practice money at medium risk, until you stop me. I check BTC, ETH, SOL each hour. I'll ask you before each trade."
        );
    });

    it("never uses emoji, exclamation marks or hype words", () => {
        const all = [
            T.openedText("SOL broke out.", trade),
            T.proposalText("SOL broke out.", trade),
            T.proposalExpiredText("SOL", "long"),
            ...(["take_profit", "stop", "time", "user", "run_ended", "daily_loss"] as const).map((reason) =>
                T.closedText({ symbol: "SOL", side: "long", exitPrice: 1, pnlUsd: 1, reason })
            ),
            ...(["max_open", "daily_opens", "cooldown", "budget"] as const).map((l) => T.skippedText("SOL", "long", l)),
            ...(["user", "daily_loss", "no_credits", "error"] as const).map((r) => T.pausedText(r)),
            T.resumedText("user"),
            T.resumedText("new_day"),
            T.liveDisabledText(),
            T.openErrorText("SOL", "long", true),
            T.endedText({ runFor: "open", trades: 1, pnlUsd: 0 }),
        ];
        for (const line of all) {
            expect(line).not.toMatch(EMOJI);
            expect(line).not.toMatch(HYPE);
            expect(line.length).toBeLessThan(220);
        }
    });

    it("says risk as a word and names no vendor", () => {
        expect([1, 2, 3, 4, 5].map(riskWord)).toEqual(["very low", "low", "medium", "high", "very high"]);
        expect(T.startedText({ mode: "live", budgetUsd: 50, risk: 2, runFor: "1d", markets: checksPhrase("trend"), confirmTrades: false })).toBe(
            "I'm on with a $50 budget, trading live at low risk, for 1 day. I check BTC, ETH, SOL and the 3 busiest crypto markets once a day."
        );
        expect(T.startedText({ mode: "practice", budgetUsd: 100, risk: 5, runFor: "open", markets: checksPhrase("scout"), confirmTrades: false })).toBe(
            "I'm on with $100 of practice money at very high risk, until you stop me. I check the coins that are trending or gaining fast each hour."
        );
    });

    it("keeps roster copy plain: no vendor names, no indicator acronyms, short bullets", () => {
        const banned = /Phoenix|CoinGecko|\b(ADX|ATR|RSI|EMA|SMA|Bollinger)\b/;
        for (const p of Object.values(PROFILES)) {
            for (const line of [p.tagline, p.description, p.markets, p.holdTime, ...p.howItDecides]) {
                expect(line).not.toMatch(banned);
            }
            for (const line of p.howItDecides) expect(line.length).toBeLessThanOrEqual(120);
        }
        expect(PROFILES.scout.tagline).toBe("Catches coins that are heating up");
        expect(PROFILES.trend.howItDecides).toEqual([
            "Checks once a day.",
            "Goes long when a coin has risen over the last 4 weeks and sits above its 50-day average. Shorts the mirror image.",
            "Holds until that changes.",
            "Every trade has a stop at 3× the coin's usual daily move.",
        ]);
        expect(checksPhrase("carry")).toBe("BTC, ETH, SOL and the 3 busiest crypto markets each hour");
    });
});

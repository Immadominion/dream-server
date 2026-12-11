/**
 * GET /v1/intel/market/:symbol — "what am I walking into".
 *
 * Sources per field (each traceable to one upstream response):
 *  - price, 24 h and 7 d change: CoinGecko /coins/markets (coinGeckoId from
 *    Phoenix's market list); Phoenix's ticker on CoinGecko when the market has
 *    no CoinGecko coin (stocks, FX, commodities).
 *  - volatility: CoinGecko /coins/{id}/market_chart (7 days, hourly), else
 *    Phoenix's own hourly candles.
 *  - Phoenix open interest, 24 h volume, mark vs index: CoinGecko
 *    /derivatives/exchanges/phoenix. Funding: Phoenix's live market feed
 *    (exact), else CoinGecko's ticker (same unit, 3 decimals).
 *  - other venues: CoinGecko /derivatives/exchanges/{venue}, matched on
 *    coin_id.
 */

import type { CgDerivativeTicker, CoinGeckoApi } from "./coingecko.js";
import {
    assessCrowding,
    dailyVolatilityPct,
    fundingCostPerDayUsd,
    hourlySeries,
    pctChange,
    suggestedStopPct,
} from "./funding.js";
import type { PhoenixApi, PhoenixMarketInfo } from "./phoenix-api.js";
import type { ReadLineService } from "./read-lines.js";
import { round } from "./scoring.js";
import { ATTRIBUTION, type MarketResponse, type Side, type VenueFunding } from "./types.js";

export interface MarketQuery {
    side: Side;
    sizeUsd: number;
    leverage: number;
}

interface VenueDef {
    id: string;
    name: string;
    /** CoinGecko's funding unit confirmed as %/hour for this venue. */
    fundingVerified: boolean;
}

/** Venues compared against Phoenix. Funding units checked 10 Dec 2026. */
export const OTHER_VENUES: VenueDef[] = [
    { id: "hyperliquid", name: "Hyperliquid", fundingVerified: true },
    { id: "pacifica", name: "Pacifica", fundingVerified: true },
    { id: "drift_protocol", name: "Drift", fundingVerified: false },
    { id: "gmx-perpetuals-v2-solana", name: "GMX Solana", fundingVerified: false },
];

const num = (v: unknown): number | null => {
    const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
    return Number.isFinite(n) ? n : null;
};

const isLivePerp = (t: CgDerivativeTicker) => t.contract_type === "perpetual" && !t.expired_at;

export function findPhoenixTicker(tickers: CgDerivativeTicker[], symbol: string): CgDerivativeTicker | null {
    const s = symbol.toUpperCase();
    return tickers.find((t) => isLivePerp(t) && (t.base?.toUpperCase() === s || t.symbol?.toUpperCase() === s)) ?? null;
}

export function venueRow(def: VenueDef, tickers: CgDerivativeTicker[], coinId: string): VenueFunding | null {
    const matches = tickers.filter((t) => isLivePerp(t) && t.coin_id === coinId);
    if (matches.length === 0) return null;
    const oi = matches.reduce((s, t) => s + (num(t.open_interest_usd) ?? 0), 0);
    const main = [...matches].sort((a, b) => (num(b.open_interest_usd) ?? 0) - (num(a.open_interest_usd) ?? 0))[0]!;
    return {
        venue: def.name,
        fundingRatePctPerHour: def.fundingVerified ? num(main.funding_rate) : null,
        openInterestUsd: round(oi, 0),
    };
}

const signed = (n: number, dp: number) => `${n >= 0 ? "+" : "-"}${Math.abs(n).toFixed(dp)}`;
const usd = (n: number) => {
    const a = Math.abs(n);
    // Under half a cent reads "under $0.01", matching the app's two decimals.
    if (a > 0 && a < 0.005) return "under $0.01";
    const s = a >= 1000 ? Math.round(a).toLocaleString("en-US") : a.toFixed(2);
    return `${n < 0 ? "-" : ""}$${s}`;
};

export class MarketIntelService {
    constructor(
        private readonly cg: CoinGeckoApi,
        private readonly phoenix: PhoenixApi,
        private readonly reads: ReadLineService,
        private readonly now: () => number = Date.now
    ) {}

    async build(market: PhoenixMarketInfo, q: MarketQuery, opts: { withRead?: boolean } = {}): Promise<MarketResponse> {
        const symbol = market.symbol;
        const coinId = market.metadata?.coinGeckoId ?? null;

        const [phxEx, live, coin, chart, candles, ...venues] = await Promise.allSettled([
            this.cg.derivativesExchange("phoenix"),
            this.phoenix.liveMarket(symbol),
            coinId ? this.cg.coinMarket(coinId) : Promise.resolve(null),
            coinId ? this.cg.marketChart7d(coinId) : Promise.resolve(null),
            coinId ? Promise.resolve(null) : this.phoenix.hourlyCandles(symbol, 168),
            ...OTHER_VENUES.map((v) => (coinId ? this.cg.derivativesExchange(v.id) : Promise.resolve(null))),
        ]);
        const val = <T>(r: PromiseSettledResult<T>): T | null => (r.status === "fulfilled" ? r.value : null);

        const ticker = findPhoenixTicker(val(phxEx)?.tickers ?? [], symbol);
        const liveMkt = val(live);
        const cm = val(coin);

        // Price and moves.
        const tickerPrice = num(ticker?.converted_last?.usd) ?? num(ticker?.last);
        const price = num(cm?.current_price) ?? tickerPrice ?? (liveMkt?.markPx || null);
        let change24h = num(cm?.price_change_percentage_24h_in_currency);
        let change7d = num(cm?.price_change_percentage_7d_in_currency);
        let vol: number | null = null;
        const chartPrices = val(chart)?.prices;
        if (chartPrices && chartPrices.length > 0) {
            vol = dailyVolatilityPct(hourlySeries(chartPrices));
        } else {
            const c = val(candles) ?? [];
            const closes = c.map((x) => x.close);
            vol = dailyVolatilityPct(closes);
            if (change7d === null && closes.length > 1) change7d = pctChange(closes[0]!, closes.at(-1)!);
            if (change24h === null) change24h = num(ticker?.h24_percentage_change);
        }

        // Phoenix numbers.
        const fundingRate =
            liveMkt && Number.isFinite(liveMkt.funding) ? round(liveMkt.funding, 6) : num(ticker?.funding_rate);
        const oiUsd =
            num(ticker?.open_interest_usd) ?? (liveMkt ? liveMkt.openInterest * liveMkt.markPx : null);
        const volume24h = num(ticker?.converted_volume?.usd) ?? (liveMkt ? liveMkt.dayNtlVlm : null);
        const last = num(ticker?.last);
        const index = num(ticker?.index);
        const markVsIndex =
            last !== null && index ? ((last - index) / index) * 100 : liveMkt && liveMkt.oraclePx > 0 ? ((liveMkt.markPx - liveMkt.oraclePx) / liveMkt.oraclePx) * 100 : null;

        // Other venues.
        const otherVenues: VenueFunding[] = [];
        if (coinId) {
            OTHER_VENUES.forEach((def, i) => {
                const ex = val(venues[i]!);
                const row = ex ? venueRow(def, ex.tickers ?? [], coinId) : null;
                if (row) otherVenues.push(row);
            });
        }

        // For you.
        const notional = q.sizeUsd * q.leverage;
        const maxLeverage = market.leverageTiers?.[0]?.maxLeverage ?? q.leverage;
        const crowding = assessCrowding(
            q.side,
            fundingRate,
            otherVenues.map((v) => v.fundingRatePctPerHour).filter((r): r is number => r !== null)
        );
        const forYou = {
            fundingCostPerDayUsd: fundingRate === null ? null : round(fundingCostPerDayUsd(notional, fundingRate, q.side), 4),
            crowded: crowding.crowded,
            crowdedReason: crowding.reason,
            suggestedStopPct: suggestedStopPct(vol, q.leverage, maxLeverage, market.riskFactors?.maintenance ?? 50),
        };

        const response: MarketResponse = {
            symbol,
            coinGeckoId: coinId,
            price: price === null ? null : round(price, price >= 1 ? 4 : 8),
            change24hPct: change24h === null ? null : round(change24h, 2),
            change7dPct: change7d === null ? null : round(change7d, 2),
            volatility7dPct: vol === null ? null : round(vol, 2),
            phoenix: {
                fundingRatePctPerHour: fundingRate,
                openInterestUsd: oiUsd === null ? null : round(oiUsd, 0),
                volume24hUsd: volume24h === null ? null : round(volume24h, 0),
                markVsIndexPct: markVsIndex === null ? null : round(markVsIndex, 3),
            },
            otherVenues,
            forYou,
            read: [],
            updatedAt: new Date(this.now()).toISOString(),
            attribution: ATTRIBUTION,
        };

        if (opts.withRead === false) return response;
        const facts = marketFacts(response, q);
        const read = await this.reads.lines({
            topic: "market",
            facts,
            count: 2,
            fallback: () => marketTemplate(response, q),
        });
        response.read = read.lines;
        return response;
    }
}

/** The numbers the read lines may use, rounded as they may be shown. */
export function marketFacts(r: MarketResponse, q: MarketQuery): Record<string, unknown> {
    const charging = r.otherVenues.filter(
        (v) => v.fundingRatePctPerHour !== null && (q.side === "long" ? v.fundingRatePctPerHour > 0 : v.fundingRatePctPerHour < 0)
    ).length;
    return {
        symbol: r.symbol,
        side: q.side,
        sizeUsd: q.sizeUsd,
        leverage: q.leverage,
        positionNotionalUsd: round(q.sizeUsd * q.leverage, 2),
        priceUsd: r.price,
        change24hPct: r.change24hPct === null ? null : round(r.change24hPct, 1),
        change7dPct: r.change7dPct === null ? null : round(r.change7dPct, 1),
        typicalDailyMovePct: r.volatility7dPct === null ? null : round(r.volatility7dPct, 1),
        fundingRatePctPerHour: r.phoenix.fundingRatePctPerHour === null ? null : round(r.phoenix.fundingRatePctPerHour, 4),
        fundingPerDayUsdAtThisSize: r.forYou.fundingCostPerDayUsd,
        fundingDirection:
            r.forYou.fundingCostPerDayUsd === null ? "unknown" : r.forYou.fundingCostPerDayUsd > 0 ? "you pay" : r.forYou.fundingCostPerDayUsd < 0 ? "you receive" : "flat",
        sideCrowded: r.forYou.crowded,
        suggestedStopPct: r.forYou.suggestedStopPct,
        openInterestUsd: r.phoenix.openInterestUsd,
        otherVenuesCount: r.otherVenues.filter((v) => v.fundingRatePctPerHour !== null).length,
        otherVenuesWhereYourSidePays: charging,
    };
}

export function marketTemplate(r: MarketResponse, q: MarketQuery): string[] {
    const lines: string[] = [];
    const s = r.symbol;
    if (r.change24hPct !== null && r.change7dPct !== null) {
        const vol = r.volatility7dPct !== null ? `, and it typically moves ${round(r.volatility7dPct, 1).toFixed(1)}% in a day` : "";
        lines.push(`${s} is ${signed(round(r.change24hPct, 1), 1)}% over 24 hours and ${signed(round(r.change7dPct, 1), 1)}% over 7 days${vol}.`);
    } else if (r.volatility7dPct !== null) {
        lines.push(`${s} typically moves ${round(r.volatility7dPct, 1).toFixed(1)}% in a day.`);
    } else {
        lines.push(`Price history for ${s} is unavailable right now.`);
    }

    const cost = r.forYou.fundingCostPerDayUsd;
    const sideWord = q.side === "long" ? "longs" : "shorts";
    const crowd = r.forYou.crowded ? `${sideWord} look crowded` : `${sideWord} are not crowded`;
    const stop = r.forYou.suggestedStopPct !== null ? ` The suggested stop is ${r.forYou.suggestedStopPct.toFixed(1)}% away.` : "";
    if (cost === null) {
        lines.push(`Funding is unavailable right now.${stop}`.trim());
    } else if (cost === 0) {
        lines.push(`At ${usd(q.sizeUsd)} and ${q.leverage}x, funding is flat and ${crowd}.${stop}`);
    } else {
        const amount = usd(Math.abs(cost));
        const about = amount.startsWith("under") ? "" : " about";
        const verb = cost > 0 ? `costs${about}` : `pays you${about}`;
        lines.push(`At ${usd(q.sizeUsd)} and ${q.leverage}x, funding ${verb} ${amount} a day and ${crowd}.${stop}`);
    }
    return lines;
}

/**
 * One short line for a push notification (fits a lock screen), built from the
 * same numbers as the market endpoint. Deterministic: no model call.
 * e.g. "Check: funding $0.02/day at your size, longs not crowded, stop 6.4%."
 */
export function pushCheckLine(r: MarketResponse, q: MarketQuery): string | null {
    const parts: string[] = [];
    const cost = r.forYou.fundingCostPerDayUsd;
    if (cost !== null) {
        parts.push(cost > 0 ? `funding ${usd(cost)}/day` : cost < 0 ? `funding pays ${usd(-cost)}/day` : "funding flat");
    }
    parts.push(`${q.side === "long" ? "longs" : "shorts"} ${r.forYou.crowded ? "crowded" : "not crowded"}`);
    if (r.forYou.suggestedStopPct !== null) parts.push(`stop ${r.forYou.suggestedStopPct.toFixed(1)}%`);
    if (parts.length === 0) return null;
    const line = `Check: ${parts.join(", ")}.`;
    return line.length <= 110 ? line : `${line.slice(0, 107)}...`;
}

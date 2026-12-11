/**
 * Response shapes for /v1/intel/* — the contract in
 * dream-longtail/docs/LONGTAIL-SMART-COPY.md. Amounts are USD numbers and
 * percentages are plain percent (2.5 means 2.5%). A null means "not known",
 * never zero.
 */

export const ATTRIBUTION = "Data by CoinGecko API" as const;

export type TraderKind = "person" | "bot" | "unknown";
export type TraderSource = "chain" | "broadcaster";
export type Side = "long" | "short";

export interface IntelPosition {
    symbol: string;
    side: Side;
    sizeUsd: number;
    leverage: number | null;
    entryPrice: number;
    uPnlUsd: number;
}

export interface TraderListItem {
    address: string;
    source: TraderSource;
    label: string | null;
    kind: TraderKind;
    /** Holds a verified Seeker Genesis Token. */
    seeker: boolean;
    pnl7dUsd: number | null;
    pnl30dUsd: number | null;
    winRatePct: number | null;
    trades30d: number;
    maxDrawdownPct: number | null;
    collateralUsd: number;
    lastTradeAt: string | null;
    openPositions: IntelPosition[];
}

export interface TradersResponse {
    traders: TraderListItem[];
    updatedAt: string;
    attribution: typeof ATTRIBUTION;
}

export interface PhoenixRecord {
    found: boolean;
    collateralUsd: number | null;
    uPnlUsd: number | null;
    pnl7dUsd: number | null;
    pnl30dUsd: number | null;
    winRatePct: number | null;
    trades30d: number | null;
    openPositions: IntelPosition[];
}

export interface SpotToken {
    symbol: string;
    realizedPnlUsd: number;
}

export interface SpotRecord {
    found: boolean;
    realizedPnlUsd: number | null;
    unrealizedPnlUsd: number | null;
    tokens: number | null;
    best: SpotToken[];
    worst: SpotToken[];
    trades30d: number | null;
    lastTradeAt: string | null;
}

export interface WalletResponse {
    address: string;
    kind: TraderKind;
    kindReasons: string[];
    /** Holds a verified Seeker Genesis Token. */
    seeker: boolean;
    phoenix: PhoenixRecord;
    spot: SpotRecord;
    read: string[];
    updatedAt: string;
    attribution: typeof ATTRIBUTION;
}

export interface VenueFunding {
    venue: string;
    fundingRatePctPerHour: number | null;
    openInterestUsd: number | null;
}

export interface MarketResponse {
    symbol: string;
    coinGeckoId: string | null;
    price: number | null;
    change24hPct: number | null;
    change7dPct: number | null;
    volatility7dPct: number | null;
    phoenix: {
        fundingRatePctPerHour: number | null;
        openInterestUsd: number | null;
        volume24hUsd: number | null;
        markVsIndexPct: number | null;
    };
    otherVenues: VenueFunding[];
    forYou: {
        fundingCostPerDayUsd: number | null;
        crowded: boolean;
        crowdedReason: string;
        suggestedStopPct: number | null;
    };
    read: string[];
    updatedAt: string;
    attribution: typeof ATTRIBUTION;
}

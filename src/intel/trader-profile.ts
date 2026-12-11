/**
 * One trader's Phoenix record: state, 31 days of PnL and 30 days of fills,
 * summarised for scoring and classification.
 */

import type { PhoenixApi, RequestOpts } from "./phoenix-api.js";
import {
    summarizeFills,
    summarizePnl,
    summarizeState,
    type FillSummary,
    type PnlSummary,
    type StateSummary,
} from "./scoring.js";

export interface TraderProfile {
    address: string;
    fetchedAt: number;
    state: StateSummary;
    pnl: PnlSummary;
    fills: FillSummary;
}

const NO_FILLS: FillSummary = {
    trades30d: 0,
    truncated: false,
    closes30d: 0,
    winRatePct: null,
    lastTradeAt: null,
    makerShare: null,
    fillsPerDay: 0,
    medianHoldMinutes: null,
    roundTrips: 0,
};

export async function loadTraderProfile(
    phoenix: PhoenixApi,
    address: string,
    now = Date.now(),
    opts: RequestOpts = {}
): Promise<TraderProfile> {
    const rawState = await phoenix.traderState(address, opts);
    const state = summarizeState(rawState);
    if (!state.found) {
        return {
            address,
            fetchedAt: now,
            state,
            pnl: { pnl7dUsd: null, pnl30dUsd: null, maxDrawdownPct: null },
            fills: NO_FILLS,
        };
    }
    const [points, history] = await Promise.all([phoenix.traderPnl(address, opts), phoenix.traderFills(address, opts)]);
    return {
        address,
        fetchedAt: now,
        state,
        pnl: summarizePnl(points, state.equityUsd, now),
        fills: summarizeFills(history.fills, history.truncated, now),
    };
}

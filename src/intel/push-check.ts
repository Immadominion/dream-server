/**
 * Context for a "leader opened a trade" push: one check line from the market
 * endpoint's numbers, the leader's leverage clamped to what the market allows,
 * and the leader's display name if they are a broadcaster. Bounded by a
 * timeout so a slow upstream never delays the push itself.
 */

import { logger } from "../logger.js";
import { coingecko } from "./coingecko.js";
import { MarketIntelService, pushCheckLine } from "./market-intel.js";
import { phoenixApi, resolveSymbol } from "./phoenix-api.js";
import { ReadLineService } from "./read-lines.js";
import { traderIndex } from "./runtime.js";
import type { Side } from "./types.js";

const log = logger.child({ module: "intel-push" });

/** Market numbers only: the push line is built without a model call. */
const noModel = new ReadLineService({ available: false, write: async () => null });
const market = new MarketIntelService(coingecko, phoenixApi, noModel);

export interface LeaderTradeContext {
    checkLine: string | null;
    leverage: number | null;
    label: string | null;
}

export async function leaderTradeContext(
    input: { leader: string; symbol: string; side: Side; sizeUsd: number; leverage: number | null | undefined },
    timeoutMs = 4_000
): Promise<LeaderTradeContext> {
    const label = traderIndex.get(input.leader)?.label ?? null;
    let timer: NodeJS.Timeout | undefined;
    const work = (async (): Promise<LeaderTradeContext> => {
        const info = resolveSymbol(input.symbol, await phoenixApi.markets());
        if (!info) return { checkLine: null, leverage: input.leverage ?? null, label };
        const maxLeverage = info.leverageTiers?.[0]?.maxLeverage ?? 1;
        const raw = input.leverage && input.leverage > 0 ? input.leverage : 1;
        const leverage = Math.round(Math.min(Math.max(raw, 1), maxLeverage) * 10) / 10;
        const q = { side: input.side, sizeUsd: input.sizeUsd > 0 ? input.sizeUsd : 20, leverage };
        const r = await market.build(info, q, { withRead: false });
        return { checkLine: pushCheckLine(r, q), leverage, label };
    })();
    const timeout = new Promise<LeaderTradeContext>((resolve) => {
        timer = setTimeout(() => resolve({ checkLine: null, leverage: input.leverage ?? null, label }), timeoutMs);
        timer.unref?.();
    });
    try {
        return await Promise.race([work, timeout]);
    } catch (err) {
        log.warn({ symbol: input.symbol, err: String(err) }, "push check failed");
        return { checkLine: null, leverage: input.leverage ?? null, label };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

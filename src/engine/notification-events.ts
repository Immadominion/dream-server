import config from "../config.js";
import { logger } from "../logger.js";

const log = logger.child({ module: "copy-notifications" });
let hasLoggedNotificationBridgeDisabled = false;

export type CopyExecutionNotification = {
    followerWallet: string;
    leaderWallet: string;
    market: string;
    leaderSide: "long" | "short";
    changeType: "opened" | "increased" | "closed";
    notionalUsdc: number;
    txSignature: string;
    /** Leader's effective leverage on the position (opened only). */
    leaderLeverage?: number | null;
    /** One short line from /v1/intel/market for this trade (opened only). */
    checkLine?: string | null;
    /** Leader's display name, when they are a broadcaster. */
    leaderLabel?: string | null;
};

type NotificationEventRow = {
    source: string;
    source_event_id: string;
    wallet_address: string;
    email_address: string | null;
    event_type: string;
    category: "intelligence";
    title: string;
    body: string;
    symbol: string;
    channels: string[];
    payload: Record<string, unknown>;
};

function isConfigured(): boolean {
    return Boolean(config.SUPABASE_URL && config.SUPABASE_SERVICE_ROLE_KEY);
}

function dispatchFunctionUrl(): string {
    return new URL("/functions/v1/dispatch-notifications", config.SUPABASE_URL).toString();
}

function shortWallet(address: string): string {
    if (address.length <= 10) return address;
    return `${address.slice(0, 4)}...${address.slice(-4)}`;
}

function baseSymbol(market: string): string {
    return market.replace(/-PERP$/i, "");
}

function formatUsd(amount: number): string {
    return amount >= 100 ? `$${amount.toFixed(0)}` : `$${amount.toFixed(2)}`;
}

function normalizeHeaderSecret(value: string): string {
    return value.replace(/\s+/g, "");
}

function formatLeverage(value: number): string {
    const rounded = Math.round(value * 10) / 10;
    return Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1);
}

/**
 * Push data the app reads to open a prefilled copy sheet
 * (lib/features/intelligence/models/copy_signal.dart). FCM data values must
 * be strings.
 */
function copySignalData(input: CopyExecutionNotification): Record<string, string> {
    const data: Record<string, string> = {
        route: "copy",
        leader: input.leaderWallet,
        symbol: baseSymbol(input.market),
        side: input.leaderSide,
    };
    if (input.leaderLeverage && Number.isFinite(input.leaderLeverage) && input.leaderLeverage > 0) {
        data.leverage = formatLeverage(input.leaderLeverage);
    }
    if (input.leaderLabel) data.label = input.leaderLabel;
    if (input.checkLine) data.checkLine = input.checkLine;
    return data;
}

export function buildCopyEvent(input: CopyExecutionNotification): NotificationEventRow {
    const sideLabel = input.leaderSide === "long" ? "Long" : "Short";
    const symbol = baseSymbol(input.market);
    const leader = input.leaderLabel?.trim() || shortWallet(input.leaderWallet);

    let title = `Copy trade updated · ${symbol} ${sideLabel}`;
    let body = `Mirrored activity from ${leader} on ${input.market}.`;

    if (input.changeType === "opened") {
        const lev = input.leaderLeverage && input.leaderLeverage > 0 ? ` at ${formatLeverage(input.leaderLeverage)}x` : "";
        title = `Copy trade opened · ${symbol} ${sideLabel}`;
        body = `${leader} opened ${symbol} ${sideLabel.toLowerCase()}${lev}. Mirrored ${formatUsd(input.notionalUsdc)}.`;
        if (input.checkLine) body = `${body}\n${input.checkLine}`;
    } else if (input.changeType === "increased") {
        title = `Copy trade increased · ${symbol} ${sideLabel}`;
        body = `Added ${formatUsd(input.notionalUsdc)} while mirroring ${leader}.`;
    } else if (input.changeType === "closed") {
        title = `Copy trade closed · ${symbol} ${sideLabel}`;
        body = `The copied ${symbol} ${sideLabel.toLowerCase()} position from ${leader} was closed.`;
    }

    return {
        source: "dream-server",
        source_event_id: `copy:${input.changeType}:${input.followerWallet}:${input.market}:${input.txSignature}`,
        wallet_address: input.followerWallet,
        email_address: null,
        event_type: `copy_trade_${input.changeType}`,
        category: "intelligence",
        title,
        body,
        symbol: input.market,
        channels: ["push"],
        payload: {
            copyTrade: true,
            symbol: input.market,
            leaderWallet: input.leaderWallet,
            leaderSide: input.leaderSide,
            changeType: input.changeType,
            notionalUsdc: input.notionalUsdc,
            txSignature: input.txSignature,
            // Leader-opened pushes also carry the copy-sheet prefill.
            ...(input.changeType === "opened" ? copySignalData(input) : {}),
        },
    };
}

export async function enqueueCopyExecutionNotification(
    input: CopyExecutionNotification
): Promise<void> {
    await enqueueNotificationRow(buildCopyEvent(input), {
        followerWallet: input.followerWallet,
        market: input.market,
        changeType: input.changeType,
    });
}

// ── Dream Agents ──────────────────────────────────────────────────────────

export type AgentNotification = {
    wallet: string;
    agentId: string;
    agentName: string;
    eventId: string;
    /** opened | closed | proposal | paused | ended */
    eventType: string;
    /** The event text, already final. */
    text: string;
    symbol?: string | null;
};

/**
 * Agent push: title is the agent's name, body the event text. Payload values
 * are strings (FCM data) and route the tap to the agent's feed.
 */
export function buildAgentEvent(input: AgentNotification): NotificationEventRow {
    return {
        source: "dream-server",
        source_event_id: `agent:${input.eventId}`,
        wallet_address: input.wallet,
        email_address: null,
        event_type: `agent_${input.eventType}`,
        category: "intelligence",
        title: input.agentName,
        body: input.text,
        symbol: input.symbol ?? "",
        channels: ["push"],
        payload: {
            route: "agents",
            agentId: input.agentId,
            eventId: input.eventId,
            eventType: input.eventType,
            ...(input.symbol ? { symbol: input.symbol } : {}),
        },
    };
}

export async function enqueueAgentNotification(input: AgentNotification): Promise<void> {
    await enqueueNotificationRow(buildAgentEvent(input), {
        followerWallet: input.wallet,
        market: input.symbol ?? "",
        changeType: input.eventType,
    });
}

/** Insert one notification_events row (idempotent on source + id) and trigger dispatch. */
async function enqueueNotificationRow(
    row: NotificationEventRow,
    ctx: { followerWallet: string; market: string; changeType: string }
): Promise<void> {
    if (!isConfigured()) {
        if (!hasLoggedNotificationBridgeDisabled) {
            hasLoggedNotificationBridgeDisabled = true;
            log.warn(
                "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY unset; copy-trade and agent push notifications are disabled"
            );
        }
        return;
    }

    try {
        const response = await fetch(
            `${config.SUPABASE_URL}/rest/v1/notification_events?on_conflict=source,source_event_id`,
            {
                method: "POST",
                headers: {
                    apikey: config.SUPABASE_SERVICE_ROLE_KEY,
                    Authorization: `Bearer ${config.SUPABASE_SERVICE_ROLE_KEY}`,
                    "Content-Type": "application/json",
                    Prefer: "resolution=merge-duplicates,return=minimal",
                },
                body: JSON.stringify(row),
            }
        );

        if (!response.ok) {
            const responseText = await response.text();
            log.warn(
                {
                    status: response.status,
                    response: responseText,
                    followerWallet: ctx.followerWallet,
                    market: ctx.market,
                    eventType: row.event_type,
                },
                "failed to enqueue notification"
            );
            return;
        }

        log.info(
            {
                followerWallet: ctx.followerWallet,
                market: ctx.market,
                changeType: ctx.changeType,
                eventType: row.event_type,
            },
            "notification enqueued"
        );

        await triggerCopyNotificationDispatch({
            followerWallet: ctx.followerWallet,
            market: ctx.market,
        });
    } catch (err) {
        log.warn(
            { err, followerWallet: ctx.followerWallet, market: ctx.market, eventType: row.event_type },
            "notification enqueue failed"
        );
    }
}

async function triggerCopyNotificationDispatch(input: {
    followerWallet: string;
    market: string;
}): Promise<void> {
    try {
        const headers: Record<string, string> = {
            apikey: config.SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${config.SUPABASE_SERVICE_ROLE_KEY}`,
            "Content-Type": "application/json",
        };

        const dispatchSecret = normalizeHeaderSecret(config.NOTIFICATION_DISPATCH_SECRET);
        if (dispatchSecret) {
            headers["x-webhook-secret"] = dispatchSecret;
        }

        const response = await fetch(dispatchFunctionUrl(), {
            method: "POST",
            headers,
            body: JSON.stringify({ source: "dream-server" }),
        });

        if (!response.ok) {
            const responseText = await response.text();
            log.warn(
                {
                    status: response.status,
                    response: responseText,
                    followerWallet: input.followerWallet,
                    market: input.market,
                },
                "copy notification dispatch trigger failed"
            );
            return;
        }

        const responseText = await response.text();
        log.info(
            {
                followerWallet: input.followerWallet,
                market: input.market,
                response: responseText,
            },
            "copy notification dispatch triggered"
        );
    } catch (err) {
        log.warn(
            { err, followerWallet: input.followerWallet, market: input.market },
            "copy notification dispatch trigger errored"
        );
    }
}
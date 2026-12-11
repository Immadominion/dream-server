/**
 * Shared plumbing for the intel clients: a TTL cache that coalesces identical
 * in-flight requests, a small concurrency gate, and a JSON fetch with timeout
 * and backoff on 429/5xx.
 *
 * Everything is per process. Dream runs one Railway instance, the same
 * assumption the rate limiter makes.
 */

export class HttpError extends Error {
    constructor(
        readonly status: number,
        readonly url: string,
        readonly body: string
    ) {
        super(`HTTP ${status} from ${url}`);
        this.name = "HttpError";
    }
}

interface Entry<T> {
    value: T;
    expiresAt: number;
}

/**
 * TTL cache with request coalescing: while a key is loading, every caller
 * awaits the same promise, so ten app users opening the same market cost one
 * upstream call. Failed loads are not cached.
 */
export class TtlCache {
    private readonly entries = new Map<string, Entry<unknown>>();
    private readonly inflight = new Map<string, Promise<unknown>>();

    constructor(private readonly maxEntries = 5000) {}

    async get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
        const now = Date.now();
        const hit = this.entries.get(key);
        if (hit && hit.expiresAt > now) return hit.value as T;

        const pending = this.inflight.get(key);
        if (pending) return pending as Promise<T>;

        const promise = (async () => {
            try {
                const value = await load();
                this.set(key, value, ttlMs);
                return value;
            } finally {
                this.inflight.delete(key);
            }
        })();
        this.inflight.set(key, promise);
        return promise;
    }

    /** Last value even if expired (used to serve stale data on upstream failure). */
    peek<T>(key: string): T | undefined {
        return this.entries.get(key)?.value as T | undefined;
    }

    set<T>(key: string, value: T, ttlMs: number): void {
        if (this.entries.size >= this.maxEntries) {
            // Drop the oldest insertion (Map preserves insertion order).
            const oldest = this.entries.keys().next().value;
            if (oldest !== undefined) this.entries.delete(oldest);
        }
        this.entries.delete(key);
        this.entries.set(key, { value, expiresAt: Date.now() + ttlMs });
    }

    clear(): void {
        this.entries.clear();
        this.inflight.clear();
    }
}

/** Limits how many tasks run at once; the rest queue in order. */
/**
 * Concurrency limit with an optional minimum gap between task starts (a
 * simple request-rate cap). Interactive tasks go ahead of background ones, so
 * a user's request never waits behind an indexer batch.
 */
export class Gate {
    private active = 0;
    private nextStartAt = 0;
    private readonly urgent: Array<() => void> = [];
    private readonly background: Array<() => void> = [];

    constructor(
        private readonly limit: number,
        private readonly minIntervalMs = 0
    ) {}

    async run<T>(task: () => Promise<T>, opts: { background?: boolean } = {}): Promise<T> {
        if (this.active >= this.limit) {
            await new Promise<void>((resolve) => (opts.background ? this.background : this.urgent).push(resolve));
        }
        this.active += 1;
        try {
            if (this.minIntervalMs > 0) {
                const now = Date.now();
                const startAt = Math.max(now, this.nextStartAt);
                this.nextStartAt = startAt + this.minIntervalMs;
                if (startAt > now) await sleep(startAt - now);
            }
            return await task();
        } finally {
            this.active -= 1;
            (this.urgent.shift() ?? this.background.shift())?.();
        }
    }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface FetchJsonOptions {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
    /** Retries on 429 / 5xx / network errors (not on other 4xx). */
    retries?: number;
    /** Hook so tests and callers can count upstream calls. */
    onAttempt?: () => void;
    /** Called on a 429 with the wait the upstream asked for (ms). */
    onRateLimited?: (waitMs: number) => void;
}

/** The wait a 429 asks for: its retry-after (seconds), else a backoff. */
export function retryAfterMs(res: Response, attempt = 0): number {
    const retryAfter = Number(res.headers.get("retry-after"));
    return Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 10_000) : 500 * 2 ** attempt;
}

/** fetch → JSON with a timeout, and exponential backoff on 429 and 5xx. */
export async function fetchJson<T>(url: string, opts: FetchJsonOptions = {}): Promise<T> {
    const retries = opts.retries ?? 2;
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        opts.onAttempt?.();
        try {
            const res = await fetch(url, {
                method: opts.method ?? "GET",
                headers: {
                    Accept: "application/json",
                    ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
                    ...opts.headers,
                },
                body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
                signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
            });
            if (res.ok) return (await res.json()) as T;

            const text = await res.text().catch(() => "");
            const err = new HttpError(res.status, redactUrl(url), text.slice(0, 300));
            if (res.status !== 429 && res.status < 500) throw err;
            lastError = err;
            const wait = retryAfterMs(res, attempt);
            if (res.status === 429) opts.onRateLimited?.(wait);
            await sleep(wait);
        } catch (err) {
            if (err instanceof HttpError && err.status !== 429 && err.status < 500) throw err;
            lastError = err;
            if (attempt < retries) await sleep(500 * 2 ** attempt);
        }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Strip api-key style query params before a URL reaches a log line. */
export function redactUrl(url: string): string {
    return url.replace(/([?&](?:api-key|api_key|key|x_cg_pro_api_key)=)[^&]+/gi, "$1REDACTED");
}

/**
 * Number-trace validator for model-written `read` lines.
 *
 * Every number in a sentence must be one of the input numbers, as written
 * (rounded or truncated to the decimals shown, optionally scaled by a k/M/B
 * suffix). Anything else (a sum, a ratio, a made-up figure) fails the line.
 */

export interface ExtractedNumber {
    raw: string;
    mantissa: number;
    decimals: number;
    multiplier: number;
}

/** Numbers that may appear without being inputs: window lengths. */
export const ALWAYS_ALLOWED = [7, 24, 30] as const;

const NUMBER_RE = /(?<![A-Za-z0-9.])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s?([kKmMbB])(?![A-Za-z]))?/g;
const MULTIPLIERS: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };

export function extractNumbers(text: string, stripTerms: string[] = []): ExtractedNumber[] {
    let cleaned = text;
    // Symbols like "1INCH" or "2Z" and addresses are names, not numbers.
    for (const term of stripTerms.filter((t) => t.length > 0).sort((a, b) => b.length - a.length)) {
        cleaned = cleaned.split(term).join(" ");
    }
    const out: ExtractedNumber[] = [];
    for (const m of cleaned.matchAll(NUMBER_RE)) {
        const intPart = m[1]!.replace(/,/g, "");
        const frac = m[2] ?? "";
        const suffix = m[3]?.toLowerCase();
        out.push({
            raw: m[0],
            mantissa: Number(`${intPart}${frac ? `.${frac}` : ""}`),
            decimals: frac.length,
            multiplier: suffix ? MULTIPLIERS[suffix]! : 1,
        });
    }
    return out;
}

function matches(n: ExtractedNumber, value: number): boolean {
    if (!Number.isFinite(value)) return false;
    const x = Math.abs(value) / n.multiplier;
    const f = 10 ** n.decimals;
    const eps = 1e-9 * Math.max(1, Math.abs(n.mantissa));
    const rounded = Math.round(x * f) / f;
    const truncated = Math.trunc(x * f) / f;
    return Math.abs(rounded - n.mantissa) <= eps || Math.abs(truncated - n.mantissa) <= eps;
}

export interface TraceResult {
    ok: boolean;
    unmatched: string[];
}

export function traceNumbers(text: string, allowed: number[], stripTerms: string[] = []): TraceResult {
    const pool = [...allowed.filter((v) => Number.isFinite(v)), ...ALWAYS_ALLOWED];
    const unmatched = extractNumbers(text, stripTerms)
        .filter((n) => !pool.some((v) => matches(n, v)))
        .map((n) => n.raw.trim());
    return { ok: unmatched.length === 0, unmatched };
}

/** Advice, hype and vendor names are not allowed in UI copy. */
export const BANNED_PHRASES =
    /\b(should|must|ought|recommend\w*|advis\w*|suggest you|buy now|sell now|go long|go short|don'?t miss|guarantee\w*|safe bet|can'?t lose|moon\w*|you need to|consider (?:buying|selling|copying)|time to (?:buy|sell))\b/i;
export const VENDOR_NAMES = /\b(phoenix|coingecko|coin gecko|helius|hyperliquid|pacifica|drift|gmx|anthropic|claude|haiku)\b/i;

export interface LineCheck {
    ok: boolean;
    problems: string[];
}

export function checkLine(line: string, allowed: number[], stripTerms: string[] = [], maxLength = 200): LineCheck {
    const problems: string[] = [];
    const text = line.trim();
    if (text.length === 0) problems.push("empty");
    if (text.length > maxLength) problems.push("too long");
    if (BANNED_PHRASES.test(text)) problems.push("advice language");
    if (VENDOR_NAMES.test(text)) problems.push("vendor name");
    const trace = traceNumbers(text, allowed, stripTerms);
    if (!trace.ok) problems.push(`untraceable numbers: ${trace.unmatched.join(", ")}`);
    return { ok: problems.length === 0, problems };
}

/** All finite numbers in a facts object (nested arrays and objects included). */
export function numbersIn(value: unknown, out: number[] = []): number[] {
    if (typeof value === "number") {
        if (Number.isFinite(value)) out.push(value);
    } else if (Array.isArray(value)) {
        for (const v of value) numbersIn(v, out);
    } else if (value && typeof value === "object") {
        for (const v of Object.values(value)) numbersIn(v, out);
    }
    return out;
}

/** All strings in a facts object, used as terms to strip before extraction. */
export function stringsIn(value: unknown, out: string[] = []): string[] {
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) for (const v of value) stringsIn(v, out);
    else if (value && typeof value === "object") for (const v of Object.values(value)) stringsIn(v, out);
    return out;
}

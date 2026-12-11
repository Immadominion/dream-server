/** Number formatting for agent text: "$182.10", "$97,412.50", "$0.004512", "3×". */

const grouped = (value: number, decimals: number) =>
    value.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

/** A money amount: "$40", "$182.10", "$1,000". Thousands grouped, sign dropped. */
export function fmtUsd(amount: number): string {
    const a = Math.round(Math.abs(amount) * 100) / 100;
    return `$${grouped(a, Number.isInteger(a) ? 0 : 2)}`;
}

/** A price: two decimals from $1 up, otherwise four significant digits. */
export function fmtPrice(price: number): string {
    const p = Math.abs(price);
    if (p >= 1) return `$${grouped(p, 2)}`;
    if (p === 0) return "$0";
    const decimals = Math.min(10, Math.max(2, 3 - Math.floor(Math.log10(p))));
    return `$${p.toFixed(decimals)}`;
}

export function fmtLeverage(leverage: number): string {
    const r = Math.round(leverage * 10) / 10;
    return `${Number.isInteger(r) ? r.toFixed(0) : r.toFixed(1)}×`;
}

export function fmtPct(value: number, decimals = 2): string {
    return `${value.toFixed(decimals)}%`;
}

/** Round money for JSON (cents). */
export const cents = (x: number) => Math.round(x * 100) / 100;

const RISK_WORDS = ["very low", "low", "medium", "high", "very high"] as const;

/** Risk 1–5 as a word: "very low" … "very high". */
export function riskWord(risk: number): string {
    return RISK_WORDS[Math.min(5, Math.max(1, Math.round(risk))) - 1]!;
}

/**
 * The `read` lines: short plain-English sentences written by Claude Haiku from
 * a response's own numbers, checked by code before they ship.
 *
 * A line ships only if every number in it traces to an input number, it has
 * no advice language and no vendor names. If the key is missing, the model
 * refuses, times out, or any line fails, the whole set falls back to
 * deterministic template sentences built from the same facts.
 */

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { createHash } from "node:crypto";
import * as z from "zod/v4";
import config from "../config.js";
import { logger } from "../logger.js";
import { TtlCache } from "./http.js";
import { checkLine, numbersIn, stringsIn } from "./number-trace.js";

const log = logger.child({ module: "intel-read" });

export type ReadTopic = "wallet" | "market";

export interface ReadRequest {
    topic: ReadTopic;
    /** Pre-rounded numbers (and labels) the sentences may use. */
    facts: Record<string, unknown>;
    count: number;
    /** Deterministic sentences from the same facts. */
    fallback: () => string[];
}

export interface ReadResult {
    lines: string[];
    source: "model" | "template";
}

/** Anything that can turn facts into candidate lines (Claude in prod, fakes in tests). */
export interface LineWriter {
    readonly available: boolean;
    write(topic: ReadTopic, facts: Record<string, unknown>, count: number): Promise<string[] | null>;
}

const SYSTEM_PROMPT = `You write the short "read" lines on a crypto trading app's report card.

You get a JSON object of facts and a number N. Write exactly N sentences that a retail trader can take in at a glance. Each sentence states one fact or one risk from the facts.

Rules:
- Use only numbers that appear in the facts. Write them as given; you may drop trailing zeros and add "$", "%", "x" or a minus sign. Never compute new numbers: no sums, differences, ratios, multiples or averages.
- No advice or predictions. Never write "should", "must", "recommend", "buy", "sell now", or tell the reader what to do. Describe; the reader decides.
- Do not name exchanges, data providers or AI models. Say "perps" or "spot" instead.
- Do not include wallet addresses.
- Plain words, at most 25 words per sentence, no emoji, no exclamation marks.
- If a fact is null it is unknown: do not mention it as zero.

Return JSON: {"lines": ["...", "..."]}`;

const LinesSchema = z.object({ lines: z.array(z.string()) });

export class ClaudeLineWriter implements LineWriter {
    private client: Anthropic | null = null;

    constructor(
        private readonly apiKey = config.ANTHROPIC_API_KEY,
        private readonly model = config.INTEL_READ_MODEL
    ) {}

    get available(): boolean {
        return this.apiKey.length > 0;
    }

    async write(topic: ReadTopic, facts: Record<string, unknown>, count: number): Promise<string[] | null> {
        if (!this.available) return null;
        this.client ??= new Anthropic({ apiKey: this.apiKey, timeout: 12_000, maxRetries: 1 });
        const response = await this.client.messages.parse({
            model: this.model,
            // Haiku 5.5 thinks by default and thinking counts toward max_tokens.
            max_tokens: 2048,
            output_config: { effort: "low", format: zodOutputFormat(LinesSchema) },
            system: SYSTEM_PROMPT,
            messages: [
                {
                    role: "user",
                    content: `Topic: ${topic === "wallet" ? "a trader's record" : "a perps market before copying a trade"}\nN = ${count}\nFacts:\n${JSON.stringify(facts, null, 2)}`,
                },
            ],
        });
        if (response.stop_reason === "refusal") {
            log.warn({ topic, category: response.stop_details?.category }, "read lines refused");
            return null;
        }
        if (response.stop_reason === "max_tokens") return null;
        return response.parsed_output?.lines ?? null;
    }
}

/** Strings in the facts that contain digits (symbols like "1INCH"). */
function digitTerms(facts: Record<string, unknown>): string[] {
    return stringsIn(facts).filter((s) => /\d/.test(s));
}

export function validateLines(lines: string[] | null, facts: Record<string, unknown>, count: number): string[] | null {
    if (!lines || lines.length !== count) return null;
    const allowed = numbersIn(facts);
    const strip = digitTerms(facts);
    for (const line of lines) {
        const check = checkLine(line, allowed, strip);
        if (!check.ok) {
            log.info({ line, problems: check.problems }, "read line rejected");
            return null;
        }
    }
    return lines.map((l) => l.trim());
}

export class ReadLineService {
    private readonly cache = new TtlCache(2000);

    constructor(private readonly writer: LineWriter = new ClaudeLineWriter()) {}

    async lines(req: ReadRequest): Promise<ReadResult> {
        const template = (): ReadResult => ({ lines: req.fallback().slice(0, req.count), source: "template" });
        if (!this.writer.available) return template();

        const key = createHash("sha256")
            .update(JSON.stringify([req.topic, req.count, req.facts]))
            .digest("hex");
        try {
            const written = await this.cache.get(key, 10 * 60_000, async () => {
                const raw = await this.writer.write(req.topic, req.facts, req.count);
                return validateLines(raw, req.facts, req.count);
            });
            return written ? { lines: written, source: "model" } : template();
        } catch (err) {
            log.warn({ topic: req.topic, err: err instanceof Error ? err.message : String(err) }, "read lines failed");
            return template();
        }
    }
}

export const readLines = new ReadLineService();

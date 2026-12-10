/**
 * Shared layer-4 robustness helpers for parsing LLM output into JSON arrays
 * (extract.ts atoms path AND cluster.ts consolidate path — same class of
 * failure, one shared implementation, never duplicated).
 *
 * 2026-12-09/10 incidents: the model echoed dispatch-tag style bracket
 * tokens present verbatim in the session data it was shown — "[source: sa8]"
 * at the start of an atoms response, "[project:<name>]" (a literal
 * coordinator-guard placeholder) at the start of a consolidation response —
 * followed by prose with no parseable JSON array at all.
 */
//
/**
 * Extract candidate JSON arrays from model output: full-width punctuation
 * normalized, bracket-balanced under string/escape awareness (never naively
 * first-[ to last-], which breaks when the model emits prose or a second
 * array after the JSON — "Unexpected non-whitespace character after JSON").
 */
export function extractJsonArrayCandidates(text: string): string[] {
	const normalized = text
		.replace(/[\uFF0C\u3001]/g, ",")
		.replace(/[\uFF1A]/g, ":")
		.replace(/[\uFF1B]/g, ";")
		.replace(/[\u201C\u201D]/g, '"')
		.replace(/[\u2018\u2019]/g, "'");
	const out: string[] = [];
	let i = normalized.indexOf("[");
	while (i !== -1) {
		let depth = 0;
		let inStr = false;
		let esc = false;
		for (let j = i; j < normalized.length; j++) {
			const ch = normalized[j];
			if (inStr) {
				if (esc) esc = false;
				else if (ch === "\\") esc = true;
				else if (ch === '"') inStr = false;
				continue;
			}
			if (ch === '"') inStr = true;
			else if (ch === "[") depth++;
			else if (ch === "]") {
				depth--;
				if (depth === 0) {
					out.push(normalized.slice(i, j + 1));
					break;
				}
			}
		}
		const next = normalized.indexOf("[", i + 1);
		i = next;
	}
	return out;
}

/**
 * Strict instruction appended to the retry call when the first attempt
 * produced no parseable JSON array.
 */
export const STRICT_JSON_RETRY_INSTRUCTION = "输出必须是纯 JSON 数组，不要任何散文或方括号标签";

/**
 * Leading square-bracket tag token, e.g. "[source: sa8]", "[project: foo]",
 * "[note: ...]" — bracket, tag word, colon, non-bracket chars, bracket.
 */
const LEADING_BRACKET_TAG = /^\[[^\[\]{}]*:[^\[\]{}]*\]\s*/;
const TRAILING_BRACKET_TAG = /\s*\[[^\[\]{}]*:[^\[\]{}]*\]$/;

/**
 * Strip leading/trailing square-bracket tag tokens and markdown fences from
 * raw model output before JSON extraction.
 */
export function stripBracketTagTokens(text: string): string {
	let t = text.trim();
	t = t.replace(/^```[a-zA-Z]*\r?\n?/, "").replace(/\r?\n?```\s*$/, "").trim();
	while (LEADING_BRACKET_TAG.test(t)) t = t.replace(LEADING_BRACKET_TAG, "").trim();
	let m = TRAILING_BRACKET_TAG.exec(t);
	while (m) {
		t = t.slice(0, m.index).trim();
		m = TRAILING_BRACKET_TAG.exec(t);
	}
	return t;
}

/**
 * True when the output contains bracket-tag tokens ("[word: ...]") mimicking
 * the dispatch-tag style of the session data. Only meaningful when no valid
 * JSON array could be extracted.
 */
export function looksLikeTagProse(text: string): boolean {
	return /\[[^\[\]{}]*:[^\[\]{}]*\]/.test(text);
}

/** Parse-failure marker attached to errors from the JSON extraction stage. */
export type LlmParseError = Error & { tagProse?: boolean; parseFailure?: boolean };

export function parseError(message: string, tagProse: boolean): LlmParseError {
	const err = new Error(message) as LlmParseError;
	err.tagProse = tagProse;
	err.parseFailure = true;
	return err;
}

/** True when an error came from the JSON extraction stage (retry-eligible). */
export function isParseFailure(err: unknown): boolean {
	return (err as LlmParseError | null)?.parseFailure === true;
}

/**
 * The self-describing degrade message for a tag-prose shaped output that
 * survived the strict retry — the next incident self-attributes.
 */
export function tagProseDegradeMessage(): string {
	return "non-json output (tag-prose shape), retried once, still invalid";
}

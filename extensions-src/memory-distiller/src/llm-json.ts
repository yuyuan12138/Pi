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
 * produced no parseable JSON array (2026-12-14 relapse: append the explicit
 * English nudge too — the model ignored prose-level instructions entirely;
 * 2026-12-14 third relapse: additionally forbid echoing the INPUT-side
 * TAG-TOKENS and include one inline positive example of the expected shape —
 * the model kept mimicking the dispatch-brief bracket tags it was shown).
 */
export const STRICT_JSON_RETRY_INSTRUCTION =
	"重要：你的整个回复必须且只能是一个 JSON 数组，不要任何散文、代码围栏或方括号标签——绝不要回显输入里出现的形如 [project: x]、[role: coder]、[source: sa8] 的方括号元数据标签，它们是元数据不是输出格式。正例（期望的唯一形状）：由 {\"kind\":\"decision\",\"claim\":\"...\",\"evidence\":\"...\",\"sources\":[1]} 这样的对象组成的数组。\n" +
	"IMPORTANT: the ENTIRE output must be ONLY a JSON array — no prose, no code fences, and NEVER echo square-bracket metadata tags like [project: x] or [source: sa8] seen in the input. Positive example of the exact expected shape: [{\"kind\":\"decision\",\"claim\":\"...\",\"evidence\":\"...\",\"sources\":[1]}]";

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
 * Short bracketed NON-JSON tokens: enumerated tags like "[A1]", "[B2]",
 * "[note-3]" — no quotes, no braces, short body, so a real JSON array or
 * object literal can never match. (2026-12-14 relapse shape.)
 */
const SHORT_BRACKET_TOKEN = /\[[^\[\]{}"'\n]{1,24}\]/;

/**
 * True when the output contains bracket-tag tokens ("[word: ...]", "[A1]")
 * mimicking the dispatch-tag/enumeration style of the session data. Only
 * meaningful when no valid JSON array could be extracted.
 */
export function looksLikeTagProse(text: string): boolean {
	return /\[[^\[\]{}]*:[^\[\]{}]*\]/.test(text) || SHORT_BRACKET_TOKEN.test(text);
}

/**
 * Remove every short bracketed non-JSON token ([A1], [B2], [source: x] …)
 * from the text. LAYER-5 FALLBACK ONLY: called after the primary extraction
 * failed, so a valid JSON array (which would have parsed already) is never
 * mangled — and quoted/braced bodies are excluded by the pattern itself.
 */
export function scrubShortBracketTokens(text: string): string {
	return text.replace(new RegExp(SHORT_BRACKET_TOKEN.source, "g"), " ");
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
 * survived the strict retry — the next incident self-attributes
 * (2026-12-14 format: no raw JSON.parse text ever reaches degradedReason).
 */
export function tagProseDegradeMessage(): string {
	return "no-json-array: output was bracketed-tag prose, retried once, still invalid";
}

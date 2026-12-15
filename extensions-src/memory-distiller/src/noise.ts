/**
 * Guard-denial / interstitial noise filter (input-side fix, 2026-12-11).
 *
 * Live loop closed today: pi-coordinator-guard denial messages (containing
 * literal placeholder strings like "[project:<name>]" or "[source: sa...]")
 * landed in session JSONL; the LLM echoed the bracket-tag prose verbatim, the
 * hardened parse ladder degraded correctly, but EVERY idle-distill run still
 * burned tokens on unparsable output. Root cause of the waste is feeding the
 * noise to the model at all — so drop it BEFORE the LLM sees it.
 *
 * Conservative on purpose: a candidate is noise only when it LOOKS like the
 * machine-generated denial/interstitial shape — a bracket-tag placeholder at
 * the head, or the exact guard denial phrasing. Real observations starting
 * with a genuine tag (e.g. a commit subject "[project:piagents] fix(...)")
 * never match, because placeholder detection requires an obviously
 * non-real value (angle brackets, dots-only, sa… ellipsis).
 */

/** Bracket-tag placeholder at the head of a line, e.g. "[project:<name>]", "[source: sa...]". */
const PLACEHOLDER_TAG_HEAD =
	/^\[(?:project|source|role|note)\s*:\s*(?:<[^[\]]*>|\.{3}|sa\.{3}|<name>)[^[\]]*\]/i;

/** Machine denial phrasings (verbatim heads, from the two polluting sources). */
const DENIAL_PHRASE_HEADS: RegExp[] = [
	/^pi-coordinator-guard \(enforce\)/i,
	/^pi-superagent role gate:/i,
];

/**
 * INPUT-side TAG-TOKEN scrubber (2026-12-14 third round of the pollution loop).
 *
 * The output-side ladder (bracket-token scrub + strict retry, ad31365) works,
 * but the model keeps mimicking the INPUT: coordinator dispatch briefs carry
 * literal square-bracket metadata tokens ("[project:piagents]", "[role:coder]",
 * "[source: sa1]") that land in session JSONL and are fed to the LLM verbatim,
 * so it echoes tag format instead of JSON. Metadata is not content — rewrite
 * the tokens to a neutral bracket-free form BEFORE any LLM call.
 *
 * Conservative on purpose: only enumerated metadata tag words with a colon
 * match. Code fences and whole JSON blocks are passed through untouched, so
 * legitimate bracketed content (commit subjects inside fences, JSON payloads)
 * is never mangled.
 */

/** Metadata tag token: "[project: x]", "[source:sa8]", "[role: coder]" … */
const TAG_TOKEN =
	/\[(?:project|role|source|note|session|agent|model|cwd|branch)\s*:[^\[\]\n]{0,120}\]/gi;

function isWholeJsonBlock(segment: string): boolean {
	const t = segment.trim();
	return t.length > 0 && /^[{\[]/.test(t) && /[}\]]$/.test(t);
}

/**
 * Strip TAG-TOKENS from one fence-free segment. A segment that is entirely a
 * JSON block ({...} or [...]) is left untouched — JSON content is data, not
 * prompt mimicry bait.
 */
function scrubSegment(segment: string): string {
	if (isWholeJsonBlock(segment)) return segment;
	return segment.replace(TAG_TOKEN, " ").replace(/ {2,}/g, " ").replace(/\n /g, "\n");
}

/**
 * Rewrite TAG-TOKENS to bracket-free form in candidate text before the LLM
 * sees it. Fence-aware: code fence bodies (```…```) are never touched; whole
 * JSON blocks are never touched. Everything else loses its bracketed metadata
 * tags (e.g. "[project:piagents] fix the bug" → "fix the bug").
 */
export function scrubInputTagTokens(text: string): string {
	if (typeof text !== "string" || !TAG_TOKEN.test(text)) return text;
	TAG_TOKEN.lastIndex = 0; // 'g' flag + .test above: reset before reuse
	// Split on fences: even-index segments are outside fences, odd inside.
	const parts = text.split(/```[a-zA-Z]*\r?\n|\r?\n?```/);
	return parts
		.map((seg, i) => (i % 2 === 1 ? seg : scrubSegment(seg)))
		.join("")
		.trim();
}

/** True when the text's first non-empty line is guard-denial/interstitial noise. */
export function isGuardDenialNoise(text: string): boolean {
	if (typeof text !== "string") return false;
	const firstLine = text
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	if (!firstLine) return false;
	return DENIAL_PHRASE_HEADS.some((re) => re.test(firstLine)) || PLACEHOLDER_TAG_HEAD.test(firstLine);
}

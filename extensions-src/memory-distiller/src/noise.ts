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

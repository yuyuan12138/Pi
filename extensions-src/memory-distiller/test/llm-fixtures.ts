/** Fake streamSimple factories for orchestration tests (kept out of helpers.ts so loader tests stay side-effect free). */
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { CRED_FIXTURE_TEXT } from "./helpers.js";

export { CRED_FIXTURE_TEXT };

function message(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions" as AssistantMessage["api"],
		provider: "test",
		model: "test-model",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } as AssistantMessage["usage"],
		stopReason,
		timestamp: Date.now(),
	};
}

export const GOOD_LLM_JSON = `[
	{"kind":"decision","claim":"The distiller writes atoms only after dedup and credential screening pass.","evidence":"after dedup","sources":[1]},
	{"kind":"preference","claim":"We prefer watermarked incremental reads so repeated runs never re-read old deltas.","evidence":"","sources":[2]}
]`;

export function fakeStreamSimpleFactory(opts?: { mode?: "good" | "garbage" | "error" }) {
	const mode = opts?.mode ?? "good";
	return () => {
		const stream = createAssistantMessageEventStream();
		if (mode === "good") stream.end(message(GOOD_LLM_JSON));
		else if (mode === "garbage") stream.end(message("no json here at all"));
		else stream.end(message(GOOD_LLM_JSON, "error"));
		return stream;
	};
}

export const GOOD_CONSOLIDATE_JSON = `[
	{"title":"Watermarked incremental reads","summary":"Distillation reads each session delta exactly once via per-file byte offsets.","atoms":[1,2],"contradictions":[]},
	{"title":"Storage backend","summary":"Conflicting claims about the storage backend exist.","atoms":[3,4],"contradictions":[{"atoms":[3,4],"subject":"storage backend","note":"conflicting claims on the same subject"}]}
]`;

/** 2026-12-10 incident shape: the model echoed a coordinator-guard placeholder tag. */
export const TAG_PROSE_CONSOLIDATE = "[project:<name>] coordinator-guard denial notes, no structured clusters follow.";

/** 2026-12-14 relapse shape: short enumerated bracket tags, no colon, no JSON. */
export const ENUMERATION_PROSE_CONSOLIDATE = "[A1] clustering prose [B2] more prose, no JSON anywhere.";

export function fakeConsolidateStreamFactory(opts?: { mode?: "good" | "garbage" | "error" | "tag-prose" | "enumeration-prose" }) {
	const mode = opts?.mode ?? "good";
	return () => {
		const stream = createAssistantMessageEventStream();
		if (mode === "good") stream.end(message(GOOD_CONSOLIDATE_JSON));
		else if (mode === "garbage") stream.end(message("I refuse to produce json"));
		else if (mode === "tag-prose") stream.end(message(TAG_PROSE_CONSOLIDATE));
		else if (mode === "enumeration-prose") stream.end(message(ENUMERATION_PROSE_CONSOLIDATE));
		else stream.end(message(GOOD_CONSOLIDATE_JSON, "error"));
		return stream;
	};
}

/** Serves one response per call in sequence (last one repeats); records system prompts. */
export function fakeSequentialConsolidateStreamFactory(texts: string[]) {
	const prompts: string[] = [];
	let calls = 0;
	const factory = (_model: unknown, context: { systemPrompt?: string }) => {
		prompts.push(context.systemPrompt ?? "");
		const stream = createAssistantMessageEventStream();
		stream.end(message(texts[Math.min(calls, texts.length - 1)]!));
		calls++;
		return stream;
	};
	return { factory, prompts, callCount: () => calls };
}

export const GOOD_PROFILE_MARKDOWN = `Here is the profile:\n\n# User profile\n- Language: deliverables in English unless asked otherwise\n- Style: concise chat messages, one question at a time\n- Workflow: dispatch work to subagents; the user decides acceptance`;

export function fakeProfileStreamFactory(opts?: { mode?: "good" | "garbage" | "error" }) {
	const mode = opts?.mode ?? "good";
	return () => {
		const stream = createAssistantMessageEventStream();
		if (mode === "good") stream.end(message(GOOD_PROFILE_MARKDOWN));
		else if (mode === "garbage") stream.end(message("no usable content here"));
		else stream.end(message(GOOD_PROFILE_MARKDOWN, "error"));
		return stream;
	};
} 

/**
 * Synthetic replay of the 2026-12-14 third pollution round: coordinator
 * dispatch briefs carrying literal TAG-TOKENS ("[project:piagents]",
 * "[role:coder]", "[source: sa2]") entered session JSONL and were fed to the
 * distiller LLM verbatim, so it echoed bracket-tag prose instead of JSON
 * (degradedReason "no-json-array: output was bracketed-tag prose …").
 *
 * Asserts the INPUT-side fix: the prompt the LLM receives no longer contains
 * any TAG-TOKEN, while a realistic full-size candidate still yields atoms.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { runDistillation } from "../src/distill.js";
import { writeFixtureSession } from "./helpers.js";

/** A realistic full-size dispatch brief as it lands in session JSONL. */
const DISPATCH_BRIEF = `[project:piagents] [role:coder] Fix the memory-distiller's recurring bracket-tag-prose output at the INPUT side. The installed copy lives at ~/.pi/agent/extensions/memory-distiller — rsync src/ after the fix and keep the vitest suite green. [source: sa2] Verified from state.json lastRun: the output-side ladder (bracket-token scrub + strict retry, commit ad31365) works, but the model keeps mimicking the INPUT because coordinator dispatch briefs carry literal square-bracket metadata tokens that enter session JSONL and are fed to the distiller LLM verbatim.`;

const OBS_TEXT =
	"Decision: the memory-distiller must sanitize TAG-TOKENS from candidate text before any LLM call, because metadata is not content and the model echoes bracket syntax instead of emitting JSON.";

function captureFirstPromptAndReply(text: string) {
	const seen: { system?: string; user?: string } = {};
	const streamSimple = (_model: unknown, context: { systemPrompt?: string; messages: Array<{ role: string; content: string }> }) => {
		seen.system = context.systemPrompt;
		seen.user = context.messages.map((m) => m.content).join("\n");
		const message: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "text",
					text: '[{"kind":"decision","claim":"The distiller sanitizes TAG-TOKENS from candidate text before any LLM call.","evidence":"metadata is not content","sources":[1]}]',
				},
			],
			api: "openai-completions" as AssistantMessage["api"],
			provider: "test",
			model: "test-model",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } as AssistantMessage["usage"],
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const stream = createAssistantMessageEventStream();
		stream.end(message);
		return stream;
	};
	return { streamSimple, seen };
}

describe("synthetic replay: dispatch-brief TAG-TOKENS never reach the LLM prompt", () => {
	it("the full pipeline scrubs TAG-TOKENS from the prompt and still extracts atoms", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "distiller-replay-"));
		const sessionDir = path.join(dir, "sessions");
		writeFixtureSession(sessionDir, "s1.jsonl", {
			compactions: [
				{
					id: "comp1",
					timestamp: "2026-11-13T09:02:00.000Z",
					observations: [
						{ id: "brief1", content: DISPATCH_BRIEF, timestamp: "2026-11-13 09:01" },
						{ id: "obs1", content: OBS_TEXT, timestamp: "2026-11-13 09:02" },
					],
				},
			],
		});
		const { streamSimple, seen } = captureFirstPromptAndReply(DISPATCH_BRIEF);
		const stats = await runDistillation(
			{
				cwd: "/tmp/Fake_Project",
				sessionDir,
				kbRoot: path.join(dir, "kb"),
				statePath: path.join(dir, "state.json"),
				model: { id: "test-model" } as never,
				modelRegistry: { streamSimple: streamSimple as never, hasConfiguredAuth: () => true },
				log: () => {},
			},
			{ dryRun: true, trigger: "idle-debounce" },
		);

		expect(stats.llmUsed).toBe(true);
		expect(stats.degradedReason).toBe(null);
		expect(seen.user).toBeDefined();
		// No TAG-TOKEN of any kind survives into the prompt…
		expect(seen.user).not.toMatch(/\[(?:project|role|source|note|session|agent|model|cwd|branch)\s*:/i);
		// …but the actual observation content is fully preserved.
		expect(seen.user).toContain("Fix the memory-distiller's recurring bracket-tag-prose output");
		expect(seen.user).toContain("rsync src/ after the fix");
		expect(seen.user).toContain(OBS_TEXT);
		// And the run still produced an atom (no degrade to rules).
		expect(stats.extracted).toBe(1);
	});

	it("the strict retry prompt forbids echoing tags and includes a positive JSON example", async () => {
		const { STRICT_JSON_RETRY_INSTRUCTION } = await import("../src/llm-json.js");
		expect(STRICT_JSON_RETRY_INSTRUCTION).toMatch(/ONLY a JSON array/);
		expect(STRICT_JSON_RETRY_INSTRUCTION).toMatch(/NEVER echo square-bracket metadata tags/);
		expect(STRICT_JSON_RETRY_INSTRUCTION).toContain('[{"kind":"decision","claim":"...","evidence":"...","sources":[1]}]');
	});
});

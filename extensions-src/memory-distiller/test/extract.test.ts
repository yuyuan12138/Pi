import { describe, expect, it } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
	atomIdFor,
	buildBlocksText,
	claimHash,
	llmExtractAtoms,
	normalizeClaim,
	parseLlmAtoms,
	ruleExtractAtoms,
} from "../src/extract.js";
import type { Candidate, AtomDraft } from "../src/types.js";

function candidate(text: string, ids: string[], source: Candidate["source"] = "compaction-observation"): Candidate {
	return { text, sourceEntryIds: ids, sessionUuid: "sess-1", rawTimestamp: undefined, source };
}

function fakeStream(text: string, stopReason: AssistantMessage["stopReason"] = "stop") {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions" as AssistantMessage["api"],
		provider: "test",
		model: "test-model",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } as AssistantMessage["usage"],
		stopReason,
		timestamp: Date.now(),
	};
	const stream = createAssistantMessageEventStream();
	stream.end(message);
	return () => stream;
}

const VALID_LLM_JSON = `[
  {"kind":"decision","claim":"The atoms file format is append-only JSONL with per-line provenance ids.","evidence":"atoms are append-only","sources":[1]},
  {"kind":"preference","claim":"Users prefer watermarked incremental reads over full rescans.","evidence":"","sources":[1,2]}
]`;

describe("parseLlmAtoms (validation + provenance discipline)", () => {
	const candidates = [candidate("text one", ["id-a", "id-b"]), candidate("text two", ["id-c"])];

	it("parses valid output and unions provenance across merged blocks", () => {
		const drafts = parseLlmAtoms(VALID_LLM_JSON, candidates);
		expect(drafts).toHaveLength(2);
		expect(drafts[0]!.kind).toBe("decision");
		expect(drafts[0]!.sourceEntryIds).toEqual(["id-a", "id-b"]);
		expect(drafts[1]!.sourceEntryIds.sort()).toEqual(["id-a", "id-b", "id-c"]);
		expect(drafts.every((d) => d.origin === "llm")).toBe(true);
	});

	it("tolerates code fences and prose around the JSON array", () => {
		const drafts = parseLlmAtoms(`Sure! Here are the atoms:\n\`\`\`json\n${VALID_LLM_JSON}\n\`\`\`\nDone.`, candidates);
		expect(drafts).toHaveLength(2);
	});

	it("drops atoms with invalid kinds, empty claims, or out-of-range sources", () => {
		const bad = `[
			{"kind":"vibe","claim":"An invalid kind must never survive validation here.","sources":[1]},
			{"kind":"decision","claim":"","sources":[1]},
			{"kind":"decision","claim":"Out of range sources mean provenance cannot resolve at all.","sources":[99]},
			{"kind":"decision","claim":"A claim that is far too long. ${"x".repeat(700)}","sources":[1]}
		]`;
		expect(parseLlmAtoms(bad, candidates)).toHaveLength(0);
	});

	it("drops atoms without sources when several candidates exist (provenance is mandatory)", () => {
		const noSources = `[{"kind":"decision","claim":"A claim without sources cannot be provenance-checked properly."}]`;
		expect(parseLlmAtoms(noSources, candidates)).toHaveLength(0);
	});

	it("falls back to the single candidate when only one exists", () => {
		const one = [candidate("only text", ["solo-id"])];
		const drafts = parseLlmAtoms(`[{"kind":"work_fact","claim":"Single-candidate provenance falls back correctly here."}]`, one);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.sourceEntryIds).toEqual(["solo-id"]);
	});

	it("throws on output with no JSON array (caller degrades)", () => {
		expect(() => parseLlmAtoms("no json here", candidates)).toThrow(/no JSON array/);
	});
});

describe("llmExtractAtoms (provider-neutral call via injected streamSimple)", () => {
	const candidates = [candidate("observation text for the model", ["id-1"])];

	it("returns drafts on a well-formed response", async () => {
		const drafts = await llmExtractAtoms(candidates, {
			model: { provider: "test", id: "test-model" } as any,
			streamSimple: fakeStream(VALID_LLM_JSON) as any,
		});
		expect(drafts).toHaveLength(2);
		expect(drafts[0]!.origin).toBe("llm");
	});

	it("throws on garbage output (degrade path)", async () => {
		await expect(
			llmExtractAtoms(candidates, {
				model: {} as any,
				streamSimple: fakeStream("complete nonsense") as any,
			}),
		).rejects.toThrow(/no JSON array/);
	});

	describe("layer 5: bracketed-tag enumeration relapse (2026-12-14 regressions)", () => {
		const RELAPSE = "[A1] some prose about atoms [B2] more prose, no JSON at all.";

		it("(repro) [A1]-style enumeration with no JSON never surfaces a raw JSON.parse message", () => {
			try {
				parseLlmAtoms(RELAPSE, candidates);
				throw new Error("should have thrown");
			} catch (e) {
				const msg = (e as Error).message;
				expect(msg).toBe("no-json-array: output was bracketed-tag prose, retried once, still invalid");
				expect(msg).not.toContain("Unexpected token");
				expect((e as { tagProse?: boolean }).tagProse).toBe(true);
			}
		});

		it("(a) scrub preserves a valid array: tag prefix + JSON with [1,2] sources parses", () => {
			const one = [candidate("only text", ["solo-id"])];
			const drafts = parseLlmAtoms(
				`[A1] findings follow.\n[{"kind":"work_fact","claim":"Scrubbing never mangles real JSON arrays with numeric sources.","sources":[1]}]`,
				one,
			);
			expect(drafts).toHaveLength(1);
		});

		it("(b) relapse output triggers exactly ONE strict retry; valid JSON on retry succeeds", async () => {
			const seq = {
				calls: 0,
				prompts: [] as string[],
				factory: (_m: unknown, ctx: { systemPrompt?: string }) => {
					seq.prompts.push(ctx.systemPrompt ?? "");
					const texts = [RELAPSE, VALID_LLM_JSON];
					return fakeStream(texts[Math.min(seq.calls, texts.length - 1)]!)();
				},
			};
			// wrap so calls increments after stream creation
			const wrapped = (m: unknown, c: any, o: any) => {
				const s = seq.factory(m, c);
				seq.calls++;
				void o;
				return s;
			};
			const drafts = await llmExtractAtoms(candidates, {
				model: {} as any,
				streamSimple: wrapped as any,
			});
			expect(drafts).toHaveLength(2);
			expect(seq.calls).toBe(2);
			expect(seq.prompts[1]).toContain("output ONLY the JSON array");
		});

		it("(c) relapse on both attempts → self-describing degrade, never raw token message", async () => {
			await expect(
				llmExtractAtoms(candidates, {
					model: {} as any,
					streamSimple: fakeStream(RELAPSE) as any,
				}),
			).rejects.toThrow(/^no-json-array: output was bracketed-tag prose, retried once, still invalid$/);
		});
	});

	describe("layer 4: bracket-tag robustness (2026-12-09 regressions)", () => {
		const TAG_PROSE = "[source: sa8] source: sa8 session compaction observation\n[project: piagents] no structured atoms available here.";

		it("(b) bracket tag followed by a valid JSON array extracts WITHOUT retry", async () => {
			let calls = 0;
			const counting = () => {
				calls++;
				return fakeStream(`[source: sa8]\n${VALID_LLM_JSON}`)();
			};
			const drafts = await llmExtractAtoms(candidates, {
				model: {} as any,
				streamSimple: counting as any,
			});
			expect(drafts).toHaveLength(2);
			expect(drafts[0]!.origin).toBe("llm");
			expect(calls).toBe(1); // no retry needed
		});

		it("(a) tag-prose output with no JSON triggers exactly ONE strict retry, then succeeds", async () => {
			const modes = [TAG_PROSE, VALID_LLM_JSON];
			const prompts: string[] = [];
			let calls = 0;
			const twoPhase = (_model: unknown, context: { systemPrompt?: string }) => {
				prompts.push(context.systemPrompt ?? "");
				calls++;
				return fakeStream(modes[Math.min(calls - 1, modes.length - 1)]!)();
			};
			const drafts = await llmExtractAtoms(candidates, {
				model: {} as any,
				streamSimple: twoPhase as any,
			});
			expect(drafts).toHaveLength(2);
			expect(calls).toBe(2);
			expect(prompts[1]).toContain("输出必须是纯 JSON 数组");
		});

		it("(c) retry also garbage → self-describing tag-prose diagnostic", async () => {
			await expect(
				llmExtractAtoms(candidates, {
					model: {} as any,
					streamSimple: fakeStream(TAG_PROSE) as any,
				}),
			).rejects.toThrow(/no-json-array: output was bracketed-tag prose, retried once, still invalid/);
		});

		it("parseLlmAtoms strips tag tokens; plain prose failure stays untagged", () => {
			// Raw parse error at the parser level, but flagged as tag-prose;
			// llmExtractAtoms converts it to the self-describing diagnostic.
			expect(() => parseLlmAtoms(TAG_PROSE, candidates)).toThrow(/no-json-array: output was bracketed-tag prose/);
			const err = (() => {
				try {
					parseLlmAtoms(TAG_PROSE, candidates);
				} catch (e) {
					return e as Error & { tagProse?: boolean };
				}
			})();
			expect(err?.tagProse).toBe(true);
			try {
				parseLlmAtoms("plain prose, no brackets", candidates);
				throw new Error("should have thrown");
			} catch (e) {
				expect((e as { tagProse?: boolean }).tagProse).toBe(false);
			}
		});
	});

	it("throws on error stopReason (degrade path)", async () => {
		await expect(
			llmExtractAtoms(candidates, {
				model: {} as any,
				streamSimple: fakeStream(VALID_LLM_JSON, "error") as any,
			}),
		).rejects.toThrow(/stopReason=error/);
	});

	it("times out a hung stream and aborts it (bounded call)", async () => {
		// A stream that is created but never ended: result() never settles.
		const hung = createAssistantMessageEventStream();
		await expect(
			llmExtractAtoms(candidates, {
				model: {} as any,
				streamSimple: (() => hung) as any,
				timeoutMs: 120,
			}),
		).rejects.toThrow(/timeout/);
	}, 5000);
});

describe("ruleExtractAtoms (no-LLM degrade; selection never fabrication)", () => {
	it("gates sentences by keyword and keeps the claim verbatim from the source", () => {
		const candidates = [
			candidate(
				"Decision: we will use SQLite for the index. The weather in Lisbon is nice today. We prefer append-only files for audit trails.",
				["id-9"],
			),
		];
		const drafts = ruleExtractAtoms(candidates);
		expect(drafts).toHaveLength(2);
		const full = candidates[0]!.text;
		for (const d of drafts) {
			expect(full).toContain(d.claim); // fabrication-free: claim is a substring
			expect(d.origin).toBe("rule");
			expect(d.sourceEntryIds).toEqual(["id-9"]);
		}
		expect(drafts.map((d) => d.kind).sort()).toEqual(["decision", "preference"]);
	});

	it("yields nothing for text without any trigger pattern", () => {
		expect(ruleExtractAtoms([candidate("An utterly ordinary sentence about the weather and lunch plans.", ["id-1"])])).toHaveLength(0);
	});
});

describe("dedup keys (content hash)", () => {
	it("hash is insensitive to case and whitespace; id is stable per project+hash", () => {
		const h1 = claimHash("Atoms Are  Append-Only");
		const h2 = claimHash("atoms are append-only");
		expect(h1).toBe(h2);
		expect(atomIdFor("piagents", h1)).toBe(atomIdFor("piagents", h2));
		expect(atomIdFor("piagents", h1)).not.toBe(atomIdFor("other", h1));
		expect(atomIdFor("piagents", h1)).toMatch(/^[0-9a-f]{12}$/);
		expect(normalizeClaim("  A   B\tC ")).toBe("a b c");
	});

	it("identical claims across runs collapse to one draft hash (dedup precondition)", () => {
		const drafts: AtomDraft[] = ruleExtractAtoms([
			candidate("Decision: we will use SQLite for the index.", ["id-1"]),
			candidate("decision: we will use SQLite for the index.", ["id-2"]),
		]);
		expect(drafts).toHaveLength(2);
		const hashes = new Set(drafts.map((d) => claimHash(d.claim)));
		expect(hashes.size).toBe(1); // same content → same hash → dedup collapses on write
	});
});

describe("buildBlocksText", () => {
	it("numbers blocks and carries provenance ids into the prompt", () => {
		const text = buildBlocksText([candidate("alpha content", ["x1"]), candidate("beta content", ["y1", "y2"])]);
		expect(text).toContain("[1] (compaction-observation, entry_ids=x1)");
		expect(text).toContain("[2] (compaction-observation, entry_ids=y1,y2)");
		expect(text).toContain("alpha content");
	});
});

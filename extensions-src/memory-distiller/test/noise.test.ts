/** Unit tests for the guard-denial noise filter (2026-12-11 input-side fix). */
import { describe, expect, it } from "vitest";
import { isGuardDenialNoise, scrubInputTagTokens } from "../src/noise.js";

describe("isGuardDenialNoise", () => {
	it("flags guard denial messages (the live 2026-12-11 polluters)", () => {
		expect(isGuardDenialNoise("pi-coordinator-guard (enforce): subagent_spawn is missing the required project tag.")).toBe(true);
		expect(isGuardDenialNoise("pi-superagent role gate: dispatch denied — no role token at task head.")).toBe(true);
	});

	it("flags content headed by a bracket-tag PLACEHOLDER", () => {
		expect(isGuardDenialNoise("[project:<name>] Prefix the task with the attributed project.")).toBe(true);
		expect(isGuardDenialNoise("[source: sa...] some echo")).toBe(true);
		expect(isGuardDenialNoise("[role: <role>] do it")).toBe(true);
		expect(isGuardDenialNoise("  \n [note:...] indented first line")).toBe(true);
	});

	it("does NOT flag real observations or genuine tags (conservative)", () => {
		expect(isGuardDenialNoise("[project:piagents] fix(distiller): filter guard-denial noise")).toBe(false);
		expect(isGuardDenialNoise("Decision: the distiller writes atoms only after dedup and credential screening pass.")).toBe(false);
		expect(isGuardDenialNoise("A later discussion quoted the message 'pi-coordinator-guard (enforce)' mid-sentence.")).toBe(false);
		expect(isGuardDenialNoise("")).toBe(false);
	});
});

describe("scrubInputTagTokens (2026-12-14 third-round input-side fix)", () => {
	it("strips project/role/source TAG-TOKENS wherever they appear", () => {
		expect(scrubInputTagTokens("[project:piagents] fix the distiller input path")).toBe("fix the distiller input path");
		expect(scrubInputTagTokens("[role: coder] Fix the memory-distiller recurring bracket-tag output")).toBe("Fix the memory-distiller recurring bracket-tag output");
		expect(scrubInputTagTokens("prior context [source: sa1] and more text after the tag")).toBe("prior context and more text after the tag");
	});

	it("strips similar metadata forms but leaves ordinary bracketed prose alone", () => {
		expect(scrubInputTagTokens("[session: abcd-123] worker finished its report")).toBe("worker finished its report");
		expect(scrubInputTagTokens("the array [1, 2] and a commit subject like [bugs] stay untouched")).toBe("the array [1, 2] and a commit subject like [bugs] stay untouched");
		expect(scrubInputTagTokens("no tags here at all")).toBe("no tags here at all");
		expect(scrubInputTagTokens("")).toBe("");
	});

	it("never mangles bracketed content inside code fences", () => {
		const text = "[project:piagents] scrub me, but keep the fence:\n```bash\ngit commit -m \"[project:piagents] keep this subject\"\n```\n[role: coder] and me too";
		const out = scrubInputTagTokens(text);
		expect(out).not.toMatch(/\[project:piagents\] scrub me/);
		expect(out).toContain('git commit -m "[project:piagents] keep this subject"');
		expect(out).not.toMatch(/\[role: coder\]/);
	});

	it("never mangles whole JSON blocks", () => {
		const json = '{"note":"[project: x] inside json","items":["[role: coder]"]} ';
		expect(scrubInputTagTokens(json)).toBe(json.trim());
	});

	it("returns the input unchanged when no tag token exists (identity fast path)", () => {
		const text = "A perfectly normal observation about watermarked incremental reads in the distiller.";
		expect(scrubInputTagTokens(text)).toBe(text);
	});
});

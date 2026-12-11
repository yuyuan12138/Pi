/** Unit tests for the guard-denial noise filter (2026-12-11 input-side fix). */
import { describe, expect, it } from "vitest";
import { isGuardDenialNoise } from "../src/noise.js";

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

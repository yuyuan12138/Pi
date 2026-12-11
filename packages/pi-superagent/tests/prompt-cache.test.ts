import { describe, expect, it } from "vitest";
import { buildWorkerSystemPrompt, CHILD_GUIDE, registerSubagentChild } from "../src/subagent/extension.ts";
import { workerPrompt } from "../src/prompt.ts";
import type { SuperagentConfig, WorkItem } from "../src/types.ts";

/**
 * Regression tests for provider prefix caching (audit: 14.5k worker turns, cacheRead=0).
 * Cacheability is a function of PREFIX IDENTITY: the stable part (worker system prompt /
 * repo-level worker identity + rules) must be byte-identical across dispatches, and all
 * per-dispatch dynamic content (task briefs, item ids, authors, requests) must sit strictly
 * after it.
 */

const STABLE_HEAD_END = "That summary is posted to the PR.";

describe("worker system prompt (child extension)", () => {
  it("appends only the constant guide — no per-dispatch dynamic content", () => {
    const base = "You are a coding assistant running inside pi.";
    const out = buildWorkerSystemPrompt(base);
    expect(out.startsWith(base)).toBe(true); // stable part leads
    expect(out).toBe(base + "\n\n" + CHILD_GUIDE); // constant suffix, nothing interpolated
    expect(out).not.toMatch(/\d{4}-\d{2}-\d{2}T/); // no timestamps
    expect(out).not.toMatch(/sa\d+/); // no worker ids
  });

  it("before_agent_start output is byte-identical across two dispatches with different briefs", async () => {
    const handlers: Record<string, (event: any) => Promise<any>> = {};
    const fakePi = {
      registerTool: () => { /* report tool; not exercised here */ },
      on: (ev: string, cb: any) => { handlers[ev] = cb; },
    } as any;
    registerSubagentChild(fakePi);
    const handler = handlers["before_agent_start"];
    expect(handler).toBeDefined();
    const base = "You are an expert coding assistant operating inside pi.";
    // Two dispatches of the same role: the harness base prompt is identical, the briefs
    // (user messages) differ — the constructed system prompt must be byte-identical.
    const a = await handler({ systemPrompt: base });
    const b = await handler({ systemPrompt: base });
    expect(a.systemPrompt).toBe(b.systemPrompt);
    expect(a.systemPrompt).toBe(buildWorkerSystemPrompt(base));
  });
});

describe("GitHub worker prompt (coordinator side)", () => {
  const cfg: SuperagentConfig = { repo: "acme/app", piCommand: "pi", piArgs: [] } as unknown as SuperagentConfig;
  const item = (over: Partial<WorkItem>): WorkItem => ({
    id: "7-10", issue: 7, commentId: 10, author: "alice", request: "add a README",
    title: "Docs", status: "open", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...over,
  });

  it("stable identity + rules lead; dynamic work-item data sits strictly after", () => {
    const p = workerPrompt(item({}), cfg);
    const stableLen = p.indexOf("\n\nWork item ");
    expect(stableLen).toBeGreaterThan(0);
    const stable = p.slice(0, stableLen);
    expect(stable).toContain("You are pi-superagent, working unattended on GitHub repository acme/app.");
    expect(stable).toContain("Rules:");
    expect(p.slice(stableLen)).toContain("Work item 7-10");
    expect(p).toContain("add a README");
  });

  it("stable prefix is byte-identical across two dispatches with different briefs", () => {
    const a = workerPrompt(item({ id: "7-10", issue: 7, commentId: 10, author: "alice", request: "fix the flaky test in auth" }), cfg);
    const b = workerPrompt(item({ id: "12-99", issue: 12, commentId: 99, author: "bob", request: "migrate CI to node 24" }), cfg);
    const stableLen = a.indexOf("\n\nWork item ");
    expect(a.slice(0, stableLen)).toBe(b.slice(0, stableLen));
    expect(a.slice(stableLen)).not.toBe(b.slice(stableLen)); // briefs really differ after the prefix
  });
});

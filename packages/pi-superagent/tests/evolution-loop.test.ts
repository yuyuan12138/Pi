/**
 * Evolution loop (Pipes 1-4, DESIGN 2026-12-10 + user rulings):
 *   Pipe 1 — role-instance gate in SubagentManager.spawn (identity for every dispatch).
 *   Pipe 2 — experience-ledger injection into the TASK MESSAGE (never the system prompt).
 *   Pipe 3 — raw JSONL harvest line per terminal settle (records/dispatch-log.jsonl).
 *   Pipe 4 — mechanical rolling prune of experience.md with PROTECTED veto + prune audit.
 */
import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SubagentManager,
  deriveInstanceId,
  missingRoleError,
  parseSpawnRoleRequired,
  resolveRole,
  SPAWN_ROLE_ENV,
  ROLE_INHERIT_ENV,
  INSTANCE_ENV,
  AGENTS_HOME_ENV,
  resolveAgentsRoot,
} from "../src/subagent/manager.ts";
import {
  loadExperienceTail,
  rollExperienceLedger,
  parseExperienceEntries,
  ENV_FACT_RE,
  PROTECTED_MARKER,
  EXPERIENCE_CAP_BYTES,
} from "../src/subagent/experience.ts";
import { buildWorkerSystemPrompt, CHILD_GUIDE } from "../src/subagent/extension.ts";
import type { ChildLike, SpawnFn } from "../src/subagent/types.ts";

/** Fake `pi --mode rpc`: records every prompt it receives, then settles done. */
class FakePi extends EventEmitter implements ChildLike {
  out = new EventEmitter(); sent: any[] = [];
  stdin = { write: (s: string) => { for (const l of s.split("\n").filter(Boolean)) { const c = JSON.parse(l); this.sent.push(c); this.script(this, c); } return true; }, end: () => true };
  stdout = { on: (_e: "data", cb: (b: string) => void) => this.out.on("data", cb) };
  emitEv(ev: object) { this.out.emit("data", JSON.stringify(ev) + "\n"); }
  kill() { return true; }
  constructor(private script: (fp: FakePi, cmd: any) => void) { super(); }
}

const happy = (fp: FakePi, c: any) => {
  if (c.type === "prompt") setImmediate(() => {
    fp.emitEv({ type: "response", id: c.id, command: "prompt", success: true, data: {} });
    fp.emitEv({ type: "tool_execution_start", toolName: "report_to_parent", args: { status: "progress", summary: "working" } });
    fp.emitEv({ type: "agent_settled" });
  });
  if (c.type === "get_last_assistant_text") setImmediate(() => fp.emitEv({ type: "response", id: c.id, success: true, data: { text: "A final deliverable long enough to pass the settlement gate." } }));
};

const HEREDITY = ["PI_SPAWN_REQUIRE_ROLE", "PI_AGENT_ROLE", "PI_AGENT_INSTANCE", "PI_AGENTS_HOME", "PI_SUBAGENT_ID", "PI_SPAWN_DEPTH", "PI_SPAWN_CHAIN", "PI_SPAWN_BUDGET", "PI_SUBAGENT_MODEL", "PI_SPAWN_REQUIRE_PROJECT_TAG"] as const;

async function setup(script: (fp: FakePi, c: any) => void = happy, opts: {
  env?: Partial<Record<(typeof HEREDITY)[number], string | undefined>>;
  extra?: Partial<ConstructorParameters<typeof SubagentManager>[0]>;
  ledger?: string;   // experience.md content to pre-seed for the resolved role
  role?: string;     // role dir to seed (default "coder")
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "evo-"));
  const agentsRoot = join(dir, "instructions", "agents");
  const role = opts.role ?? "parent-role";
  if (opts.ledger !== undefined) {
    mkdirSync(join(agentsRoot, role, "records"), { recursive: true });
    writeFileSync(join(agentsRoot, role, "records", "experience.md"), opts.ledger, "utf8");
  }
  const envs: NodeJS.ProcessEnv[] = [];
  const prompts: string[] = [];
  const spawn: SpawnFn = (cmd, args, o) => {
    envs.push({ ...o.env });
    const fp = new FakePi((f, c) => { if (c.type === "prompt") prompts.push(String(c.message)); script(f, c); });
    return fp;
  };
  // Host snapshot BEFORE anything is touched (true hermetic restore target).
  const saved = HEREDITY.map((k) => [k, process.env[k]] as const);
  // Test-intended values: an explicit env entry wins (undefined = absent); otherwise apply the
  // defaults so the gate's normal supply path (inherited parent role) is active unless a test
  // explicitly scrubs it.
  const intended = new Map<string, string | undefined>();
  // Spawn-tree/lineage vars are scrubbed unless the test sets them explicitly (the host's
  // values would otherwise leak into depth/chain assertions).
  for (const k of HEREDITY) intended.set(k, k in (opts.env ?? {}) ? (opts.env as any)[k] : undefined);
  if (!("PI_AGENT_ROLE" in (opts.env ?? {}))) intended.set(ROLE_INHERIT_ENV, "parent-role");
  if (!(AGENTS_HOME_ENV in (opts.env ?? {}))) intended.set(AGENTS_HOME_ENV, agentsRoot);
  for (const [k, v] of Object.entries(opts.env ?? {})) intended.set(k, v);
  for (const k of HEREDITY) delete process.env[k];
  for (const [k, v] of intended) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try {
    const m = new SubagentManager({ spawn, extensionPath: "/ext/index.ts", baseDir: dir, progressThrottleMs: 60_000, modelRouting: undefined, agentsRoot, ...opts.extra }, { deliver: () => { /* not asserted here */ } });
    return { m, envs, prompts, dir, agentsRoot, roleFile: join(agentsRoot, role, "records", "experience.md"), logFile: join(agentsRoot, role, "records", "dispatch-log.jsonl") };
  } finally {
    // Restore: keys the test explicitly set keep the test's value through the finally (spawn
    // happens after setup returns); everything else returns to the host snapshot.
    for (const [k, v] of saved) {
      if (intended.has(k)) { const iv = intended.get(k)!; if (iv === undefined) delete process.env[k]; else process.env[k] = iv; continue; }
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

const task = (extra = "") => `[project:PiAgents] do the thing${extra}`;

// ---------------------------------------------------------------- Pipe 1: identity gate

describe("pipe 1: role resolution and instance derivation (pure)", () => {
  it("explicit [role:] token wins, lower-cased, with optional spec", () => {
    expect(resolveRole("[project:X] [role:Coder.Frontend] t", undefined, undefined)).toEqual({ role: "coder.frontend", source: "explicit" });
  });
  it("spawn role option, then parent env, then none", () => {
    expect(resolveRole("t", "scout", "coordinator")).toEqual({ role: "scout", source: "option" });
    expect(resolveRole("t", undefined, "coordinator")).toEqual({ role: "coordinator", source: "env" });
    expect(resolveRole("t", undefined, undefined)).toEqual({ source: "none" });
  });
  it("deriveInstanceId: role-<name>@<project>, -2 on concurrency collision", () => {
    expect(deriveInstanceId(task(), "coder", new Set())).toBe("role-coder@PiAgents");
    expect(deriveInstanceId(task(), "coder", new Set(["role-coder@PiAgents"]))).toBe("role-coder@PiAgents-2");
    expect(deriveInstanceId("[project:Pi] t", "coder.frontend", new Set())).toBe("role-coder.frontend@Pi");
  });
  it("kill switch parses like the project-tag gate", () => {
    expect(parseSpawnRoleRequired(undefined)).toBe(true);
    expect(parseSpawnRoleRequired("0")).toBe(false);
    expect(parseSpawnRoleRequired(" false ")).toBe(false);
    expect(parseSpawnRoleRequired("on")).toBe(true);
  });
});

describe("pipe 1: role-instance gate in spawn()", () => {
  it("denies a role-less spawn with the actionable error (token + option + env all absent)", async () => {
    const { m } = await setup(happy, { env: { PI_AGENT_ROLE: undefined } });
    await expect(m.spawn({ task: task() })).rejects.toThrow(/role gate.*\[role:<name>\[\.<spec>\]\].*PI_SPAWN_REQUIRE_ROLE=0/s);
    expect(missingRoleError("t").message).toMatch(/roster validation is owned by the coordinator-side guard/);
  });
  it("explicit token in the brief passes the gate and derives the instance id", async () => {
    const { m } = await setup(happy, { env: { PI_AGENT_ROLE: undefined } });
    const i = await m.spawn({ task: `${task()} [role:coder]` });
    expect(i.instanceId).toBe("role-coder@PiAgents");
    expect(i.roleSource).toBe("explicit");
  });
  it("falls back to the parent's PI_AGENT_ROLE (the inherited path) when the brief has no token", async () => {
    const { m, envs } = await setup(happy, { env: { PI_AGENT_ROLE: "reviewer" } });
    const i = await m.spawn({ task: task() });
    expect(i.instanceId).toBe("role-reviewer@PiAgents");
    expect(i.roleSource).toBe("env");
    // Sub-spawn inheritance: the child receives its resolved role for ITS spawns.
    expect(envs[0][ROLE_INHERIT_ENV]).toBe("reviewer");
  });
  it("kill switch PI_SPAWN_REQUIRE_ROLE=0 restores role-less spawning (roleSource none, no instance)", async () => {
    const { m, envs } = await setup(happy, { env: { PI_AGENT_ROLE: undefined, PI_SPAWN_REQUIRE_ROLE: "0" } });
    const i = await m.spawn({ task: task() });
    expect(i.instanceId).toBeUndefined();
    expect(i.roleSource).toBe("none");
    expect(envs[0][INSTANCE_ENV]).toBeUndefined();
  });
  it("concurrent same-role spawns get -2 suffixes; finished ones free the id", async () => {
    const { m } = await setup(happy);
    const a = await m.spawn({ task: task() });
    const b = await m.spawn({ task: task() });
    expect(a.instanceId).toBe("role-parent-role@PiAgents");
    expect(b.instanceId).toBe("role-parent-role@PiAgents-2");
    await m.waitFor(a.id);
    const c = await m.spawn({ task: task() });
    expect(c.instanceId).toBe("role-parent-role@PiAgents");
  });
  it("fanout members share the base instance id with -a/-b suffixes", async () => {
    const { m } = await setup(happy);
    const g = await m.spawn({ task: task(), fanout: 3 });
    expect(g.instanceBase).toBe("role-parent-role@PiAgents");
    const members = g.fanout!.memberIds.map((id) => m.get(id)!);
    expect(members.map((x) => x.instanceId)).toEqual(["role-parent-role@PiAgents-a", "role-parent-role@PiAgents-b", "role-parent-role@PiAgents-c"]);
  });
  it("one-shot workers get PI_AGENT_INSTANCE; named sessions do not (session identity = instance identity)", async () => {
    const { m, envs } = await setup(happy);
    await m.spawn({ task: task() });
    expect(envs[0][INSTANCE_ENV]).toBe("role-parent-role@PiAgents");
    await m.spawn({ task: task(), session: "iterative-1" });
    expect(envs[1][INSTANCE_ENV]).toBeUndefined();
    expect(envs[1][ROLE_INHERIT_ENV]).toBe("parent-role");
  });
});

// ---------------------------------------------------------------- Pipe 2: experience injection

describe("pipe 2: experience injection at launch", () => {
  it("injects the dated tail into the TASK MESSAGE, header + separator + brief", async () => {
    const ledger = "2026-12-01 verified lesson: always run the test suite before settling\n";
    const { m, prompts } = await setup(happy, { ledger });
    await m.spawn({ task: task() });
    expect(prompts[0]).toContain("Verified lessons for role-parent-role");
    expect(prompts[0]).toContain("2026-12-01 verified lesson");
    expect(prompts[0].endsWith(task())).toBe(true); // brief sits strictly after the lessons
    expect(prompts[0]).toContain("\n\n---\n\n[project:PiAgents]");
  });
  it("skips undated and env-fact entries (fail-closed to fewer lessons)", async () => {
    const ledger = [
      "no date on this line so it must be skipped",
      "2026-12-01 env: primary model is training-coder/Qwen3-5",
      "2026-12-02 good lesson: check https://example.com docs first", // URL line is an env fact too
      "2026-12-03 keep this one: verify the worktree before committing",
      "",
    ].join("\n");
    const { m, prompts } = await setup(happy, { ledger });
    await m.spawn({ task: task() });
    expect(prompts[0]).toContain("keep this one");
    expect(prompts[0]).not.toContain("no date on this line");
    expect(prompts[0]).not.toContain("Qwen3-5");
    expect(prompts[0]).not.toContain("example.com");
  });
  it("caps at 2048 bytes cut on an entry boundary — newest entries win", async () => {
    const entry = (d: string, i: number) => `${d} lesson number ${i} ${"x".repeat(100)}\n`;
    const ledger = Array.from({ length: 40 }, (_, i) => entry(`2026-11-${String((i % 28) + 1).padStart(2, "0")}`, i)).join("");
    const { m, prompts } = await setup(happy, { ledger });
    await m.spawn({ task: task() });
    const block = prompts[0].slice(prompts[0].indexOf(":"), prompts[0].indexOf("\n\n---"));
    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(EXPERIENCE_CAP_BYTES + 200); // header + last full entry
    expect(prompts[0]).toContain("lesson number 39"); // newest survives
    expect(prompts[0]).not.toContain("lesson number 0 "); // oldest rolled off
  });
  it("no role -> no injection (Pipe 1 is the precondition)", async () => {
    const { m, prompts } = await setup(happy, { env: { PI_AGENT_ROLE: undefined, PI_SPAWN_REQUIRE_ROLE: "0" }, ledger: "2026-12-01 lesson\n" });
    await m.spawn({ task: task() });
    expect(prompts[0]).toBe(task()); // exactly the brief
  });
  it("non-regression (f1d1899): lessons never touch the system prompt — buildWorkerSystemPrompt stays a constant suffix", () => {
    const base = "You are a coding assistant running inside pi.";
    expect(buildWorkerSystemPrompt(base)).toBe(base + "\n\n" + CHILD_GUIDE);
    expect(buildWorkerSystemPrompt(base)).not.toContain("Verified lessons");
  });
  it("missing ledger file -> no injection, spawn unaffected", async () => {
    const { m, prompts } = await setup(happy, { role: "scout" }); // no ledger seeded for scout... env role is parent-role
    const i = await m.spawn({ task: task() });
    expect(i.state === "done" || i.state === "running" || i.state === "queued").toBe(true);
    expect(prompts[0]).toBe(task());
  });
});

// ---------------------------------------------------------------- Pipe 3: harvest ledger

describe("pipe 3: raw harvest line per terminal settle", () => {
  it("writes one JSONL line with the design fields on done", async () => {
    const { m, logFile } = await setup(happy);
    const i = await m.spawn({ task: task() });
    await m.waitFor(i.id);
    expect(existsSync(logFile)).toBe(true);
    const line = JSON.parse(readFileSync(logFile, "utf8").trim().split("\n").at(-1)!);
    expect(line).toMatchObject({
      instance: "role-parent-role@PiAgents",
      dispatch: i.id,
      project: "PiAgents",
      status: "done",
      verified: false,
      role: "parent-role",
      resultRef: expect.stringContaining("result.md"),
      depth: 1,
    });
    expect(line.emptySettlement).toBeUndefined();
    expect(typeof line.date).toBe("string");
    expect(line.lesson).toBeUndefined();
  });
  it("captures the worker's lesson self-report from report_to_parent", async () => {
    const script = (fp: FakePi, c: any) => {
      if (c.type === "prompt") setImmediate(() => {
        fp.emitEv({ type: "response", id: c.id, command: "prompt", success: true, data: {} });
        fp.emitEv({ type: "tool_execution_start", toolName: "report_to_parent", args: { status: "ready", summary: "done", lesson: "always verify the worktree before committing" } });
        fp.emitEv({ type: "agent_settled" });
      });
      if (c.type === "get_last_assistant_text") setImmediate(() => fp.emitEv({ type: "response", id: c.id, success: true, data: { text: "A final deliverable long enough to pass the settlement gate." } }));
    };
    const { m, logFile } = await setup(script);
    const i = await m.spawn({ task: task() });
    await m.waitFor(i.id);
    const line = JSON.parse(readFileSync(logFile, "utf8").trim());
    expect(line.lesson).toBe("always verify the worktree before committing");
    expect(line.verified).toBe(false); // claimed experience; curation is human-gated
  });
  it("captures a LESSON: marker from the final text as a fallback", async () => {
    const script = (fp: FakePi, c: any) => {
      if (c.type === "prompt") setImmediate(() => {
        fp.emitEv({ type: "response", id: c.id, command: "prompt", success: true, data: {} });
        fp.emitEv({ type: "agent_settled" });
      });
      if (c.type === "get_last_assistant_text") setImmediate(() => fp.emitEv({ type: "response", id: c.id, success: true, data: { text: "Long deliverable text. LESSON: prune the ledger weekly to keep injections fresh." } }));
    };
    const { m, logFile } = await setup(script);
    const i = await m.spawn({ task: task() });
    await m.waitFor(i.id);
    expect(JSON.parse(readFileSync(logFile, "utf8").trim()).lesson).toContain("prune the ledger weekly");
  });
  it("records failed/stopped settles and the emptySettlement flag; never refuses settlement for a missing lesson", async () => {
    const emptyScript = (fp: FakePi, c: any) => {
      if (c.type === "prompt") setImmediate(() => {
        fp.emitEv({ type: "response", id: c.id, command: "prompt", success: true, data: {} });
        fp.emitEv({ type: "agent_settled" });
      });
      if (c.type === "get_last_assistant_text") setImmediate(() => fp.emitEv({ type: "response", id: c.id, success: true, data: { text: "   " } }));
    };
    const { m, logFile } = await setup(emptyScript);
    const i = await m.spawn({ task: task() });
    await m.waitFor(i.id);
    expect(i.state).toBe("failed");
    expect(i.emptySettlement).toBe(true);
    const line = JSON.parse(readFileSync(logFile, "utf8").trim());
    expect(line).toMatchObject({ status: "failed", emptySettlement: true });
  });
  it("fanout member lines carry the member letter; lines append (log is never truncated)", async () => {
    const { m, logFile } = await setup(happy);
    const g = await m.spawn({ task: task(), fanout: 2 });
    await Promise.all(g.fanout!.memberIds.map((id) => m.waitFor(id)));
    const lines = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.member).sort()).toEqual(["a", "b"]);
    expect(new Set(lines.map((l) => l.instance))).toEqual(new Set(["role-parent-role@PiAgents-a", "role-parent-role@PiAgents-b"]));
  });
  it("no role (gate off) -> no harvest line, file not created", async () => {
    const { m, logFile } = await setup(happy, { env: { PI_AGENT_ROLE: undefined, PI_SPAWN_REQUIRE_ROLE: "0" } });
    const i = await m.spawn({ task: task() });
    await m.waitFor(i.id);
    expect(existsSync(logFile)).toBe(false);
  });
});

// ---------------------------------------------------------------- Pipe 4: rolling prune

describe("pipe 4: mechanical rolling prune of experience.md", () => {
  const entry = (d: string, text: string) => `${d} ${text}\n`;

  it("rolls the oldest entries off the FILE when the dated tail exceeds the cap, auditing them to dispatch-log.jsonl", async () => {
    const ledger = entry("2026-11-01", "old lesson one ".padEnd(1200, "o"))
      + entry("2026-11-02", "old lesson two ".padEnd(1200, "t"))
      + entry("2026-12-09", "fresh lesson stays");
    const { m, prompts, roleFile, logFile } = await setup(happy, { ledger });
    await m.spawn({ task: task() });
    const file = readFileSync(roleFile, "utf8");
    expect(file).not.toContain("old lesson one");
    expect(file).toContain("fresh lesson stays");
    const pruned = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.kind === "pruned");
    expect(pruned.length).toBeGreaterThanOrEqual(1);
    expect(pruned.some((l) => String(l.entry).includes("old lesson one"))).toBe(true);
    expect(pruned[0].instance).toBe("role-parent-role");
    expect(prompts[0]).not.toContain("old lesson one");
  });
  it("PROTECTED marker is the user's veto: that entry never rolls off, even when oldest", async () => {
    const ledger = `${PROTECTED_MARKER}\n${entry("2026-11-01", "protected lesson user vetoed the roll")}${entry("2026-11-02", "old lesson two ".padEnd(1200, "t"))}${entry("2026-12-09", "fresh lesson")}`;
    const { m, roleFile, logFile } = await setup(happy, { ledger });
    await m.spawn({ task: task() });
    expect(readFileSync(roleFile, "utf8")).toContain("protected lesson user vetoed the roll");
    // Nothing fit for rolling? Then no pruned audit lines exist.
    const pruned = existsSync(logFile)
      ? readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.kind === "pruned")
      : [];
    expect(pruned.some((l) => String(l.entry).includes("protected lesson"))).toBe(false);
  });
  it("pure roll: keeps newest within cap, prunes the rest, protected always kept", () => {
    const lines = [
      `${PROTECTED_MARKER}`,
      entry("2026-11-01", "a ".repeat(200)),
      entry("2026-11-02", "b ".repeat(200)),
      entry("2026-12-08", "c ".repeat(200)),
      entry("2026-12-09", "d ".repeat(200)),
    ].join("");
    const { kept, pruned } = rollExperienceLedger(lines, 512);
    expect(kept.some((e) => e.line.includes("a"))).toBe(true); // protected survives
    expect(kept.some((e) => e.line.startsWith("2026-12-09"))).toBe(true); // newest survives
    expect(pruned.map((e) => e.date)).toEqual(["2026-11-02", "2026-12-08"]);
  });
  it("undated entries are skipped by injection but never deleted by the roll (curator's call)", () => {
    const content = "undated line stays in the file\n2026-12-01 dated lesson\n";
    const { kept, pruned } = rollExperienceLedger(content, 10);
    expect(pruned.map((e) => e.date)).toEqual(["2026-12-01"]); // the dated entry rolled off (didn't fit)
    expect(kept.map((e) => e.line)).toEqual(["undated line stays in the file"]); // undated: never rolled programmatically
  });
  it("env-fact filter catches the stale-model class", () => {
    expect(ENV_FACT_RE.test("2026-12-01 env: switch to glm-5")).toBe(true);
    expect(ENV_FACT_RE.test("2026-12-01 see https://host/docs")).toBe(true);
    expect(ENV_FACT_RE.test("2026-12-01 set model: x/y")).toBe(true);
    expect(ENV_FACT_RE.test("2026-12-01 plain lesson about tests")).toBe(false);
  });
  it("parseExperienceEntries: undated entries carry no date; PROTECTED attaches from the preceding marker line", () => {
    const entries = parseExperienceEntries(`${PROTECTED_MARKER}\n2026-12-01 guarded\n2026-12-02 plain\n`);
    expect(entries).toHaveLength(2);
    expect(entries[0].protected).toBe(true);
    expect(entries[1].protected).toBe(false);
    expect(entries[0].date).toBe("2026-12-01");
  });
  it("loadExperienceTail returns undefined for a missing/empty ledger (never an empty lessons block)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "exp-"));
    expect(loadExperienceTail({ root: dir, role: "ghost" })).toBeUndefined();
    expect(loadExperienceTail({ root: dir, role: "empty", prune: true })).toBeUndefined();
  });
});

describe("resolveAgentsRoot: ledger paths anchor to the repo root, not the cwd (stray-ledger regression)", () => {
  it("walks up from a cwd inside packages/pi-superagent to the repo root (.git ancestor), ignoring cwd", () => {
    // This test FILE lives at <repo-root>/packages/pi-superagent/tests/ — simulating a cwd
    // inside packages/pi-superagent must resolve to <repo-root>, so the ledger lands at
    // <repo-root>/instructions/agents/<role>/records/ no matter where the process runs from.
    const innerCwd = resolve(import.meta.dirname, ".."); // .../packages/pi-superagent
    // Isolate from any PI_AGENTS_HOME leaked by sibling tests: this case must exercise the .git walk.
    const savedEnv = process.env[AGENTS_HOME_ENV];
    delete process.env[AGENTS_HOME_ENV];
    try {
      const repoRoot = resolveAgentsRoot(undefined, innerCwd);
      expect(repoRoot).not.toContain("packages");
      expect(existsSync(join(repoRoot, ".git"))).toBe(true);
      // Full ledger path check for a role.
      const ledger = join(repoRoot, "instructions", "agents", "coder", "records", "experience.md");
      expect(ledger.startsWith(join(repoRoot, "instructions"))).toBe(true);
    } finally {
      if (savedEnv !== undefined) process.env[AGENTS_HOME_ENV] = savedEnv;
    }
  });
  it("explicit root wins; PI_AGENTS_HOME wins over the .git walk; non-repo cwd falls back to the cwd", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "root-"));
    const savedEnv = process.env[AGENTS_HOME_ENV];
    delete process.env[AGENTS_HOME_ENV];
    try {
      expect(resolveAgentsRoot(tmp, "/")).toBe(tmp); // explicit option
      process.env[AGENTS_HOME_ENV] = tmp;
      expect(resolveAgentsRoot(undefined, "/")).toBe(join(tmp, "instructions", "agents")); // env override (base + instructions/agents)
      delete process.env[AGENTS_HOME_ENV];
      // Non-repo temp dir (no .git anywhere above): degrades to the cwd itself.
      expect(resolveAgentsRoot(undefined, tmp)).toBe(tmp);
    } finally {
      if (savedEnv !== undefined) process.env[AGENTS_HOME_ENV] = savedEnv;
    }
  });
});

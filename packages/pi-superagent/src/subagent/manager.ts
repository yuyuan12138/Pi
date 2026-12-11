import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ChildLike, FanoutMemberResult, Report, ReportStatus, SpawnFn, SpawnOptions, SubagentInfo } from "./types.ts";
import { loadModelRouting, projectTagOf, resolveModel } from "./model-routing.ts";
import type { ModelRoutingConfig } from "./model-routing.ts";
import { appendDispatchLog, EXPERIENCE_CAP_BYTES, loadExperienceTail } from "./experience.ts";
import type { Exec } from "../types.ts";

export const REPORT_TOOL = "report_to_parent";
/** The extension's own delegation tool; appended to child --tools allowlists for recursion. */
export const SPAWN_TOOL = "subagent_spawn";
/** Kill switch for the spawn-tag gate (default ON; "0"/"false" disables — degraded-mode ops). */
export const SPAWN_TAG_ENV = "PI_SPAWN_REQUIRE_PROJECT_TAG";
/** Literal [project:<name>] token every spawned task must carry (format only; see the gate below). */
const PROJECT_TAG_RE = /\[project:[^\]\s]+\]/;
/** Kill switch for the role-instance gate (default ON; "0"/"false" disables — degraded-mode ops). */
export const SPAWN_ROLE_ENV = "PI_SPAWN_REQUIRE_ROLE";
/** Env var a child inherits its role name through (Pipe 1 fallback-derive + recursion). */
export const ROLE_INHERIT_ENV = "PI_AGENT_ROLE";
/** Env var a one-shot worker sees its derived instance id through (reporting/harvest attribution; no session state). */
export const INSTANCE_ENV = "PI_AGENT_INSTANCE";
/** Env var override for the per-role record trees root (tests / non-repo checkouts): values are used as-is. */
export const AGENTS_HOME_ENV = "PI_AGENTS_HOME";

/**
 * Anchor the per-role record trees (<root>/<role>/records/…) to the REPO ROOT, never to the
 * process cwd. Live-probe regression (HEAD 6af7626): cwd-relative resolution meant running the
 * integration test from packages/pi-superagent created a STRAY ledger at
 * packages/pi-superagent/instructions/agents/… . Resolution order:
 *   1. an explicitly passed root (option),
 *   2. PI_AGENTS_HOME env (treated as a base; "instructions/agents" is appended),
 *   3. the nearest ancestor dir of the cwd containing a `.git` entry (the repo root),
 *   4. fallback: the cwd itself (non-repo contexts; behavior degrades to the old cwd-relative
 *      one rather than throwing).
 * Exported for tests (the cwd-simulating regression test asserts case 3).
 */
export function resolveAgentsRoot(explicit: string | undefined, cwd: string = process.cwd()): string {
  if (explicit) return explicit; // explicit option is the full agents root, used as-is
  const base = process.env[AGENTS_HOME_ENV];
  if (base) return join(base, "instructions", "agents");
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return cwd; // reached filesystem root without a .git — fall back to cwd
    dir = parent;
  }
}
/** Literal [role:<name>[.<spec>]] token: the Pipe-1 identity role. Format only — roster truth stays with the coordinator guard (AGENT-ORG §4). */
export const ROLE_RE = /\[role:([a-z][a-z-]*)(?:\.([a-z][a-z-]*))?\]/i;
/** Max fanout per spawn call (best-of-N candidates). */
export const MAX_FANOUT = 3;
/** Per-agent spawn budget when PI_SPAWN_BUDGET is unset (fanout of N counts as N). */
export const DEFAULT_SPAWN_BUDGET = 3;
const FANOUT_LETTERS = ["a", "b", "c"];
/** Settlement gate: a "done" settlement needs at least this many non-whitespace chars of final text. */
export const MIN_DELIVERABLE_CHARS = 20;
/** Settlement gate: the explicit instruction used for the single bounded retry after an empty deliverable. */
export const EMPTY_DELIVERABLE_RETRY = "Your final report was empty; write the deliverable summary now";

/** Spawn depth of this process from PI_SPAWN_DEPTH; unset/empty = 0 (root). A corrupt value is kept as a huge number: depth is lineage/observability only and never gates spawning. */
export function parseSpawnDepth(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isNaN(n) || n < 0 ? Number.MAX_SAFE_INTEGER : n;
}

/** Per-agent spawn budget from PI_SPAWN_BUDGET; unset/invalid = DEFAULT_SPAWN_BUDGET. */
export function parseSpawnBudget(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_SPAWN_BUDGET;
  const n = Number.parseInt(raw, 10);
  return Number.isNaN(n) || n < 0 ? DEFAULT_SPAWN_BUDGET : n;
}

/**
 * Spawn-tag gate state from PI_SPAWN_REQUIRE_PROJECT_TAG: ON unless the value is
 * "0" or "false" (case/space tolerant) — an ops kill switch for degraded mode, same
 * semantics as the coordinator guard's env switches. Unset/empty/garbage = ON.
 */
export function parseSpawnTagRequired(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === "") return true;
  const v = raw.trim().toLowerCase();
  return !(v === "0" || v === "false");
}

/**
 * Deny error for a tagless spawn at the spawner chokepoint. Same actionable shape as
 * the coordinator guard's spawnDenyReason (pi-coordinator-guard/index.js): what is
 * missing, the fix, the division of labor, and the kill switch.
 */
export function missingProjectTagError(task: string): Error {
  return new Error(
    `pi-superagent spawn gate: subagent_spawn task is missing the required [project:<name>] token ` +
    `(task head: ${JSON.stringify(truncate(task, 80))}). ` +
    `Prefix the task with the attributed project, e.g. "[project:PiAgents] ...". ` +
    `Format only — registry validation is owned by the coordinator-side guard (pi-coordinator-guard). ` +
    `Set ${SPAWN_TAG_ENV}=0 to restore untagged spawning in degraded mode.`,
  );
}

/**
 * Role-instance gate state from PI_SPAWN_REQUIRE_ROLE: same semantics as the spawn-tag gate
 * (parseSpawnTagRequired). ON unless "0"/"false"; unset/empty/garbage = ON.
 */
export function parseSpawnRoleRequired(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === "") return true;
  const v = raw.trim().toLowerCase();
  return !(v === "0" || v === "false");
}

/**
 * Deny error for a role-less spawn at the spawner chokepoint. Same actionable shape as
 * missingProjectTagError: what is missing, the exact fix, the division of labor, the kill switch.
 */
export function missingRoleError(task: string): Error {
  return new Error(
    `pi-superagent role gate: subagent_spawn task has no identity role — add a [role:<name>[.<spec>]] token ` +
    `(task head: ${JSON.stringify(truncate(task, 80))}), or pass the spawn \`role\` option. ` +
    `Every dispatch gets a derived instance id role-<name>[.<spec>]@<project> so per-role memory can accumulate ` +
    `(AGENT-ORG §5.1). Format only — roster validation is owned by the coordinator-side guard. ` +
    `Set ${SPAWN_ROLE_ENV}=0 to restore role-less spawning in degraded mode.`,
  );
}

/** Result of role resolution at the gate: the role name and where it came from. */
export interface RoleResolution {
  role?: string;
  source: "explicit" | "option" | "env" | "none";
}

/**
 * Pipe 1 role supply, in precedence order: an explicit [role:coder(.spec)] token in the brief
 * (lower-cased verbatim) > the spawn `role` option > the parent's PI_AGENT_ROLE env (the
 * fallback-derive 80% path — a coder node spawning a scout naturally yields role-scout) > none.
 */
export function resolveRole(task: string | undefined, optionRole: string | undefined, parentEnv: string | undefined): RoleResolution {
  const m = ROLE_RE.exec(String(task ?? ""));
  if (m) {
    const spec = m[2] ? `.${m[2].toLowerCase()}` : "";
    return { role: m[1].toLowerCase() + spec, source: "explicit" };
  }
  if (optionRole && optionRole.trim()) return { role: optionRole.trim(), source: "option" };
  if (parentEnv && parentEnv.trim()) return { role: parentEnv.trim(), source: "env" };
  return { source: "none" };
}

/**
 * Pure instance-id derivation (AGENT-ORG §5.1: the router derives, never asks):
 * role-<name>[.<spec>]@<project>, suffixed -2/-3… when the same base instance is already in
 * flight on this manager (concurrency rule §5.1.3). Fanout members suffix -a/-b/-c on top.
 */
export function deriveInstanceId(task: string, role: string, inFlight: Set<string>): string {
  const project = projectTagOf(task);
  let base = project ? `role-${role}@${project}` : `role-${role}`;
  if (!inFlight.has(base)) return base;
  for (let k = 2; ; k++) {
    const candidate = `${base}-${k}`;
    if (!inFlight.has(candidate)) return candidate;
  }
}

function parseSpawnChain(raw: string | undefined): string[] {
  return raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

interface FanoutGroup {
  id: string;               // base id; member ids are `${id}-a`…
  total: number;
  memberIds: string[];
  combined?: FanoutMemberResult[];   // set once every member is terminal
  waiters: ((combined: FanoutMemberResult[]) => void)[];
  notified: boolean;        // combined background report delivered?
}

/**
 * Compact 4-char filesystem-safe token (base36) mixing a timestamp, a pid and a salt — the
 * per-dispatch uniqueness suffix for events directories. Deterministic for identical inputs.
 */
export function dirToken(now: number, pid: number, salt = 0): string {
  let h = 0x811c9dc5; // FNV-1a
  const s = `${now.toString(36)}:${pid.toString(36)}:${salt.toString(36)}`;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36).padStart(4, "0").slice(-4);
}

/**
 * Unique on-disk events directory name for one dispatch (root fix for numeric id collisions:
 * bare sequential ids like "sa27" were reused across conversations/eras). A named session
 * becomes the directory verbatim (e.g. "arch-zh-x1"); otherwise the display id gets a compact
 * uniqueness token (e.g. "sa27-k3f9", token from timestamp+pid). Every name is verified against
 * the disk: an existing name is re-derived once with a fresh token, and a further collision
 * (practically unreachable) keeps deriving with fresh salts — an existing directory is never
 * merged into. The display id reported to the coordinator is unaffected; only the directory.
 */
export function allocEventsDirName(
  id: string,
  session: string | undefined,
  exists: (name: string) => boolean,
  token: (salt: number) => string,
): string {
  const base = session ?? id;
  if (session && !exists(base)) return base;
  for (let salt = 0; ; salt++) {
    const name = `${base}-${token(salt)}`;
    if (!exists(name)) return name;
  }
}

/** Built-in tools a spawned child may be given (matches pi-minimal-subagent's child-allowed set). */
export const CHILD_BUILTIN_TOOLS = ["read", "grep", "find", "ls", "bash", "edit", "write"];
/** Named child session ids must match this (same pattern as pi-minimal-subagent). */
const SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export interface Delivery {
  /** Short text for the main session. `wake` = start a main-agent turn if idle. */
  deliver(text: string, opts: { wake: boolean; id: string }): void;
  onChange?(): void;
}

export interface ManagerOptions {
  spawn: SpawnFn;
  exec?: Exec;
  piCommand?: string;
  extensionPath: string;    // this extension, loaded into every child
  baseDir: string;          // where logs + worktrees live
  maxConcurrent?: number;
  progressThrottleMs?: number;
  resultMaxChars?: number;
  now?: () => number;
  /** This agent's spawn depth (default: PI_SPAWN_DEPTH env, unset = 0 = root). Observability only — nesting depth is uncapped; the spawn budget is the only bound. */
  spawnDepth?: number;
  /** This agent's ancestor id chain, root-first (default: PI_SPAWN_CHAIN env). */
  spawnChain?: string[];
  /** This agent's own subagent id (default: PI_SUBAGENT_ID env); prefixed onto spawned child ids so ids stay unique across the tree. */
  selfId?: string;
  /** Total spawns this agent may make; a fanout of N counts as N (default: PI_SPAWN_BUDGET env, else DEFAULT_SPAWN_BUDGET). */
  spawnBudget?: number;
  /** Require a [project:<name>] token in every spawned task (default: PI_SPAWN_REQUIRE_PROJECT_TAG env, unset = on). Format only — registry truth is the coordinator guard's. */
  requireProjectTag?: boolean;
  /** Require an identity role (explicit [role:] token, `role` option, or PI_AGENT_ROLE) on every spawn — ALL spawns, deep leaves included (user ruling 2026-12-10: no exemption; sub-spawns inherit via PI_AGENT_ROLE). Default: PI_SPAWN_REQUIRE_ROLE env, unset = on. Format only. */
  requireRole?: boolean;
  /** Root of the per-role record trees (<root>/<role>/records/…): experience ledger (Pipe 2) + dispatch log (Pipe 3). Default: PI_AGENTS_HOME env, else the repo root (nearest .git ancestor of the cwd). */
  agentsRoot?: string;
  /** Declarative model routing table (Theme D4). When the KEY is present the value is pinned as-is (tests pass `undefined` for hermetic runs); when the key is absent it is loaded ONCE from ~/.pi/agent/model-routing.json — absent file = exactly current behavior. Latched for the manager's lifetime. */
  modelRouting?: ModelRoutingConfig;
}

export function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n) + `\n…[truncated ${s.length - n} chars]`;
}

interface Live { info: SubagentInfo; child?: ChildLike; buf: string; pending: Map<string, (d: any) => void>; seq: number; lastProgressAt: number; heldProgress?: Report; throttleTimer?: ReturnType<typeof setTimeout>; finished: boolean; waiters: ((i: SubagentInfo) => void)[]; /** True once the child's prompt command responded success:false (e.g. auto_retry_end exhausted) — such a settle must never become done. */ promptFailed?: boolean; /** Settlement gate: the one bounded retry after an empty deliverable was already spent. */ emptyRetryUsed?: boolean }

export class SubagentManager {
  private subs = new Map<string, Live>();
  private queue: string[] = [];
  private n = 0;
  readonly max: number;
  private throttle: number;
  private resultMax: number;
  private now: () => number;
  private groups = new Map<string, FanoutGroup>();
  /** This agent's spawn depth: 0 = root session. Uncapped observability/lineage — the spawn budget is the only runaway bound. */
  private depth: number;
  /** Prefix for spawned child ids: the agent's own id + "-" so ids stay unique across the whole spawn tree. */
  private idPrefix: string;
  /** Lineage stamped onto spawned children: this agent's ancestors + its own id. */
  private childSpawnedBy: string[];
  /** PI_SPAWN_DEPTH passed to children: this agent's depth + 1 (root spawn = depth 1). */
  private childDepth: number;
  private budget: number;
  private used = 0;
  /** Spawn-tag gate (project-space routing): every spawned task must carry [project:<name>]. Format only. */
  private requireProjectTag: boolean;
  /** Role-instance gate (Pipe 1): every spawn must resolve to a role (token/option/env). Format only. */
  private requireRole: boolean;
  /** Root of the per-role record trees for experience injection (Pipe 2) and the harvest log (Pipe 3). */
  private agentsRoot: string;
  /** Declarative routing table (Theme D4), latched at construction: explicit model args always win; the table only fills the default slot. */
  private modelRouting: ModelRoutingConfig | undefined;

  constructor(private o: ManagerOptions, private d: Delivery) {
    this.max = Math.max(1, o.maxConcurrent ?? 3);
    this.throttle = o.progressThrottleMs ?? 60_000;
    this.resultMax = o.resultMaxChars ?? 2000;
    this.now = o.now ?? Date.now;
    this.depth = o.spawnDepth ?? parseSpawnDepth(process.env.PI_SPAWN_DEPTH);
    const selfId = o.selfId ?? (process.env.PI_SUBAGENT_ID || undefined);
    this.idPrefix = selfId ? `${selfId}-` : "";
    const selfChain = o.spawnChain ?? parseSpawnChain(process.env.PI_SPAWN_CHAIN);
    this.childSpawnedBy = selfId ? [...selfChain, selfId] : selfChain;
    this.childDepth = this.depth + 1;
    this.budget = Math.max(0, o.spawnBudget ?? parseSpawnBudget(process.env.PI_SPAWN_BUDGET));
    // Env-pinned at construction (same precedent as depth/budget): the kill switch is an
    // ops-level setting for the whole session, not a per-call toggle.
    this.requireProjectTag = o.requireProjectTag ?? parseSpawnTagRequired(process.env[SPAWN_TAG_ENV]);
    // Role gate (Pipe 1): env-pinned at construction, same precedent as the spawn-tag gate.
    this.requireRole = o.requireRole ?? parseSpawnRoleRequired(process.env[SPAWN_ROLE_ENV]);
    // Per-role record trees: explicit option > PI_AGENTS_HOME > repo root (nearest .git ancestor).
    // Anchoring to the repo root keeps the ledger at <repo-root>/instructions/agents/<role>/records/
    // regardless of cwd (stray-ledger incident, HEAD 6af7626).
    this.agentsRoot = resolveAgentsRoot(o.agentsRoot);
    // Model routing (Theme D4): latched at construction (same precedent as the spawn-tag gate).
    // "modelRouting" present in the options pins the value (tests pass `undefined` for hermetic
    // runs); otherwise the config file is read ONCE here — absent file = exactly the pre-D4
    // behavior (env > fallback), malformed file warns and behaves as absent.
    this.modelRouting = "modelRouting" in o ? o.modelRouting : loadModelRouting();
  }

  list(): SubagentInfo[] { return [...this.subs.values()].map((l) => l.info); }
  get(id: string): SubagentInfo | undefined { return this.subs.get(id)?.info; }
  running(): number { return this.list().filter((i) => i.state === "running").length; }

  /** Resolves when the subagent reaches a terminal state (done/failed/stopped); queued subagents are waited out too. */
  waitFor(id: string): Promise<SubagentInfo> {
    const l = this.need(id);
    if (l.finished) return Promise.resolve(l.info);
    return new Promise((res) => { l.waiters.push(res); });
  }

  /** Resolves with the combined result once EVERY member of the fanout group is terminal.
   *  Accepts the group base id (e.g. "sa5") or any member id (e.g. "sa5-b"). */
  async waitForAll(key: string): Promise<FanoutMemberResult[]> {
    const g = this.groupOf(key);
    if (g.combined) return g.combined;
    return new Promise((res) => { g.waiters.push(res); });
  }

  private groupOf(key: string): FanoutGroup {
    const direct = this.groups.get(key);
    if (direct) return direct;
    const gid = this.subs.get(key)?.info.fanout?.groupId;
    const viaMember = gid ? this.groups.get(gid) : undefined;
    if (viaMember) return viaMember;
    throw new Error(`no fanout group ${key}`);
  }

  async spawn(opts: SpawnOptions): Promise<SubagentInfo> {
    // Project-space routing gate (user directive 2026-11-13): EVERY dispatch must carry the
    // [project:<name>] token — root and nested (depth-2+) alike. This is the chokepoint for
    // ALL spawn paths because workers run --no-extensions: the coordinator-side guard
    // (pi-coordinator-guard) never sees sub-spawns, so the spawner enforces the tag FORMAT
    // here. Division of labor (deliberate, do not duplicate): the coordinator guard owns
    // REGISTRY truth (does <name> exist? — it sits next to the registry db and the router
    // and validates the dispatches it sees); this gate is format-only by design.
    // Kill switch: PI_SPAWN_REQUIRE_PROJECT_TAG=0|false restores untagged spawning.
    if (this.requireProjectTag && !PROJECT_TAG_RE.test(opts.task ?? "")) throw missingProjectTagError(opts.task ?? "");
    // Role-instance gate (Pipe 1, user ruling: applies to ALL spawns including deep worker
    // leaves — sub-spawns inherit a role via PI_AGENT_ROLE, so "the parent has one" is the
    // normal supply path; a role-less brief with a role-less parent is the only deny).
    // Same chokepoint rationale and division of labor as the project-tag gate above: format
    // only here; roster truth is the coordinator guard's. Kill switch: PI_SPAWN_REQUIRE_ROLE=0|false.
    const roleRes = resolveRole(opts.task, opts.role, process.env[ROLE_INHERIT_ENV]);
    if (this.requireRole && !roleRes.role) throw missingRoleError(opts.task ?? "");
    // Instance id (Pipe 1): derived once per spawn call — fanout members share the base id
    // with -a/-b/-c suffixes on their own instanceId (BoN candidates for one objective).
    const inFlight = new Set([...this.subs.values()].filter((s) => s.info.state === "queued" || s.info.state === "running").map((s) => s.info.instanceBase).filter((b): b is string => !!b));
    const instanceBase = roleRes.role ? deriveInstanceId(opts.task, roleRes.role, inFlight) : undefined;
    if (opts.session !== undefined && !SESSION_ID_RE.test(opts.session)) throw new Error(`invalid subagent session id: ${opts.session}`);
    if (opts.tools) {
      const bad = opts.tools.find((t) => !CHILD_BUILTIN_TOOLS.includes(t));
      if (bad) throw new Error(`Only built-in child tools are enabled (got "${bad}"; allowed: ${CHILD_BUILTIN_TOOLS.join(", ")})`);
    }
    const n = opts.fanout ?? 1;
    if (!Number.isInteger(n) || n < 1 || n > MAX_FANOUT) throw new Error(`fanout must be an integer between 1 and ${MAX_FANOUT}, got ${String(opts.fanout)}`);
    if (n > 1 && opts.session !== undefined) throw new Error("fanout cannot be combined with a named session: each member needs its own session");
    // Runaway guard: the per-agent spawn budget is the ONLY bound (nesting depth is uncapped).
    // A fanout of N counts as N. Exhaustion is a loud error, never a silent no-op.
    if (this.used + n > this.budget) throw new Error(`subagent_spawn budget exhausted: ${this.used}/${this.budget} spawns used (PI_SPAWN_BUDGET=${this.budget}); ${n} more requested (a fanout of N counts as N)`);
    if (opts.isolate && !this.o.exec) throw new Error("isolate requires git exec");
    const base = `${this.idPrefix}sa${++this.n}`;
    const memberIds = n === 1 ? [base] : Array.from({ length: n }, (_, i) => `${base}-${FANOUT_LETTERS[i]}`);
    const members: SubagentInfo[] = [];
    const createdWorktrees: { wt: string; branch: string }[] = [];
    try {
      for (let i = 0; i < n; i++) {
        const id = memberIds[i];
        // Per-dispatch unique events directory (root fix for numeric id collisions): the
        // sequential display id stays bare for reports/lineage, but the on-disk dir is checked
        // against existing dirs (historical eras, other conversations) before use — a colliding
        // name is re-derived, never merged into.
        const dirName = allocEventsDirName(
          id,
          opts.session,
          (name) => existsSync(join(this.o.baseDir, name)),
          (salt) => dirToken(this.now(), process.pid, salt),
        );
        const logDir = join(this.o.baseDir, dirName);
        mkdirSync(logDir, { recursive: true });
        const info: SubagentInfo = { id, label: opts.label ?? opts.task.slice(0, 40), task: opts.task, state: "queued", cwd: opts.cwd ?? this.o.baseDir, model: opts.model, role: roleRes.role ?? opts.role, roleSource: roleRes.source, tools: opts.tools, session: opts.session, reports: [], logDir, toolCalls: 0, spawnedBy: [...this.childSpawnedBy], depth: this.childDepth };
        if (instanceBase) {
          info.instanceBase = instanceBase;
          info.instanceId = n > 1 ? `${instanceBase}-${FANOUT_LETTERS[i]}` : instanceBase;
        }
        if (n > 1) info.fanout = { groupId: base, total: n, index: i, memberIds };
        if (opts.isolate) {
          if (!this.o.exec) throw new Error("isolate requires git exec");
          const branch = `subagent/${id}-${Date.now().toString(36)}`;
          const wt = join(this.o.baseDir, "worktrees", id);
          const r = await this.o.exec("git", ["worktree", "add", "-b", branch, wt, "HEAD"], { cwd: info.cwd });
          if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim()}`);
          createdWorktrees.push({ wt, branch });
          Object.assign(info, { worktree: wt, branch, cwd: wt });
        }
        members.push(info);
      }
    } catch (e) {
      // Roll back partially created worktrees so a failed fanout leaves no debris.
      const rollbackCwd = opts.cwd ?? this.o.baseDir;
      for (const { wt, branch } of createdWorktrees) {
        try { await this.o.exec?.("git", ["worktree", "remove", "--force", wt], { cwd: rollbackCwd }); } catch { /* best effort */ }
        try { await this.o.exec?.("git", ["branch", "-D", branch], { cwd: rollbackCwd }); } catch { /* best effort */ }
      }
      throw e;
    }
    for (const m of members) {
      this.subs.set(m.id, { info: m, buf: "", pending: new Map(), seq: 0, lastProgressAt: 0, finished: false, waiters: [] });
      this.queue.push(m.id);
    }
    if (n > 1) this.groups.set(base, { id: base, total: n, memberIds, waiters: [], notified: false });
    this.used += n;
    this.pump();
    return members[0];
  }

  private pump() {
    while (this.running() < this.max && this.queue.length) this.launch(this.queue.shift()!);
    this.d.onChange?.();
  }

  private log(l: Live, file: string, line: string) { try { appendFileSync(join(l.info.logDir, file), line + "\n"); } catch { /* ignore */ } }

  private launch(id: string) {
    const l = this.subs.get(id)!;
    if (l.info.state !== "queued") return;
    // Hardening (localization): the worker loads ONLY this extension (-e) for the
    // report_to_parent tool. --no-extensions disables auto-discovery of every other
    // extension (Telegram/fork/memory), --no-mcp blocks MCP servers, --no-approve
    // refuses silent tool approval, --offline blocks non-model network. The model API
    // still works (--offline does not gate provider calls, matching pi-minimal-subagent).
    const args = ["--mode", "rpc", "--no-extensions", "--no-mcp", "--no-approve", "--offline", "-e", this.o.extensionPath];
    if (l.info.session) {
      // Named persistent session: created on first spawn, resumed by later spawns with the same id.
      // Kept under .pi/subagents/sessions (gitignored) instead of the global agent dir.
      args.push("--session-dir", join(this.o.baseDir, "sessions"), "--session-id", l.info.session);
    } else {
      args.push("--no-session");
    }
    if (l.info.tools !== undefined) {
      // Exact allowlist (workflow limit, not a sandbox): [] maps to --no-tools, names map to --tools.
      // The child's protocol tools are registered by the -e extension, and a --tools allowlist only
      // activates tools it names — so they must be appended explicitly. report_to_parent is the
      // reporting protocol; subagent_spawn enables recursion (the manager enforces the spawn
      // budget, keeping exhaustion observable even under a strict allowlist).
      if (l.info.tools.length === 0) args.push("--no-tools");
      else args.push("--tools", [...l.info.tools, REPORT_TOOL, SPAWN_TOOL].join(","));
    }
    // Model resolution (Theme D4 precedence): explicit per-spawn arg > routing table
    // (project tag > role > table default) > PI_SUBAGENT_MODEL env > built-in fallback.
    // The table only fills the DEFAULT slot — an explicit model arg is never overridden,
    // and with no table on disk this is exactly the pre-D4 behavior. The decision is
    // recorded per dispatch (info.modelSource + routing.log) for audit.
    const requested = l.info.model;
    const resolution = resolveModel({
      explicit: requested,
      project: projectTagOf(l.info.task),
      role: l.info.role,
      routing: this.modelRouting,
      env: process.env.PI_SUBAGENT_MODEL,
    });
    args.push("--model", resolution.model);
    l.info.model = resolution.model;
    l.info.modelSource = resolution.source;
    this.log(l, "routing.log", JSON.stringify({
      at: new Date(this.now()).toISOString(),
      subagent: l.info.id,
      requested: requested ?? null,
      project: projectTagOf(l.info.task) ?? null,
      role: l.info.role ?? null,
      roleSource: l.info.roleSource ?? null,
      instance: l.info.instanceId ?? null,
      resolved: resolution.model,
      source: resolution.source,
    }));
    // Recursion: children learn their position in the spawn tree via env. PI_SPAWN_DEPTH 1 =
    // spawned by the root session; depth is uncapped observability/lineage, and the per-agent
    // budget (PI_SPAWN_BUDGET, fanout counts as N) is the only runaway bound. PI_SPAWN_CHAIN is
    // the child's ancestor id chain for lineage reporting.
    const env: NodeJS.ProcessEnv = { ...process.env, PI_SUBAGENT_ID: id, SUPERAGENT_WORKER: "1", PI_SPAWN_DEPTH: String(this.childDepth), PI_SPAWN_CHAIN: this.childSpawnedBy.join(",") };
    // Pipe 1 inheritance: the child learns its own role (for ITS sub-spawns' fallback derive)
    // and, when one-shot, its instance id for reporting/harvest attribution. A named session
    // keeps session identity = instance identity (no PI_AGENT_INSTANCE; no second id).
    if (l.info.role) env[ROLE_INHERIT_ENV] = l.info.role;
    if (l.info.instanceId && !l.info.session) env[INSTANCE_ENV] = l.info.instanceId;
    let child: ChildLike;
    try { child = this.o.spawn(this.o.piCommand ?? "pi", args, { cwd: l.info.cwd, env }); }
    catch (e) { return this.finish(l, "failed", undefined, String((e as Error).message)); }
    l.child = child;
    l.info.state = "running";
    l.info.startedAt = new Date(this.now()).toISOString();
    child.stdout?.on("data", (b) => this.onData(l, b.toString()));
    child.stderr?.on("data", (b) => this.log(l, "stderr.log", b.toString()));
    child.on("exit", (code) => { if (!l.finished) this.finish(l, "failed", undefined, `pi exited (code ${code}) before finishing`); });
    // Pipe 2 — experience injection at launch, into the TASK MESSAGE (never the system prompt:
    // the f1d1899 prefix-cache fix keeps the system prompt byte-stable; the lessons block is
    // bounded, dated, env-fact-free, and sits before the brief so same-role dispatches share a
    // cacheable prefix up to the first divergent lesson byte). No derived role -> no injection.
    // With prune:true (mechanical date-rolling, user ruling) the ledger is rolled first when the
    // dated tail exceeds the cap; rolled-off lines land in dispatch-log.jsonl as pruned entries.
    const lessons = l.info.role
      ? loadExperienceTail({
          root: this.agentsRoot,
          role: l.info.role,
          cap: EXPERIENCE_CAP_BYTES,
          prune: true,
          onPruned: (role, pruned) => appendDispatchLog(this.agentsRoot, role, pruned.map((entry) => ({
            date: new Date(this.now()).toISOString().slice(0, 10),
            kind: "pruned",
            instance: `role-${role}`,
            entry,
          }))),
        })
      : undefined;
    this.send(l, { type: "prompt", message: lessons ? `${lessons}\n\n---\n\n${l.info.task}` : l.info.task });
  }

  private send(l: Live, cmd: Record<string, unknown>): Promise<any> {
    const id = `c${++l.seq}`;
    const p = new Promise((res) => l.pending.set(id, res));
    l.child?.stdin?.write(JSON.stringify({ id, ...cmd }) + "\n");
    return p;
  }

  private onData(l: Live, chunk: string) {
    l.buf += chunk;
    let i: number;
    while ((i = l.buf.indexOf("\n")) >= 0) {
      const line = l.buf.slice(0, i).trim(); l.buf = l.buf.slice(i + 1);
      if (!line) continue;
      let ev: any; try { ev = JSON.parse(line); } catch { this.log(l, "stderr.log", line); continue; }
      this.handle(l, ev);
    }
  }

  private handle(l: Live, ev: any) {
    if (ev.type !== "message_update") this.log(l, "events.jsonl", JSON.stringify(ev));
    if (ev.type === "response" && ev.id && l.pending.has(ev.id)) { l.pending.get(ev.id)!(ev.data); l.pending.delete(ev.id); if (ev.command === "prompt" && ev.success === false) l.promptFailed = true; return; }
    if (ev.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(ev.method)) {
      l.child?.stdin?.write(JSON.stringify({ type: "extension_ui_response", id: ev.id, cancelled: true }) + "\n"); return;
    }
    if (ev.type === "tool_execution_start") {
      l.info.toolCalls++;
      this.log(l, "transcript.log", `[tool] ${ev.toolName} ${truncate(JSON.stringify(ev.args ?? {}), 300)}`);
      if (ev.toolName === REPORT_TOOL) this.onReport(l, ev.args ?? {});
      return;
    }
    if (ev.type === "message_end" && ev.message?.role === "assistant") {
      const text = (ev.message.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
      if (text) this.log(l, "transcript.log", `[assistant] ${text}`);
      return;
    }
    if (ev.type === "agent_settled") void this.onSettled(l, ev.aborted);
  }

  private onReport(l: Live, a: { status?: ReportStatus; summary?: string; question?: string; lesson?: string }) {
    const r: Report = { status: a.status ?? "progress", summary: truncate(String(a.summary ?? ""), 500), question: a.question ? truncate(String(a.question), 500) : undefined, lesson: a.lesson ? truncate(String(a.lesson), 300) : undefined, at: new Date(this.now()).toISOString() };
    l.info.reports.push(r);
    this.d.onChange?.();
    if (r.status === "progress") {
      const wait = l.lastProgressAt + this.throttle - this.now();
      if (wait > 0) {
        l.heldProgress = r; // coalesce: keep only the newest
        l.throttleTimer ??= setTimeout(() => { l.throttleTimer = undefined; if (l.heldProgress && !l.finished) this.emitProgress(l, l.heldProgress); }, wait);
        return;
      }
      return this.emitProgress(l, r);
    }
    // blocked/ready/failed/dropped: immediate, wakes the main agent
    const q = r.question ? `\nQuestion for you: ${r.question}` : "";
    const lineage = ` (depth ${l.info.depth}, spawned_by ${l.info.spawnedBy.join(" > ") || "root"})`;
    this.d.deliver(`[subagent ${l.info.id} · ${l.info.label}] ${r.status}: ${r.summary}${q}${lineage}`, { wake: r.status === "blocked", id: l.info.id });
  }

  private emitProgress(l: Live, r: Report) {
    l.heldProgress = undefined; l.lastProgressAt = this.now();
    this.d.deliver(`[subagent ${l.info.id} · ${l.info.label}] progress: ${r.summary}`, { wake: false, id: l.info.id });
  }

  private async onSettled(l: Live, aborted?: boolean) {
    if (l.finished) return;
    if (aborted && l.info.state === "stopped") return this.finish(l, "stopped");
    // Settlement gate (audit: 13.8% of dispatches settled done with an empty result.md, and the
    // harness reported aborted:false even after auto_retry_end success:false). Two refusals:
    // (1) the child's prompt command failed (success:false — auto-retry exhausted); (2) the final
    // assistant text is missing / whitespace-only (< MIN_DELIVERABLE_CHARS trimmed). An empty
    // deliverable gets exactly ONE explicit retry turn (bounded, no loops); if that also comes
    // back empty the subagent settles as FAILED (an existing SubagentState — no new state) with
    // info.emptySettlement = true so the coordinator/UI can distinguish the cause.
    if (l.promptFailed) return this.finish(l, "failed", undefined, "settlement gate: pi settled with success:false (auto-retry exhausted or prompt failed)");
    const data = await Promise.race([this.send(l, { type: "get_last_assistant_text" }), new Promise((r) => setTimeout(() => r(null), 10_000))]);
    const text = (data as any)?.text ?? "";
    if ((text ?? "").trim().length < MIN_DELIVERABLE_CHARS) {
      if (!l.emptyRetryUsed) {
        l.emptyRetryUsed = true;
        l.info.state = "running";
        this.log(l, "transcript.log", `[settlement-gate] empty final deliverable (${text.trim().length} chars); retrying once: ${EMPTY_DELIVERABLE_RETRY}`);
        this.send(l, { type: "prompt", message: EMPTY_DELIVERABLE_RETRY });
        return; // wait for the next agent_settled
      }
      l.info.emptySettlement = true;
      return this.finish(l, "failed", undefined, `settlement gate: final deliverable was empty (trimmed length ${text.trim().length} < ${MIN_DELIVERABLE_CHARS}) even after one retry`);
    }
    this.finish(l, "done", text);
  }

  private finish(l: Live, state: "done" | "failed" | "stopped", result?: string, error?: string) {
    if (l.finished) return;
    l.finished = true;
    if (l.throttleTimer) clearTimeout(l.throttleTimer);
    l.info.state = state; l.info.result = result; l.info.error = error;
    l.info.endedAt = new Date(this.now()).toISOString();
    this.writeHarvestLine(l);
    const waiters = l.waiters; l.waiters = [];
    for (const w of waiters) w(l.info);
    try { l.child?.stdin?.end(); l.child?.kill("SIGTERM"); } catch { /* ignore */ }
    this.log(l, "result.md", result ?? error ?? state);
    const head = `[subagent ${l.info.id}${l.info.instanceId ? ` · ${l.info.instanceId}` : ""} · ${l.info.label}] ${state} (depth ${l.info.depth}, spawned_by ${l.info.spawnedBy.join(" > ") || "root"})`;
    const body = state === "done" ? truncate(result || "(no final text)", this.resultMax) : state === "failed" ? `error: ${truncate(error ?? "", 800)}` : "stopped by request";
    const wt = l.info.worktree ? `\n(worktree ${l.info.worktree}, branch ${l.info.branch})` : "";
    if (state !== "stopped") this.d.deliver(`${head}:\n${body}${wt}\nFull log: subagent_result id=${l.info.id} log=true`, { wake: true, id: l.info.id });
    this.maybeCompleteGroup(l.info);
    this.pump();
  }

  /** Pipe 3 — raw harvest ledger: one JSONL line per terminal settle, written by the manager
   *  from data it independently holds, so the loop's bookkeeping can never be skipped. The
   *  worker's lesson (report_to_parent `lesson` param, or a `LESSON:` marker in the final text)
   *  is claimed experience: verified:false by construction, injected to parents NEVER (Pipe 2
   *  reads only the curated experience.md). Missing lesson is allowed and simply absent —
   *  settlement is never refused for it (fabrication risk; c5b9a22 scope unchanged). */
  private writeHarvestLine(l: Live) {
    const info = l.info;
    if (!info.instanceId || !info.role) return;
    const lesson = info.reports.map((r) => r.lesson).find(Boolean)
      ?? (/\bLESSON:\s*(.+)/.exec(info.result ?? "")?.[1]?.trim() ?? undefined);
    const started = info.startedAt ? Date.parse(info.startedAt) : NaN;
    const durationMs = Number.isFinite(started) ? Math.max(0, this.now() - started) : undefined;
    appendDispatchLog(this.agentsRoot, info.role, [{
      date: new Date(this.now()).toISOString().slice(0, 10),
      instance: info.instanceId,
      dispatch: info.id,
      member: info.fanout && info.fanout.total > 1 ? FANOUT_LETTERS[info.fanout.index] : undefined,
      project: projectTagOf(info.task) ?? null,
      role: info.role,
      status: info.state,
      emptySettlement: info.emptySettlement === true ? true : undefined,
      lesson: lesson ? truncate(lesson, 300) : undefined,
      verified: false,
      resultRef: join(info.logDir, "result.md"),
      depth: info.depth,
      spawnedBy: info.spawnedBy.join(">") || "root",
      durationMs,
      toolCalls: info.toolCalls,
      at: new Date(this.now()).toISOString(),
    }]);
  }

  /** Once every member of the sub's fanout group is terminal, resolve the combined result and
   *  deliver the combined background report (selection is the parent agent's job, not automatic). */
  private maybeCompleteGroup(info: SubagentInfo) {
    const gid = info.fanout?.groupId;
    if (!gid) return;
    const g = this.groups.get(gid);
    if (!g || g.combined) return;
    const members = g.memberIds.map((id) => this.subs.get(id)?.info);
    if (!members.every((m) => m && (m.state === "done" || m.state === "failed" || m.state === "stopped"))) return;
    g.combined = members.map((m) => this.toMemberResult(m!));
    const waiters = g.waiters; g.waiters = [];
    for (const w of waiters) w(g.combined);
    // Deliver a combined report unless the operator stopped every member deliberately.
    if (!g.notified && g.combined.some((m) => m.status !== "stopped")) {
      g.notified = true;
      this.d.deliver(`[fanout ${gid} · all ${g.total} members terminal — pick the best yourself]\n${truncate(JSON.stringify(g.combined, null, 2), this.resultMax)}`, { wake: true, id: gid });
    }
  }

  private toMemberResult(info: SubagentInfo): FanoutMemberResult {
    return {
      id: info.id,
      status: info.state,
      resultText: info.result ? truncate(info.result, 600) : undefined,
      error: info.error ? truncate(info.error, 300) : undefined,
      emptySettlement: info.emptySettlement || undefined,
      worktree: info.worktree,
      spawnedBy: [...info.spawnedBy],
      depth: info.depth,
      instanceId: info.instanceId,
    };
  }

  async message(id: string, text: string): Promise<void> {
    const l = this.need(id);
    if (l.info.state !== "running") throw new Error(`subagent ${id} is ${l.info.state}`);
    await this.send(l, { type: "steer", message: text });
  }

  stop(id: string) {
    const l = this.need(id);
    if (l.info.state === "queued") { this.queue = this.queue.filter((q) => q !== id); return this.finish(l, "stopped"); }
    if (l.info.state !== "running") return;
    l.info.state = "stopped";
    this.send(l, { type: "abort" });
    setTimeout(() => this.finish(l, "stopped"), 2000);
  }

  stopAll() { for (const i of this.list()) if (i.state === "running" || i.state === "queued") this.stop(i.id); }

  private need(id: string) { const l = this.subs.get(id); if (!l) throw new Error(`no subagent ${id}`); return l; }
}

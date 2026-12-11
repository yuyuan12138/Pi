# DESIGN — PiAgents Evolution Loop (three mechanical pipes)

Planner card · 2026-12-10 · read-only design, no implementation. Evidence base:
`work/2026-12-10-agent-optimization/AUDIT.md` (commit e9fc1be), `instructions/AGENT-ORG.md` v1.4,
`packages/pi-superagent/src/subagent/{extension,manager}.ts` @ f1d1899 (settlement gate c5b9a22,
stable prefixes f1d1899 already in). Note: `subagent/prompt.ts` named in the task does not exist —
the worker system-prompt assembly is `buildWorkerSystemPrompt()` in `extension.ts`; all injection
points below reference the real code.

**The problem in one line.** AGENT-ORG's evolution loop (§6 promotion path: verified result →
role records → inheritance via standing brief) exists on paper; mechanically, 217/218 dispatches
(99.5%) never carried role-instance identity, so no per-role memory accumulated and nothing was
ever injected back. The loop is not weak — it is disconnected. Each pipe below reconnects one
link with a mechanical gate, following the two proven enforcement patterns in the codebase:
the spawn-tag gate (`PI_SPAWN_REQUIRE_PROJECT_TAG` chokepoint in `SubagentManager.spawn`) and
the settlement gate (c5b9a22, in `onSettled`).

---

## PIPE 1 — Instance identity: every dispatch gets `role-<name>[.<spec>]@<project>`

### Mechanism (auto-derive, not ask)
AGENT-ORG §5.1 already mandates "the router derives the id mechanically from (profile × spec ×
project × in-flight set) — never ask the user". Make the spawner do exactly that.

**Where:** `manager.ts` → `SubagentManager.spawn()`, immediately after the existing
`PROJECT_TAG_RE` gate (same chokepoint rationale: workers run `--no-extensions`, so the
coordinator guard never sees sub-spawns; the spawner is the only enforcement point).

1. Parse the project tag from `opts.task` — reuse `projectTagOf()` from `model-routing.ts`
   (already imported; zero new parsing code).
2. Parse the **role token** from the task text: new regex
   `ROLE_RE = /\[role:([a-z-]+)(?:\.([a-z-]+))?\]/i` matching a `[role:coder]` or
   `[role:coder.frontend]` token (format-only, mirroring the project-tag gate's division of
   labor — roster truth stays with the coordinator guard / AGENT-ORG §4).
3. **Derive the instance id**: `role-<name>[.<spec>]@<project>`; when that id is already in
   flight for this manager (concurrency rule §5.1.3), suffix `-2`, `-3`. Pure function
   `deriveInstanceId(task, role, inFlight: Set<string>): string` — unit-testable, no I/O.
4. **Two modes of role supply:**
   - Explicit: task carries `[role:coder]` → use it verbatim.
   - **Fallback derive (the 80% path)**: if no role token, take the parent's own role from env
     `PI_AGENT_ROLE` (see below) — a coder node spawning a scout naturally produces
     `role-scout@<same-project>`; if neither exists, fall back to the existing behavior
     (bare id) but **record it** as `roleSource: "none"` in routing.log so enforcement can be
     tightened later without a behavior cliff.
5. Pass the derived id to the child as `--session-id` **only when the caller asked for a
   persistent session**; otherwise set env `PI_AGENT_INSTANCE=<id>` on the child process so the
   instance id is visible to one-shot workers for reporting/harvest attribution without creating
   session state (workers stay one-shot per §5.1).
6. Stamp `info.instanceId` on `SubagentInfo`; include it in `routing.log`, in every
   `deliver()` header line (`[subagent sa12 · role-coder@medical] …`), and in
   `FanoutMemberResult`.

**Guard enforcement:** new env kill switch `PI_SPAWN_REQUIRE_ROLE` (default ON, same
`parseSpawnTagRequired` semantics). When ON and neither an explicit `[role:]` token nor
`PI_AGENT_ROLE` exists, `spawn()` throws an actionable error naming the exact fix — same error
shape as `missingProjectTagError()`. Rationale: the audit's finding #4 shows soft conventions
get 0.5% compliance; the gate must be hard, but with an ops kill switch like every other gate.

**Fanout members:** members are BoN candidates for one objective — they share the derived base
instance id with member suffixes: `role-coder@medical` → `role-coder@medical-a/-b/-c` in
`info.instanceId` (session stays disallowed for fanout, per existing check). Records keyed by
the base id; member letter in the entry's source field.

**One-shot vs iterative:** iterative (named session) dispatches resume under the same id —
session identity and instance identity coincide, memory is tier-1(a). One-shot workers get
`PI_AGENT_INSTANCE` only; their durable residue is exclusively the harvest line (Pipe 3), never
a resumable session.

**Parent role propagation:** `launch()` already forwards an env block; add
`PI_AGENT_ROLE: <this agent's own role>` (root coordinator: `PI_AGENT_ROLE=coordinator`, set in
the user's shell or global AGENTS.md instruction). This is what makes the fallback path work
recursively with zero per-spawn effort.

**Per-instance memory location:** follow AGENT-ORG §6 exactly —
`instructions/agents/<role>/records/` keyed by **PROFILE, not instance/project**. Instance and
project go in the entry metadata, not the directory tree. Do NOT create per-project record
trees: 18 roles × N projects × M instances is sprawl, and §6's contamination rules already
keep project-private facts in tier-2 (`work/` RECORDs). Files:

```
instructions/agents/<role>/records/experience.md   # verified lessons (existing, Pipe 2 reads)
instructions/agents/<role>/records/dispatch-log.jsonl  # NEW: one line per dispatch (Pipe 3 writes)
```

### Changes
| File | Change |
|---|---|
| `manager.ts` | `ROLE_RE`, `deriveInstanceId()`, `parseSpawnRoleRequired()`, gate in `spawn()`, `info.instanceId`, env `PI_AGENT_INSTANCE`/`PI_AGENT_ROLE` in `launch()`, id in log/deliver lines |
| `extension.ts` | include `instanceId` in `fmt()` status lines |
| `types.ts` | `SubagentInfo.instanceId?: string`, `FanoutMemberResult.instanceId?: string` |
| `pi-coordinator-guard` (follow-up) | registry-validate `[role:]` tokens it sees (division of labor: format here, registry there) |
| `AGENT-ORG.md` brief template | briefs gain the `[role:<name>[.<spec>]]` token next to `[project:]` |

**Mechanical:** derivation, gate, env, logging. **Human-gated:** nothing (identity *naming* is
not identity *change* — profiles are not modified).

---

## PIPE 2 — Experience injection: verified lessons reach every same-role dispatch

### Injection point (exact)
The harness runs `pi.registerTool(...)` + `pi.on("before_agent_start", ...)` in
`registerSubagentChild()` (`extension.ts`). Add a second `before_agent_start` contribution in
the **parent-side** extension — but with the prefix-cache constraint from f1d1899: dynamic
content must NOT enter the system prompt, or the 1.0B-uncached-token problem returns.

Therefore: inject as part of the **task message**, not the system prompt. In `SubagentManager.launch()`,
after resolving the instance id (Pipe 1) and before `this.send(l, { type: "prompt", ... })`:

```ts
const lessons = loadExperienceTail(role, { maxBytes: 2048 });   // pure fs read, cached per role
const message = lessons ? `${lessons}\n\n---\n\n${l.info.task}` : l.info.task;
this.send(l, { type: "prompt", message });
```

`loadExperienceTail()` reads `instructions/agents/<role>/records/experience.md`, takes the
**tail** (newest entries last, so the tail is the freshest — matches the file's append-only
convention), hard-capped at 2048 bytes cut on an entry boundary, prefixed by a fixed one-line
header (`Verified lessons for role-coder (tail of records/experience.md; dated, evidence-backed
only):`). The header+separator is byte-stable per role, so same-role dispatches share a
cacheable prefix up to the first divergent lesson byte — the brief still comes after, so worst
case the divergence point is 2KB in rather than 0.

Cache note (honest): the lessons block changes as the ledger grows, which caps prefix reuse at
"stable until the next harvest". That is the correct trade — a 2KB ledger changing weekly costs
far less than re-sending; and the *system prompt* (the expensive, multi-KB part) stays
byte-identical, which is what f1d1899 protects.

### Freshness / staleness handling (the 2026-11-02 incident)
That incident — a stale model name persisting in memory and being re-injected — is the
cautionary tale. Four hard rules, all mechanical:

1. **Verified-results-only at the write gate** (Pipe 3 ensures entries carry evidence pointers;
   unverified hypotheses are labeled or dropped — AGENT-ORG §6 verbatim).
2. **Dated entries, mandatory**: the schema below requires `date:`; `loadExperienceTail()`
   silently skips any entry whose date line is missing or unparseable (fail-closed to fewer
   lessons, never to garbage).
3. **Hard cap 2048 bytes**: stale lessons decay out of the injection window naturally as newer
   entries push them off the tail. No pruning logic in v1 — the cap *is* the pruner.
4. **No environment facts in injected lessons**: `loadExperienceTail()` filters out entries
   tagged `env:` (model names, endpoints, paths — the stale-model class); those belong in
   config/routing tables that have owners, not in memory. Entries that mix a lesson with an
   env fact keep the lesson, drop the env clause — regex-level filter, documented.

### Injection happens only when a role is known
No derived role (Pipe 1 `roleSource: "none"`) → no injection (nothing keyed to inject). This
makes Pipe 1 the precondition and gives a second measurable incentive for role naming.

### Changes
| File | Change |
|---|---|
| `manager.ts` | `loadExperienceTail()` (+ tests), call in `launch()`; accepts an optional `experienceRoot` in `ManagerOptions` for hermetic tests (default `instructions/agents/` resolved from the spawner's cwd, falling back to the PiAgents repo root via env `PI_AGENTS_HOME`) |
| Role card AGENTS.md files | one line added to §5.1 standing-brief language: "the harness injects the tail of your profile's experience ledger into every dispatch; treat injected lessons as dated, evidence-backed, and overridable by the current brief" |

**Mechanical:** read + tail + cap + inject. **Human-gated:** nothing at injection; correctness
of entries is gated at write time (Pipe 3) and curation is a follow-up.

---

## PIPE 3 — Harvest gate: settlement cannot close without a harvest line

### Who writes it: the manager, automatically — parent curation is never a blocker
AGENT-ORG §5.1 makes harvest "the parent's non-delegable duty", and the audit shows duties that
are only prose get skipped. The lightest mechanism that closes the loop: **the harness writes a
structured raw-harvest line at settle time** from data it already has, plus one self-report
field from the worker. The parent's duty shrinks to *curation* (edit/promote/delete lines) —
an append-then-prune model where the default is that memory exists.

### Worker self-report field
Extend `report_to_parent` (`registerSubagentChild`, `extension.ts`) with one optional param:

```
lesson?: string   // ≤300 chars, transferable, verified-result-backed (omit if none)
```

And the final-message contract (CHILD_GUIDE) gains one sentence: "If the task produced a
transferable lesson, also send one `report_to_parent {status:"ready", lesson:"…"}` — or include
it in your final message after the marker `LESSON:`." Both paths are captured; neither blocks a
normal report.

### Manager-side write (in `finish()`, `manager.ts`)
On **every terminal state**, if `info.instanceId` is set, append one JSONL line to
`instructions/agents/<role>/records/dispatch-log.jsonl`:

```json
{"date":"2026-12-10","instance":"role-coder@medical","dispatch":"sa12","project":"medical",
 "status":"done|failed|stopped","emptySettlement":false,
 "lesson":"…worker self-report or LESSON marker, truncated 300…","verified":false,
 "resultRef":".pi/subagents/sa12-k3f9/result.md","depth":2,"spawnedBy":"sa7"}
```

- **`verified:false` by construction**: the raw line is *claimed* experience. It is injected to
  parents (Pipe 2 reads only `experience.md`, never the raw log) **never** — the injection path
  reads only entries the parent has curated across with `verified:true`.
- **Curated promotion (the only write to `experience.md`)**: the parent, when reviewing a
  `done` result it has itself filesystem-verified (UP-CHECK §3 step 4 — already its duty),
  appends a dated entry to `records/experience.md` in the existing one-line format. The
  coordinator guard's `harvest_check.py` (exists, report-only) flips to `--strict` in the
  coordinator's own session-check list: a `done` dispatch whose raw-harvest line was written
  but whose role's `experience.md`/project `work/` gained nothing within 48h is flagged in the
  coordinator's periodic check — visible pressure, not a hard block on the parent (hard-blocking
  the parent mid-tree orphans children; the settlement gate only gates the *worker*).
- **Settlement gate extension (the hard part, mirrors c5b9a22)**: in `onSettled`, before
  accepting `done`, the worker must have either sent a `lesson` field or the empty-lesson case
  is *allowed but recorded* (`lessonMissing: true` in the raw line). Do NOT refuse settlement
  for a missing lesson — "no lesson" is a legitimate outcome for mechanical tasks, and fabricating
  one to pass a gate is exactly the fabricated-critique precedent. The gate is: **the raw line
  always exists** (written by the manager from data it independently holds — result state,
  transcript, report args), so the loop's bookkeeping can never be skipped by the worker or
  parent; only the *quality* step is human-gated.
- **Append-only + user-only identity**: raw log and experience.md are append-only files; nothing
  in any pipe edits role cards, profiles, roster, or `AGENT-ORG.md` (identity changes are
  user-only; profile *memory append* is the explicitly allowed form). Deletion happens only via
  git commits by the user/curator — never programmatically.

### Changes
| File | Change |
|---|---|
| `extension.ts` | `lesson` param on `report_to_parent`; CHILD_GUIDE sentence |
| `manager.ts` | `types.ts` `Report.lesson?`; capture in `onReport`; raw-harvest append in `finish()`; `ManagerOptions.harvestRoot?` for tests |
| `tools/harvest_check.py` | read the new `dispatch-log.jsonl` as a second evidence source (currently it only diffs `experience.md` mtime — raw lines make it precise instead of heuristic) |
| Parent card text (AGENT-ORG §5.1 wording tweak) | duty reworded: "verify the child's result (UP-CHECK), then promote any raw-harvest `lesson` worth keeping into `experience.md` — curation, not authorship" |

**Mechanical:** raw-line write, lesson capture, gate bookkeeping. **Human-gated:** promotion to
`experience.md` (parent, after its own verification), deletion/prune (user).

---

## Evolution metric — knowing the loop is turning

All four counters are derivable from artifacts the pipes themselves produce (no new telemetry):
`routing.log` (instanceId, roleSource), `dispatch-log.jsonl`, `experience.md` git history,
and provider usage records.

| Metric | Definition | Baseline (AUDIT.md, 11-20→12-10) | Target @ 4 weeks | Source |
|---|---|---|---|---|
| **M1 · Role-instance coverage** | % of dispatches with a derived `instanceId` | 1/218 = **0.5%** | ≥90% (fallback path counts; `roleSource:"none"` <10%) | routing.log |
| **M2 · Experience inflow** | curated entries per role per week; and % of `done` dispatches with a raw lesson line | ~1 entry/week across all roles (coder only); harvest "not happening" | ≥3 roles with ≥2 curated entries/week; raw-lesson rate ≥40% of done dispatches | dispatch-log.jsonl + git log of `records/*/experience.md` |
| **M3 · Cache health** | subagent `cacheRead / input` token share | **0 / 1.003B = 0%** (Pipe 2 must not regress f1d1899's fix) | >0% verifiable on `sglang-glm`; system-prompt sections byte-identical (existing check) | usage records |
| **M4 · Repeat-mistake rate** | same-role dispatches whose brief/deviation class matches a lesson already in that role's ledger (sample: brief-deviation notes, 31/218 ≈ 14% loose) | ~14% loose / ≥8 two-strike retries | declining trend vs M2 growth; objective-id in briefs (audit recommendation) makes it exact | result.md deviation notes × ledger |

Weekly review: one table, four numbers, five minutes — this is the loop's dashboard, kept in
`work/2026-12-10-evolution-loop/METRICS.md` after rollout week 1.

---

## Rollout order (each step independently revertible)

1. **Pipe 1 (identity gate) first** — everything else keys off it; zero-infra, one chokepoint,
   env kill switch. Ship with the fallback-derive path so compliance jumps immediately without
   brief-template discipline.
2. **Pipe 3 raw lines** next (manager writes dispatch-log.jsonl) — starts the record even before
   curation habit exists; extend `harvest_check.py` the same week.
3. **Pipe 2 injection** third — only meaningful once ledgers exist; the 2KB tail of a thin
   ledger is harmless, so it can ship early, but sequencing after 3 avoids injecting
   near-empty blocks and confusing the metric baseline.
4. **Pipe 3 curation habit + M-dashboard** last — purely procedural; guard instructions +
   coordinator card wording.
5. Config-level follow-ups from the audit (defaultProvider flip, routing failover) are
   prerequisites for a meaningful M3 and are user-approved config, out of scope here.

## Explicit non-goals / invariants
- No per-project or per-instance record trees; profile-keyed only (§6).
- No injection of unverified/stale/env facts (dated, capped, env-filtered, tail-only).
- No settlement refusal for missing lessons (fabrication risk); settlement gate stays
  output-emptiness-only (c5b9a22 scope).
- No programmatic writes to role cards, roster, profile identity, or KB scope — user-only.
- No pruning daemon: the 2KB cap decays staleness; manual prune is a user git commit.

## Open questions for the user (real decisions only)

1. **Prune authority for `experience.md`:** the 2KB injection cap makes entries *invisible*
   over time but never deletes them. Should a monthly user-approved prune (delete or archive
   lines older than N weeks with no reuse) be added to the coordinator's duties, or is
   append-only + cap permanent?
2. **Is the hard role gate (`PI_SPAWN_REQUIRE_ROLE`, default ON) acceptable for ad-hoc
   personal-task spawns**, or should unnamed spawns be allowed for depth-≥2 worker leaves
   (where the parent's role fallback already covers most cases) — i.e. enforce at root only?
3. **dispatch-log.jsonl retention:** it grows one line per dispatch (~18/week currently).
   Commit it to git (auditable, bloats the repo slowly) or gitignore it and treat raw lines as
   ephemeral feedstock (curated `experience.md` is the only durable memory)?

# Agent-Stack Audit — 3 weeks of live dispatch data (2026-11-20 → 2026-12-10)

Analyst card, proposal-only. Data: `.pi/subagents/*/events.jsonl` + `result.md`
(218 dispatches in window, out of 508 lifetime), `~/.pi/agent/logs/coordinator-guard.jsonl`,
`~/.pi/agent/crashes.json`, `~/.pi/agent/memory/distiller/state.json`,
`knowledge-base/atoms/`, main sessions under `~/.pi/agent/sessions/--Users-yuyuan-PiAgents--/`.
No code or config was modified. Committed per instructions.

**Caveats up front (read before trusting any number):**
- `~/.pi/agent/logs/routing.log` **does not exist** — no fallback-strike / ambiguous-provider
  death log is being written, so routing behavior had to be inferred from event transcripts.
  That log absence is itself finding #2's evidence.
- Distiller `llmUsed` history is not persisted (only the last run in `state.json`); per-run
  rates over the window are unverifiable. Last run (2026-12-11, idle-debounce): scanned 2,
  written 0, `llmUsed: true`.
- Wall-time averages are confounded by task size (per-dispatch briefs are not classified by
  complexity); treat provider timing deltas as directional, not exact.
- "Reasoning-loop degeneration" (~150KB repeated text) was **not detected**: scanning all
  218 transcripts for thinking blocks repeated ≥3× totaling >100KB found **0 cases**. I could
  not confirm this failure mode exists in the window.

---

## Ranked top-5 improvements

### 1. Retire `training-coder` as the default provider for subagents (highest impact)
**Evidence.** 180/218 dispatches (82.6%) ran on provider `training-coder`
(model `GLM-5.3-Flash`); 38 on `sglang-glm` (`glm-5.3-flash`). The 4 dispatches that died
with `auto_retry_end success:false, finalError:"Connection error."` after 3 attempts —
`sa82-cbuk`, `sa1-iumd`, `sa25-nxqa`, `sa81-ip9u` — were **all** `training-coder`, and all
four settled `aborted:false` with empty output (silent deaths). 14 dispatches carried
`stopReason:"error"` turns (80 total error turns), again concentrated on `training-coder`.
Average wall time per dispatch: 51.5 min on `training-coder` vs 5.7 min on `sglang-glm`
(size-confounded, but a 9× gap is not task mix). `settings.json` still pins
`"defaultProvider": "training-coder"`, and the user's own profile memory
(`~/.pi/agent/memory/profile.md`, 2026-11-09) says subagent spawns must target
`GLM-5.3-Flash` — the flaky path is the *enforced* path.
**Root cause.** Default provider pin + no automatic failover on connection death; retry
exhaustion produces a "settled, not aborted" end state, so the coordinator sees the dispatch
as done.
**Fix.** Flip `defaultProvider` to `sglang-glm/glm-5.3-flash`; add a routing failover rule
(provider unreachable ×2 → re-route to the other GLM endpoint) in `model-routing.json`; make
routing decisions actually logged to `~/.pi/agent/logs/routing.log` (file is missing today).
**Owner:** user approval + coordinator config; routing-log work belongs in the
`pi-coordinator-guard`/superagent package. **Effort:** S (config) + M (failover + logging).

### 2. Gate settlements on non-empty final output ("silent death" class)
**Evidence.** 30/218 dispatches (13.8%) settled with **empty final assistant text**
(`get_last_assistant_text` → empty; examples `sa10-erys`, `sa26-pbve`, `sa18-j33p`,
`psyact-data-hunt`, `sa57-fmx1`, `sa25-we7r`…). 30/218 have missing/empty `result.md`
(same 30, minus a couple). 6 had **zero tool calls** and no events of substance
(`sa82-cbuk`, `sa1-iumd`, `research-memory`, `research-rsi`, `sa81-ip9u`, `research-mcevobench`)
— pure connection deaths recorded as successful settles. The coordinator cannot distinguish
"done, said nothing" from "done".
**Root cause.** `agent_settled {aborted:false}` is emitted even when every turn errored
(`auto_retry_end success:false`) or the model produced no text. Settlement semantics conflate
"process ended" with "task delivered".
**Fix.** In `pi-superagent` (subagent harness): (a) if all turns errored or final text is
empty, emit `agent_settled {aborted:true, reason:"no-output"}`; (b) coordinator-side,
treat empty-final-text settles as failures and auto-re-dispatch once with the prior
transcript attached. **Owner:** `pi-superagent` package (harness) + coordinator brief loop.
**Effort:** M.

### 3. Prompt caching on subagent traffic is completely inactive — ~1.0B uncached input tokens
**Evidence.** Summed over all subagent dispatches in the window: input **1,002,759,303**
tokens, cacheRead **0**, output 12.1M. (Main session: 1.106B input with 45.4M cacheRead —
caching partially works there.) The subagent system prompt (harness preamble + tool
definitions, several KB) plus the standing brief is re-sent full-price on every turn of
every dispatch (~14.5k `toolUse` turns). At `glm-5.3-flash` pricing this is the dominant
cost line, and it also explains part of the wall-time gap in #1.
**Root cause.** All subagent traffic goes over the `openai-completions` API with cache
prefix fields never populated (`cacheRead:0`, `cacheWrite:0` in every message usage record);
the `training-coder` endpoint evidently doesn't return cache accounting even if the server
caches internally, so nothing is verifiable or billable at cached rates.
**Fix.** Prefer the `sglang-glm` endpoint for subagents (doubles as #1) and verify its
prefix-cache accounting surfaces `cacheRead`; keep dispatch prompts stable-prefix
(system prompt + role card first, per-dispatch brief last) so the cache actually hits.
**Owner:** pi-ai provider config / `training-coder` + `sglang-glm` server operators; brief
template owner is the coordinator card. **Effort:** S to switch, M to verify accounting.

### 4. The 18-card role system is de facto bypassed — prune or enforce
**Evidence.** Of 218 dispatches, only **1** was ever named as a role instance
(`role-operator@gpu-infra`, 2026-11-29). Card names appear ad hoc in briefs (operator ×30
briefs, writer/coder/reviewer ×7 each, evaluator/scout ×4, security ×3, researcher ×1) —
and that counts prose mentions, not invocations. At least **10 of 18 cards have zero
traceable usage** in the window (analyst, curriculum-designer, designer, memory-curator,
planner, product-manager, prompt-engineer, tech-lead, tester, visualizer). Meanwhile
re-dispatch pressure shows up elsewhere: 8 retry-suffixed dirs (`*-fix*`, `*-2x41`,
`*-eq88`…) and 19 briefs explicitly referencing a previous failed attempt for the same
objective — the "recurring niche → hire an individual" gate (≥3 dispatches, ROSTER.md) is
being met without ever hiring.
**Root cause.** Briefs don't follow the `role-<individual>@<project>` convention
(AGENT-ORG §5.1); the coordinator names sessions by task (`sa*`, `bridge-*`, `mist-*`) and
never declares the card, so per-card experience files (`instructions/agents/<profile>/records/`)
never accumulate — the asset the roster was designed to grow.
**Fix.** Two options, user's call: (a) **enforce** — make the coordinator guard
(`pi-coordinator-guard`, which already denies `dispatch_unknown_project` ×9 and
`dispatch_missing_project_tag` ×2 in-window) also require a `role-<card>@<project>` instance
id in every spawn; or (b) **prune** — archive the 10 dead cards and keep the 6–8 with real
traffic. Option (a) is recommended; it converts #2's re-dispatch data into hiring evidence.
**Owner:** coordinator instructions (`AGENT-ORG.md` brief template) + `pi-coordinator-guard`
dispatch gate. **Effort:** M.

### 5. Coordinator-guard mutating-bash blindness is showing real incidents
**Evidence.** Since 11-20: 110 guard entries. Only **20 hard denials**
(`dispatch_unknown_project` ×9, `edit_write` ×7, `edit_write_deny_all` ×2,
`dispatch_missing_project_tag` ×2). The 89 `mutating_bash` entries in-window are all
`decision:"would_deny"` — i.e. logged-but-passed — and the excerpts include genuinely
dangerous commands that were **not** blocked: `kill -9`/`pkill -9 -f "pi --print"`
(2026-11-23T09:53Z), an external `ssh` port probe against `106.54.195.163`
(2026-11-23T09:56Z), and a heredoc writing an `apiKey` to `~/.config/mc2`
(2026-11-23T11:33Z). False-positive assessment: the sampled denials (`git_commit` ×39,
`process_kill` ×21, `overwrite_outside_temp` ×20 as would-deny) are mostly benign
work-tree commits — the `git_commit` pattern alone fires 39× in-window and reads as
routine activity, i.e. noisy.
**Root cause.** The guard runs bash in observe semantics for the highest-risk category
while hard-denying the low-risk dispatch-tagging categories — inverted priorities; also
no mechanism records "denied then reworded-same-task", so the false-positive rate is
unmeasurable by design.
**Root-cause fix + measurement.** Switch `mutating_bash` to `enforce` (deny `process_kill`,
`rm_rf`, outbound `ssh` from subagents; allow-list `git commit` inside project work trees);
add a `denied→re-dispatched-same-objective` correlation field so false positives become
countable. **Owner:** `pi-coordinator-guard` package. **Effort:** M.

**Not ranked (checked, looked healthy):** memory loop — distiller alive
(lastRun `llmUsed:true`, idle-debounce trigger), 19 atom files / 1,008 atoms under
`knowledge-base/atoms/piagents/` with schema'd constraint/preference kinds and
source-session pointers (evidence field is usually empty — minor quality gap);
`profile.md` injection is wired (`before_agent_start` section injection, code path
confirmed active); crashes.json has **0** crashes since 11-20 (both entries are the
10-19 Telegram "message is not modified" bug, since fixed).

---

## Dispatch-volume table (2026-11-20 → 2026-12-11, by last event mtime)

| Date | Dispatches | | Date | Dispatches |
|---|---|---|---|---|
| 11-20 | 3 | | 12-01 | 10 |
| 11-21 | 1 | | 12-02 | 45 |
| 11-22 | 1 | | 12-03 | 3 |
| 11-23 | 7 | | 12-09 | 13 |
| 11-24 | 11 | | 12-10 | 22 |
| 11-25 | 21 | | 12-11 | 6 |
| 11-26 | 6 | | **Total** | **218** |
| 11-27 | 6 | | | |
| 11-28 | 8 | | | |
| 11-29 | 21 | | | |
| 11-30 | 34 | | | |

Peak days (11-30: 34, 12-02: 45) coincide with the psyact (104 dispatches, 48%) and
minecraft-improver-bench (56, 26%) campaigns.

## Failure taxonomy summary (n=218)

| Class | Count | Share |
|---|---|---|
| Settled with empty final text | 30 | 13.8% |
| Settled `aborted:true` | 14 | 6.4% |
| Zero-tool-call silent deaths | 6 | 2.8% |
| Auto-retry-exhausted connection deaths (`training-coder`) | 4 | 1.8% |
| Dispatches containing `stopReason:error` turns | 14 (80 turns) | 6.4% |
| Thinking-loop degeneration (>100KB repeated) | 0 | 0% |
| Missing/empty `result.md` | 30 | 13.8% |
| Result.md containing explicit brief-deviation/correction notes | 31 (regex-based; ~2 unambiguous: `sa8-32h2` .gitignore negation instead of `git add -f`; `mist-impl-external` missing auto-referral chain on branch) | ~14% (loose) |

**Brief-quality note (finding for #4):** two-strikes violations (same objective ≥3
dispatches) could not be counted reliably — session names are task-scoped sequences
(`sa1..sa12` per project), not objective ids; only the 19 explicit "previous attempt"
brief references and 8 retry-suffixed dirs bound it from below (≥8, likely more).
Recommend the coordinator start embedding a stable `objective-id` in briefs so this
metric becomes measurable.

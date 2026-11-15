<!--
ADR LOG (convention: `instructions/PROJECT-SPACE-STANDARD.md` §3; template
`instructions/templates/decisions.template.md`; model MADR, compressed).
Append-only: entries are NEVER edited after being written; newest at the
bottom. Budget ≤10 lines per entry. Rejected experiments also live here,
with their outcome — never delete an entry, supersede it with a new one.
-->
# Decision log (ADR-style)

Format: **Context → Decision → Consequence**, ≤10 lines per entry, with date
and source pointers. No decision here is re-litigated in docs work — live
files own the behavior.

---

## ADR-001 — Agent org vs Anthropic principles: task-decomposition-primary, roles-as-expertise
**Date**: 2026-11-15 · **Sources**: user directive 14:10 ("写进去") after the coordinator's Telegram assessment; `instructions/AGENT-ORG.md` v1.4 (§2/§3/§5.1/§6); `instructions/ARCHITECTURE.md`; realized-risk record `knowledge-base/daily/2026-11-09.md`.
- **Context**: Anthropic guidance — do NOT split agents by role/responsibility (agents without shared context cannot understand each other); split by TASK. Our org names 18 role profiles, so the design was assessed against that principle.
- **Decision**: aligned by construction — task-decomposition-primary with roles-as-expertise: the §2 decomposition test precedes role selection; one-shot clean-context workers get self-contained briefs with UP-CHECK reflux (§3); no standing/resident teams (§5.1); role memory is a distilled verified-results-only methodology layer, not a shared-context layer (§6). Three honest tensions, each governed:
- (1) role memory is a slow-leak channel for stale context → verified-results-only + scope tags + memory-hygiene scans; realized risk: the 2026-11-02 stale-model-name incident (332 completions under a superseded name propagated via memory into clean worker contexts; corrected 2026-11-09).
- (2) approval-type roles (reviewer/tester/security) ARE responsibility-split on paper → defended as task-split (read+judge is a distinct task) with the recommends-never-self-accepts guard, and the explicit warning against 流程官僚: no mandatory role-gate per PR.
- (3) role-card growth (13→18) risks sliding from task-thinking back to org-chart thinking → decomposition protocol precedes role selection; any new role must show a recurring-dispatch need via the agent-factory A1 gate (≥3 counted dispatches).
- **Consequence**: this ADR binds role proposals and dispatch reviews. Standing test per dispatch: brief self-contained? clean context? single-parent reflux? Anthropic alignment is maintained by practice (briefs, clean context, reflux), not by role vocabulary; tension (3) is the standing watch item on every hiring-gate proposal.

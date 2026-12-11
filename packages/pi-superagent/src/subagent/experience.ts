/**
 * Experience-ledger mechanics for the evolution loop (DESIGN 2026-12-10, Pipes 2 + 4).
 *
 * The ledger is `instructions/agents/<role>/records/experience.md` — an append-only,
 * one-entry-per-line file of DATED, verified lessons (AGENT-ORG §6). Two mechanical
 * operations, both pure text over that file:
 *
 *   - loadExperienceTail(): the Pipe-2 injection payload — the newest dated entries up to
 *     a hard byte cap (default 2048), cut on an entry boundary, env-fact lines filtered,
 *     undated/unparseable lines silently skipped (fail-closed to fewer lessons).
 *   - rollExperienceLedger(): the user-ruled mechanical date-rolling prune (overrides the
 *     design's "cap is the pruner" v1 stance): when the dated tail exceeds the cap, the
 *     oldest entries roll OFF the FILE (rewritten, oldest first), and every rolled-off
 *     line is logged to the role's dispatch-log.jsonl as a `kind:"pruned"` entry so the
 *     prune is auditable. A `<!-- PROTECTED -->` marker comment on (or directly above) an
 *     entry is the user's veto: that entry never rolls off, even past the cap.
 *
 * No JSON, no front-matter: the existing one-line format is `2026-12-10 <lesson text>`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Hard cap of the injected lessons block (header excluded), in bytes. */
export const EXPERIENCE_CAP_BYTES = 2048;
/** A dated entry must carry an ISO date somewhere in the line. */
export const EXPERIENCE_DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/;
/** User veto marker: an entry carrying (or preceded by) this comment never rolls off. */
export const PROTECTED_MARKER = "<!-- PROTECTED -->";

/**
 * Env-fact line filter (the 2026-11-02 stale-model incident class): model names, endpoints,
 * URLs and filesystem paths belong in config/routing tables that have owners — never in
 * injected memory. Regex-level, line-granularity: a line that mixes a lesson with an env
 * clause loses the whole line (documented conservatism; lessons are one-line entries).
 */
export const ENV_FACT_RE = /\benv:|https?:\/\/|--model\b|\b(model|endpoint|url|api[_-]?key|base[_-]?url)\s*[:=]|~\/|\.pi\//i;

export interface ExperienceEntry {
  line: string;
  date?: string;
  protected: boolean;
}

/** Parse the ledger into entries; consecutive non-empty lines, `<!-- PROTECTED -->` on its own line attaches to the next entry. */
export function parseExperienceEntries(content: string): ExperienceEntry[] {
  const out: ExperienceEntry[] = [];
  let pendingProtected = false;
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line === PROTECTED_MARKER) { pendingProtected = true; continue; }
    const date = EXPERIENCE_DATE_RE.exec(line)?.[0];
    out.push({ line, date, protected: pendingProtected || line.includes(PROTECTED_MARKER) });
    pendingProtected = false;
  }
  return out;
}

/** Roll the ledger: keep every PROTECTED entry plus the newest prunable entries within cap; return what rolled off (oldest first). */
export function rollExperienceLedger(content: string, cap = EXPERIENCE_CAP_BYTES): { kept: ExperienceEntry[]; pruned: ExperienceEntry[] } {
  const entries = parseExperienceEntries(content);
  const protectedEntries = entries.filter((e) => e.protected);
  const prunable = entries.filter((e) => !e.protected && e.date);
  // Newest last: fill the budget from the tail of the dated, unprotected entries.
  const keptPrunable: ExperienceEntry[] = [];
  let budget = cap;
  for (let i = prunable.length - 1; i >= 0; i--) {
    const cost = Buffer.byteLength(prunable[i].line, "utf8") + 1; // + newline
    if (cost > budget) break;
    budget -= cost;
    keptPrunable.unshift(prunable[i]);
  }
  const pruned = prunable.slice(0, prunable.length - keptPrunable.length);
  // Undated entries are never rolled programmatically (curator's call); protected always kept.
  const kept = entries.filter((e) => e.protected || !e.date || keptPrunable.includes(e));
  return { kept, pruned };
}

/** Byte-tail selection for injection: newest dated, env-fact-free entries within cap (header excluded). */
function tailEntries(entries: ExperienceEntry[], cap: number): string[] {
  const eligible = entries.filter((e) => e.date && !ENV_FACT_RE.test(e.line)).map((e) => e.line);
  const picked: string[] = [];
  let budget = cap;
  for (let i = eligible.length - 1; i >= 0; i--) {
    const cost = Buffer.byteLength(eligible[i], "utf8") + 1;
    if (cost > budget) break;
    budget -= cost;
    picked.unshift(eligible[i]);
  }
  return picked;
}

export interface LoadExperienceOptions {
  /** Root of the per-role record trees: <root>/<role>/records/experience.md. */
  root: string;
  role: string;
  cap?: number;
  /** Also roll the ledger when the dated tail exceeds the cap (mechanical prune, user veto via PROTECTED). */
  prune?: boolean;
  /** Sink for rolled-off lines (the manager appends them to dispatch-log.jsonl as pruned entries). */
  onPruned?: (role: string, pruned: string[]) => void;
  now?: () => Date;
}

/**
 * The Pipe-2 injection payload: a fixed byte-stable header + the capped dated tail, or
 * undefined when the role has no usable ledger (no injection, never an empty block).
 * With prune:true the file is rewritten first (oldest entries roll off, logged via onPruned).
 */
export function loadExperienceTail(opts: LoadExperienceOptions): string | undefined {
  const file = join(opts.root, opts.role, "records", "experience.md");
  if (!existsSync(file)) return undefined;
  let content: string;
  try { content = readFileSync(file, "utf8"); } catch { return undefined; }
  if (opts.prune) {
    const { kept, pruned } = rollExperienceLedger(content, opts.cap ?? EXPERIENCE_CAP_BYTES);
    if (pruned.length) {
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, kept.map((e) => e.line).join("\n") + (kept.length ? "\n" : ""), "utf8");
        opts.onPruned?.(opts.role, pruned.map((e) => e.line));
      } catch { /* best effort: a failed prune must never break a spawn */ }
      content = kept.map((e) => e.line).join("\n");
    }
  }
  const entries = parseExperienceEntries(content);
  const tail = tailEntries(entries, opts.cap ?? EXPERIENCE_CAP_BYTES);
  if (!tail.length) return undefined;
  const header = `Verified lessons for role-${opts.role} (tail of records/experience.md; dated, evidence-backed only):`;
  return [header, ...tail].join("\n");
}

/** Append raw JSONL lines to a role's dispatch-log.jsonl (created if missing). */
export function appendDispatchLog(root: string, role: string, lines: object[]): void {
  if (!lines.length) return;
  const file = join(root, role, "records", "dispatch-log.jsonl");
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
  } catch { /* best effort: harvest bookkeeping never breaks settlement */ }
}

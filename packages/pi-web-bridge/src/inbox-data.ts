import { statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { readHead, SubagentScanner, type SubagentView } from "./state.ts";

/**
 * SA Inbox triage source. Reuses SubagentScanner (state.ts) for ALL file
 * parsing / status derivation — this module only adds the inbox-specific
 * digest + unread-cursor bookkeeping on top of the scanned views.
 *
 * The unread cursor is a per-dir version stamp (`<resultMtimeMs>:<eventsSize>`)
 * the BROWSER persists in localStorage; the server merely mints the stamps so
 * the client can diff "new content since I last looked" without extra routes.
 */

/** First bytes of result.md used for the one-line digest (head, not tail). */
const DIGEST_HEAD_BYTES = 2048;
/** Digest length cap (one line, table-sized). */
export const DIGEST_MAX_CHARS = 160;

export interface InboxRow {
  id: string;
  /** Display id: collision-suffix stripped for session-named dirs (deriveSession). */
  display: string;
  session: string | null;
  status: SubagentView["status"];
  lastActivity: number;
  label: string | null;
  /** One-line digest: first meaningful line of result.md (done) or the latest task/report line (running/blocked). */
  digest: string;
  result: boolean;
  /** Unread version stamp: result.md mtime + events.jsonl size. */
  cursorValue: string;
  usage?: { totalTokens: number; costTotal: number; toolCalls: number };
}

export interface InboxSnapshot {
  ok: true;
  now: number;
  rows: InboxRow[];
}

/**
 * One-line digest for a scanned view.
 * - done: first MEANINGFUL line of result.md (skips blank lines, bare markdown
 *   headings and hr rules — a "# Result" title says nothing); falls back to the
 *   first non-empty line, then the scanner's own excerpt.
 * - running/blocked: the latest task-token line already extracted by the
 *   scanner's events tail (lastExcerpt carries the last assistant text or the
 *   latest report_to_parent summary); falls back to the task label.
 */
export function digestOf(view: SubagentView, resultHead: string | null): string {
  if (view.status === "done") {
    if (resultHead) {
      for (const raw of resultHead.split("\n")) {
        const line = raw.trim();
        if (!line) continue;
        if (/^#{1,6}\s/.test(line) || /^(-{3,}|\*{3,})$/.test(line)) continue; // headings are titles, not findings; hr skipped
        return clip(line.replace(/[*_`>]/g, ""));
      }
      const any = resultHead.split("\n").map((l) => l.trim()).find(Boolean);
      if (any) return clip(any);
    }
    return clip(view.lastExcerpt) || clip(view.label ?? "");
  }
  // running / blocked: scanner tail = last assistant text, else last report summary
  return clip(view.lastExcerpt) || clip(view.label ?? "");
}

function clip(s: string): string {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > DIGEST_MAX_CHARS ? t.slice(0, DIGEST_MAX_CHARS - 1) + "\u2026" : t;
}

/**
 * Unread version stamp for one dir. result.md mtime guards the "new reply
 * landed" case; events.jsonl size guards live progress on running dirs.
 */
export function cursorValue(resMtimeMs: number, eventsSize: number): string {
  return `${Math.round(resMtimeMs)}:${eventsSize}`;
}

export function rowCursorValue(dir: string, id: string): string {
  const d = join(dir, id);
  let resM = 0;
  let evSize = 0;
  try {
    const res = join(d, "result.md");
    if (existsSync(res)) resM = statSync(res).mtimeMs;
  } catch { /* unreadable -> 0 */ }
  try { evSize = statSync(join(d, "events.jsonl")).size; } catch { /* unreadable -> 0 */ }
  return cursorValue(resM, evSize);
}

/**
 * True when the stored cursor for this dir does NOT match the current version
 * stamp (i.e. new result/progress since the last view). A missing cursor
 * (first visit) counts as READ — the first load establishes the baseline
 * instead of flagging the user's whole history unread.
 */
export function isUnread(row: Pick<InboxRow, "cursorValue">, storedCursor: string | null | undefined): boolean {
  if (storedCursor === null || storedCursor === undefined || storedCursor === "") return false;
  return storedCursor !== row.cursorValue;
}

/**
 * Build the /inbox snapshot. The scanner (state.ts) owns every file parse;
 * per done-row we additionally read the HEAD of result.md for the digest —
 * a straight readHead, no re-parsing of events.
 */
export function buildInboxSnapshot(dir: string, scanner: SubagentScanner): InboxSnapshot {
  const views = scanner.scan(dir);
  const rows: InboxRow[] = views.map((v) => {
    let resultHead: string | null = null;
    if (v.result) {
      const head = readHead(join(dir, v.id, "result.md"), DIGEST_HEAD_BYTES);
      resultHead = head.trim() ? head : null;
    }
    return {
      id: v.id,
      display: v.session ?? v.id,
      session: v.session,
      status: v.status,
      lastActivity: v.lastActivity,
      label: v.label,
      digest: digestOf(v, resultHead),
      result: v.result,
      cursorValue: rowCursorValue(dir, v.id),
      ...(v.usage ? { usage: v.usage } : {}),
    };
  });
  return { ok: true, now: Date.now(), rows };
}

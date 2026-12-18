import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cp, mkdtemp, mkdir, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SubagentScanner } from "../src/state.ts";
import { buildInboxSnapshot, cursorValue, digestOf, isUnread } from "../src/inbox-data.ts";
import { createBridgeServer, type BridgeServer } from "../src/server.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const FIXTURES = new URL("./fixtures/", import.meta.url).pathname;
const pageSrc = readFileSync(join(here, "..", "src", "inbox.html"), "utf8");

const evLine = (ev: object) => JSON.stringify(ev) + "\n";
const TASK = evLine({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "[project:psyact] investigate flaky login test" }] } });
const MODEL = evLine({ type: "message_start", message: { role: "assistant", content: [], api: "x", provider: "p", model: "test-model-9" } });
const PROGRESS = evLine({ type: "tool_execution_start", toolCallId: "t1", toolName: "report_to_parent", args: { status: "progress", summary: "reproduced the flake, bisecting" } });
const ASSIST = evLine({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Found the race: token refresh happens after redirect." }] } });

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "wbinbox-"));
  // Done: real redacted fixture (result.md present).
  await cp(join(FIXTURES, "sa-fixture"), join(dir, "sa-fixture"), { recursive: true });
  // Running: events tail carries the latest assistant text.
  await mkdir(join(dir, "sa-running"));
  await writeFile(join(dir, "sa-running", "events.jsonl"), TASK + MODEL + PROGRESS + ASSIST);
  await utimes(join(dir, "sa-running", "events.jsonl"), Date.now() / 1000, Date.now() / 1000);
  return dir;
}

// ---------- digest ----------
describe("inbox digest", () => {
  test("done: first MEANINGFUL line of result.md (skips blank + bare headings)", () => {
    const view = {
      id: "x", label: null, session: null, model: null, status: "done" as const,
      lastActivity: 0, lastExcerpt: "…tail excerpt fallback", result: true,
      spawned_by: null, depth: null,
    };
    assert.equal(digestOf(view, "# Result\n\n\nActual finding goes here\nmore"), "Actual finding goes here");
    assert.equal(digestOf(view, "# Result"), "# Result"); // no meaningful line: fall back to first non-empty
    assert.equal(digestOf(view, null), "…tail excerpt fallback");
    assert.equal(digestOf(view, "---\n\nBody line"), "Body line"); // hr rules skipped
  });

  test("running/blocked: scanner tail (latest assistant text / report), then label", () => {
    const view = {
      id: "x", label: "[project:psyact] investigate flaky login test", session: null, model: null,
      status: "running" as const, lastActivity: 0,
      lastExcerpt: "Found the race: token refresh happens after redirect.", result: false,
      spawned_by: null, depth: null,
    };
    assert.equal(digestOf(view, null), "Found the race: token refresh happens after redirect.");
    assert.equal(digestOf({ ...view, lastExcerpt: "" }, null), "[project:psyact] investigate flaky login test");
  });

  test("digest is clipped to one line", () => {
    const view = {
      id: "x", label: null, session: null, model: null, status: "done" as const,
      lastActivity: 0, lastExcerpt: "", result: true, spawned_by: null, depth: null,
    };
    const long = "word ".repeat(60).trim();
    const d = digestOf(view, long);
    assert.ok(d.length <= 160, `digest length ${d.length}`);
    assert.ok(d.endsWith("…"));
    assert.ok(!d.includes("\n"));
  });
});

// ---------- unread cursor ----------
describe("inbox unread cursor", () => {
  test("cursorValue tracks result mtime + events size", () => {
    assert.equal(cursorValue(1000.4, 55), "1000:55");
    assert.notEqual(cursorValue(1000, 55), cursorValue(1000, 56));
    assert.notEqual(cursorValue(1000, 55), cursorValue(2000, 55));
  });

  test("isUnread: mismatch = unread, exact match = read, first sight (no cursor) = read", () => {
    const row = { cursorValue: "100:5" };
    assert.equal(isUnread(row, "100:5"), false);
    assert.equal(isUnread(row, "100:6"), true);
    assert.equal(isUnread(row, null), false);
    assert.equal(isUnread(row, undefined), false);
    assert.equal(isUnread(row, ""), false);
  });
});

// ---------- snapshot over fixture dirs ----------
describe("buildInboxSnapshot over fixture dirs", () => {
  test("rows reuse scanner status/derivation and carry digest + cursor stamps", async () => {
    const dir = await makeDir();
    const snap = buildInboxSnapshot(dir, new SubagentScanner());
    assert.equal(snap.ok, true);
    const byId = new Map(snap.rows.map((r) => [r.id, r]));
    assert.deepEqual([...byId.keys()].sort(), ["sa-fixture", "sa-running"]);

    const done = byId.get("sa-fixture")!;
    assert.equal(done.status, "done");
    assert.equal(done.result, true);
    assert.ok(done.digest.length > 0 && !done.digest.includes("\n"));
    assert.match(done.cursorValue, /^\d+:\d+$/);

    const running = byId.get("sa-running")!;
    assert.equal(running.status, "running");
    assert.equal(running.result, false);
    assert.equal(running.digest, "Found the race: token refresh happens after redirect.");
    assert.equal(running.cursorValue, `0:${TASK.length + MODEL.length + PROGRESS.length + ASSIST.length}`);
    assert.equal(running.label, "[project:psyact] investigate flaky login test");

    // New content flips the unread decision against a stale stored cursor.
    assert.equal(isUnread(running, running.cursorValue), false);
    assert.equal(isUnread(running, `0:${5}`), true);
  });

  test("missing dir degrades to an empty snapshot (never throws)", () => {
    const snap = buildInboxSnapshot("/nonexistent/wbinbox", new SubagentScanner());
    assert.equal(snap.ok, true);
    assert.deepEqual(snap.rows, []);
  });
});

// ---------- server routes ----------
function listen(server: BridgeServer): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
}

describe("inbox server routes", () => {
  test("GET /inbox serves the snapshot; /inbox.html serves the page", async () => {
    const dir = await makeDir();
    const server = createBridgeServer({
      project: "demo",
      inject: () => true,
      sessionFile: () => undefined,
      subagentsDir: () => dir,
      indexHtml: () => "<html></html>",
      inboxHtml: () => pageSrc,
      inboxPanel: () => buildInboxSnapshot(dir, new SubagentScanner()),
    });
    const port = await listen(server);
    try {
      const snap = await (await fetch(`http://127.0.0.1:${port}/inbox`)).json();
      assert.equal(snap.ok, true);
      assert.equal(snap.rows.length, 2);
      const page = await (await fetch(`http://127.0.0.1:${port}/inbox.html`)).text();
      assert.ok(page.includes("SA Inbox"));
    } finally {
      server.closeBridge();
    }
  });

  test("unwired /inbox degrades fail-open; absent /inbox.html 404s", async () => {
    const server = createBridgeServer({
      project: "demo",
      inject: () => true,
      sessionFile: () => undefined,
      subagentsDir: () => "/nonexistent",
      indexHtml: () => "<html></html>",
    });
    const port = await listen(server);
    try {
      const snap = await (await fetch(`http://127.0.0.1:${port}/inbox`)).json();
      assert.equal(snap.ok, false);
      assert.ok(String(snap.note).includes("not wired"));
      const page = await fetch(`http://127.0.0.1:${port}/inbox.html`);
      assert.equal(page.status, 404);
    } finally {
      server.closeBridge();
    }
  });
});

// ---------- page source invariants (same style as paperbot/overview tests) ----------
describe("inbox page source (src/inbox.html)", () => {
  test("composes ONLY whitelisted GET endpoints (relative, sub-path safe)", () => {
    const fetches = [...pageSrc.matchAll(/api\(\s*["'`]([a-z][a-z/?=&-]*)/g)].map((m) => m[1].split("?")[0]);
    assert.deepEqual([...new Set(fetches)].sort(), ["inbox", "projects", "sub-log"]);
    assert.ok(!/api\(["'`]\//.test(pageSrc), "fetch paths must stay relative");
    assert.ok(!/fetch\(["'`]\//.test(pageSrc), "no direct absolute fetch calls");
  });

  test("escape-first rendering: no innerHTML/outerHTML/document.write anywhere", () => {
    for (const bad of ["innerHTML", "outerHTML", "document.write", "insertAdjacentHTML"]) {
      assert.ok(!pageSrc.includes(bad), `untrusted data must never pass through ${bad}`);
    }
    assert.ok(pageSrc.includes("textContent"), "DOM text goes through textContent");
  });

  test("unread cursor persists in localStorage and rows render unread state", () => {
    assert.ok(pageSrc.includes("pi-inbox-cursors"));
    assert.ok(pageSrc.includes("mark all read"));
    assert.ok(pageSrc.includes("cursorValue"));
  });

  test("slide-in detail + filters present; inclusive-cursor incremental log fetch", () => {
    assert.ok(pageSrc.includes('id="detail"'));
    assert.ok(pageSrc.includes('id="f-status"'));
    assert.ok(pageSrc.includes('id="f-proj"'));
    assert.ok(pageSrc.includes('id="f-text"'));
    assert.ok(pageSrc.includes("&after="), "detail log polls use the after cursor");
  });
});

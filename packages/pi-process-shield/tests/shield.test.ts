import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import processShield, {
  activateProcessShield,
  createDedupe,
  createShieldHandlers,
  isNetworkClass,
  registeredShieldHandlers,
  type ShieldHandlerPair,
} from "../src/extension.ts";

/**
 * Crash-shield semantics. Pure logic (classification, cause chains, dedupe,
 * handler behavior via injected sinks) is tested in-process; REAL process
 * semantics (survive vs exit(1)) are proven in child processes with no other
 * listeners, mirroring the pi-web-bridge outage-probe style.
 */
const PREFIX = "[pi-process-shield]";

const netErr = (msg: string, code: string) => Object.assign(new Error(msg), { code });

function spy(): { fn: (...args: unknown[]) => void; calls: unknown[][] } {
  const calls: unknown[][] = [];
  return { fn: (...args: unknown[]) => { calls.push(args); }, calls };
}

const shieldLines = (stderr: string, kind: "WARN" | "FATAL"): string[] =>
  stderr.split("\n").filter((l) => l.startsWith(`${PREFIX} ${kind}`));

// ---------- child-process probe harness (mirrors outage.test.ts) ----------
const here = dirname(fileURLToPath(import.meta.url));
const CHILD = join(here, "fixtures", "shield-child.ts");

function runChild(
  scenario: string,
  env: Record<string, string> = {},
  timeoutMs = 10_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, scenario], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${scenario}: child timed out after ${timeoutMs}`));
    }, timeoutMs);
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

describe("classification: isNetworkClass", () => {
  const cases: Array<[name: string, reason: unknown]> = [
    ["code ECONNRESET", netErr("socket hang up", "ECONNRESET")],
    ["message 'fetch failed'", new Error("fetch failed")],
    ["pi-telegram long-poll Conflict/getUpdates", new Error("Conflict: Terminated by other getUpdates request")],
    ["code ERR_STREAM_PREMATURE_CLOSE", netErr("stream closed", "ERR_STREAM_PREMATURE_CLOSE")],
    ["string 'premature close'", "premature close"],
    ["code EAI_AGAIN", netErr("dns fail", "EAI_AGAIN")],
    ["message 'The operation was aborted'", new Error("The operation was aborted")],
    ["code ETIMEDOUT", netErr("tunnel dead", "ETIMEDOUT")],
    ["code ENOTFOUND", netErr("getaddrinfo fail", "ENOTFOUND")],
    ["message 'socket hang up'", new Error("socket hang up")],
    ["message 'premature close'", new Error("premature close")],
  ];
  for (const [name, reason] of cases) {
    test(`network-class: ${name} → survive`, () => {
      assert.equal(isNetworkClass(reason), true);
    });
  }

  const negative: Array<[name: string, reason: unknown]> = [
    ["plain Error", new Error("boom")],
    ["TypeError", new TypeError("Cannot read properties of undefined (reading 'id')")],
    ["unrelated code", Object.assign(new Error("bad arg"), { code: "EINVAL" })],
    ["null", null],
    ["undefined", undefined],
    ["number", 42],
    ["empty object", {}],
  ];
  for (const [name, reason] of negative) {
    test(`not network-class: ${name} → crash`, () => {
      assert.equal(isNetworkClass(reason), false);
    });
  }
});

describe("classification: Error.cause chains (bounded walk)", () => {
  test("level-1 cause is classified", () => {
    const err = new Error("request failed", { cause: netErr("socket hang up", "ECONNRESET") });
    assert.equal(isNetworkClass(err), true);
  });

  test("network cause three hops below the reason is classified (walk limit)", () => {
    // err(0) → e1(1) → e2(2) → netErr(3): hop 3 is the last inspected level.
    const e2 = new Error("level2");
    const e1 = new Error("level1", { cause: e2 });
    const err = new Error("top", { cause: e1 });
    (e2 as { cause?: unknown }).cause = netErr("fetch failed", "ECONNRESET");
    assert.equal(isNetworkClass(err), true);
  });

  test("boundary: network cause four hops below is OUT of range → crash", () => {
    // err(0) → e1(1) → e2(2) → e3(3) → netErr(4): hop 4 is never inspected.
    const e3 = new Error("level3");
    const e2 = new Error("level2", { cause: e3 });
    const e1 = new Error("level1", { cause: e2 });
    const err = new Error("top", { cause: e1 });
    (e3 as { cause?: unknown }).cause = netErr("socket hang up", "ECONNRESET");
    assert.equal(isNetworkClass(err), false);
  });

  test("non-Error cause carrying a network message is classified", () => {
    const err = new Error("wrapped", { cause: "fetch failed" });
    assert.equal(isNetworkClass(err), true);
  });

  test("circular cause chain terminates (bounded walk, no hang)", () => {
    const err: Error & { cause?: unknown } = new Error("boom");
    err.cause = err;
    assert.equal(isNetworkClass(err), false);
  });
});

describe("dedupe window: createDedupe", () => {
  test("first occurrence logs, immediate repeat is suppressed", () => {
    let t = 0;
    const shouldLog = createDedupe(60_000, () => t);
    assert.equal(shouldLog("a"), true);
    assert.equal(shouldLog("a"), false);
    assert.equal(shouldLog("a"), false);
  });

  test("different signatures log independently", () => {
    let t = 0;
    const shouldLog = createDedupe(60_000, () => t);
    assert.equal(shouldLog("a"), true);
    assert.equal(shouldLog("b"), true);
    assert.equal(shouldLog("a"), false);
  });

  test("window expiry logs the same signature again", () => {
    let t = 0;
    const shouldLog = createDedupe(1_000, () => t);
    assert.equal(shouldLog("a"), true);
    t = 500;
    assert.equal(shouldLog("a"), false);
    t = 1_000;
    assert.equal(shouldLog("a"), true);
  });

  test("memory is bounded: overflowing keys evict instead of growing forever", () => {
    let t = 0;
    const shouldLog = createDedupe(60_000, () => t);
    for (let i = 0; i < 500; i++) shouldLog(`sig-${i}`);
    // A far-future clock prunes expired entries, so old signatures log again.
    t = Number.MAX_SAFE_INTEGER / 2;
    assert.equal(shouldLog("sig-0"), true);
  });
});

describe("handler semantics (injected sinks, in-process)", () => {
  test("(a) network-class rejection: one WARN line, message + code, no stack, no exit", () => {
    const warn = spy();
    const fatal = spy();
    const exit = spy();
    const h = createShieldHandlers({ warn: warn.fn, fatal: fatal.fn, exit: exit.fn });
    h.rejection(netErr("socket hang up", "ECONNRESET"), Promise.resolve());
    assert.equal(warn.calls.length, 1);
    assert.equal(fatal.calls.length, 0);
    assert.equal(exit.calls.length, 0);
    const line = warn.calls[0][0] as string;
    assert.ok(!line.includes("\n"), "warn must be a single line");
    assert.ok(!line.includes("    at "), "no stack frames in the warn line");
    assert.equal(line, `${PREFIX} WARN unhandledRejection network-class (continuing): socket hang up [ECONNRESET]`);
  });

  test("(a) flapping tunnel: five identical rejections dedupe to one WARN; a distinct signature logs separately", () => {
    const warn = spy();
    const h = createShieldHandlers({ warn: warn.fn });
    for (let i = 0; i < 5; i++) h.rejection(netErr("socket hang up", "ECONNRESET"), Promise.resolve());
    h.rejection(netErr("write after end", "EPIPE"), Promise.resolve());
    assert.equal(warn.calls.length, 2, "5x same signature → 1 line, distinct signature → 1 line");
  });

  test("dedupe window expiry re-logs the same signature (windowMs + injected clock)", () => {
    const warn = spy();
    let t = 0;
    const h = createShieldHandlers({ warn: warn.fn, windowMs: 1_000, now: () => t });
    h.rejection(netErr("socket hang up", "ECONNRESET"), Promise.resolve());
    t = 500;
    h.rejection(netErr("socket hang up", "ECONNRESET"), Promise.resolve());
    t = 1_000;
    h.rejection(netErr("socket hang up", "ECONNRESET"), Promise.resolve());
    assert.equal(warn.calls.length, 2, "suppressed inside the window, re-logged after expiry");
  });

  test("(b) unknown-class rejection: loud FATAL line then exit(1)", () => {
    const warn = spy();
    const fatal = spy();
    const exit = spy();
    const h = createShieldHandlers({ warn: warn.fn, fatal: fatal.fn, exit: exit.fn });
    h.rejection(new Error("boom"), Promise.resolve());
    assert.equal(fatal.calls.length, 1);
    assert.equal(exit.calls.length, 1);
    assert.equal(exit.calls[0][0], 1);
    assert.equal(warn.calls.length, 0);
    const line = fatal.calls[0][0] as string;
    assert.ok(!line.includes("\n"), "fatal must be a single line");
    assert.match(line, /FATAL unhandledRejection unclassified — preserving crash semantics, exiting 1: Error: boom$/);
  });

  test("uncaughtException surface: unknown class exits(1) with origin in the line", () => {
    const fatal = spy();
    const exit = spy();
    const h = createShieldHandlers({ fatal: fatal.fn, exit: exit.fn });
    h.exception(new Error("fatal bug"), "uncaughtException");
    assert.equal(exit.calls.length, 1);
    assert.equal(exit.calls[0][0], 1);
    assert.match(fatal.calls[0][0] as string, /FATAL uncaughtException unclassified.*fatal bug/);
  });

  test("uncaughtException surface: network-class thrown error is survived", () => {
    const warn = spy();
    const exit = spy();
    const h = createShieldHandlers({ warn: warn.fn, exit: exit.fn });
    h.exception(netErr("write EPIPE", "EPIPE"), "uncaughtException");
    assert.equal(warn.calls.length, 1);
    assert.equal(exit.calls.length, 0);
    assert.match(warn.calls[0][0] as string, /WARN uncaughtException network-class.*write EPIPE \[EPIPE\]/);
  });

  test("cause-chain classification flows through the handler: wrapped network rejection survives", () => {
    const warn = spy();
    const exit = spy();
    const h = createShieldHandlers({ warn: warn.fn, exit: exit.fn });
    const wrapped = new Error("request failed", { cause: netErr("socket hang up", "ECONNRESET") });
    h.rejection(wrapped, Promise.resolve());
    assert.equal(warn.calls.length, 1);
    assert.equal(exit.calls.length, 0);
  });
});

describe("(d) activation is idempotent (double-registration safe)", () => {
  test("two activations + pi-entry re-activation attach exactly one pair; old pair is detached", () => {
    const baseR = process.listenerCount("unhandledRejection");
    const baseE = process.listenerCount("uncaughtException");

    activateProcessShield();
    assert.equal(process.listenerCount("unhandledRejection"), baseR + 1);
    assert.equal(process.listenerCount("uncaughtException"), baseE + 1);
    const pair1: ShieldHandlerPair | null = registeredShieldHandlers();
    assert.ok(pair1);
    assert.ok(process.listeners("unhandledRejection").includes(pair1.rejection));
    assert.ok(process.listeners("uncaughtException").includes(pair1.exception));

    // Reload-style second activation: replaces the pair, never accumulates.
    activateProcessShield();
    assert.equal(process.listenerCount("unhandledRejection"), baseR + 1);
    assert.equal(process.listenerCount("uncaughtException"), baseE + 1);
    const pair2 = registeredShieldHandlers();
    assert.ok(pair2);
    assert.notEqual(pair2, pair1);
    assert.ok(!process.listeners("unhandledRejection").includes(pair1.rejection), "old rejection handler detached");
    assert.ok(!process.listeners("uncaughtException").includes(pair1.exception), "old exception handler detached");
    assert.ok(process.listeners("unhandledRejection").includes(pair2.rejection));

    // The default export (pi entry) re-activates idempotently too.
    processShield({} as unknown as ExtensionAPI);
    assert.equal(process.listenerCount("unhandledRejection"), baseR + 1);
    assert.equal(process.listenerCount("uncaughtException"), baseE + 1);

    // Cleanup: detaching the exact registered pair restores the baseline —
    // proving activate() attached exactly these two handlers and no more.
    const pair3 = registeredShieldHandlers();
    assert.ok(pair3);
    process.off("unhandledRejection", pair3.rejection);
    process.off("uncaughtException", pair3.exception);
    assert.equal(process.listenerCount("unhandledRejection"), baseR);
    assert.equal(process.listenerCount("uncaughtException"), baseE);
  });
});

describe("child-process probes (real process semantics)", () => {
  test("(a) network rejections survive: exit 0, ALIVE, deduped single-line WARNs", async () => {
    const r = await runChild("rejection-network-survives");
    const detail = `exit=${r.code}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
    assert.equal(r.code, 0, `shield child did not survive: ${detail}`);
    assert.match(r.stdout, /^ALIVE rejection-network-survives$/m, detail);
    const warns = shieldLines(r.stderr, "WARN");
    assert.equal(warns.length, 2, `expected 1 deduped ECONNRESET line + 1 EPIPE line: ${detail}`);
    assert.equal(warns.filter((l) => l.includes("ECONNRESET")).length, 1, `5 identical rejections must dedupe to one line: ${detail}`);
    assert.equal(warns.filter((l) => l.includes("EPIPE")).length, 1, detail);
    for (const line of warns) {
      assert.ok(!line.includes("    at "), `no stack spam: ${line}`);
      assert.ok(line.startsWith(`${PREFIX} WARN unhandledRejection network-class (continuing): `), line);
    }
  });

  test("(b) unknown-class rejection exits(1): FATAL line, no ALIVE", async () => {
    const r = await runChild("rejection-unknown-exits");
    const detail = `exit=${r.code}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
    assert.equal(r.code, 1, `unclassified rejection must exit(1): ${detail}`);
    assert.doesNotMatch(r.stdout, /ALIVE/, `process must die before the ALIVE marker: ${detail}`);
    const fatals = shieldLines(r.stderr, "FATAL");
    assert.equal(fatals.length, 1, detail);
    assert.match(fatals[0], /FATAL unhandledRejection unclassified — preserving crash semantics, exiting 1: Error: boom$/, detail);
  });

  test("(b) unknown-class uncaughtException exits(1): FATAL line, no ALIVE", async () => {
    const r = await runChild("uncaught-unknown-exits");
    const detail = `exit=${r.code}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
    assert.equal(r.code, 1, `unclassified uncaughtException must exit(1): ${detail}`);
    assert.doesNotMatch(r.stdout, /ALIVE/, detail);
    const fatals = shieldLines(r.stderr, "FATAL");
    assert.equal(fatals.length, 1, detail);
    assert.match(fatals[0], /FATAL uncaughtException unclassified.*fatal bug/, detail);
  });

  test("network-class uncaughtException survives: exit 0, ALIVE, one WARN", async () => {
    const r = await runChild("uncaught-network-survives");
    const detail = `exit=${r.code}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
    assert.equal(r.code, 0, `thrown EPIPE must not kill the process: ${detail}`);
    assert.match(r.stdout, /^ALIVE uncaught-network-survives$/m, detail);
    const warns = shieldLines(r.stderr, "WARN");
    assert.equal(warns.length, 1, detail);
    assert.match(warns[0], /WARN uncaughtException network-class \(continuing\): write EPIPE \[EPIPE\]/, detail);
  });

  test("dedupe window expires: same signature logs again after the (env-shortened) window", async () => {
    const r = await runChild("dedupe-window-expires", { PI_PROCESS_SHIELD_DEDUPE_MS: "200" });
    const detail = `exit=${r.code}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
    assert.equal(r.code, 0, detail);
    assert.match(r.stdout, /^ALIVE dedupe-window-expires$/m, detail);
    const warns = shieldLines(r.stderr, "WARN");
    assert.equal(warns.length, 2, `one line inside the window + one after expiry: ${detail}`);
    assert.ok(warns.every((l) => l.includes("ECONNRESET")), detail);
  });
});

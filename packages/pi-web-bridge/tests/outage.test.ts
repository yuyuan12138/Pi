import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { default as webBridge } from "../src/extension.ts";

/**
 * Network-outage crash regression (the 2026-11 incident: a tunnel/network drop
 * killed the whole pi process through the bridge's HTTP surfaces).
 *
 * pi's terminal layer registers an uncaughtException handler that EXITS the
 * process (dist/bundle chunk-44DLKSKE.js `uncaughtCrash` -> process.exit(1)),
 * so any uncaught 'error' event or unhandled rejection inside the bridge is
 * fatal to the session. These tests spawn each outage scenario in a CHILD
 * process against the real createBridgeServer with no uncaughtException
 * handler of its own: a crash anywhere fails the probe (non-zero exit), and
 * the child additionally proves the server still serves a normal request
 * afterwards. The fd-leak scenario asserts aborted downloads do not leak the
 * source file descriptor.
 */
const here = dirname(fileURLToPath(import.meta.url));
const CHILD = join(here, "fixtures", "outage-child.ts");

const SCENARIOS = [
  "request-rst",            // RST right after the request: response lands on a dead socket
  "download-abort",         // RST mid-download while response writes are in flight (EPIPE)
  "idle-keepalive-rst",     // RST on an idle keep-alive poller socket
  "post-body-rst",          // aborted request body (partial POST, then RST)
  "post-cap-rst",           // over-cap body: 413 write races the server-side req.destroy()
  "garbage-rst",            // malformed HTTP bytes (clientError surface)
  "handler-error-after-rst",// handler catch-all sends 500 onto an already-dead socket
  "fd-leak",                // aborted /file downloads must not leak file descriptors
] as const;

function runScenario(scenario: string, timeoutMs = 15_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, scenario], { stdio: ["ignore", "pipe", "pipe"] });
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

describe("network-outage crash regression (child-process probes)", () => {
  for (const scenario of SCENARIOS) {
    test(`outage ${scenario}: no uncaught exception escapes and the server keeps serving`, async () => {
      const r = await runScenario(scenario);
      const detail = `exit=${r.code}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
      assert.equal(r.code, 0, `probe child did not survive: ${detail}`);
      assert.match(r.stdout, new RegExp(`^ALIVE ${scenario}$`, "m"), detail);
    });
  }
});

describe("inject delivery rejection cannot escape as unhandledRejection", () => {
  test("a rejecting pi.sendMessage is swallowed and logged, not fatal", async () => {
    const previousPort = process.env.PI_WEB_BRIDGE_PORT;
    process.env.PI_WEB_BRIDGE_PORT = "0";
    // Observer BEFORE any bridge activity: node throws unhandled rejections
    // to an uncaughtException (pi exits) unless a listener exists — here the
    // listener is the instrument, and the assertion below proves it never
    // fires.
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on("unhandledRejection", onRejection);
    try {
      const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
      const pi = {
        on: (type: string, handler: (event: unknown, ctx: unknown) => void) => { handlers.set(type, handler); return pi; },
        // The production shape: pi.sendMessage returns a Promise<void> that
        // rejects when the run cannot start (aborted/broken session state).
        sendMessage: () => Promise.reject(new Error("run cannot start: session state is broken")),
      };
      webBridge(pi as unknown as ExtensionAPI);

      let status: string | undefined;
      const uiCtx = { ui: { setStatus: (_k: string, v: string) => { status = v; } } };
      for (let i = 0; i < 50 && !(status ?? "").includes("127.0.0.1:"); i++) {
        handlers.get("session_start")?.({}, uiCtx);
        if (!(status ?? "").includes("127.0.0.1:")) await new Promise((r) => setTimeout(r, 10));
      }
      const m = /127\.0\.0\.1:(\d+)/.exec(status ?? "");
      assert.ok(m, `no bridge port in status: ${status}`);
      const url = `http://127.0.0.1:${m![1]}`;

      const res = await fetch(`${url}/message`, {
        method: "POST",
        body: JSON.stringify({ target: "main", text: "delivery will fail" }),
      });
      assert.equal(res.status, 200); // acceptance is queueing, as before — unchanged

      await new Promise((r) => setTimeout(r, 50)); // let the rejection microtask settle
      assert.deepEqual(rejections, [], `unhandled rejection escaped: ${rejections.map(String).join("; ")}`);
    } finally {
      process.off("unhandledRejection", onRejection);
      if (previousPort === undefined) delete process.env.PI_WEB_BRIDGE_PORT;
      else process.env.PI_WEB_BRIDGE_PORT = previousPort;
    }
  });
});

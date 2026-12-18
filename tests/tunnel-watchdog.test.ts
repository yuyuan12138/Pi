import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const SCRIPT = join(here, "..", "tools", "tunnel-glm-watchdog.sh");

const src = readFileSync(SCRIPT, "utf8");

/** Run a snippet with the watchdog library sourced (WATCHDOG_LIB_ONLY=1). */
function runLib(snippet: string, env: Record<string, string> = {}): { out: string; code: number } {
  try {
    const out = execFileSync("/bin/bash", ["-c", snippet], {
      env: { ...process.env, WATCHDOG_LIB_ONLY: "1", ...env },
      encoding: "utf8",
      timeout: 30_000,
    });
    return { out, code: 0 };
  } catch (e) {
    const err = e as { status?: number; stdout?: string };
    return { out: err.stdout ?? "", code: err.status ?? 1 };
  }
}

// ---------- script invariants ----------
describe("tunnel-glm watchdog v2 source invariants", () => {
  test("curl is the health decision; nc is banned from the decision path", () => {
    assert.ok(src.includes("probe_health"), "has a probe_health function");
    // decision-path probe uses curl with noproxy + hard timeout + bearer token
    assert.match(src, /probe_health\(\)[\s\S]*?--noproxy '\*'/);
    assert.match(src, /-m "\$PROBE_TIMEOUT"/);
    assert.match(src, /Authorization: Bearer \$PROBE_TOKEN/);
    assert.match(src, /\/v1\/models/);
    // the ONLY nc reference (if any) must be a comment, never an invocation
    const liveNc = src.split("\n").filter((l) => !l.trim().startsWith("#") && /(^|[^a-z])nc /.test(l));
    assert.deepEqual(liveNc, [], "nc must not be invoked on the decision path");
  });

  test("restart path frees the port owner BEFORE spawning (free_port precedes ssh)", () => {
    assert.ok(src.includes("free_port"), "has free_port");
    const ensure = src.slice(src.indexOf("ensure_tunnel()"), src.indexOf("ensure_tunnel 18001"));
    const spawnAt = ensure.indexOf("ssh -f -n -N -T");
    const freeAt = ensure.indexOf("free_port \"$lport\"");
    assert.ok(freeAt > -1 && spawnAt > freeAt, "free_port must run before the ssh spawn");
    assert.match(src, /lsof/, "port owner discovery uses lsof");
  });

  test("failed probe after restart logs UNHEALTHY and exits nonzero; 'up' only on healthy probe", () => {
    assert.match(src, /tunnel UNHEALTHY after restart/);
    assert.match(src, /probe=curl/);
    assert.match(src, /exit 1/);
    // the "up" log line is inside the probe-success branch only
    const ensure = src.slice(src.indexOf("ensure_tunnel()"), src.indexOf("ensure_tunnel 18001"));
    const upIdx = ensure.indexOf("up (rc=");
    const unhealthyIdx = ensure.indexOf("UNHEALTHY after restart");
    assert.ok(upIdx > -1 && unhealthyIdx > upIdx, "healthy log precedes the unhealthy fallthrough");
  });

  test("multi-tunnel support kept via shared ensure_tunnel", () => {
    assert.match(src, /ensure_tunnel 18001 8001/);
    assert.match(src, /ensure_tunnel 18002 8002/);
  });
});

// ---------- probe verdict against mock curl outputs ----------
describe("probe_health verdicts (mock curl)", () => {
  test("verdict truth table: 200+body healthy; timeout/refused/empty-body/5xx unhealthy", () => {
    // Mock that honors -o <file> for the body and -w format for the code.
    const mk = (exitCode: number, code: string, body: string) =>
      `#!/bin/bash\n# args: ... -o <bodyfile> -w <fmt> <url>\nfor i in "$@"; do :; done\nBODY=""; PREV="";\nfor a in "$@"; do [ "$PREV" = "-o" ] && BODY="$a"; PREV="$a"; done\nprintf '%s' ${JSON.stringify(body)} > "$BODY" 2>/dev/null\nprintf '%s' ${JSON.stringify(code)}\nexit ${exitCode}\n`;

    // 200 + non-empty body -> healthy
    let r = runLib(
      `source ${JSON.stringify(SCRIPT)}; if probe_health 18001; then echo HEALTHY; else echo UNHEALTHY; fi; echo "s=$PROBE_SNIPPET"`,
      { CURL_BIN: writeMock(mk(0, "200", '{"object":"list","data":[{"id":"glm-5.3-flash"}]}')) },
    );
    assert.match(r.out, /HEALTHY/);
    assert.match(r.out, /s=200, \d+B/);

    // 200 + EMPTY body -> unhealthy (half-open false-pass guard)
    r = runLib(
      `source ${JSON.stringify(SCRIPT)}; if probe_health 18001; then echo HEALTHY; else echo UNHEALTHY; fi; echo "s=$PROBE_SNIPPET"`,
      { CURL_BIN: writeMock(mk(0, "200", "")) },
    );
    assert.match(r.out, /UNHEALTHY/);
    assert.match(r.out, /EMPTY body/);

    // timeout (curl exit 28) -> unhealthy
    r = runLib(
      `source ${JSON.stringify(SCRIPT)}; if probe_health 18001; then echo HEALTHY; else echo UNHEALTHY; fi; echo "s=$PROBE_SNIPPET"`,
      { CURL_BIN: writeMock(mk(28, "000", "")) },
    );
    assert.match(r.out, /UNHEALTHY/);

    // connection refused (curl exit 7) -> unhealthy
    r = runLib(
      `source ${JSON.stringify(SCRIPT)}; if probe_health 18001; then echo HEALTHY; else echo UNHEALTHY; fi; echo "s=$PROBE_SNIPPET"`,
      { CURL_BIN: writeMock(mk(7, "000", "")) },
    );
    assert.match(r.out, /UNHEALTHY/);

    // 500 with body -> unhealthy, snippet carries the body head
    r = runLib(
      `source ${JSON.stringify(SCRIPT)}; if probe_health 18001; then echo HEALTHY; else echo UNHEALTHY; fi; echo "s=$PROBE_SNIPPET"`,
      { CURL_BIN: writeMock(mk(0, "500", "internal error: oom")) },
    );
    assert.match(r.out, /UNHEALTHY/);
    assert.match(r.out, /internal error: oom/);
  });
});

let mockDir = "";
function writeMock(body: string): string {
  if (!mockDir) mockDir = mkdtempSync(join(tmpdir(), "tglm-mock2-"));
  const p = join(mockDir, `mock-${Math.random().toString(36).slice(2)}`);
  writeFileSync(p, body, { mode: 0o755 });
  return p;
}

// ---------- free_port against a dummy listener ----------
describe("free_port kill-port-owner logic", () => {
  test("kills a stale ssh-named listener and verifies the port is freed", () => {
    const port = 18199;
    // Dummy listener whose command line contains "ssh" (what free_port matches):
    // a node TCP server with an ssh mention in the -e payload.
    const listenerCode = `/*ssh stale tunnel stub*/ require("node:net").createServer().listen(${port}, "127.0.0.1"); setInterval(() => {}, 1000);`;
    const run = runLib(
      `
source ${JSON.stringify(SCRIPT)}
LOG=$(mktemp /tmp/tglm-test-XXXXXX)   # capture log() output for assertions
node -e ${JSON.stringify(listenerCode)} &
LPID=$!
sleep 1
# sanity: the listener owns the port
OWNED=$(lsof -nP -t -iTCP:${port} -sTCP:LISTEN)
if [ -z "$OWNED" ]; then echo "SETUP-FAIL"; kill $LPID 2>/dev/null; exit 9; fi
free_port ${port}
FREE_RC=$?
sleep 0.5
STILL=$(lsof -nP -t -iTCP:${port} -sTCP:LISTEN)
kill $LPID 2>/dev/null
echo "free_rc=$FREE_RC still=[$STILL]"
echo "---log---"; cat "$LOG"; rm -f "$LOG"
`,
    );
    assert.match(run.out, /free_rc=0/, `free_port should succeed: ${run.out}`);
    assert.match(run.out, /still=\[\]/, "port must be verified freed");
    assert.match(run.out, /killing stale ssh port owner/, "owner kill must be logged");
  });

  test("free_port on an already-free port is a no-op success", () => {
    const r = runLib(`source ${JSON.stringify(SCRIPT)}; free_port 18399; echo "rc=$?"`);
    assert.match(r.out, /rc=0/);
  });
});

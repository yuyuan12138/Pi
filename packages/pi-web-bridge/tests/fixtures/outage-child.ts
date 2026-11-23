/**
 * Network-outage crash probe (spawned by tests/outage.test.ts, not a test file).
 *
 * Runs ONE outage scenario against a real createBridgeServer in this child
 * process, then asserts the two invariants that matter for the pi process:
 *   1. no uncaught exception / unhandled rejection escaped (any such crash
 *      kills this child with a non-zero exit — there is no uncaughtException
 *      handler here, deliberately: a raw crash must fail the probe), and
 *   2. the server still serves a normal request afterwards.
 *
 * Exit codes: 0 = survived and still serving; 1 = crashed (uncaught); 2 =
 * internal probe error/timeout. Prints "ALIVE <scenario>" on success.
 */
import net from "node:net";
import http from "node:http";
import { mkdtempSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridgeServer } from "../../src/server.ts";

const scenario = process.argv[2];
const DIE = (msg: string): never => {
  console.error(`PROBE-FAIL ${scenario}: ${msg}`);
  process.exit(2);
};

// Hard watchdog: a hung probe must not hang the whole suite.
const watchdog = setTimeout(() => DIE("watchdog timeout"), 8000);

const root = mkdtempSync(join(tmpdir(), "web-bridge-outage-"));
const outbox = join(root, "outbox");
mkdirSync(outbox, { recursive: true });
// A multi-megabyte file so /file streams in many chunks and writes are still
// in flight when the client's socket dies mid-download.
const BIG = Buffer.alloc(4 * 1024 * 1024, 0x61);
writeFileSync(join(outbox, "big.bin"), BIG);

const indexHtmlThrows = scenario === "handler-error-after-rst";
const server = createBridgeServer({
  project: "outage-probe",
  inject: () => true,
  sessionFile: () => undefined,
  subagentsDir: () => "/nonexistent",
  indexHtml: () => {
    if (indexHtmlThrows) throw new Error("probe: handler exploded");
    return "<html>ok</html>";
  },
  outboxDir: () => outbox,
  inboxDir: () => join(root, "inbox"),
  log: (m) => console.log(`[bridge] ${m}`),
});

const port: number = await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
});
server.unref();

/** Raw client connection with a hard RST close (SO_LINGER 0 / resetAndDestroy). */
function connect(): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });
}
function write(s: net.Socket, data: string | Buffer): Promise<void> {
  return new Promise((resolve) => { s.write(data, () => resolve()); });
}
function readSome(s: net.Socket, bytes: number): Promise<Buffer> {
  return new Promise((resolve) => {
    const on = (c: Buffer) => {
      got = Buffer.concat([got, c]);
      if (got.length >= bytes) { s.off("data", on); resolve(got); }
    };
    let got = Buffer.alloc(0);
    s.on("data", on);
  });
}
function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }
/** Tear the client connection down the way a dying tunnel does: RST, not FIN. */
function rst(s: net.Socket): void {
  try { s.resetAndDestroy(); } catch { try { s.destroy(); } catch { /* gone */ } }
}

const request = (path: string) =>
  `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`;

try {
  switch (scenario) {
    // Client RSTs the socket immediately after sending its request: the server
    // writes the full response into a socket that is already resetting.
    case "request-rst": {
      const s = await connect();
      await write(s, request("/state"));
      rst(s);
      await sleep(300);
      break;
    }

    // Client RSTs mid-download while the server is still pipewriting the file:
    // response writes hit a dead socket (EPIPE surface).
    case "download-abort": {
      const s = await connect();
      await write(s, request("/file/big.bin"));
      await readSome(s, 4096); // response started streaming
      rst(s);
      await sleep(400);
      break;
    }

    // Keep-alive poller socket goes idle, then the tunnel death RSTs it.
    case "idle-keepalive-rst": {
      const s = await connect();
      await write(s, request("/state"));
      await readSome(s, 64); // full small response
      await sleep(100);      // socket now idle between polls
      rst(s);
      await sleep(300);
      break;
    }

    // Aborted request body: client sends partial POST body, then RSTs.
    case "post-body-rst": {
      const s = await connect();
      const body = "x".repeat(1000);
      await write(s,
        `POST /message HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${body.length}\r\n\r\n${body.slice(0, 100)}`);
      rst(s); // never sends the rest of the body
      await sleep(300);
      break;
    }

    // Over-cap body: the 413 path sends a response AND destroys the request
    // socket (readBodyRaw) — that destroy races the 413 write.
    case "post-cap-rst": {
      const s = await connect();
      const body = "x".repeat(40 * 1024);
      await write(s,
        `POST /message HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${body.length}\r\n\r\n${body}`);
      rst(s);
      await sleep(300);
      break;
    }

    // Malformed HTTP garbage on the wire (clientError surface).
    case "garbage-rst": {
      const s = await connect();
      await write(s, "NOT-HTTP AT ALL\r\n\r\n\x00\x01\x02");
      await sleep(50);
      rst(s);
      await sleep(250);
      break;
    }

    // The async handler catch-all (handle().catch -> sendJson(500, ...)) fires
    // while the socket is already dead: the 500 write itself must not crash.
    case "handler-error-after-rst": {
      const s = await connect();
      await write(s, request("/"));
      rst(s); // indexHtml() then throws; the 500 response lands on a dead socket
      await sleep(300);
      break;
    }

    // Aborted downloads must not leak the file fd: after a mid-stream abort
    // the piped source stream would sit paused holding the fd forever unless
    // the server destroys it when the response closes.
    case "fd-leak": {
      const countFds = (): number | null => {
        for (const dir of ["/dev/fd", "/proc/self/fd"]) {
          try { return readdirSync(dir).length; } catch { /* try next */ }
        }
        return null;
      };
      const baseline = countFds();
      if (baseline === null) {
        console.log("SKIP-FD no /dev/fd or /proc/self/fd on this platform");
        break;
      }
      for (let i = 0; i < 5; i++) {
        const s = await connect();
        await write(s, request("/file/big.bin"));
        await readSome(s, 4096);
        rst(s);
        await sleep(60);
      }
      await sleep(400); // give close/destroy callbacks time to run
      const after = countFds() ?? baseline;
      if (after > baseline) {
        DIE(`aborted downloads leaked ${after - baseline} file descriptor(s) (${baseline} -> ${after})`);
      }
      break;
    }

    default:
      DIE(`unknown scenario ${scenario}`);
  }
} catch (err) {
  DIE(`client-side error: ${(err as Error).stack}`);
}

// Invariant 2: the server must still serve a normal request after the outage.
const stillServing = await new Promise((resolve, reject) => {
  const req = http.get({ host: "127.0.0.1", port, path: "/state" }, (res) => {
    res.resume();
    res.on("end", () => resolve(res.statusCode === 200));
  });
  req.on("error", reject);
  setTimeout(() => reject(new Error("follow-up request timed out")), 2000).unref();
});
if (!stillServing) DIE("server did not serve a follow-up request after the outage");

server.closeBridge();
clearTimeout(watchdog);
console.log(`ALIVE ${scenario}`);
process.exit(0);

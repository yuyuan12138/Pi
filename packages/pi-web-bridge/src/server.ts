import http from "node:http";
import type { Socket } from "node:net";
import { statSync, lstatSync, mkdirSync, writeFileSync, createReadStream } from "node:fs";
import { homedir } from "node:os";
import { join, resolve as resolvePath, sep as pathSep } from "node:path";
import { routeMessage, type RoutedMessage } from "./routing.ts";
import { SubagentScanner } from "./state.ts";
import { MainLogReader, readHistoryBefore } from "./mainlog.ts";
import { readSubLog, readSubHistory } from "./sublog.ts";
import { EMPTY_STREAM, type StreamSnapshot } from "./stream.ts";
import { readCoordinatorProjects, type ProjectsSnapshot } from "./projects.ts";
import type { ProjectUsageRollup } from "../../pi-usage-log/project-usage.ts";

/** Hard cap on request body size (brief: 32KB). */
export const MAX_BODY_BYTES = 32 * 1024;
/** Hard cap on a single message text (kept under the body cap so headers/JSON fit). */
export const MAX_TEXT_CHARS = 30_000;
/** Hard cap on one uploaded file (POST /file body, raw octet-stream). */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
/** Bound on a stored filename component (id = "<utc-stamp>-<name>"). */
const MAX_NAME_CHARS = 200;
/** Subagent id pattern shared by routing and log lookups (same shape pi-superagent uses). */
export const SUBAGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Reduce an uploaded/downloaded file name to a safe single path component:
 * basename only (both slash types), control characters stripped, dot-only and
 * empty names rejected, length bounded. Anything it removes is treated as a
 * traversal attempt by the caller.
 */
export function sanitizeFilename(name: string): string {
  const base = String(name ?? "").split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "";
  return cleaned.slice(0, MAX_NAME_CHARS);
}

/** Filesystem-safe UTC stamp prefix for stored uploads: 2026-02-11T101530.482Z-<name>. */
function fileStamp(): string {
  return new Date().toISOString().replace(/:/g, "");
}

/**
 * Content type for GET /file/<id> by extension. Recognized viewable types
 * (pdf / text / images) get real MIME types so browsers can render them
 * inline; anything else stays application/octet-stream (download).
 */
const FILE_CONTENT_TYPES: Array<[RegExp, string]> = [
  [/\.pdf$/i, "application/pdf"],
  [/\.(txt|md)$/i, "text/plain; charset=utf-8"],
  [/\.png$/i, "image/png"],
  [/\.(jpe?g)$/i, "image/jpeg"],
  [/\.gif$/i, "image/gif"],
  [/\.webp$/i, "image/webp"],
];

/** Extension → content type for /file/ serving (exported for tests). */
export function fileContentType(name: string): string {
  for (const [re, type] of FILE_CONTENT_TYPES) {
    if (re.test(name)) return type;
  }
  return "application/octet-stream";
}

export function fileDisposition(name: string): "inline" | "attachment" {
  return fileContentType(name) === "application/octet-stream" ? "attachment" : "inline";
}

/**
 * Content-Disposition value for /file/ serving. ASCII names go in the plain
 * quoted filename=; non-ASCII names (e.g. Chinese) get an ASCII fallback plus
 * an RFC 5987 filename*=UTF-8''... parameter — a raw non-ASCII header value
 * makes Node throw ERR_INVALID_CHAR and the route 500.
 */
export function fileDispositionHeader(name: string, disposition: "inline" | "attachment"): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "") || "file";
  if (ascii === name) return `${disposition}; filename="${ascii}"`;
  const encoded = encodeURIComponent(name).replace(/'/g, "%27");
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export interface BridgeDeps {
  /** Project name (cwd basename) stamped into injected message headers. */
  project: string;
  /** Deliver text into the running pi session. `kind` selects delivery: main-target messages steer into an in-flight turn; subagent-fallback keeps the queue-to-end behavior. Returns false if refused. */
  inject: (text: string, kind?: "main" | "subagent") => boolean;
  /** Absolute path of the current main session JSONL, when known. */
  sessionFile: () => string | undefined;
  /** Absolute path of the subagent log base dir (<cwd>/.pi/subagents). */
  subagentsDir: () => string;
  /** The single-file web UI source. */
  indexHtml: () => string;
  /** Overview dashboard page, served at GET /overview and /overview.html (absent dep -> 404). */
  overviewHtml?: () => string;
  /** Overview deep panels: memory / guard / budget(+campaign) / system. Each is
   *  a fail-open reader (src/overview-data.ts) returning a snapshot or a
   *  { ok:false, note } degrade; the route wraps them in a catch-all so they
   *  can never 500. Absent dep -> { ok:false, note: not wired }. */
  overviewMemory?: () => unknown;
  overviewGuard?: () => unknown;
  overviewBudget?: () => unknown;
  overviewSystem?: () => unknown;
  /** Paper-trading panel page, served at GET /paperbot.html (absent dep -> 404). */
  paperbotHtml?: () => string;
  /** Paper-trading panel snapshot for GET /paperbot: fail-open reader
   *  (src/paperbot-data.ts) over the investing team's paperbot workspace
   *  (READ-ONLY — that tree is owned by another team). Same contract as the
   *  overview panels: never 500, unwired -> { ok:false, note }. */
  paperbotPanel?: () => unknown;
  /** Deep 15-minute replay page, served at GET /deepreplay.html (absent dep -> 404). */
  deepreplayHtml?: () => string;
  /** Deep replay snapshot for GET /deepreplay: fail-open reader
   *  (src/deepreplay-data.ts) over <paperbot>/data/intraday_deep + the
   *  ~6-month fallback md. Same contract: never 500, unwired -> { ok:false, note }. */
  deepreplayPanel?: () => unknown;
  /** SA Inbox triage snapshot for GET /inbox: fail-open reader
   *  (src/inbox-data.ts) over the subagents dir (reuses SubagentScanner).
   *  Same contract: never 500, unwired -> { ok:false, note }. */
  inboxPanel?: () => unknown;
  /** SA Inbox panel page, served at GET /inbox.html (absent dep -> 404). */
  inboxHtml?: () => string;
  /** Live in-flight assistant snapshot for GET /stream (defaults to a neutral idle snapshot). */
  stream?: () => StreamSnapshot;
  /** Coordinator projects snapshot for GET /projects (defaults to reading the real coordinator DB read-only). */
  projects?: () => ProjectsSnapshot;
  /** Theme D1: last-7-day per-project token/cost rollup for GET /projects (null/absent = omit the additive field; e.g. usage log unreadable). Wired by extension.ts from pi-usage-log. */
  usage7d?: () => ProjectUsageRollup | null;
  /** Subagent scanner (defaults to a fresh one). */
  scanner?: SubagentScanner;
  /** Main session log reader (defaults to a fresh one). */
  mainLog?: MainLogReader;
  /** Root dir for browser→coordinator uploads (defaults to ~/.pi/agent/inbox). */
  inboxDir?: () => string;
  /** Root dir served by GET /file/<id> (defaults to ~/.pi/agent/outbox; auto-created 0700 at start). */
  outboxDir?: () => string;
  /** Upload size cap override (tests); defaults to MAX_UPLOAD_BYTES (100MB). */
  uploadMaxBytes?: number;
  log?: (msg: string) => void;
}

export interface BridgeServer extends http.Server {
  /** Shutdown: stops accepting and force-closes tracked (keep-alive) sockets so the port frees for a rebind. */
  closeBridge(): void;
}

function sendJson(res: http.ServerResponse, code: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": buf.length, "Cache-Control": "no-store" });
  res.end(buf);
}

function sendText(res: http.ServerResponse, code: number, body: string, type: string): void {
  const buf = Buffer.from(body);
  res.writeHead(code, { "Content-Type": type, "Content-Length": buf.length, "Cache-Control": "no-store" });
  res.end(buf);
}

/** Read a request body with a hard cap. Resolves null when the cap is exceeded (response already sent). */
function readBodyRaw(req: http.IncomingMessage, cap: number, res: http.ServerResponse): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (v: Buffer | null) => { if (!done) { done = true; resolve(v); } };
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > cap) {
        sendJson(res, 413, { ok: false, error: `body exceeds ${cap} bytes` });
        req.destroy();
        finish(null);
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => finish(Buffer.concat(chunks)));
    req.on("error", () => finish(null));
  });
}

/** Read a request body as utf8 text with a hard cap. */
function readBody(req: http.IncomingMessage, cap: number, res: http.ServerResponse): Promise<string | null> {
  return readBodyRaw(req, cap, res).then((b) => (b === null ? null : b.toString("utf8")));
}

/** True when the request came from a browser context we serve (CSRF/DNS-rebinding guard). */
function originAllowed(origin: string | undefined, port: number): boolean {
  if (origin === undefined) return true; // curl / same-origin GETs omit it
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

function hostAllowed(host: string | undefined, port: number): boolean {
  // DNS-rebinding guard: only our own loopback names on our own port.
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

export function createBridgeServer(deps: BridgeDeps): BridgeServer {
  const scanner = deps.scanner ?? new SubagentScanner();
  const mainLog = deps.mainLog ?? new MainLogReader();
  const projectsFn = deps.projects ?? readCoordinatorProjects;
  const log = deps.log ?? (() => {});
  const inbox = deps.inboxDir?.() ?? join(homedir(), ".pi", "agent", "inbox");
  const outbox = deps.outboxDir?.() ?? join(homedir(), ".pi", "agent", "outbox");
  const uploadCap = deps.uploadMaxBytes ?? MAX_UPLOAD_BYTES;
  // Auto-create the file-drop dirs, private to the user (local-only bridge;
  // the browser download path serves ONLY from the outbox).
  for (const dir of [inbox, outbox]) {
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) { log(`file dir setup failed (${dir}): ${(e as Error).message}`); }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      try { sendJson(res, 500, { ok: false, error: String((err as Error)?.message ?? err) }); } catch { /* socket gone */ }
    });
  });

  // Default bind/serve error sink: a listen failure with no other listener
  // (standalone server, tests) must not become an uncaught exception and kill
  // the process. When the embedder attached its own handler (extension.ts's
  // EADDRINUSE retry), that handler acts and this one stays silent.
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (server.listenerCount("error") > 1) return;
    log(`server error (ignored): ${err?.message ?? err}`);
  });

  // Track every open TCP socket so shutdown can force-kill keep-alive
  // connections (see closeBridge).
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    // Outage boundary: a dying tunnel/browser surfaces as ECONNRESET/EPIPE on
    // the raw socket. Node's http internals usually absorb these, but an
    // uncaught 'error' event here would kill the whole pi process (its
    // terminal layer exits on any uncaughtException) — so guarantee the
    // listener exists and log for diagnosis. Client-connection errors are
    // always noise: log and keep serving.
    socket.on("error", (err: Error) => log(`client socket error (ignored): ${err.message}`));
  });
  let bridgeClosed = false;

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Outage boundary: a client that dies mid-request (tunnel RST, browser
    // closed, network drop) makes the request/response streams emit 'error'.
    // Without a listener Node escalates to an uncaught exception — a dead
    // browser must never take the session down. readBodyRaw attaches its own
    // req 'error' listener on body routes; these are the boundary for every
    // route (GETs never consume a body). Both are pure log-and-continue.
    req.on("error", (err: Error) => log(`request stream error (ignored): ${err.message}`));
    res.on("error", (err: Error) => log(`response write error (ignored): ${err.message}`));
    const port = req.socket.localPort ?? 0;
    if (!hostAllowed(req.headers.host, port)) return sendJson(res, 403, { ok: false, error: "forbidden host" });
    if (!originAllowed(req.headers.origin, port)) return sendJson(res, 403, { ok: false, error: "forbidden origin" });
    const method = req.method ?? "";
    if (method !== "GET" && method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return sendJson(res, 405, { ok: false, error: "method not allowed" });
    }
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const path = url.pathname;

    if (method === "GET" && (path === "/" || path === "/index.html")) {
      return sendText(res, 200, deps.indexHtml(), "text/html; charset=utf-8");
    }
    // Overview dashboard: one static page composing the existing GET endpoints
    // (/state /stream /projects /main-log). Served like index.html (per-request
    // source read via the dep), so content edits deploy on a hard refresh; the
    // ROUTE itself needs one /reload to appear.
    if (method === "GET" && (path === "/overview" || path === "/overview.html")) {
      const html = deps.overviewHtml?.();
      if (html === undefined) return sendJson(res, 404, { ok: false, error: "not found" });
      return sendText(res, 200, html, "text/html; charset=utf-8");
    }
    // Overview deep panels (additive, read-only, fail-open): each mirrors the
    // /projects catch-all pattern — a route can never 500 the page.
    for (const [suffix, read] of [
      ["/overview/memory", deps.overviewMemory],
      ["/overview/guard", deps.overviewGuard],
      ["/overview/budget", deps.overviewBudget],
      ["/overview/system", deps.overviewSystem],
    ] as const) {
      if (method === "GET" && path === suffix) {
        if (!read) return sendJson(res, 200, { ok: false, generatedAt: new Date().toISOString(), note: "overview panel source not wired" });
        try {
          return sendJson(res, 200, read());
        } catch (e) {
          log(`overview ${suffix} read failed: ${(e as Error).message}`);
          return sendJson(res, 200, { ok: false, generatedAt: new Date().toISOString(), note: `panel read failed (${(e as Error).message})` });
        }
      }
    }
    // Paper-trading panel (additive, read-only, fail-open): /paperbot is the
    // JSON snapshot (same /projects catch-all pattern — never 500),
    // /paperbot.html the live-served page (absent dep -> 404).
    if (method === "GET" && path === "/paperbot") {
      if (!deps.paperbotPanel) return sendJson(res, 200, { ok: false, generatedAt: new Date().toISOString(), note: "paperbot panel source not wired" });
      try {
        return sendJson(res, 200, deps.paperbotPanel());
      } catch (e) {
        log(`paperbot panel read failed: ${(e as Error).message}`);
        return sendJson(res, 200, { ok: false, generatedAt: new Date().toISOString(), note: `paperbot read failed (${(e as Error).message})` });
      }
    }
    if (method === "GET" && path === "/paperbot.html") {
      const html = deps.paperbotHtml?.();
      if (html === undefined) return sendJson(res, 404, { ok: false, error: "not found" });
      return sendText(res, 200, html, "text/html; charset=utf-8");
    }
    // Deep 15-minute replay panel (additive, read-only, fail-open): /deepreplay
    // is the JSON snapshot (same /projects catch-all pattern — never 500),
    // /deepreplay.html the live-served page (absent dep -> 404).
    if (method === "GET" && path === "/deepreplay") {
      if (!deps.deepreplayPanel) return sendJson(res, 200, { ok: false, generatedAt: new Date().toISOString(), note: "deep replay panel source not wired" });
      try {
        return sendJson(res, 200, deps.deepreplayPanel());
      } catch (e) {
        log(`deepreplay panel read failed: ${(e as Error).message}`);
        return sendJson(res, 200, { ok: false, generatedAt: new Date().toISOString(), note: `deepreplay read failed (${(e as Error).message})` });
      }
    }
    if (method === "GET" && path === "/deepreplay.html") {
      const html = deps.deepreplayHtml?.();
      if (html === undefined) return sendJson(res, 404, { ok: false, error: "not found" });
      return sendText(res, 200, html, "text/html; charset=utf-8");
    }
    // SA Inbox triage panel (additive, read-only, fail-open): /inbox is the
    // JSON snapshot (same /projects catch-all pattern — never 500),
    // /inbox.html the live-served page (absent dep -> 404).
    if (method === "GET" && path === "/inbox") {
      if (!deps.inboxPanel) return sendJson(res, 200, { ok: false, generatedAt: new Date().toISOString(), note: "inbox panel source not wired" });
      try {
        return sendJson(res, 200, deps.inboxPanel());
      } catch (e) {
        log(`inbox panel read failed: ${(e as Error).message}`);
        return sendJson(res, 200, { ok: false, generatedAt: new Date().toISOString(), note: `inbox read failed (${(e as Error).message})` });
      }
    }
    if (method === "GET" && path === "/inbox.html") {
      const html = deps.inboxHtml?.();
      if (html === undefined) return sendJson(res, 404, { ok: false, error: "not found" });
      return sendText(res, 200, html, "text/html; charset=utf-8");
    }
    if (method === "GET" && path === "/state") {
      const sf = deps.sessionFile();
      let sessionMtime: number | null = null;
      if (sf) { try { sessionMtime = statSync(sf).mtimeMs; } catch { sessionMtime = null; } }
      let subs: ReturnType<SubagentScanner["scan"]> = [];
      try { subs = scanner.scan(deps.subagentsDir()); } catch (e) { log(`state scan failed: ${(e as Error).message}`); }
      return sendJson(res, 200, {
        project: deps.project,
        now: Date.now(),
        mainSessionAlive: true, // the bridge runs inside the session it serves: a response implies liveness
        main: { sessionFile: sf ?? null, sessionMtime, alive: true },
        subagents: subs,
      });
    }
    if (method === "GET" && path === "/stream") {
      // Live in-flight assistant view; additive — existing routes/shapes unchanged.
      return sendJson(res, 200, deps.stream?.() ?? EMPTY_STREAM);
    }
    if (method === "GET" && path === "/projects") {
      // Coordinator project registry + working status; additive read-only view
      // over ~/.pi/agent/project-coordinator/coordinator.db. The reader never
      // throws (missing DB/tables degrade to an empty list + note); this
      // catch-all is belt and braces so the route can never 500 the panel.
      let snap: ProjectsSnapshot;
      try { snap = projectsFn(); } catch (e) {
        log(`projects read failed: ${(e as Error).message}`);
        snap = { projects: [], note: "coordinator database unavailable" };
      }
      // Theme D1 (additive): per-project last-7-day tokens+cost. Any failure or
      // absent wiring simply omits the field — the panel renders without it.
      let usage7d: ProjectUsageRollup | null = null;
      if (deps.usage7d) {
        try { usage7d = deps.usage7d(); } catch (e) {
          log(`usage7d rollup failed: ${(e as Error).message}`);
          usage7d = null;
        }
      }
      return sendJson(res, 200, {
        ok: true,
        projects: snap.projects,
        ...(snap.note ? { note: snap.note } : {}),
        ...(usage7d ? { usage7d } : {}),
        generatedAt: new Date().toISOString(),
      });
    }
    if (method === "GET" && path === "/main-log") {
      const after = url.searchParams.get("after");
      // Additive ?file= — the session path the client's cursor was minted
      // against; guards the deep-read below-ring-start catch-up path.
      const clientFile = url.searchParams.get("file") ?? undefined;
      mainLog.attach(deps.sessionFile());
      const snap = mainLog.consume(after === null ? null : Number(after), clientFile);
      return sendJson(res, 200, snap);
    }
    if (method === "GET" && path === "/history") {
      const sf = deps.sessionFile();
      if (!sf) return sendJson(res, 200, { items: [], oldest: null });
      const beforeRaw = url.searchParams.get("before");
      const before = beforeRaw === null ? null : Number(beforeRaw);
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 200));
      return sendJson(res, 200, readHistoryBefore(sf, before, limit));
    }
    if (method === "GET" && path === "/sub-history") {
      const id = url.searchParams.get("id") ?? "";
      if (!SUBAGENT_ID_RE.test(id)) return sendJson(res, 400, { ok: false, error: "invalid subagent id" });
      const beforeRaw = url.searchParams.get("before");
      const before = beforeRaw === null ? null : Number(beforeRaw);
      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit")) || 300));
      return sendJson(res, 200, readSubHistory(`${deps.subagentsDir()}/${id}`, id, before, limit));
    }
    if (method === "GET" && path === "/sub-log") {
      const id = url.searchParams.get("id") ?? "";
      const afterRaw = url.searchParams.get("after");
      const after = afterRaw === null ? null : Number(afterRaw);
      if (!SUBAGENT_ID_RE.test(id)) return sendJson(res, 400, { ok: false, error: "invalid subagent id" });
      const dir = `${deps.subagentsDir()}/${id}`;
      const out = readSubLog(dir, id, after);
      return sendJson(res, 200, out);
    }
    if (method === "POST" && path === "/file") {
      // Browser → coordinator upload: raw octet-stream body, ?name=<filename>.
      const clean = sanitizeFilename(url.searchParams.get("name") ?? "");
      if (!clean) return sendJson(res, 400, { ok: false, error: "missing or invalid ?name=" });
      const body = await readBodyRaw(req, uploadCap, res);
      if (body === null) return; // cap exceeded; 413 already sent
      const id = `${fileStamp()}-${clean}`;
      const dest = join(inbox, id);
      try {
        writeFileSync(dest, body, { mode: 0o600 });
      } catch (e) {
        log(`file upload save failed: ${(e as Error).message}`);
        return sendJson(res, 500, { ok: false, error: "could not save file" });
      }
      return sendJson(res, 200, { ok: true, id, path: dest, name: clean, size: body.length });
    }
    if (method === "GET" && path.startsWith("/file/")) {
      // Coordinator → browser download: served ONLY from the outbox.
      let seg: string;
      try { seg = decodeURIComponent(path.slice("/file/".length)); } catch {
        return sendJson(res, 400, { ok: false, error: "bad file id" });
      }
      const clean = sanitizeFilename(seg);
      // Any sanitization delta means traversal, absolute-path or control-
      // character tricks were attempted — reject rather than silently serve
      // a different file. Symlinks are refused outright (no escapes via links).
      if (!clean || clean !== seg) return sendJson(res, 403, { ok: false, error: "forbidden file id" });
      const root = resolvePath(outbox);
      const target = resolvePath(root, clean);
      if (!target.startsWith(root + pathSep)) return sendJson(res, 403, { ok: false, error: "forbidden path" });
      let st;
      try { st = lstatSync(target); } catch { return sendJson(res, 404, { ok: false, error: "not found" }); }
      if (st.isSymbolicLink()) return sendJson(res, 403, { ok: false, error: "symlinks are not served" });
      if (!st.isFile()) return sendJson(res, 403, { ok: false, error: "not a regular file" });
      res.writeHead(200, {
        "Content-Type": fileContentType(clean),
        "Content-Length": st.size,
        "Content-Disposition": fileDispositionHeader(clean, fileDisposition(clean)),
        "Cache-Control": "no-store",
      });
      const rs = createReadStream(target);
      rs.on("error", () => { try { res.destroy(); } catch { /* socket gone */ } });
      // Client vanished mid-download (tunnel death): pipe() only unpipes, it
      // never destroys the source — the paused stream would hold the fd open
      // for the life of the process. Destroying on res close frees it (a
      // no-op on normal completion, where the stream already ended).
      res.on("close", () => { try { rs.destroy(); } catch { /* already closed */ } });
      rs.pipe(res);
      return;
    }
    if (method === "POST" && path === "/message") {
      const raw = await readBody(req, MAX_BODY_BYTES, res);
      if (raw === null) return; // cap exceeded; response already sent
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return sendJson(res, 400, { ok: false, error: "invalid JSON" }); }
      const { target, text } = (parsed ?? {}) as Record<string, unknown>;
      const routed: RoutedMessage = routeMessage(target, text, deps.project, MAX_TEXT_CHARS);
      if (!routed.ok) return sendJson(res, 400, { ok: false, error: routed.error });
      if (routed.kind === "subagent-fallback") {
        // Only forward for subagents the coordinator actually knows about (typo protection).
        let known = false;
        try { known = scanner.scan(deps.subagentsDir()).some((s) => s.id === routed.id); } catch { known = false; }
        if (!known) return sendJson(res, 404, { ok: false, error: `unknown subagent ${routed.id}` });
      }
      const accepted = deps.inject(routed.text, routed.kind === "main" ? "main" : "subagent");
      if (!accepted) return sendJson(res, 503, { ok: false, error: "session is shutting down; message not delivered" });
      return sendJson(res, 200, routed.kind === "main"
        ? { ok: true, routed: "main" }
        : { ok: true, routed: "main-for-subagent", id: routed.id });
    }
    return sendJson(res, 404, { ok: false, error: "not found" });
  }

  return Object.assign(server, {
    /**
     * Shutdown: stop accepting, then FORCE-close every tracked socket.
     *
     * A bare server.close() only stops accepting and then waits for open
     * connections to end on their own — but the web UI polls every 2-3s, so a
     * keep-alive connection is always alive and the close never completed.
     * A /reload rebind of the extension then failed with EADDRINUSE while the
     * stale instance kept serving old code. Destroying the tracked sockets
     * releases the port immediately; an in-flight response lost to the
     * destroy is acceptable (the client refetches within one poll cycle).
     */
    closeBridge() {
      if (bridgeClosed) return; // double shutdown: close() on a closed server would emit ERR_SERVER_NOT_RUNNING
      bridgeClosed = true;
      mainLog.attach(undefined);
      server.close(); // stop accepting new connections
      const forced = sockets.size;
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      if (forced > 0) log(`bridge shutdown: force-closed ${forced} tracked socket(s)`);
      // Belt and braces: if anything somehow outlives the destroy pass, stop
      // waiting for it after 1s (closeAllConnections on node >= 18.2).
      const t = setTimeout(() => {
        try { (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.(); } catch { /* ignore */ }
      }, 1000);
      t.unref?.();
    },
  });
}

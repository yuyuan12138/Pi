/**
 * pi-process-shield — a classified shield at the process level.
 *
 * Motive (verified 2026-11 incident): a network outage killed the whole pi
 * process. The bridge path is root-fixed (pi-web-bridge, commit ff7ea96), but
 * ANY extension's unhandled network rejection — prime suspect: vendored
 * pi-telegram's long-poll ("Conflict: terminated by other getUpdates
 * request") — still reaches process level, and Node's default
 * unhandledRejection=throw mode turns it into a fatal uncaughtException.
 *
 * This extension registers exactly two process handlers, once, idempotently
 * (safe across /reload):
 *
 * - `unhandledRejection` and `uncaughtException` are CLASSIFIED:
 *   - network-class (see NETWORK_CLASS): bounded one-line WARN (message +
 *     code only, no stack; 60s per-signature dedupe so a flapping tunnel
 *     cannot flood the log) and CONTINUE — the process survives.
 *   - anything else: loud one-line log, then process.exit(1) — crash
 *     semantics for real bugs are preserved, unknown classes are never
 *     swallowed.
 *
 * Known limitation (documented, by design): this shield only ADDS its own two
 * handlers — it never removes foreign ones. If another party (e.g. pi's
 * terminal layer) also registered an `uncaughtException` handler that exits,
 * that handler runs too and may still terminate the process on uncaught
 * exceptions. The primary protection is the `unhandledRejection` handler,
 * which fully pre-empts Node's throw-mode escalation (a handled rejection
 * never escalates); the `uncaughtException` handler provides classification,
 * the bounded log line, and crash preservation wherever no foreign handler
 * exits first (e.g. plain Node child processes).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Network-class failure signatures. A rejection/exception whose message or
 * `code` matches any alternative here is treated as transient environment
 * noise (dead tunnel, flapping long-poll, killed socket, aborted fetch) —
 * logged once per signature per dedupe window and SURVIVED. Keep this list
 * conservative: anything NOT matched exits the process, so real bugs still
 * crash loudly.
 */
const NETWORK_CLASS =
  /ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|fetch failed|socket hang up|aborted|premature close|ERR_STREAM_|Conflict.*getUpdates/i;

/**
 * Cause-chain depth: the rejection reason itself is level 0; `.cause` is
 * followed at most MAX_CAUSE_DEPTH levels beyond it (so at most
 * MAX_CAUSE_DEPTH + 1 error objects are inspected). Bounded on purpose —
 * also terminates circular `cause` chains.
 */
const MAX_CAUSE_DEPTH = 3;

/** Env override for the dedupe window (tests/debug); default 60s. */
const DEDUPE_MS_ENV = "PI_PROCESS_SHIELD_DEDUPE_MS";
const DEDUPE_MS_DEFAULT = 60_000;

/** One-line log prefix, kept greppable. */
const PREFIX = "[pi-process-shield]";

type Origin = "uncaughtException" | "unhandledRejection";

/** The two handlers one activation owns (one per process event). */
export interface ShieldHandlerPair {
  rejection: (reason: unknown, promise: Promise<unknown>) => void;
  exception: (error: Error, origin: Origin) => void;
}

/** Injected sinks — production defaults to console + process.exit. */
interface ShieldDeps {
  warn?: (line: string) => void;
  fatal?: (line: string) => void;
  exit?: (code: number) => void;
  now?: () => number;
  windowMs?: number;
}

/**
 * Own-handler registry for idempotent (re)activation — a module-level Set of
 * the handler pairs this module attached to `process`, mirrored into a
 * `Symbol.for` slot on globalThis. The module-level Set guards double
 * activation within one module evaluation; the global slot guards /reload,
 * which may re-evaluate this module with fresh module state while the
 * previous evaluation's handlers are still attached to `process` — the slot
 * is how a fresh evaluation finds and clears them. Activation is therefore
 * idempotent under both reload semantics (cached re-import and cache-busted
 * re-import): after every activation exactly ONE pair (two handlers total)
 * is attached.
 */
const ownHandlers = new Set<ShieldHandlerPair>();
const HANDLERS_SLOT = Symbol.for("pi-process-shield.own-handlers");

/** Read a positive integer from env, falling back when absent/invalid. */
function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Best-effort one-line message of any rejection/exception value. */
function messageOf(reason: unknown): string {
  const m = (reason as { message?: unknown } | null | undefined)?.message;
  if (typeof m === "string" && m) return m;
  try {
    return String(reason);
  } catch {
    return "[unstringifiable reason]";
  }
}

/** ` [CODE]` suffix when the value carries a string/number `code`. */
function codeOf(reason: unknown): string {
  const c = (reason as { code?: unknown } | null | undefined)?.code;
  return typeof c === "string" || typeof c === "number" ? ` [${c}]` : "";
}

/** `Name: message` for errors, plain stringification otherwise. */
function describeOf(reason: unknown): string {
  const name = (reason as { name?: unknown } | null | undefined)?.name;
  const msg = messageOf(reason);
  return typeof name === "string" && name ? `${name}: ${msg}` : msg;
}

/** Dedupe signature: the bounded line's variable part (message + code). */
function signatureOf(reason: unknown): string {
  return `${messageOf(reason)}${codeOf(reason)}`;
}

function matchesNetwork(candidate: unknown): boolean {
  if (NETWORK_CLASS.test(messageOf(candidate))) return true;
  const code = (candidate as { code?: unknown } | null | undefined)?.code;
  return (
    (typeof code === "string" || typeof code === "number") &&
    NETWORK_CLASS.test(String(code))
  );
}

/**
 * True when the reason — or its `.cause` chain, up to MAX_CAUSE_DEPTH levels
 * beyond the reason itself — matches the network-class signatures.
 * Exported for tests; classification is pure.
 */
export function isNetworkClass(reason: unknown): boolean {
  let current: unknown = reason;
  for (let level = 0; level <= MAX_CAUSE_DEPTH && current != null; level++) {
    if (matchesNetwork(current)) return true;
    current = (current as { cause?: unknown } | null | undefined)?.cause;
  }
  return false;
}

export type ShouldLog = (signature: string) => boolean;

/**
 * Signature-keyed dedupe window: the first occurrence of a signature within
 * `windowMs` logs, repeats are suppressed. Memory is bounded: at most
 * MAX_KEYS live signatures (expired entries pruned, then oldest evicted) —
 * a flapping tunnel produces only a handful of distinct signatures.
 */
export function createDedupe(windowMs: number, now: () => number = Date.now): ShouldLog {
  const seen = new Map<string, number>();
  const MAX_KEYS = 64;
  return (signature: string): boolean => {
    const t = now();
    const prev = seen.get(signature);
    if (prev !== undefined && t - prev < windowMs) return false;
    if (seen.size >= MAX_KEYS) {
      for (const [key, at] of seen) {
        if (t - at >= windowMs) seen.delete(key);
      }
      while (seen.size >= MAX_KEYS) {
        seen.delete(seen.keys().next().value as string);
      }
    }
    seen.set(signature, t);
    return true;
  };
}

/**
 * Build the two shield handlers. Dependency-injected sinks keep handler
 * semantics testable in-process without touching globals or the real
 * process.exit.
 */
export function createShieldHandlers(deps: ShieldDeps = {}): ShieldHandlerPair {
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const fatal = deps.fatal ?? ((line: string) => console.error(line));
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const now = deps.now ?? Date.now;
  const windowMs = deps.windowMs ?? positiveIntEnv(DEDUPE_MS_ENV, DEDUPE_MS_DEFAULT);
  const shouldLog = createDedupe(windowMs, now);

  const handle = (origin: Origin, reason: unknown): void => {
    if (isNetworkClass(reason)) {
      if (shouldLog(signatureOf(reason))) {
        // One line, message + code only — no stack spam.
        warn(`${PREFIX} WARN ${origin} network-class (continuing): ${messageOf(reason)}${codeOf(reason)}`);
      }
      return; // CONTINUE: handled, never rethrown, never escalated.
    }
    // Unknown class: loud one line, then preserve crash semantics.
    fatal(`${PREFIX} FATAL ${origin} unclassified — preserving crash semantics, exiting 1: ${describeOf(reason)}${codeOf(reason)}`);
    exit(1);
  };

  return {
    rejection: (reason) => handle("unhandledRejection", reason),
    exception: (error, origin) => handle(origin, error),
  };
}

/**
 * Detach every handler pair this extension owns: the current module
 * evaluation's pairs, plus pairs left over from a previous evaluation found
 * via the global symbol slot. `process.off` with an exact reference is a
 * no-op when that listener is gone, so this is safe to call unconditionally.
 */
function removeOwnHandlers(): void {
  const detach = (pair: ShieldHandlerPair) => {
    try {
      process.off("unhandledRejection", pair.rejection);
      process.off("uncaughtException", pair.exception);
    } catch {
      /* listener already gone */
    }
  };
  for (const pair of ownHandlers) detach(pair);
  ownHandlers.clear();
  const slot = (globalThis as unknown as Record<symbol, unknown>)[HANDLERS_SLOT];
  if (slot instanceof Set && slot !== ownHandlers) {
    for (const pair of slot as Set<ShieldHandlerPair>) detach(pair);
    slot.clear();
  }
  (globalThis as unknown as Record<symbol, unknown>)[HANDLERS_SLOT] = ownHandlers;
}

/**
 * Activate the shield: (re)attach exactly one pair of handlers. Idempotent —
 * calling this again (double activation, /reload) detaches the previously
 * registered own handlers first.
 */
export function activateProcessShield(): void {
  removeOwnHandlers();
  const pair = createShieldHandlers();
  process.on("unhandledRejection", pair.rejection);
  process.on("uncaughtException", pair.exception);
  ownHandlers.add(pair);
}

/** Introspection for tests: the currently registered own pair (or null). */
export function registeredShieldHandlers(): ShieldHandlerPair | null {
  const last = [...ownHandlers].at(-1);
  return last ?? null;
}

/**
 * pi extension entry point. The shield is process-global and needs nothing
 * from the pi API; activation is idempotent, so /reload re-invocations are
 * safe. NOTE: this package is NOT registered in settings.json — activation
 * is a deliberate user-timed step (add the packages entry, then /reload).
 */
export default function processShield(_pi: ExtensionAPI): void {
  activateProcessShield();
}

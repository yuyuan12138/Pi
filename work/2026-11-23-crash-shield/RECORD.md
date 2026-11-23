# Work record: pi-process-shield — process-level crash shield (2026-11-23)

**Project:** PiAgents · **Task:** [project:PiAgents] minimal process-crash-shield extension
**Mode:** dispatched coder subagent (clean context) · **Follow-up to:** `ff7ea96` (bridge-path root fix)

## Context

2026-11 network outage killed the whole pi process. The bridge path is root-fixed
(ff7ea96). Remaining exposure: any extension's unhandled network rejection (prime
suspect: vendored pi-telegram long-poll, `Conflict.*getUpdates`) reaches process
level; Node's default `unhandledRejection=throw` mode kills pi. User directive: a
**classified** shield — network-class survives, unknown classes still crash.

## Delivered

New package `packages/pi-process-shield/` (mirrors `pi-web-bridge` conventions:
package.json with `pi.extensions`, tsconfig NodeNext/strict, English docs; no new
runtime deps; node_modules via symlinks like the sibling package; own `.gitignore`):

- `src/extension.ts` — the shield. Registers exactly two handlers
  (`unhandledRejection`, `uncaughtException`), once, idempotently.
- `tests/shield.test.ts` + `tests/fixtures/shield-child.ts` — node --test suite.
- `README.md`, `LICENSE` (MIT), `package.json`, `tsconfig.json`, `.gitignore`.

### Handler semantics

- CLASSIFY via one named constant `NETWORK_CLASS` =
  `/ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|fetch failed|socket hang up|aborted|premature close|ERR_STREAM_|Conflict.*getUpdates/i`
  (verbatim from the brief; comment kept above it). `Error.cause` chains walked:
  reason + up to **3** `.cause` levels (4 error objects; interpretation documented
  in code/README; also the circular-chain guard).
- network-class → bounded WARN: one line, message + code only, no stack;
  per-signature dedupe, 60s window (`PI_PROCESS_SHIELD_DEDUPE_MS` env override for
  tests); then CONTINUE (handled — never rethrown, never escalated).
- anything else → loud one-line FATAL log (origin + name + message + code), then
  `process.exit(1)` — crash semantics preserved, unknown classes never swallowed.
- Idempotency: module-level `Set` of own handler pairs mirrored to
  `Symbol.for("pi-process-shield.own-handlers")` on globalThis; re-activation
  detaches previously registered own pairs first, so idempotency holds under both
  /reload semantics (cached re-import and cache-busted re-import). After every
  activation exactly one pair (two handlers) is attached.
- Documented limitation: the shield only adds its own handlers, never removes
  foreign ones. If pi's terminal layer also registered an exiting
  `uncaughtException` handler, uncaught exceptions may still terminate the
  process; the primary protection is the `unhandledRejection` handler, which
  fully pre-empts Node's throw-mode escalation.

### Tests (40 pass, 0 fail; `tsc --noEmit` clean)

Suites: `classification: isNetworkClass` (18) · `classification: Error.cause
chains` (5, incl. hop-3 in-range / hop-4 boundary and circular-chain
termination) · `dedupe window: createDedupe` (4, incl. expiry + bounded memory) ·
`handler semantics (injected sinks, in-process)` (7) · `(d) activation is
idempotent` (1: double activation + pi-entry re-activation, listener-count deltas,
old pair detached, baseline restored) · `child-process probes` (5 real-process
scenarios, mirroring pi-web-bridge's outage-probe style):

- (a) `rejection-network-survives` — 5× identical ECONNRESET rejections + 1× EPIPE:
  exit 0, ALIVE, exactly 2 deduped single-line WARNs, no stack spam.
- (b) `rejection-unknown-exits` — exit 1, one FATAL line, no ALIVE.
- (b) `uncaught-unknown-exits` — exit 1, one FATAL line, no ALIVE.
- `uncaught-network-survives` — thrown EPIPE: exit 0, ALIVE, one WARN.
- `dedupe-window-expires` — env-shortened window: same signature logs again after expiry.

## Verification

- `npm run check` from `packages/pi-process-shield`: tsc clean + 40/40 pass.
- No changes to `settings.json`, no other packages, no live config touched.
- Activation left to the user-timed step (main session): add `pi-process-shield`
  to the settings.json `packages` array, then `/reload`.

## Limitations / notes

- Cause-walk depth "3 levels" implemented as reason + 3 cause hops (4 objects);
  boundary locked by tests either side.
- Node's default stack dump for fatal errors is suppressed by any
  uncaughtException handler; per the one-line mandate the FATAL line carries
  origin/name/message/code but no stack.

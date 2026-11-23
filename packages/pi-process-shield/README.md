# pi-process-shield

A classified shield at the **process level** for pi: unhandled rejections and
uncaught exceptions are classified — network-class failures are logged (one
line, deduped) and **survived**, anything else **exits(1)** to preserve crash
semantics for real bugs.

**Motive (verified 2026-11 incident):** a network outage killed the whole pi
process. The bridge path is root-fixed (pi-web-bridge, commit `ff7ea96`), but
ANY extension's unhandled network rejection — prime suspect: vendored
pi-telegram's long-poll (`Conflict: Terminated by other getUpdates request`) —
still reaches process level, and Node's default
`unhandledRejection=throw` mode turns it into a fatal `uncaughtException`.

## Semantics

The extension registers **exactly two** process handlers, once, idempotently
(re-activation via `/reload` first detaches the previously registered own
handlers — tracked in a module-level Set mirrored to a `Symbol.for` slot on
`globalThis`, so idempotency holds under both cached and cache-busted
re-imports):

| Event          | Network-class (see below)                                   | Anything else                                              |
| -------------- | ----------------------------------------------------------- | ---------------------------------------------------------- |
| `unhandledRejection` | bounded one-line WARN (message + code, no stack), 60s per-signature dedupe, **continue** | loud one-line FATAL log, then `process.exit(1)` |
| `uncaughtException`  | same WARN + **continue**                                    | same FATAL + `process.exit(1)`                              |

**Network-class** = message or `code` matches (single named constant
`NETWORK_CLASS`, case-insensitive):

`ECONNRESET | EPIPE | ETIMEDOUT | ECONNREFUSED | EAI_AGAIN | ENOTFOUND | fetch failed | socket hang up | aborted | premature close | ERR_STREAM_ | Conflict.*getUpdates`

`Error.cause` chains are classified too: the reason itself plus at most
**three** `.cause` levels (4 error objects; the walk is also the circular-chain
guard). Anything not matched exits the process — unknown classes are never
swallowed.

Example lines:

```
[pi-process-shield] WARN unhandledRejection network-class (continuing): socket hang up [ECONNRESET]
[pi-process-shield] FATAL uncaughtException unclassified — preserving crash semantics, exiting 1: TypeError: boom
```

## Known limitation (by design)

The shield only **adds** its own two handlers; it never removes foreign ones.
If another party (e.g. pi's terminal layer) also registered an
`uncaughtException` handler that exits, that handler runs too and may still
terminate the process on uncaught exceptions. The primary protection is the
`unhandledRejection` handler, which fully pre-empts Node's throw-mode
escalation (a handled rejection never escalates).

## Activation (deliberate, user-timed step)

This package is **not** registered in `settings.json`. To activate:

1. Add `"pi-process-shield"` to the `packages` array in `~/.pi/agent/settings.json`.
2. Run `/reload` in the pi session (or restart pi).

## Configuration

- `PI_PROCESS_SHIELD_DEDUPE_MS` — dedupe window for repeated identical
  network-class warnings (default `60000`). Test/debug knob only.

No runtime dependencies (Node stdlib only; `@earendil-works/pi-coding-agent`
is a type-only peer).

## Development

```
npm run check   # tsc --noEmit + node --test tests/
```

Tests mirror the pi-web-bridge style: pure logic (classification, cause
chains, dedupe, handler behavior with injected sinks) in-process; real
process semantics (survive vs `exit(1)`) proven by child-process probes in
`tests/fixtures/shield-child.ts`.

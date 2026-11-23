/**
 * Child probe for shield.test.ts. Usage: node tests/fixtures/shield-child.ts <scenario>
 *
 * Activates the shield, then triggers one scenario. The parent asserts the
 * child's exit code, the ALIVE stdout marker, and the [pi-process-shield]
 * stderr lines — this is where REAL process semantics (survival vs exit(1))
 * are proven, in a process with no other listeners.
 */
import { activateProcessShield } from "../../src/extension.ts";

const scenario = process.argv[2] ?? "";

/** A rejection that is never handled in this tick → fires `unhandledRejection`. */
function fireRejection(err: unknown): void {
  void Promise.reject(err);
}

const netErr = (msg: string, code: string) => Object.assign(new Error(msg), { code });

activateProcessShield();

switch (scenario) {
  // Five identical network rejections + one different signature: 5 dedupe to
  // one WARN line, the distinct signature logs once → two WARN lines total.
  case "rejection-network-survives": {
    for (let i = 0; i < 5; i++) fireRejection(netErr("socket hang up", "ECONNRESET"));
    fireRejection(netErr("write after end", "EPIPE"));
    setTimeout(() => {
      console.log(`ALIVE ${scenario}`);
      process.exit(0);
    }, 400);
    break;
  }
  // Unclassified rejection must kill the process (exit 1) before ALIVE.
  case "rejection-unknown-exits": {
    fireRejection(new Error("boom"));
    setTimeout(() => console.log(`ALIVE ${scenario}`), 400);
    break;
  }
  // Unclassified thrown error must kill the process (exit 1) before ALIVE.
  case "uncaught-unknown-exits": {
    setTimeout(() => {
      throw new Error("fatal bug");
    }, 10);
    setTimeout(() => console.log(`ALIVE ${scenario}`), 400);
    break;
  }
  // A network-class uncaughtException (thrown EPIPE) must not kill the child.
  case "uncaught-network-survives": {
    setTimeout(() => {
      throw netErr("write EPIPE", "EPIPE");
    }, 10);
    setTimeout(() => {
      console.log(`ALIVE ${scenario}`);
      process.exit(0);
    }, 400);
    break;
  }
  // Same signature inside AND after the (env-shortened) dedupe window:
  // exactly two WARN lines prove the window expires.
  case "dedupe-window-expires": {
    fireRejection(netErr("socket hang up", "ECONNRESET"));
    setTimeout(() => fireRejection(netErr("socket hang up", "ECONNRESET")), 350);
    setTimeout(() => {
      console.log(`ALIVE ${scenario}`);
      process.exit(0);
    }, 700);
    break;
  }
  default:
    console.error(`unknown scenario: ${scenario}`);
    process.exit(2);
}

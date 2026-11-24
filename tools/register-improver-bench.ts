/**
 * Register the Minecraft Improver-Bench project as a project primary in the
 * multi-project coordinator (user directive 2026-11-24: new MC benchmark
 * project; spec v0.1 delivered, D1 task-spec is next deliverable).
 * Follows tools/register-minecraft-rsi-v2.ts.
 * Read-only registration: no session spawn, no task dispatch.
 *
 * Usage: node --experimental-strip-types tools/register-improver-bench.ts
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { CoordinatorStore } from "../packages/pi-project-coordinator/src/store.ts";
import {
  loadRegistryFromStore,
  saveRegistryToStore,
  proposeRegistration,
  validateRegistry,
} from "../packages/pi-project-coordinator/src/registry.ts";

const stateDir = path.join(homedir(), ".pi/agent/project-coordinator");

const IMPROVER_BENCH = {
  id: "minecraft-improver-bench",
  displayName: "Minecraft Improver-Bench (benchmark for self-improving improvers; MIG primary metric)",
  aliases: ["mcib", "improver-bench"],
  root: "/Users/yuyuan/projects/improver-bench",
  sessionId: "minecraft-improver-bench-primary",
};

mkdirSync(stateDir, { recursive: true });
const store = new CoordinatorStore(path.join(stateDir, "coordinator.db"));
let reg = loadRegistryFromStore(store);
if (reg.projects.some((p) => p.id === IMPROVER_BENCH.id)) {
  console.log("already registered:", IMPROVER_BENCH.id);
} else {
  reg = proposeRegistration(reg, IMPROVER_BENCH);
  validateRegistry(reg);
  saveRegistryToStore(store, reg);
  console.log("registered project", IMPROVER_BENCH.id, "->", IMPROVER_BENCH.root);
}
for (const p of reg.projects) console.log("project:", p.id, p.root);

/**
 * Register the TRPG (AI Game Master) project as a project primary in the
 * multi-project coordinator (user directive 2026-11-24: TRPG where AI plays
 * the GM). Follows tools/register-minecraft-rsi-v2.ts.
 * Read-only registration: no session spawn, no task dispatch.
 *
 * Usage: node --experimental-strip-types tools/register-trpg.ts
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

const TRPG = {
  id: "trpg",
  displayName: "TRPG with AI Game Master (AI GM runs tabletop campaigns)",
  aliases: ["ai-gm", "trpg-gm"],
  root: "/Users/yuyuan/projects/trpg",
  sessionId: "trpg-primary",
};

mkdirSync(stateDir, { recursive: true });
const store = new CoordinatorStore(path.join(stateDir, "coordinator.db"));
let reg = loadRegistryFromStore(store);
if (reg.projects.some((p) => p.id === TRPG.id)) {
  console.log("already registered:", TRPG.id);
} else {
  reg = proposeRegistration(reg, TRPG);
  validateRegistry(reg);
  saveRegistryToStore(store, reg);
  console.log("registered project", TRPG.id, "->", TRPG.root);
}
for (const p of reg.projects) console.log("project:", p.id, p.root);

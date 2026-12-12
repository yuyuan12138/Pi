/**
 * Register the MC Personal project (user's personal modded Better MC server,
 * deployed 2026-12-11) as a project primary in the multi-project coordinator.
 * Follows tools/register-minecraft-rsi-v2.ts.
 * Read-only registration: no session spawn, no task dispatch.
 *
 * Usage: node --experimental-strip-types tools/register-mc-personal.ts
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

const mcPersonal = {
  id: "mc-personal",
  displayName: "MC Personal (user's own Better MC server on 49.235.120.201:25566)",
  aliases: ["mc2p", "personal-mc"],
  root: "/Users/yuyuan/projects/mc-personal",
  sessionId: "mc-personal-primary",
};

mkdirSync(stateDir, { recursive: true });
const store = new CoordinatorStore(path.join(stateDir, "coordinator.db"));
let reg = loadRegistryFromStore(store);
if (reg.projects.some((p) => p.id === mcPersonal.id)) {
  console.log("already registered:", mcPersonal.id);
} else {
  reg = proposeRegistration(reg, mcPersonal);
  validateRegistry(reg);
  saveRegistryToStore(store, reg);
  console.log("registered project", mcPersonal.id, "->", mcPersonal.root);
}
for (const p of reg.projects) console.log("project:", p.id, p.root);

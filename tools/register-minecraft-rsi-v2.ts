/**
 * Register the Minecraft RSI v2 restart project as a project primary in the
 * multi-project coordinator (user directive 2026-11-18: v2 restart; the old
 * minecraft project `20261029-minimal-sword-episode` is superseded and stays
 * untouched as archive/reference). Follows tools/register-investing-project.ts.
 * Read-only registration: no session spawn, no task dispatch.
 *
 * Usage: node --experimental-strip-types tools/register-minecraft-rsi-v2.ts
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

const MINECRAFT_RSI_V2 = {
  id: "minecraft-rsi-v2",
  displayName: "Minecraft RSI restart v2 (successor to 2026-10-29 sword/furnace campaign)",
  aliases: ["mc2", "mcrsi"],
  root: "/Users/yuyuan/projects/minecraft-rsi-v2",
  sessionId: "minecraft-rsi-v2-primary",
};

mkdirSync(stateDir, { recursive: true });
const store = new CoordinatorStore(path.join(stateDir, "coordinator.db"));
let reg = loadRegistryFromStore(store);
if (reg.projects.some((p) => p.id === MINECRAFT_RSI_V2.id)) {
  console.log("already registered:", MINECRAFT_RSI_V2.id);
} else {
  reg = proposeRegistration(reg, MINECRAFT_RSI_V2);
  validateRegistry(reg);
  saveRegistryToStore(store, reg);
  console.log("registered project", MINECRAFT_RSI_V2.id, "->", MINECRAFT_RSI_V2.root);
}
for (const p of reg.projects) console.log("project:", p.id, p.root);

/**
 * Register the PsyAct-v2 (redo) project. Follows tools/register-trpg.ts.
 * Usage: node --experimental-strip-types tools/register-psyact-v2.ts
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
mkdirSync(stateDir, { recursive: true });
const store = new CoordinatorStore(path.join(stateDir, "coordinator.db"));
const reg = loadRegistryFromStore(store);
if (reg.projects.some((p) => p.id === "psyact-v2")) {
  console.log("already registered:", reg.projects.map((p) => p.id).join(", "));
} else {
  // repair pre-existing defect: nvim-config root was a symlink path; canonicalize before validation
for (const proj of reg.projects) {
  if (proj.root && proj.id === "nvim-config") proj.root = "/Users/yuyuan/dotfiles/nvim";
}
const proposal = proposeRegistration(reg, {
    id: "psyact-v2",
    displayName: "PsyAct v2 (redo)",
    root: "/Users/yuyuan/projects/psyact-v2",
    aliases: ["psyact2", "psyact-redo"],
    sessionId: "psyact-v2-x1",
  });
  validateRegistry(proposal);
  saveRegistryToStore(store, proposal);
  console.log("registered. projects:", proposal.projects.map((p) => p.id).join(", "));
}

/**
 * Register the agent-factory project (agent & skill creation-process factory)
 * as a project primary in the multi-project coordinator. Follows
 * tools/register-blog-project.ts. Read-only registration: no session spawn,
 * no task dispatch.
 *
 * Usage: node --experimental-strip-types tools/register-agent-factory-project.ts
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

const AGENT_FACTORY = {
  id: "agent-factory",
  displayName: "Agent & Skill factory — creation-process gates",
  aliases: ["factory", "af"],
  root: "/Users/yuyuan/projects/agent-factory",
  sessionId: "agent-factory-primary",
};

mkdirSync(stateDir, { recursive: true });
const store = new CoordinatorStore(path.join(stateDir, "coordinator.db"));
let reg = loadRegistryFromStore(store);
if (reg.projects.some((p) => p.id === AGENT_FACTORY.id)) {
  console.log("already registered:", AGENT_FACTORY.id);
} else {
  reg = proposeRegistration(reg, AGENT_FACTORY);
  validateRegistry(reg);
  saveRegistryToStore(store, reg);
  console.log("registered project", AGENT_FACTORY.id, "->", AGENT_FACTORY.root);
}
for (const p of reg.projects) console.log("project:", p.id, p.root);

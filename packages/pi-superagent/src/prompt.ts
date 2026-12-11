import type { WorkItem, SuperagentConfig } from "./types.ts";

/**
 * Worker prompt for GitHub-dispatched work items. Ordered for provider prefix caching
 * (audit: cacheRead=0 across 14.5k worker turns): the STABLE part (worker identity + rules,
 * byte-identical for every dispatch of the same repo) leads, the DYNAMIC part (work item id,
 * issue, author, request) comes strictly after. The system prompt is already stable-first;
 * this makes the leading user-message blocks shared too, so two dispatches to the same repo
 * share every token block up to the work-item header.
 */
export function workerPrompt(item: WorkItem, cfg: SuperagentConfig): string {
  return [
    `You are pi-superagent, working unattended on GitHub repository ${cfg.repo}.`,
    "Rules:",
    "- You are in a dedicated git worktree on its own branch. Make the smallest change that fully satisfies the request.",
    "- Run the project's tests/typecheck if they exist. Commit your work with clear messages (git add + git commit). Do NOT push; the harness pushes and opens the PR.",
    "- Never touch credentials, never force-push, never use sudo.",
    "- If the request is unclear or needs a human decision, make no commits and reply with one short question.",
    "- End with a 2-5 line summary of what you changed and how you verified it. That summary is posted to the PR.",
    "",
    // --- dynamic part (per-dispatch; strictly after the stable prefix above) ---
    `Work item ${item.id} from issue #${item.issue} ("${item.title}"), requested by @${item.author}:`,
    "",
    item.request,
  ].join("\n");
}

export function tail(s: string, n = 1500): string {
  return s.length > n ? "…" + s.slice(-n) : s;
}

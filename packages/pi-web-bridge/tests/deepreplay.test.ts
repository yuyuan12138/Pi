import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBridgeServer, type BridgeServer } from "../src/server.ts";
import { readDeepReplayPanel, type DeepSourceOverrides } from "../src/deepreplay-data.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const pageSrc = readFileSync(join(here, "..", "src", "deepreplay.html"), "utf8");
const indexSrc = readFileSync(join(here, "..", "src", "index.html"), "utf8");
const overviewSrc = readFileSync(join(here, "..", "src", "overview.html"), "utf8");
const paperbotSrc = readFileSync(join(here, "..", "src", "paperbot.html"), "utf8");

function listen(server: BridgeServer): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
}

function makeServer(opts: {
  deepreplayHtml?: () => string;
  deepreplayPanel?: () => unknown;
} = {}) {
  return createBridgeServer({
    project: "demo",
    inject: () => true,
    sessionFile: () => undefined,
    subagentsDir: () => "/nonexistent",
    indexHtml: () => "<html></html>",
    ...opts,
  });
}

// ---------- page source invariants ----------
describe("deepreplay page source (src/deepreplay.html)", () => {
  test("composes ONLY whitelisted GET endpoints (relative, sub-path safe)", () => {
    const fetches = [...pageSrc.matchAll(/api\(\s*["'`]([a-z][a-z/-]*)/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(fetches)].sort(), ["deepreplay", "state"]);
    assert.ok(!/api\(["'`]\//.test(pageSrc), "fetch paths must stay relative");
    assert.ok(!/fetch\(["'`]\//.test(pageSrc), "no direct absolute fetch calls");
  });

  test("escape-first rendering: no innerHTML/outerHTML/document.write anywhere", () => {
    for (const bad of ["innerHTML", "outerHTML", "document.write", "insertAdjacentHTML"]) {
      assert.ok(!pageSrc.includes(bad), `untrusted data must never pass through ${bad}`);
    }
    assert.ok(pageSrc.includes("textContent"), "DOM text goes through textContent");
    // charts built via createElementNS, not markup strings
    assert.ok(pageSrc.includes('svgEl("polyline"'), "equity polyline via NS API");
    assert.ok(pageSrc.includes('svgEl("path"'), "drawdown area via NS API");
    assert.ok(!/<svg[^>]*>\s*[{<]/.test(pageSrc), "no template-embedded svg children");
  });

  test("all required sections present: status, equity charts, yearly, costs, coverage, verdict", () => {
    for (const id of ["status-cluster", "eq-grid", "yr-box", "cost-box", "cov-box", "vd-box"]) {
      assert.ok(pageSrc.includes(`id="${id}"`), `missing section #${id}`);
    }
    for (const id of ["st-window", "st-bars", "st-sources", "st-fidelity"]) {
      assert.ok(pageSrc.includes(`id="${id}"`), `missing status cell #${id}`);
    }
    for (const word of ["Equity", "Yearly", "Cost sensitivity", "Coverage", "Verdict", "Status"]) {
      assert.ok(pageSrc.includes(word), `missing section header ${word}`);
    }
  });

  test("auto-refresh cadence + visible stamp + tab-resume", () => {
    assert.ok(pageSrc.includes("setInterval(pollState, 5000)"), "state 5s");
    assert.ok(pageSrc.includes("setInterval(withInFlight(pollPanel), 60000)"), "panel 60s (study snapshot cadence), single-flight");
    assert.ok(pageSrc.includes('id="updated"'), "visible last-updated stamp");
    assert.ok(pageSrc.includes("visibilitychange"), "resume on tab visible");
  });

  test("honesty markers: pending banner, weak evidence, empty states, degrade notes, verdict verbatim", () => {
    assert.ok(pageSrc.includes("cl-warn"), "amber pending/weak class");
    assert.ok(pageSrc.includes("deep 3-year series pending"), "equity empty state names the pending deep data");
    assert.ok(pageSrc.includes("needs summary.json"), "yearly empty state names the missing source");
    assert.ok(pageSrc.includes("weak evidence"), "fallback fidelity label");
    assert.ok(pageSrc.includes("ok === false"), "ok:false detection");
    assert.ok(pageSrc.includes("panelNote"), "shared degrade helper");
    assert.ok(pageSrc.includes("verbatim"), "verdict rendered verbatim");
    assert.ok(pageSrc.includes("SYNTHETIC"), "synthetic-vs-real standing caveat");
    assert.ok(pageSrc.includes("Regime weakness"), "regime standing caveat");
    assert.ok(pageSrc.includes("simulated money"), "PAPER disclaimer in chrome");
    assert.ok(pageSrc.includes("honest gap"), "coverage gaps are labeled honest");
    assert.ok(pageSrc.includes("costs compound brutally"), "cost lesson present");
  });

  test("bento design language: 6 tiles, collapse persistence, breakpoints, chart CSS", () => {
    const tiles = ["tile-status", "tile-equity", "tile-yearly", "tile-costs", "tile-coverage", "tile-verdict"];
    for (const id of tiles) assert.ok(pageSrc.includes(`id="${id}"`), `missing tile #${id}`);
    assert.equal((pageSrc.match(/data-tile="/g) ?? []).length, tiles.length, "every tile has exactly one toggle");
    assert.ok(pageSrc.includes("pi-deepreplay-tiles"), "localStorage key");
    assert.ok(pageSrc.includes("initTiles"), "restore on boot");
    assert.ok(pageSrc.includes("grid-template-columns: repeat(6, minmax(0, 1fr))"), "6-col desktop grid");
    assert.ok(pageSrc.includes("@media (max-width: 1279px)"), "2-col breakpoint");
    assert.ok(pageSrc.includes("@media (max-width: 719px)"), "1-col breakpoint");
    assert.ok(pageSrc.includes("#46e0a3"), "single live signal color");
    assert.ok(pageSrc.includes("viewBox"), "chart svg viewBox");
    assert.ok(pageSrc.includes("mode-banner"), "mode banner (deep pending / none) exists");
  });

  test("navtab links: page linked from index + overview + paperbot, marks itself current", () => {
    assert.ok(pageSrc.includes('class="navtab on" href="deepreplay.html"'), "self-current tab");
    assert.ok(pageSrc.includes("15m Deep"), "self tab label");
    assert.ok(indexSrc.includes('href="deepreplay.html"'), "index.html links the deepreplay page");
    assert.ok(overviewSrc.includes('href="deepreplay.html"'), "overview.html links the deepreplay page");
    assert.ok(paperbotSrc.includes('href="deepreplay.html"'), "paperbot.html links the deepreplay page");
    assert.ok(indexSrc.includes("15m Deep") && overviewSrc.includes("15m Deep") && paperbotSrc.includes("15m Deep"), "all three link labels say 15m Deep");
  });
});

// ---------- routes ----------
describe("GET /deepreplay route", () => {
  test("wired panel -> snapshot passed through as JSON", async () => {
    const payload = { ok: true, generatedAt: "t", mode: "fallback", banner: "pending" };
    const server = makeServer({ deepreplayPanel: () => payload });
    const port = await listen(server);
    server.unref();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/deepreplay`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type") ?? "", /application\/json/);
      assert.deepEqual(await r.json(), payload);
    } finally {
      server.close();
    }
  });

  test("unwired -> 200 ok:false note (never a 404 lie, never a 500)", async () => {
    const server = makeServer();
    const port = await listen(server);
    server.unref();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/deepreplay`);
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.ok, false);
      assert.match(body.note ?? "", /not wired/);
    } finally {
      server.close();
    }
  });

  test("throwing reader -> /projects catch-all pattern: 200 + ok:false note", async () => {
    const server = makeServer({ deepreplayPanel: () => { throw new Error("boom"); } });
    const port = await listen(server);
    server.unref();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/deepreplay`);
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.ok, false);
      assert.match(body.note ?? "", /boom/);
    } finally {
      server.close();
    }
  });

  test("/deepreplay.html: wired serves the real page; absent dep -> 404; unknown siblings still 404", async () => {
    const server = makeServer({ deepreplayHtml: () => pageSrc });
    const port = await listen(server);
    server.unref();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/deepreplay.html`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type") ?? "", /^text\/html/);
      assert.match(r.headers.get("cache-control") ?? "", /no-store/);
      const body = await r.text();
      assert.ok(body.startsWith("<!doctype html>"));
      assert.ok(body.includes("15m Deep"));
      assert.ok(body.includes("Verdict"));
      // /deepreplay (bare) stays the JSON route even when html is wired
      const bare = await fetch(`http://127.0.0.1:${port}/deepreplay`);
      assert.equal((await bare.json()).ok, false);
      // unknown sibling page 404s (one route, not a static file server)
      const miss = await fetch(`http://127.0.0.1:${port}/deepreplay2.html`);
      assert.equal(miss.status, 404);
    } finally {
      server.close();
    }
  });

  test("absent deepreplayHtml dep -> 404 (route is additive and opt-in)", async () => {
    const server = makeServer();
    const port = await listen(server);
    server.unref();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/deepreplay.html`);
      assert.equal(r.status, 404);
      assert.deepEqual(await r.json(), { ok: false, error: "not found" });
    } finally {
      server.close();
    }
  });
});

// ---------- end-to-end: real page + real reader over the real workspace ----------
describe("deepreplay panel end-to-end", () => {
  test("real readDeepReplayPanel serves ok:true over the REAL investing workspace (read-only)", async () => {
    const overrides: DeepSourceOverrides = {}; // real defaults: ~/projects/investing/paperbot
    const panel = readDeepReplayPanel(overrides);
    assert.equal(panel.ok, true);
    if (!panel.ok) return;
    // The deep 3-year worker publishes the JSONs while this page is live:
    // accept either mode but demand honesty in both.
    assert.ok(panel.mode === "deep" || panel.mode === "fallback", `mode: ${panel.mode}`);
    if (panel.mode === "fallback") {
      assert.match(panel.banner ?? "", /pending/i);
      assert.equal(panel.summary.ok, false);
      assert.equal(panel.equity.ok, false);
    } else {
      assert.ok(panel.summary.ok === true || panel.equity.ok === true);
    }
    assert.equal(panel.sources.length, 3, "three sources always reported honestly");
    assert.ok(panel.root.includes("intraday_deep"), "deep root points at the contract dir");
  });
});

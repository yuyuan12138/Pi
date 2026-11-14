import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBridgeServer, type BridgeServer } from "../src/server.ts";
import { readPaperbotPanel, type PaperbotSourceOverrides } from "../src/paperbot-data.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const pageSrc = readFileSync(join(here, "..", "src", "paperbot.html"), "utf8");
const overviewSrc = readFileSync(join(here, "..", "src", "overview.html"), "utf8");
const indexSrc = readFileSync(join(here, "..", "src", "index.html"), "utf8");

function listen(server: BridgeServer): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
}

function makeServer(opts: {
  paperbotHtml?: () => string;
  paperbotPanel?: () => unknown;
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
describe("paperbot page source (src/paperbot.html)", () => {
  test("composes ONLY whitelisted GET endpoints (relative, sub-path safe)", () => {
    const fetches = [...pageSrc.matchAll(/api\(\s*["'`]([a-z][a-z/-]*)/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(fetches)].sort(), ["paperbot", "state"]);
    assert.ok(!/api\(["'`]\//.test(pageSrc), "fetch paths must stay relative");
    assert.ok(!/fetch\(["'`]\//.test(pageSrc), "no direct absolute fetch calls");
  });

  test("escape-first rendering: no innerHTML/outerHTML/document.write anywhere", () => {
    for (const bad of ["innerHTML", "outerHTML", "document.write", "insertAdjacentHTML"]) {
      assert.ok(!pageSrc.includes(bad), `untrusted data must never pass through ${bad}`);
    }
    assert.ok(pageSrc.includes("textContent"), "DOM text goes through textContent");
    // sparkline SVG built via createElementNS, not markup strings
    assert.ok(pageSrc.includes('createElementNS(SVG_NS, "polyline")'), "sparkline polyline via NS API");
    assert.ok(!/<svg[^>]*>\s*[{<]/.test(pageSrc), "no template-embedded svg children");
  });

  test("all required sections present: status strip, equity, premium, positions, trades, backtest", () => {
    for (const id of ["status-cluster", "eq-grid", "pm-box", "pos-box", "tr-box", "bt-box"]) {
      assert.ok(pageSrc.includes(`id="${id}"`), `missing section #${id}`);
    }
    // status strip cells: market, both bots, equity, positions, trades
    for (const id of ["st-market", "st-daily", "st-intraday", "st-equity", "st-positions", "st-trades"]) {
      assert.ok(pageSrc.includes(`id="${id}"`), `missing status cell #${id}`);
    }
    for (const word of ["Premium", "Positions", "Trades", "Backtest", "Equity"]) {
      assert.ok(pageSrc.includes(word), `missing section header ${word}`);
    }
  });

  test("auto-refresh cadence + visible stamp + tab-resume", () => {
    assert.ok(pageSrc.includes("setInterval(pollState, 5000)"), "state 5s");
    assert.ok(pageSrc.includes("setInterval(withInFlight(pollPanel), 20000)"), "panel 20s, single-flight");
    assert.ok(pageSrc.includes('id="updated"'), "visible last-updated stamp");
    assert.ok(pageSrc.includes("visibilitychange"), "resume on tab visible");
    assert.ok(pageSrc.includes("setInterval(() => { S.tick++; renderAll(); }, 30000)"), "age re-render tick");
  });

  test("honesty markers: stale amber, not-wired intraday, empty states, degrade notes", () => {
    assert.ok(pageSrc.includes("cl-warn"), "amber staleness class");
    assert.ok(pageSrc.includes("staleWhileOpen"), "open-session staleness check");
    assert.ok(pageSrc.includes("not wired"), "intraday bot honest absence");
    assert.ok(pageSrc.includes("no positions — all strategy accounts at 100% cash"), "positions empty state");
    assert.ok(pageSrc.includes("no trades yet"), "trades empty state");
    assert.ok(pageSrc.includes("payload.ok === false") || pageSrc.includes("ok === false"), "ok:false detection");
    assert.ok(pageSrc.includes("panelNote"), "shared degrade helper");
    assert.ok(pageSrc.includes('"not tracked"'), "premium honest note text");
    assert.ok(pageSrc.includes("simulated money only"), "PAPER disclaimer in chrome");
  });

  test("market honesty: closed sessions render amber, never 'live'", () => {
    assert.ok(pageSrc.includes("m.open ? \"cl-sig\" : \"cl-warn\""), "market cell color follows session state");
    assert.ok(pageSrc.includes("m.label"), "market label comes from the reader (CST session logic server-side)");
  });

  test("bento design language: 6 tiles, collapse persistence, breakpoints, sparkline CSS", () => {
    const tiles = ["tile-status", "tile-equity", "tile-premium", "tile-positions", "tile-trades", "tile-backtest"];
    for (const id of tiles) assert.ok(pageSrc.includes(`id="${id}"`), `missing tile #${id}`);
    assert.equal((pageSrc.match(/data-tile="/g) ?? []).length, tiles.length, "every tile has exactly one toggle");
    assert.ok(pageSrc.includes("pi-paperbot-tiles"), "localStorage key");
    assert.ok(pageSrc.includes("initTiles"), "restore on boot");
    assert.ok(pageSrc.includes("grid-template-columns: repeat(6, minmax(0, 1fr))"), "6-col desktop grid");
    assert.ok(pageSrc.includes("@media (max-width: 1279px)"), "2-col breakpoint");
    assert.ok(pageSrc.includes("@media (max-width: 719px)"), "1-col breakpoint");
    assert.ok(pageSrc.includes("#46e0a3"), "single live signal color");
    assert.ok(pageSrc.includes("viewBox"), "sparkline svg viewBox");
  });

  test("navtab links: page linked from index + overview, marks itself current", () => {
    assert.ok(pageSrc.includes('class="navtab on" href="paperbot.html"'), "self-current tab");
    assert.ok(indexSrc.includes('href="paperbot.html"'), "index.html links the paperbot page");
    assert.ok(overviewSrc.includes('href="paperbot.html"'), "overview.html links the paperbot page");
  });
});

// ---------- routes ----------
describe("GET /paperbot route", () => {
  test("wired panel -> snapshot passed through as JSON", async () => {
    const payload = { ok: true, generatedAt: "t", market: { open: false, state: "weekend" } };
    const server = makeServer({ paperbotPanel: () => payload });
    const port = await listen(server);
    server.unref();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/paperbot`);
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
      const r = await fetch(`http://127.0.0.1:${port}/paperbot`);
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.ok, false);
      assert.match(body.note ?? "", /not wired/);
    } finally {
      server.close();
    }
  });

  test("throwing reader -> /projects catch-all pattern: 200 + ok:false note", async () => {
    const server = makeServer({ paperbotPanel: () => { throw new Error("boom"); } });
    const port = await listen(server);
    server.unref();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/paperbot`);
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.ok, false);
      assert.match(body.note ?? "", /boom/);
    } finally {
      server.close();
    }
  });

  test("/paperbot.html: wired serves the real page; absent dep -> 404; unknown siblings still 404", async () => {
    const server = makeServer({ paperbotHtml: () => pageSrc });
    const port = await listen(server);
    server.unref();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/paperbot.html`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type") ?? "", /^text\/html/);
      assert.match(r.headers.get("cache-control") ?? "", /no-store/);
      const body = await r.text();
      assert.ok(body.startsWith("<!doctype html>"));
      assert.ok(body.includes("Paperbot"));
      assert.ok(body.includes("Premium"));
      // /paperbot (bare) stays the JSON route even when html is wired
      const bare = await fetch(`http://127.0.0.1:${port}/paperbot`);
      assert.equal((await bare.json()).ok, false);
      // unknown sibling page 404s (one route, not a static file server)
      const miss = await fetch(`http://127.0.0.1:${port}/anything-else.html`);
      assert.equal(miss.status, 404);
    } finally {
      server.close();
    }
  });

  test("absent paperbotHtml dep -> 404 (route is additive and opt-in)", async () => {
    const server = makeServer();
    const port = await listen(server);
    server.unref();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/paperbot.html`);
      assert.equal(r.status, 404);
      assert.deepEqual(await r.json(), { ok: false, error: "not found" });
    } finally {
      server.close();
    }
  });
});

// ---------- end-to-end: real page + real reader over fixture workspace ----------
describe("paperbot panel end-to-end", () => {
  test("real readPaperbotPanel serves ok:true over the REAL investing workspace (read-only)", async () => {
    const overrides: PaperbotSourceOverrides = {}; // real defaults: ~/projects/investing/paperbot
    const panel = readPaperbotPanel(overrides);
    assert.equal(panel.ok, true);
    if (!panel.ok) return;
    // structural invariants only (live values drift as the bot trades):
    assert.ok(panel.daily.ok === true, "real state.json reads");
    if (panel.daily.ok === true) {
      assert.ok(panel.daily.accounts.length >= 20, "20 accounts (4 strategies + benchmark) x 4 ETFs");
      assert.ok(panel.daily.equity.points >= 1, "at least one equity mark");
      assert.ok(Array.isArray(panel.daily.trades.latest) && panel.daily.trades.latest.length <= 20, "trades window capped at 20");
    }
    assert.ok(panel.intraday.ok === false, "intraday bot honestly not wired (until the other team ships it)");
    assert.ok(panel.market.label.startsWith("CST "), "market label present");
  });
});

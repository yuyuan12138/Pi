import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  numFrom,
  parseEquitySeries,
  parseDeepSummary,
  parseFallbackReplay,
  readEquitySeries,
  readDeepSummary,
  readFallbackReplay,
  readDeepReplayPanel,
} from "../src/deepreplay-data.ts";

// ---------- fixtures ----------
const FIX = mkdtempSync(join(tmpdir(), "deepreplay-data-"));
const deepRoot = join(FIX, "deep");
mkdirSync(deepRoot, { recursive: true });
const pbRoot = join(FIX, "pb");
mkdirSync(join(pbRoot, "reports"), { recursive: true });

// rich summary mirroring the contract: window, verdict, notes, costs @0/0.1/0.3,
// yearly strategy-vs-BAH, coverage matrix — plus an unknown key (drift surface)
writeFileSync(join(deepRoot, "summary.json"), JSON.stringify({
  schema_version: 1,
  window: { start: "2023-11-14", end: "2026-11-13" },
  verdict: "Costs kill the 15-minute edge: at 0% cost two strategies beat BAH, at 0.3% none do.",
  notes: ["premium rows use a SYNTHETIC premium series (mechanics only)", "single regime caveat applies"],
  costs: [
    { strategy: "ima_ma_5_20", ticker: "513100", cost: 0, cagr: 12.4, maxdd: -7.8, trades: 402, win_rate: 51.1 },
    { strategy: "ima_ma_5_20", ticker: "513100", cost: 0.1, cagr: 2.2, maxdd: -9.1, trades: 402, win_rate: 51.1 },
    { strategy: "ima_ma_5_20", ticker: "513100", cost: 0.3, cagr: -8.1, maxdd: -11.4, trades: 402, win_rate: 51.1 },
    { strategy: "ima_boll_20_2", ticker: "510300", cost: 0, cagr: 4.1, maxdd: -9.7, trades: 220, win_rate: 56.1 },
    { strategy: "ima_boll_20_2", ticker: "510300", cost: 0.3, cagr: -12.9, maxdd: -19.4, trades: 220, win_rate: 56.1 },
  ],
  yearly: [
    { year: "2023", strategy: "ima_ma_5_20", ret: 2.1, bah: -1.4 },
    { year: "2023", strategy: "bah", ret: -1.4, bah: -1.4 },
    { year: "2024", strategy: "ima_ma_5_20", ret: 18.2, bah: 9.1 },
    { year: "2024", strategy: "bah", ret: 9.1, bah: 9.1 },
    { year: "2025", strategy: "ima_ma_5_20", ret: -6.3, bah: 4.0 },
    { year: "2025", strategy: "bah", ret: 4.0, bah: 4.0 },
  ],
  coverage: [
    { source: "sina", ticker: "510300", bars: 12180, first: "2023-11-14 11:15", last: "2026-11-13 15:00", years: ["2023", "2024", "2025", "2026"] },
    { source: "sina", ticker: "159915", bars: 9800, first: "2024-05-06 09:45", last: "2026-11-13 15:00", years: ["2024", "2025", "2026"] },
    { source: "em", ticker: "513100", bars: 6010, first: "2025-08-01 10:00", last: "2026-11-13 15:00", years: [] },
  ],
  totally_new_field: { a: 1 }, // drift: must surface in unknownKeys, never crash
}));

// equity series in the "wrapped" shape, with one misaligned benchmark + one missing benchmark
writeFileSync(join(deepRoot, "equity_series.json"), JSON.stringify({
  series: [
    {
      ticker: "513100", strategy: "ima_ma_5_20",
      dates: ["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13"],
      equity: [100000, 101000, 100500, 103000],
      benchmark_equity: [100000, 100800, 99500, 102000],
    },
    {
      ticker: "510300", strategy: "ima_boll_20_2",
      dates: ["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13"],
      equity: [100000, 99000, 101000, "bad"], // non-numeric value coerced
      benchmark_equity: [100000, 100500], // misaligned length
    },
    {
      ticker: "159915", strategy: "ima_ma_5_20",
      dates: ["2026-11-12", "2026-11-13"],
      equity: [100000, 100200],
      // no benchmark_equity at all
    },
  ],
}));

// fallback md mirroring the REAL report's structure (accounts embed a pipe)
writeFileSync(join(pbRoot, "reports", "intraday_replay_full.md"), [
  "# paperbot intraday — 15-minute replay report",
  "",
  "Window: **2026-04-14 11:15 → 2026-11-13 15:00** (per-symbol coverage below).",
  "",
  "> **WEAK EVIDENCE — read before quoting any number below.** 15-minute",
  "> intraday results over a short (~6-month) window are NOT statistically",
  "> grounded: one regime, one sample, ~120 sessions.",
  "",
  "## Accounts",
  "",
  "| account | settle | total | CAGR* | maxDD | trips | win | exposure | hold avg (wall d) | hold max (sess d) |",
  "|---|---|---|---|---|---|---|---|---|---|",
  "| bah|159915 | T+1 | -37.95% | -56.73% | -45.47% | 0 | - | 86% | - | - |",
  "| ima_boll_20_2|510300 | T+1 | -4.18% | -7.22% | -9.73% | 41 | 56.10% | 32% | 1.7 | 3 |",
  "| ima_premium_z|513100 *(demo)* | T+0 | -9.13% | -15.46% | -12.24% | 15 | 40.00% | 17% | 2.0 | 4 |",
  "",
  "## Data coverage",
  "",
  "| symbol | bars (fetched) | first | last |",
  "|---|---|---|---|",
  "| 159915 | 1970 | 2026-05-15 14:45 | 2026-11-13 15:00 |",
  "| 513100 | 1970 | 2026-04-14 11:15 | 2026-11-13 15:00 |",
].join("\n") + "\n");

// ---------- numFrom (backtest-string coercion) ----------
describe("numFrom", () => {
  test("numbers, percent strings, commas, dashes", () => {
    assert.equal(numFrom(12.4), 12.4);
    assert.equal(numFrom("-4.18%"), -4.18);
    assert.equal(numFrom("+41.45%"), 41.45);
    assert.equal(numFrom("1,234.5"), 1234.5);
    assert.equal(numFrom("—"), null);
    assert.equal(numFrom("n/a"), null);
    assert.equal(numFrom(undefined), null);
  });
});

// ---------- equity_series.json ----------
describe("readEquitySeries / parseEquitySeries", () => {
  test("happy path: wrapped shape, alignment fixes surfaced as notes", () => {
    const r = readEquitySeries(deepRoot);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.shape, "wrapped");
    assert.equal(r.series.length, 3);
    assert.equal(r.totalPoints, 4 + 4 + 2);
    const s0 = r.series[0];
    assert.equal(s0.ticker, "513100");
    assert.equal(s0.strategy, "ima_ma_5_20");
    assert.deepEqual(s0.equity, [100000, 101000, 100500, 103000]);
    assert.deepEqual(s0.benchmark, [100000, 100800, 99500, 102000]);
    assert.match(r.note ?? "", /benchmark length 2 ≠ dates 4/);
    assert.match(r.note ?? "", /no benchmark_equity/);
  });
  test("accepts a bare array at top level", () => {
    const r = parseEquitySeries(JSON.stringify([{ ticker: "x", strategy: "s", dates: ["d1"], equity: [1], benchmark_equity: [1] }]), 10, "p");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.shape, "array");
    assert.equal(r.series.length, 1);
  });
  test("accepts a single object (the documented contract shape)", () => {
    const r = parseEquitySeries(JSON.stringify({ ticker: "x", strategy: "s", dates: ["d1", "d2"], equity: [1, 2], benchmark_equity: [1, 2] }), 10, "p");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.shape, "single");
    assert.equal(r.series[0].points, 2);
  });
  test("missing file: honest note (quiet normal case while the worker runs)", () => {
    const r = readEquitySeries(join(FIX, "nope"));
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal((r as { exists?: boolean }).exists, false);
    assert.match(r.note, /not published yet/);
  });
  test("malformed JSON degrades with note", () => {
    const bad = join(FIX, "bad-eq");
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, "equity_series.json"), "{not json");
    const r = readEquitySeries(bad);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.note, /unreadable/);
  });
  test("unrecognized structure throws inside parse -> degrades with note", () => {
    const weird = join(FIX, "weird-eq");
    mkdirSync(weird, { recursive: true });
    writeFileSync(join(weird, "equity_series.json"), JSON.stringify({ foo: 1 }));
    const r = readEquitySeries(weird);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.note, /unreadable/);
    assert.match(r.note, /structure not recognized/);
  });
  test("oversized file refused (bounded read, 12MB cap)", () => {
    const huge = join(FIX, "huge-eq");
    mkdirSync(huge, { recursive: true });
    writeFileSync(join(huge, "equity_series.json"), "x".repeat(13 * 1024 * 1024));
    const r = readEquitySeries(huge);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.note, /read cap/);
  });
});

// ---------- summary.json ----------
describe("readDeepSummary / parseDeepSummary", () => {
  test("happy path: all sections parsed, unknown key surfaced, never dropped silently", () => {
    const r = readDeepSummary(deepRoot);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.window, "2023-11-14 → 2026-11-13");
    assert.match(r.verdict ?? "", /Costs kill/);
    assert.equal(r.notes.length, 2);
    assert.equal(r.costs.length, 5);
    assert.equal(r.costs[0].cagr, 12.4);
    assert.equal(r.costs[2].costPct, 0.3);
    assert.ok(r.costs[2].cagr! < 0, "0.3% cost row is negative (the lesson)");
    assert.equal(r.yearly.length, 6);
    assert.equal(r.coverage.length, 3);
    assert.deepEqual(r.coverage[0].years, ["2023", "2024", "2025", "2026"]);
    assert.deepEqual(r.unknownKeys, ["totally_new_field"]);
    assert.equal(r.parsedAny, true);
  });
  test("per-strategy object with nested per-cost maps also parses (schema-forward)", () => {
    const r = parseDeepSummary(JSON.stringify({
      costs: { ima_x: { cagr: { "0": 5, "0.1": 1, "0.3": -3 }, maxdd: { "0": -4, "0.1": -5, "0.3": -6 }, trades: 10, winrate: 50 } },
      yearly: { 2024: { ima_x: { ret: 3.1 }, bah: { ret: 1.1 } } },
      coverage: { "510300": { bars: 100, first: "a", last: "b", source: "sina" } },
    }), 10, "p");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.costs.length, 3);
    assert.deepEqual(r.costs.map((c) => c.costPct), [0, 0.1, 0.3]);
    assert.equal(r.costs[2].cagr, -3);
    assert.equal(r.yearly.length, 2);
    assert.equal(r.coverage[0].ticker, "510300");
  });
  test("empty/unrecognized structure: ok:true + parsedAny:false + honest note listing keys", () => {
    const r = parseDeepSummary(JSON.stringify({ hello: "world" }), 10, "p");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.parsedAny, false);
    assert.match(r.note ?? "", /no known section recognized/);
    assert.match(r.note ?? "", /hello/);
  });
  test("missing file + malformed file degrade honestly", () => {
    const miss = readDeepSummary(join(FIX, "nope"));
    assert.equal(miss.ok, false);
    if (!miss.ok) assert.match(miss.note, /not published yet/);
    const bad = join(FIX, "bad-sum");
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, "summary.json"), "[1,2");
    const r = readDeepSummary(bad);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.note, /unreadable/);
  });
});

// ---------- fallback md ----------
describe("readFallbackReplay / parseFallbackReplay", () => {
  test("window, WEAK EVIDENCE blockquote, pipe-embedded accounts, demo flag, coverage", () => {
    const r = readFallbackReplay(pbRoot);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.window, "2026-04-14 11:15 → 2026-11-13 15:00");
    assert.match(r.warning ?? "", /WEAK EVIDENCE/);
    assert.match(r.warning ?? "", /~120 sessions/);
    assert.equal(r.accounts.length, 3);
    const bah = r.accounts[0];
    assert.equal(bah.strategy, "bah");
    assert.equal(bah.ticker, "159915");
    assert.equal(bah.total, "-37.95%");
    assert.equal(bah.settle, "T+1");
    const demo = r.accounts[2];
    assert.equal(demo.strategy, "ima_premium_z");
    assert.equal(demo.ticker, "513100");
    assert.equal(demo.demo, true);
    assert.equal(r.coverage.length, 2);
    assert.equal(r.coverage[0].ticker, "159915");
    assert.equal(r.coverage[0].bars, "1970");
  });
  test("parses the REAL fallback report structurally (it exists today)", () => {
    const real = readFallbackReplay("/Users/yuyuan/projects/investing/paperbot");
    if (real.ok === false && real.exists === false) return; // report removed later — fixture tests above still hold
    assert.equal(real.ok, true);
    if (!real.ok) return;
    assert.match(real.window ?? "", /→/);
    assert.ok(real.accounts.length >= 15, `real accounts parsed (${real.accounts.length})`);
    assert.ok(real.coverage.length >= 5, "5 ETF coverage rows");
    assert.match(real.warning ?? "", /WEAK EVIDENCE/);
  });
  test("missing fallback: exists:false", () => {
    const r = readFallbackReplay(join(FIX, "nope"));
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal((r as { exists?: boolean }).exists, false);
  });
});

// ---------- panel composition ----------
describe("readDeepReplayPanel", () => {
  test("mode deep when the JSONs are present and parse", () => {
    const p = readDeepReplayPanel({ root: pbRoot, deepRoot });
    assert.equal(p.ok, true);
    if (!p.ok) return;
    assert.equal(p.mode, "deep");
    assert.equal(p.banner, null);
    assert.equal(p.summary.ok, true);
    assert.equal(p.equity.ok, true);
    assert.equal(p.sources.length, 3);
    assert.ok(p.sources.every((s) => s.state === "used"));
  });
  test("mode fallback when only the md exists — banner says deep data pending", () => {
    const p = readDeepReplayPanel({ root: pbRoot, deepRoot: join(FIX, "nope") });
    assert.equal(p.ok, true);
    if (!p.ok) return;
    assert.equal(p.mode, "fallback");
    assert.match(p.banner ?? "", /pending/i);
    assert.equal(p.fallback.ok, true);
    assert.equal(p.summary.ok, false);
    const eqSrc = p.sources.find((s) => s.name === "equity_series.json");
    assert.equal(eqSrc?.state, "absent");
  });
  test("mode none when nothing exists — honest banner, never a blank lie", () => {
    const p = readDeepReplayPanel({ root: join(FIX, "empty"), deepRoot: join(FIX, "empty") });
    assert.equal(p.ok, true);
    if (!p.ok) return;
    assert.equal(p.mode, "none");
    assert.match(p.banner ?? "", /No 15-minute replay data/);
  });
  test("malformed sources degrade per-layer; composition never throws", () => {
    const badRoot = join(FIX, "bad-both");
    mkdirSync(join(badRoot, "reports"), { recursive: true });
    writeFileSync(join(badRoot, "reports", "intraday_replay_full.md"), "| broken");
    const badDeep = join(FIX, "bad-deep");
    mkdirSync(badDeep, { recursive: true });
    writeFileSync(join(badDeep, "summary.json"), "{oops");
    writeFileSync(join(badDeep, "equity_series.json"), "{oops");
    const p = readDeepReplayPanel({ root: badRoot, deepRoot: badDeep });
    assert.equal(p.ok, true);
    if (!p.ok) return;
    assert.equal(p.summary.ok, false);
    assert.equal(p.equity.ok, false);
    assert.ok(["fallback", "none"].includes(p.mode));
  });
  test("real workspace (read-only, right now): deep or fallback, never none-crash", () => {
    const p = readDeepReplayPanel({});
    assert.equal(p.ok, true);
    if (!p.ok) return;
    assert.ok(["deep", "fallback"].includes(p.mode), `real mode: ${p.mode}`);
    if (p.mode === "fallback") assert.match(p.banner ?? "", /pending/i);
    if (p.mode === "fallback" && p.fallback.ok === true) {
      assert.ok(p.fallback.accounts.length >= 15, "real fallback accounts parsed");
    }
    assert.equal(p.sources.length, 3);
  });
});

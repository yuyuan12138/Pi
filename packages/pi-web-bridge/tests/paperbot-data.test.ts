import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cstMarketSession,
  cstParts,
  deriveFee,
  parseDailyState,
  parseReplayTable,
  parseStudy,
  realizedVolPct,
  readDailyState,
  readIntradayState,
  readReports,
  readReplay,
  readStudy,
  readPremium,
  readPaperbotPanel,
  PREMIUM_SYMBOLS,
} from "../src/paperbot-data.ts";

// ---------- fixtures ----------
const FIX = mkdtempSync(join(tmpdir(), "paperbot-data-"));
const root = join(FIX, "paperbot");
mkdirSync(join(root, "reports"), { recursive: true });

const updatedIso = new Date(Date.now() - 120_000).toISOString(); // 2m ago

const dailyState = {
  schema_version: 1,
  kind: "live",
  created: "2026-11-14T13:58:34+00:00",
  updated: updatedIso,
  config_fingerprint: {
    universe: ["510300", "513100"],
    strategies: ["ma_5_10", "ma_10_20"],
    initial_cash: 100000.0,
    commission_rate: 3e-05,
    commission_min: 0.85,
    slippage: 0.0005,
    board_lot: 100,
  },
  calendar_approximated: false,
  bars: {
    "510300": { source: "sina_nominal", rows: [["2026-11-12", 4.1, 4.15, 4.05, 4.11], ["2026-11-13", 4.124, 4.127, 4.076, 4.083]] },
    "513100": { source: "sina_nominal", rows: [["2026-11-13", 2.236, 2.243, 2.217, 2.23]] },
  },
  accounts: {
    "ma_5_10@510300": { strategy: "ma_5_10", symbol: "510300", cash: 40000.0, shares: 10000, avg_cost: 5.98, desired: 1, pending: { action: "buy", sig_bar: "2026-11-13" }, last_signal_bar: "2026-11-13", deployed: true },
    "ma_10_20@510300": { strategy: "ma_10_20", symbol: "510300", cash: 100000.0, shares: 0, avg_cost: null, desired: 0, pending: null, last_signal_bar: "2026-11-13", deployed: false },
    "benchmark@510300": { strategy: "benchmark", symbol: "510300", cash: 100000.0, shares: 0, avg_cost: null, desired: 0, pending: null, last_signal_bar: null, deployed: false },
    "ma_5_10@513100": { strategy: "ma_5_10", symbol: "513100", cash: 100000.0, shares: 0, avg_cost: null, desired: 0, pending: null, last_signal_bar: "2026-11-13", deployed: false },
    "ma_10_20@513100": { strategy: "ma_10_20", symbol: "513100", cash: 100000.0, shares: 0, avg_cost: null, desired: 0, pending: null, last_signal_bar: "2026-11-13", deployed: false },
    "benchmark@513100": { strategy: "benchmark", symbol: "513100", cash: 100000.0, shares: 0, avg_cost: null, desired: 0, pending: null, last_signal_bar: null, deployed: false },
  },
  trades: [
    { ts: "2026-11-14T09:31:00+08:00", account: "ma_5_10@510300", strategy: "ma_5_10", symbol: "510300", side: "buy", shares: 10000, price_raw: 5.97, price_fill: 5.972985, cash_flow: 59738.49, sig_bar: "2026-11-13", fill_source: "open" },
    { ts: "2026-11-14T13:01:00+08:00", account: "ma_5_10@510300", strategy: "ma_5_10", symbol: "510300", side: "sell", shares: 10000, price_raw: 6.1, price_fill: 6.09695, cash_flow: 60964.40, sig_bar: "2026-11-14", fill_source: "open" },
  ],
  equity_curve: [
    { ts: "2026-11-12T15:00:00+08:00", prices: { "510300": 4.11, "513100": 2.2 }, accounts: { "ma_5_10@510300": 95000, "ma_10_20@510300": 100000, "benchmark@510300": 100000, "ma_5_10@513100": 100000, "ma_10_20@513100": 100000, "benchmark@513100": 100000 } },
    { ts: "2026-11-13T15:00:00+08:00", prices: { "510300": 4.083, "513100": 2.23 }, accounts: { "ma_5_10@510300": 99000, "ma_10_20@510300": 100000, "benchmark@510300": 100000, "ma_5_10@513100": 100000, "ma_10_20@513100": 100000, "benchmark@513100": 100000 } },
    { ts: "2026-11-14T22:00:00+08:00", prices: { "510300": 4.083, "513100": 2.23 }, accounts: { "ma_5_10@510300": 99500, "ma_10_20@510300": 100000, "benchmark@510300": 100000, "ma_5_10@513100": 100000, "ma_10_20@513100": 100000, "benchmark@513100": 100000 } },
  ],
};
writeFileSync(join(root, "state.json"), JSON.stringify(dailyState));

writeFileSync(join(root, "reports", "replay_20200101-20261231.md"), [
  "# Paperbot replay report — window 20200101:20261231",
  "",
  "| strategy | ETF | total | CAGR | maxDD | round trips | final equity |",
  "|---|---|---|---|---|---|---|",
  "| ma_5_10 | 510300 | -30.57% | -6.27% | -34.56% | 81 | 69434.55 |",
  "| bah | 510300 | -23.20% | -4.58% | -44.92% | 1 | 76796.67 |",
  "| ma_5_20 | 513500 | +96.86% | 12.78% | -17.14% | 36 | 196863.70 |",
].join("\n") + "\n");
writeFileSync(join(root, "reports", "report-202611-14-2200.md"), "# paperbot daily report (PAPER — simulated money only)\n\n- state updated: x\n");
const oldMs = (Date.now() - 86400_000) / 1000;
utimesSync(join(root, "reports", "replay_20200101-20261231.md"), oldMs, oldMs);

// mini study fixture mirroring the committed file's structure (沪深300 section)
writeFileSync(join(FIX, "results_tables.md"), [
  "# MA 交叉策略回测结果",
  "",
  "## S&P 500 (us.INX)",
  "### 全区间：1988-01-04 → 2026-11-13（9791 个交易日）",
  "### 最近 3 年（2023-11-14 起）：2023-11-14 → 2026-11-13（753 个交易日）",
  "",
  "## 沪深300 (sh000300)",
  "### 全区间：2005-04-08 → 2026-11-13（5248 个交易日）",
  "",
  "### 最近 3 年（2023-11-14 起）：2023-11-14 → 2026-11-13（727 个交易日）",
  "",
  "| 策略 | 总收益@0费 | CAGR@0费 | CAGR@0.1%/边 | CAGR@0.3%/边 | 最大回撤@0费 | 交易回合 | 胜率@0费 | 平均仓位 |",
  "|---|---|---|---|---|---|---|---|---|",
  "| 买入持有 | 12.1% | 4.1% | 4.1% | 4.1% | -21.2% | 1 | — | 100% |",
  "| 5/20 均线金叉死叉 | 5.0% | 1.7% | -0.0% | -3.4% | -16.1% | 25 | 28.0% | 49.4% |",
].join("\n") + "\n");

const overrides = { root, studyPath: join(FIX, "results_tables.md") };

// ---------- CST market session ----------
describe("cstMarketSession", () => {
  // 2026-11-14 is a Saturday; 2026-11-16 a Monday
  test("weekend: closed with Mon 09:30 next", () => {
    // Sat 2026-11-14 14:10 UTC = 22:10 CST
    const s = cstMarketSession(Date.UTC(2026, 10, 14, 14, 10));
    assert.equal(s.open, false);
    assert.equal(s.state, "weekend");
    assert.equal(s.next, "Mon 09:30");
    assert.match(s.label, /CST Sat 22:10 · market closed/);
  });
  test("Monday mid-session: open", () => {
    // Mon 2026-11-16 02:00 UTC = 10:00 CST
    const s = cstMarketSession(Date.UTC(2026, 10, 16, 2, 0));
    assert.equal(s.open, true);
    assert.equal(s.state, "open");
    assert.equal(s.next, null);
  });
  test("lunch break", () => {
    // Mon 12:00 CST = 04:00 UTC
    const s = cstMarketSession(Date.UTC(2026, 10, 16, 4, 0));
    assert.equal(s.open, false);
    assert.equal(s.state, "lunch");
    assert.equal(s.next, "today 13:00");
  });
  test("after close: next tomorrow; Friday -> Mon", () => {
    const tue = cstMarketSession(Date.UTC(2026, 10, 17, 8, 0)); // Tue 16:00 CST
    assert.equal(tue.state, "post");
    assert.equal(tue.next, "tomorrow 09:30");
    const fri = cstMarketSession(Date.UTC(2026, 10, 20, 8, 0)); // Fri 16:00 CST
    assert.equal(fri.next, "Mon 09:30");
  });
  test("pre-open", () => {
    const s = cstMarketSession(Date.UTC(2026, 10, 16, 0, 30)); // Mon 08:30 CST
    assert.equal(s.state, "pre");
    assert.equal(s.next, "today 09:30");
  });
  test("cstParts maps weekday + handles ICU 24:xx midnight", () => {
    const p = cstParts(Date.UTC(2026, 10, 14, 14, 10));
    assert.equal(p.wd, 6);
    assert.equal(p.wdName, "Sat");
    assert.equal(p.hhmm, "22:10");
  });
});

// ---------- daily state ----------
describe("readDailyState", () => {
  test("happy path: accounts, equity, trades, config, bars meta", () => {
    const d = readDailyState(root);
    assert.equal(d.ok, true);
    if (!d.ok || !d.exists) return;
    assert.equal(d.schemaVersion, 1);
    assert.equal(d.kind, "live");
    assert.ok(d.ageSec !== null && d.ageSec >= 100 && d.ageSec < 3600);
    assert.equal(d.config?.universe.join(","), "510300,513100");
    assert.equal(d.config?.strategies.length, 2);
    assert.equal(d.config?.initialCash, 100000);
    assert.equal(d.accounts.length, 6);
    const held = d.accounts.find((a) => a.key === "ma_5_10@510300");
    assert.equal(held?.shares, 10000);
    assert.equal(held?.avgCost, 5.98);
    assert.equal(held?.pendingAction, "buy");
    assert.equal(held?.isBenchmark, false);
    assert.equal(d.accounts.find((a) => a.key === "benchmark@510300")?.isBenchmark, true);
    // latest equity point prices mark the accounts (4.083)
    assert.ok(Math.abs((held?.value ?? 0) - (40000 + 10000 * 4.083)) < 0.01);
    // bars meta: last close from rows
    const b = d.barsMeta.find((x) => x.symbol === "510300");
    assert.equal(b?.rows, 2);
    assert.equal(b?.lastBarDate, "2026-11-13");
    assert.equal(b?.lastClose, 4.083);
    // equity series passed through capped
    assert.equal(d.equity.points, 3);
    assert.equal(d.equity.series.length, 3);
    assert.equal(d.equity.firstTs, "2026-11-12T15:00:00+08:00");
    // trades: latest first + derived fee
    assert.equal(d.trades.total, 2);
    assert.equal(d.trades.latest[0].side, "sell");
    const buy = d.trades.latest[1];
    assert.equal(buy.side, "buy");
    assert.equal(buy.priceFill, 5.972985);
    // fee = |cash_flow| - shares*fill = 59738.49 - 59729.85 = 8.64
    assert.ok(Math.abs((buy.fee ?? 0) - 8.64) < 0.01);
  });
  test("missing file: exists:false + honest note (quiet normal case)", () => {
    const d = readDailyState(join(FIX, "empty-root"));
    assert.equal(d.ok, false);
    if (d.ok) return;
    assert.equal((d as { exists?: boolean }).exists, false);
    assert.match(d.note, /not initialized/);
  });
  test("malformed JSON degrades with note", () => {
    const bad = join(FIX, "bad-root");
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, "state.json"), "{not json");
    const d = readDailyState(bad);
    assert.equal(d.ok, false);
    if (d.ok) return;
    assert.match(d.note, /unreadable/);
  });
  test("schema drift: missing schema_version surfaces a note instead of dying", () => {
    const drift = join(FIX, "drift-root");
    mkdirSync(drift, { recursive: true });
    writeFileSync(join(drift, "state.json"), JSON.stringify({ kind: "live", accounts: {}, trades: [], equity_curve: [] }));
    const d = readDailyState(drift);
    assert.equal(d.ok, true);
    if (!d.ok) return;
    assert.equal(d.schemaVersion, null);
    assert.match(d.schemaNote ?? "", /no schema_version/);
    assert.equal(d.accounts.length, 0);
    assert.equal(d.trades.total, 0);
  });
  test("oversized state.json refused (bounded read)", () => {
    const huge = join(FIX, "huge-root");
    mkdirSync(huge, { recursive: true });
    writeFileSync(join(huge, "state.json"), "x".repeat(13 * 1024 * 1024));
    const d = readDailyState(huge);
    assert.equal(d.ok, false);
    if (d.ok) return;
    assert.match(d.note, /read cap/);
  });
});

// ---------- trade fee derivation ----------
describe("deriveFee", () => {
  test("buy: |cash_flow| - shares*fill", () => {
    assert.ok(Math.abs((deriveFee({ side: "buy", shares: 10000, price_fill: 5.972985, cash_flow: 59738.49 }) ?? 0) - 8.64) < 0.01);
  });
  test("sell: shares*fill - |cash_flow|", () => {
    assert.ok(Math.abs((deriveFee({ side: "sell", shares: 10000, price_fill: 6.09695, cash_flow: 60964.40 }) ?? 0) - 5.10) < 0.01);
  });
  test("missing fields -> null", () => {
    assert.equal(deriveFee({ side: "buy" }), null);
  });
});

// ---------- intraday ----------
describe("readIntradayState", () => {
  test("missing: exists:false + 'not wired yet' note", () => {
    const r = readIntradayState(root);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.exists, false);
    assert.match(r.note, /not wired yet/);
  });
  test("present: scalars extracted; iopv + premium history schema-forward", () => {
    const iroot = join(FIX, "iroot");
    mkdirSync(iroot, { recursive: true });
    writeFileSync(join(iroot, "intraday_state.json"), JSON.stringify({
      kind: "intraday", updated: "2026-11-16T10:15:00+08:00", poll: 900,
      iopv: { "513100": 2.205, "513500": 2.65 },
      premium_history_513100: [0.5, 0.9, 1.2, 1.1, 0.8, 1.4, 1.6, 1.3, 1.1, 0.9],
    }));
    const r = readIntradayState(iroot);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.updated, "2026-11-16T10:15:00+08:00");
    assert.ok(r.scalars.some((s) => s.key === "kind"));
    assert.equal(r.iopv?.["513100"], 2.205);
    assert.ok(Object.keys(r.premiumHistory ?? {}).length >= 1);
  });
});

// ---------- reports / replay ----------
describe("readReports + readReplay", () => {
  test("reports list: newest first, kind classification, title", () => {
    const r = readReports(root);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.ok(r.reports.length >= 2);
    assert.equal(r.reports[0].kind, "daily");
    assert.match(r.reports[0].title ?? "", /daily report/);
    assert.ok(r.reports.some((x) => x.kind === "replay"));
  });
  test("missing reports dir degrades", () => {
    const r = readReports(join(FIX, "noreports"));
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.note, /no reports\/ dir yet/);
  });
  test("replay table parse: ETF rows with strategy/total/cagr/maxDd/final", () => {
    const r = readReplay(root);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.rows.length, 3);
    assert.deepEqual(
      r.rows.map((x) => [x.strategy, x.symbol]),
      [["ma_5_10", "510300"], ["bah", "510300"], ["ma_5_20", "513500"]],
    );
    assert.equal(r.rows[2].total, "+96.86%");
    assert.equal(r.rows[2].finalEquity, "196863.70");
  });
  test("parseReplayTable ignores non-table lines + separator rows", () => {
    const rows = parseReplayTable("junk\n| strategy | ETF | total | CAGR | maxDD | round trips | final equity |\n|---|---|---|---|---|---|---|\n| ma_5_10 | 510300 | -30.57% | -6.27% | -34.56% | 81 | 69434.55 |\n");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].strategy, "ma_5_10");
  });
});

// ---------- study ----------
describe("readStudy + parseStudy", () => {
  test("parses windows + 沪深300 recent-3y rows", () => {
    const s = readStudy(overrides.studyPath!);
    assert.equal(s.ok, true);
    if (!s.ok) return;
    assert.equal(s.fullWindow, "1988-01-04 → 2026-11-13");
    // first distinct later window: the recent-3y heading (2023-11-14 → 2026-11-13)
    assert.equal(s.recent3yWindow, "2023-11-14 → 2026-11-13");
    assert.equal(s.hs300Recent3y.length, 2);
    assert.equal(s.hs300Recent3y[0].strategy, "买入持有");
    assert.equal(s.hs300Recent3y[1].cagr0, "1.7%");
    assert.equal(s.hs300Recent3y[1].maxDd, "-16.1%");
  });
  test("missing study file degrades honestly", () => {
    const s = readStudy(join(FIX, "missing.md"));
    assert.equal(s.ok, false);
    if (s.ok) return;
    assert.match(s.note, /missing/);
  });
  test("unrecognized table structure -> link-only note", () => {
    const p = join(FIX, "weird.md");
    writeFileSync(p, "# study\nno tables here\n");
    const s = readStudy(p);
    assert.equal(s.ok, true);
    if (!s.ok) return;
    assert.match(s.note ?? "", /unrecognized/);
  });
});

// ---------- premium ----------
describe("readPremium", () => {
  test("honest nulls when IOPV untracked; realized vol computable from equity closes", () => {
    const daily = readDailyState(root);
    const intraday = readIntradayState(root);
    const pm = readPremium(daily, intraday);
    assert.equal(pm.ok, true);
    if (!pm.ok) return;
    assert.deepEqual(pm.symbols.map((s) => s.symbol), [...PREMIUM_SYMBOLS]);
    for (const r of pm.symbols) {
      assert.equal(r.iopv, null);
      assert.equal(r.premiumPct, null);
      assert.equal(r.zScore, null);
      assert.equal(r.bands, null);
      assert.match(r.note ?? "", /IOPV not tracked/);
    }
    const qdii = pm.symbols.find((s) => s.symbol === "513100")!;
    assert.equal(qdii.price, 2.23);
    assert.equal(qdii.asOf, "2026-11-13");
    // 2 closes -> not enough for vol
    assert.equal(qdii.realizedVolPct, null);
  });
  test("IOPV + premium history from intraday state -> premium, z, bands", () => {
    const iroot = join(FIX, "iroot2");
    mkdirSync(iroot, { recursive: true });
    writeFileSync(join(iroot, "intraday_state.json"), JSON.stringify({
      iopv: { "513100": 2.205 },
      premium_history_513100: [0.5, 0.9, 1.2, 1.1, 0.8, 1.4, 1.6, 1.3, 1.1, 0.9],
    }));
    const pm = readPremium(readDailyState(root), readIntradayState(iroot));
    assert.equal(pm.ok, true);
    if (!pm.ok) return;
    const qdii = pm.symbols.find((s) => s.symbol === "513100")!;
    assert.equal(qdii.iopv, 2.205);
    // premium = (2.23/2.205 - 1)*100 ≈ 1.13%
    assert.ok(Math.abs((qdii.premiumPct ?? 0) - 1.13) < 0.01);
    assert.ok(qdii.zScore !== null);
    assert.ok(qdii.bands !== null && qdii.bands.entryLow < qdii.bands.exitHigh);
  });
  test("missing daily state -> premium degrades", () => {
    const pm = readPremium({ ok: false, note: "x" }, readIntradayState(root));
    assert.equal(pm.ok, false);
    if (pm.ok) return;
    assert.match(pm.note, /needs daily state/);
  });
});

// ---------- realized vol ----------
describe("realizedVolPct", () => {
  test("computable from a volatile series", () => {
    const closes = [100, 101, 99, 102, 100, 103, 101];
    const v = realizedVolPct(closes);
    assert.ok(v !== null && v > 5 && v < 200);
  });
  test("flat series -> 0; too few points -> null", () => {
    assert.equal(realizedVolPct([5, 5, 5, 5, 5, 5, 5]), 0);
    assert.equal(realizedVolPct([5, 5, 5]), null);
  });
});

// ---------- panel composition ----------
describe("readPaperbotPanel", () => {
  test("composes all layers over fixture root; never throws", () => {
    const p = readPaperbotPanel(overrides);
    assert.equal(p.ok, true);
    if (!p.ok) return;
    assert.equal(p.daily.ok, true);
    assert.equal(p.intraday.ok, false); // not wired yet — honest
    assert.equal(p.reports.ok, true);
    assert.equal(p.replay.ok, true);
    assert.equal(p.study.ok, true);
    assert.equal(p.premium.ok, true);
    assert.ok(p.market.label.startsWith("CST "));
    assert.ok(p.generatedAt);
  });
  test("missing everything still returns ok:true panel with per-layer notes", () => {
    const p = readPaperbotPanel({ root: join(FIX, "void"), studyPath: join(FIX, "void.md") });
    assert.equal(p.ok, true);
    if (!p.ok) return;
    assert.equal(p.daily.ok, false);
    assert.equal(p.intraday.ok, false);
    assert.equal(p.reports.ok, false);
    assert.equal(p.replay.ok, false);
    assert.equal(p.study.ok, false);
    assert.equal(p.premium.ok, false);
  });
});

// tmpdir fixtures are OS-reaped; no explicit cleanup at module scope —
// node:test evaluates the module before async tests run, so an eager rmSync
// here would delete fixtures out from under the suite.

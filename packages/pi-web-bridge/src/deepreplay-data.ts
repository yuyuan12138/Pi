import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultPaperbotOverrides } from "./paperbot-data.ts";

/**
 * Server-side reader behind the deep 15-minute replay page (GET /deepreplay +
 * /deepreplay.html, user directive 2026-11-14 22:45: 做一个页面专门展示这三年的).
 *
 * READ-ONLY over the investing team's paperbot workspace; the deep-replay
 * worker (another agent) publishes the two JSONs under
 * <paperbot>/data/intraday_deep/ and may do so WHILE this page is live — so
 * every layer here is optional and fail-open in the paperbot-data.ts
 * tradition: a missing file is the quiet normal case, a partial file renders
 * what it honestly contains, and the HTTP route wraps everything in a
 * catch-all so the endpoint can never 500.
 *
 * Sources (all optional):
 *   <paperbot>/data/intraday_deep/equity_series.json
 *       {ticker, strategy, dates[], equity[], benchmark_equity[]} — one
 *       object, a {series:[...]} wrapper, or a top-level array of these.
 *   <paperbot>/data/intraday_deep/summary.json
 *       schema-forward: window, per-strategy metrics @0/0.1/0.3% costs,
 *       yearly strategy-vs-BAH table, coverage matrix, verdict, fidelity
 *       notes. Unknown top-level keys are surfaced, never silently dropped.
 *   <paperbot>/reports/intraday_replay_full.md
 *       fallback: the existing ~6-month 15-min replay (weak evidence).
 *
 * Honesty rules: when the deep JSONs are absent the panel switches to
 * mode:"fallback" with a "deep 3y data pending" banner; when nothing exists
 * it is mode:"none" and says so. Schema drift surfaces as unknownKeys /
 * notes instead of dying. Nothing here ever writes.
 */

/** Hard cap on equity_series.json reads (3y of 15-min bars ≈ several MB). */
export const DEEP_EQUITY_MAX_BYTES = 12 << 20;
/** Hard cap on summary.json reads. */
export const DEEP_SUMMARY_MAX_BYTES = 12 << 20;
/** Hard cap on the fallback markdown read. */
const FALLBACK_MD_MAX_BYTES = 512 << 10;
/** Max equity series kept (strategy×ticker pairs). */
const SERIES_MAX = 40;
/** Max points kept per series (downstream page downsamples further). */
const POINTS_MAX = 20_000;

export interface Degraded {
  ok: false;
  note: string;
}

export interface DeepSourceOverrides {
  /** paperbot workspace root (deep data lives under <root>/data/intraday_deep). */
  root?: string;
  /** Direct override of the deep data dir (tests; normally derived from root). */
  deepRoot?: string;
}

export function defaultDeepOverrides(): Required<DeepSourceOverrides> {
  const paperbotRoot = process.env.PI_WEB_BRIDGE_PAPERBOT_ROOT
    ?? defaultPaperbotOverrides().root
    ?? join(homedir(), "projects", "investing", "paperbot");
  return {
    root: paperbotRoot,
    deepRoot: process.env.PI_WEB_BRIDGE_DEEP_ROOT
      ?? join(paperbotRoot, "data", "intraday_deep"),
  };
}

// ---------- shared helpers (same spirit as paperbot-data.ts) ----------

function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function asString(v: unknown, max = 200): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}
/**
 * Numeric coercion that also accepts backtest-style strings: "12.3%",
 * "-4.18", "1,234.5", "—". Returns null when nothing numeric survives.
 */
export function numFrom(v: unknown): number | null {
  const n = asNumber(v);
  if (n !== null) return n;
  const s = asString(v, 64);
  if (!s) return null;
  const cleaned = s.replace(/[,%\s¥]/g, "").replace(/—|–|-{2,}/g, "");
  if (!cleaned || cleaned === "-") return null;
  const m = /^([-+]?[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)/.exec(cleaned);
  return m ? Number(m[1]) : null;
}
/** First matching key's value from an object (tolerant alias lookup). */
function pick(obj: Record<string, unknown> | null, keys: string[]): unknown {
  if (!obj) return undefined;
  for (const k of keys) if (k in obj) return obj[k];
  return undefined;
}
function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function readBounded(path: string, cap: number): { bytes: number; text: string } | { bytes: number; text: null } {
  const st = statSync(path);
  if (!st.isFile() || st.size > cap) return { bytes: st.size, text: null };
  return { bytes: st.size, text: readFileSync(path, "utf8") };
}


// ---------- 1. equity_series.json ----------

export interface DeepEquitySeries {
  ticker: string;
  strategy: string;
  dates: string[];
  /** Strategy equity, aligned 1:1 with dates (truncated to the shortest input). */
  equity: number[];
  /** Benchmark (buy-and-hold) equity, aligned 1:1 with dates. */
  benchmark: number[];
  points: number;
  /** true when the source had more points than POINTS_MAX (window kept = oldest…no, NEWEST window like the other readers). */
  truncated: boolean;
  /** non-fatal alignment/typing problems found in this series. */
  notes: string[];
}

export interface EquityFile {
  ok: true;
  path: string;
  exists: true;
  bytes: number;
  series: DeepEquitySeries[];
  totalPoints: number;
  /** top-level shape recognized: "array" | "wrapped" | "single" */
  shape: string;
  note?: string;
}

export type EquityResult = EquityFile | ({ ok: false; exists?: false } & Degraded);

function coerceSeries(raw: unknown, notes: string[]): DeepEquitySeries | null {
  if (!isObj(raw)) return null;
  const ticker = asString(pick(raw, ["ticker", "symbol", "etf"]), 16) ?? "?";
  const strategy = asString(pick(raw, ["strategy", "name", "strategy_name"]), 48) ?? "?";
  const datesRaw = pick(raw, ["dates", "date", "timestamps", "ts"]);
  const eqRaw = pick(raw, ["equity", "equity_curve", "strategy_equity", "values"]);
  const bhRaw = pick(raw, ["benchmark_equity", "benchmark", "bah", "buy_hold_equity"]);
  const dates = Array.isArray(datesRaw) ? datesRaw.map((d) => asString(d, 32) ?? "").filter(Boolean) : [];
  const equity = Array.isArray(eqRaw) ? eqRaw.map((x) => asNumber(x)) : [];
  const benchmark = Array.isArray(bhRaw) ? bhRaw.map((x) => asNumber(x)) : [];
  if (!dates.length || !equity.length) {
    notes.push(`${strategy}@${ticker}: dates/equity missing or empty — series skipped`);
    return null;
  }
  if (equity.some((x) => x === null)) notes.push(`${strategy}@${ticker}: non-numeric equity values coerced/skipped`);
  let benchmarkAligned = benchmark.map((x) => x ?? 0);
  if (benchmark.length && benchmark.length !== dates.length) {
    notes.push(`${strategy}@${ticker}: benchmark length ${benchmark.length} ≠ dates ${dates.length} — aligned by index, gaps zero-filled`);
    const fixed: number[] = [];
    for (let i = 0; i < dates.length; i++) fixed.push(benchmark[i] ?? 0);
    benchmarkAligned = fixed;
  }
  if (!benchmark.length) {
    notes.push(`${strategy}@${ticker}: no benchmark_equity — BAH overlay unavailable`);
    benchmarkAligned = [];
  }
  // align to the shortest of (dates, equity[, benchmark]), keep the NEWEST window under POINTS_MAX
  let n = Math.min(dates.length, equity.length, benchmarkAligned.length || dates.length);
  let trunc = false;
  if (n > POINTS_MAX) { trunc = true; n = POINTS_MAX; }
  const off = trunc ? dates.length - n : 0;
  const out: DeepEquitySeries = {
    ticker,
    strategy,
    dates: dates.slice(off, off + n),
    equity: equity.slice(off, off + n).map((x) => x ?? 0),
    benchmark: benchmarkAligned.slice(off, off + n).filter((_, i) => i < n),
    points: n,
    truncated: trunc,
    notes,
  };
  return out;
}

export function parseEquitySeries(text: string, bytes: number, path: string): EquityFile {
  const raw = JSON.parse(text) as unknown;
  const list: unknown[] = [];
  let shape: string;
  if (Array.isArray(raw)) { shape = "array"; list.push(...raw); }
  else if (isObj(raw) && Array.isArray(raw.series)) { shape = "wrapped"; list.push(...raw.series); }
  else if (isObj(raw) && (pick(raw, ["dates", "equity"]) !== undefined)) { shape = "single"; list.push(raw); }
  else { shape = "unrecognized"; }
  const notes: string[] = [];
  const series: DeepEquitySeries[] = [];
  for (const item of list.slice(0, SERIES_MAX)) {
    const s = coerceSeries(item, notes);
    if (s) series.push(s);
  }
  if (shape === "unrecognized" && !series.length) {
    throw new Error("equity_series.json structure not recognized (expected series objects with dates+equity)");
  }
  const totalPoints = series.reduce((a, s) => a + s.points, 0);
  const out: EquityFile = { ok: true, path, exists: true, bytes, series, totalPoints, shape };
  if (list.length > SERIES_MAX) out.note = `${list.length} series present, kept first ${SERIES_MAX}`;
  if (notes.length) out.note = [out.note, ...notes].filter(Boolean).join("; ").slice(0, 500);
  return out;
}

export function readEquitySeries(deepRoot: string): EquityResult {
  const path = join(deepRoot, "equity_series.json");
  try {
    if (!existsSync(path)) return { ok: false, exists: false, note: "no equity_series.json — deep series not published yet" };
    const r = readBounded(path, DEEP_EQUITY_MAX_BYTES);
    if (r.text === null) return { ok: false, note: `equity_series.json exceeds the ${Math.round(DEEP_EQUITY_MAX_BYTES / 1048576)}MB read cap (${r.bytes}B) — refusing unbounded parse` };
    return parseEquitySeries(r.text, r.bytes, path);
  } catch (e) {
    return { ok: false, note: `equity_series.json unreadable (${(e as Error)?.message ?? "read failed"})` };
  }
}

// ---------- 2. summary.json (schema-forward) ----------

export interface DeepCostRow {
  strategy: string;
  ticker: string | null;
  /** per-side cost in percent (0 / 0.1 / 0.3 expected). */
  costPct: number | null;
  cagr: number | null;
  total: number | null;
  maxdd: number | null;
  trades: number | null;
  winRate: number | null;
}

export interface DeepYearRow {
  year: string;
  strategy: string;
  ret: number | null;
  bah: number | null;
}

export interface DeepCoverageRow {
  source: string | null;
  ticker: string;
  bars: number | null;
  first: string | null;
  last: string | null;
  years: string[];
}

export interface DeepSummary {
  ok: true;
  path: string;
  exists: true;
  bytes: number;
  /** replay window as a display string, e.g. "2023-11-14 → 2026-11-13". */
  window: string | null;
  /** the worker's one-paragraph honest verdict (rendered verbatim). */
  verdict: string | null;
  /** fidelity notes (synthetic-vs-real, regime weakness, …). */
  notes: string[];
  costs: DeepCostRow[];
  yearly: DeepYearRow[];
  coverage: DeepCoverageRow[];
  /** top-level keys we mapped (schema drift transparency). */
  knownKeys: string[];
  /** top-level keys present but not mapped — surfaced, never dropped silently. */
  unknownKeys: string[];
  /** at least one known section parsed. */
  parsedAny: boolean;
  note?: string;
}

export type SummaryResult = DeepSummary | ({ ok: false; exists?: false } & Degraded);

function windowToString(v: unknown): string | null {
  if (typeof v === "string") return v.trim().slice(0, 80) || null;
  if (Array.isArray(v) && v.length >= 2) {
    const a = asString(v[0], 32), b = asString(v[1], 32);
    if (a && b) return `${a} → ${b}`;
  }
  if (isObj(v)) {
    const a = asString(pick(v, ["start", "from", "begin"]), 32);
    const b = asString(pick(v, ["end", "to", "finish"]), 32);
    if (a && b) return `${a} → ${b}`;
  }
  return null;
}

function normalizeCostRows(v: unknown): DeepCostRow[] {
  const rows: DeepCostRow[] = [];
  const fromObj = (o: Record<string, unknown>, strategy: string, ticker: string | null) => {
    // shape A: {cagr:{...per-cost}, maxdd:{...}, trades:{...}, winrate:{...}}
    const cagrM = pick(o, ["cagr", "cagr_pct"]);
    const maxddM = pick(o, ["maxdd", "max_dd", "max_drawdown"]);
    const tradesM = pick(o, ["trades", "round_trips"]);
    const winM = pick(o, ["winrate", "win_rate", "win"]);
    const totalM = pick(o, ["total", "total_return"]);
    const costOf = (m: unknown, cost: number): number | null =>
      isObj(m) ? numFrom(pick(m, [String(cost), String(cost.toFixed(1)), `c${cost}`, `cost${cost}`, `${cost}%`])) : numFrom(m);
    if (isObj(cagrM) || isObj(maxddM)) {
      for (const cost of [0, 0.1, 0.3]) {
        rows.push({
          strategy: strategy.slice(0, 48), ticker,
          costPct: cost,
          cagr: costOf(cagrM, cost),
          total: costOf(totalM, cost),
          maxdd: costOf(maxddM, cost),
          trades: costOf(tradesM, cost),
          winRate: costOf(winM, cost),
        });
      }
      return;
    }
    // shape B: flat row with an explicit cost field
    const costPct = numFrom(pick(o, ["cost", "cost_pct", "fee", "fee_pct", "cost_side_pct"]));
    rows.push({
      strategy: strategy.slice(0, 48), ticker,
      costPct,
      cagr: numFrom(cagrM),
      total: numFrom(totalM),
      maxdd: numFrom(maxddM),
      trades: numFrom(tradesM),
      winRate: numFrom(winM),
    });
  };
  if (Array.isArray(v)) {
    for (const item of v) {
      if (!isObj(item)) continue;
      const strategy = asString(pick(item, ["strategy", "name", "strategy_name"]), 48) ?? "?";
      const ticker = asString(pick(item, ["ticker", "symbol", "etf"]), 16);
      const nested = pick(item, ["costs", "by_cost", "per_cost"]);
      if (isObj(nested)) {
        for (const [costKey, vals] of Object.entries(nested)) {
          if (!isObj(vals)) continue;
          rows.push({
            strategy, ticker,
            costPct: numFrom(costKey),
            cagr: numFrom(pick(vals, ["cagr", "cagr_pct"])),
            total: numFrom(pick(vals, ["total", "total_return"])),
            maxdd: numFrom(pick(vals, ["maxdd", "max_dd", "max_drawdown"])),
            trades: numFrom(pick(vals, ["trades", "round_trips"])),
            winRate: numFrom(pick(vals, ["winrate", "win_rate", "win"])),
          });
        }
      } else {
        fromObj(item, strategy, ticker);
      }
      if (rows.length > 600) break;
    }
  } else if (isObj(v)) {
    for (const [strategy, vals] of Object.entries(v)) {
      if (!isObj(vals)) continue;
      const ticker = asString(pick(vals, ["ticker", "symbol"]), 16);
      fromObj(vals, strategy, ticker);
      if (rows.length > 600) break;
    }
  }
  return rows;
}

function normalizeYearRows(v: unknown): DeepYearRow[] {
  const rows: DeepYearRow[] = [];
  const push = (year: string, strategy: string, ret: unknown, bah: unknown): void => {
    rows.push({
      year: year.slice(0, 12), strategy: strategy.slice(0, 48),
      ret: numFrom(ret), bah: numFrom(bah),
    });
  };
  if (Array.isArray(v)) {
    for (const item of v) {
      if (!isObj(item)) continue;
      const year = asString(pick(item, ["year", "calendar_year", "yyyy"]), 12) ?? "?";
      const nested = pick(item, ["strategies", "rows", "by_strategy"]);
      if (Array.isArray(nested)) {
        for (const r of nested) {
          if (!isObj(r)) continue;
          push(year, asString(pick(r, ["strategy", "name"]), 48) ?? "?", pick(r, ["ret", "return", "total", "strategy_return"]), pick(r, ["bah", "benchmark", "buy_hold", "benchmark_return"]));
        }
      } else if (pick(item, ["strategy", "name"]) !== undefined) {
        push(year, asString(pick(item, ["strategy", "name"]), 48) ?? "?", pick(item, ["ret", "return", "total", "strategy_return"]), pick(item, ["bah", "benchmark", "buy_hold", "benchmark_return"]));
      } else if (isObj(nested)) {
        for (const [strategy, vals] of Object.entries(nested)) {
          if (isObj(vals)) push(year, strategy.slice(0, 48), pick(vals, ["ret", "return", "total"]), pick(vals, ["bah", "benchmark", "buy_hold"]));
          else push(year, strategy.slice(0, 48), vals, undefined);
        }
      }
      if (rows.length > 600) break;
    }
  } else if (isObj(v)) {
    for (const [year, vals] of Object.entries(v)) {
      if (!isObj(vals)) continue;
      for (const [strategy, r] of Object.entries(vals)) {
        if (isObj(r)) push(year, strategy.slice(0, 48), pick(r, ["ret", "return", "total"]), pick(r, ["bah", "benchmark", "buy_hold"]));
        else push(year, strategy.slice(0, 48), r, undefined);
      }
      if (rows.length > 600) break;
    }
  }
  return rows;
}

function normalizeCoverage(v: unknown): DeepCoverageRow[] {
  const rows: DeepCoverageRow[] = [];
  const fromObj = (o: Record<string, unknown>, ticker: string, source: string | null): void => {
    const yearsRaw = pick(o, ["years", "year_coverage", "covered_years"]);
    const years = Array.isArray(yearsRaw)
      ? yearsRaw.map((y) => asString(y, 12) ?? "").filter(Boolean)
      : isObj(yearsRaw) ? Object.keys(yearsRaw).slice(0, 20) : [];
    rows.push({
      source: source ? source.slice(0, 32) : asString(pick(o, ["source", "bar_source"]), 32),
      ticker: ticker.slice(0, 16),
      bars: numFrom(pick(o, ["bars", "rows", "bars_fetched", "count"])),
      first: asString(pick(o, ["first", "first_bar", "start"]), 32),
      last: asString(pick(o, ["last", "last_bar", "end"]), 32),
      years: years.slice(0, 20),
    });
  };
  if (Array.isArray(v)) {
    for (const item of v) {
      if (!isObj(item)) continue;
      fromObj(item, asString(pick(item, ["ticker", "symbol", "etf"]), 16) ?? "?", asString(pick(item, ["source"]), 32));
      if (rows.length > 200) break;
    }
  } else if (isObj(v)) {
    for (const [ticker, vals] of Object.entries(v)) {
      if (isObj(vals) && (isObj(vals.bars) || isObj(vals.sources))) {
        // {ticker: {sources: {sina: {...}}}} or {ticker: {bars: {sina: {...}}}}
        const m = isObj(vals.sources) ? vals.sources : isObj(vals.bars) ? vals.bars : null;
        if (m) {
          for (const [source, inner] of Object.entries(m)) {
            if (isObj(inner)) { fromObj(inner, ticker, source); if (rows.length > 200) break; }
          }
          continue;
        }
      }
      if (isObj(vals)) { fromObj(vals, ticker, null); if (rows.length > 200) break; }
    }
  }
  return rows;
}

export function parseDeepSummary(text: string, bytes: number, path: string): DeepSummary {
  const raw = JSON.parse(text) as unknown;
  if (!isObj(raw)) throw new Error("summary.json is not an object");
  const KNOWN = new Set([
    "window", "replay_window", "period", "verdict", "conclusion", "notes", "fidelity", "fidelity_notes",
    "caveats", "costs", "cost_sensitivity", "per_strategy", "strategies", "yearly", "by_year", "years_table",
    "coverage", "coverage_matrix", "schema_version", "generated_at", "generatedAt", "updated", "bars_fetched",
  ]);
  const windowVal = pick(raw, ["window", "replay_window", "period"]);
  const verdictVal = pick(raw, ["verdict", "conclusion"]);
  const notesRaw = pick(raw, ["notes", "fidelity", "fidelity_notes", "caveats"]);
  const costsRaw = pick(raw, ["costs", "cost_sensitivity", "per_strategy", "strategies"]);
  const yearlyRaw = pick(raw, ["yearly", "by_year", "years_table"]);
  const coverageRaw = pick(raw, ["coverage", "coverage_matrix"]);
  const notes = Array.isArray(notesRaw)
    ? notesRaw.map((n) => asString(n, 400)).filter((n): n is string => !!n).slice(0, 12)
    : [asString(notesRaw, 400)].filter((n): n is string => !!n);
  const costs = normalizeCostRows(costsRaw);
  const yearly = normalizeYearRows(yearlyRaw);
  const coverage = normalizeCoverage(coverageRaw);
  const unknownKeys = Object.keys(raw).filter((k) => !KNOWN.has(k)).slice(0, 24);
  const knownKeys = Object.keys(raw).filter((k) => KNOWN.has(k)).slice(0, 24);
  const parsedAny = windowVal !== undefined || verdictVal !== undefined || costs.length > 0 || yearly.length > 0 || coverage.length > 0;
  const out: DeepSummary = {
    ok: true, path, exists: true, bytes,
    window: windowToString(windowVal),
    verdict: asString(verdictVal, 4000),
    notes, costs, yearly, coverage, knownKeys, unknownKeys, parsedAny,
  };
  if (!parsedAny) {
    out.note = `summary.json present but no known section recognized — top-level keys: ${Object.keys(raw).slice(0, 12).join(", ") || "(none)"}`;
  }
  if (unknownKeys.length) {
    out.note = [out.note, `unmapped keys surfaced: ${unknownKeys.join(", ")}`].filter(Boolean).join(" · ").slice(0, 500);
  }
  return out;
}

export function readDeepSummary(deepRoot: string): SummaryResult {
  const path = join(deepRoot, "summary.json");
  try {
    if (!existsSync(path)) return { ok: false, exists: false, note: "no summary.json — deep summary not published yet" };
    const r = readBounded(path, DEEP_SUMMARY_MAX_BYTES);
    if (r.text === null) return { ok: false, note: `summary.json exceeds the ${Math.round(DEEP_SUMMARY_MAX_BYTES / 1048576)}MB read cap (${r.bytes}B)` };
    return parseDeepSummary(r.text, r.bytes, path);
  } catch (e) {
    return { ok: false, note: `summary.json unreadable (${(e as Error)?.message ?? "read failed"})` };
  }
}

// ---------- 3. fallback: reports/intraday_replay_full.md ----------

export interface FallbackAccountRow {
  strategy: string;
  ticker: string;
  settle: string | null;
  total: string;
  cagr: string;
  maxdd: string;
  trips: string;
  win: string;
  demo: boolean;
}

export interface FallbackCoverageRow {
  ticker: string;
  bars: string;
  first: string;
  last: string;
}

export interface FallbackReplay {
  ok: true;
  path: string;
  exists: true;
  bytes: number;
  window: string | null;
  /** the WEAK EVIDENCE blockquote, verbatim (this IS the honest verdict of the 6-month replay). */
  warning: string | null;
  accounts: FallbackAccountRow[];
  coverage: FallbackCoverageRow[];
}

export type FallbackResult = FallbackReplay | ({ ok: false; exists?: false } & Degraded);

export function parseFallbackReplay(text: string): { window: string | null; warning: string | null; accounts: FallbackAccountRow[]; coverage: FallbackCoverageRow[] } {
  const win = /Window:\s*\*\*(.+?)\*\*/.exec(text);
  // blockquote block after the WEAK EVIDENCE marker, until the first non-quote line
  let warning: string | null = null;
  const wi = text.indexOf("**WEAK EVIDENCE");
  if (wi >= 0) {
    const lines: string[] = [];
    const lineStart = text.lastIndexOf("\n", wi) + 1; // marker sits mid-line: parse from the line start
    for (const line of text.slice(lineStart).split("\n")) {
      if (!line.startsWith(">")) break;
      lines.push(line.replace(/^>\s?/, ""));
    }
    warning = lines.join(" ").replace(/\s+/g, " ").trim().slice(0, 1200) || null;
  }
  const accounts: FallbackAccountRow[] = [];
  const coverage: FallbackCoverageRow[] = [];
  let section: "accounts" | "coverage" | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) {
      const h = line.toLowerCase();
      section = h.includes("account") ? "accounts" : h.includes("coverage") ? "coverage" : null;
      continue;
    }
    if (!line.startsWith("|")) continue;
    const c = line.split("|").map((x) => x.trim());
    if (section === "accounts") {
      // account cells embed a pipe (strategy|ticker): header 12 cells, rows 13.
      if (c.length < 11) continue;
      if (c[1] === "account" || c[1].includes("---")) continue;
      let strategy: string, ticker: string, demo = false;
      const idx = c.length >= 13 && /^\d{6}/.test(c[2] ?? "") ? 2 : -1;
      if (idx >= 0) { strategy = c[1]; const t = c[2]; demo = /demo/i.test(t); ticker = (t.match(/\d{6}/) ?? ["?"])[0]; }
      else {
        const acct = c[1] ?? "";
        const parts = acct.split("|");
        strategy = (parts[0] ?? acct).trim();
        const t = (parts[1] ?? "").trim();
        demo = /demo/i.test(acct);
        ticker = (t.match(/\d{6}/) ?? ["?"])[0];
      }
      if (strategy === "account" || /^\d{6}$/.test(strategy)) continue;
      accounts.push({
        strategy: strategy.replace(/\s*\(demo\)/i, "").slice(0, 48),
        ticker, settle: (c[3] ?? null) as string | null,
        total: c[4] ?? "", cagr: c[5] ?? "", maxdd: c[6] ?? "",
        trips: c[7] ?? "", win: c[8] ?? "", demo,
      });
      if (accounts.length >= 60) break;
    } else if (section === "coverage") {
      if (c.length < 5) continue;
      if (c[1] === "symbol" || c[1].includes("---")) continue;
      if (!/^\d{6}$/.test(c[1] ?? "")) continue;
      coverage.push({ ticker: c[1], bars: c[2] ?? "", first: c[3] ?? "", last: c[4] ?? "" });
      if (coverage.length >= 20) break;
    }
  }
  return { window: win ? win[1].slice(0, 80) : null, warning, accounts, coverage };
}

export function readFallbackReplay(paperbotRoot: string): FallbackResult {
  const path = join(paperbotRoot, "reports", "intraday_replay_full.md");
  try {
    if (!existsSync(path)) return { ok: false, exists: false, note: "no fallback replay report (reports/intraday_replay_full.md)" };
    const r = readBounded(path, FALLBACK_MD_MAX_BYTES);
    if (r.text === null) return { ok: false, note: `fallback replay exceeds the read cap (${r.bytes}B)` };
    const parsed = parseFallbackReplay(r.text);
    return { ok: true, path, exists: true, bytes: r.bytes, ...parsed };
  } catch (e) {
    return { ok: false, note: `fallback replay unreadable (${(e as Error)?.message ?? "read failed"})` };
  }
}

// ---------- 4. panel composition ----------

export interface DeepSourceRef {
  name: string;
  path: string;
  state: "used" | "absent" | "degraded";
  detail: string | null;
}

export interface DeepReplayPanel {
  ok: true;
  generatedAt: string;
  root: string;
  paperbotRoot: string;
  /** "deep" = JSONs present; "fallback" = 6-month md only; "none" = nothing. */
  mode: "deep" | "fallback" | "none";
  banner: string | null;
  summary: SummaryResult;
  equity: EquityResult;
  fallback: FallbackResult;
  sources: DeepSourceRef[];
}

/** Compose the panel; individual layers degrade independently; never throws. */
export function readDeepReplayPanel(overrides: DeepSourceOverrides = {}): DeepReplayPanel | ({ ok: false } & Degraded) {
  try {
    const o = { ...defaultDeepOverrides(), ...overrides };
    const summary = readDeepSummary(o.deepRoot);
    const equity = readEquitySeries(o.deepRoot);
    const fallback = readFallbackReplay(o.root);
    const deepAvailable = summary.ok === true && summary.parsedAny || equity.ok === true;
    let mode: DeepReplayPanel["mode"];
    let banner: string | null;
    if (deepAvailable) {
      mode = "deep";
      banner = null;
    } else if (fallback.ok === true) {
      mode = "fallback";
      banner = "Deep 3-year replay data pending — showing the existing ~6-month 15-minute replay below (weak evidence; one regime, ~120 sessions).";
    } else {
      mode = "none";
      banner = "No 15-minute replay data found — the deep-replay worker has not published summary.json / equity_series.json yet, and the fallback report is missing too.";
    }
    const sources: DeepSourceRef[] = [
      {
        name: "summary.json",
        path: join(o.deepRoot, "summary.json"),
        state: summary.ok === true ? "used" : summary.exists === false ? "absent" : "degraded",
        detail: summary.ok === true ? null : summary.note,
      },
      {
        name: "equity_series.json",
        path: join(o.deepRoot, "equity_series.json"),
        state: equity.ok === true ? "used" : equity.exists === false ? "absent" : "degraded",
        detail: equity.ok === true ? null : equity.note,
      },
      {
        name: "intraday_replay_full.md",
        path: join(o.root, "reports", "intraday_replay_full.md"),
        state: fallback.ok === true ? (mode === "deep" ? "used" : "used") : fallback.exists === false ? "absent" : "degraded",
        detail: fallback.ok === true ? (mode === "deep" ? "context only (6-month replay)" : null) : fallback.note,
      },
    ];
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      root: o.deepRoot,
      paperbotRoot: o.root,
      mode, banner, summary, equity, fallback, sources,
    };
  } catch (e) {
    return { ok: false, note: `deep replay panel unavailable (${(e as Error)?.message ?? "read failed"})` };
  }
}

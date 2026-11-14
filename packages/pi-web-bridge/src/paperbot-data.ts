import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Server-side reader behind the paper-trading panel (GET /paperbot) and the
 * paperbot page (/paperbot.html). READ-ONLY over the investing team's paperbot
 * workspace (we only ever read; that tree is owned by another team), bounded,
 * and fail-open in the overview-data.ts tradition: any problem degrades that
 * one layer to `{ ok: false, note }` (or an honest empty shape) instead of
 * throwing — and the HTTP route wraps the whole panel in a catch-all so the
 * endpoint can never 500.
 *
 * Sources (all optional — the panel renders honest empty states):
 *   <root>/state.json            daily bot: per strategy×symbol accounts,
 *                                equity curve, trades, bars meta
 *   <root>/intraday_state.json   15-min bot (may not exist yet)
 *   <root>/reports/*.md          daily/replay/selfcheck reports
 *   <investing>/work/2026-11-14-ma-crossover/results_tables.md
 *                                committed MA-crossover study (context card)
 *
 * Honesty rules: a missing file is the quiet normal case; market-closed
 * staleness is shown as "last update N ago", never as "live"; JSON schema
 * drift surfaces the version field (or its absence) instead of dying.
 */

export const PREMIUM_SYMBOLS = ["513100", "513500"] as const;

/** Hard cap on state.json reads (today ~1MB; bars grow ~4 rows/day). */
export const STATE_MAX_BYTES = 12 << 20;
/** Hard cap on intraday_state.json reads. */
const INTRADAY_MAX_BYTES = 4 << 20;
/** Hard cap on one report / study markdown read. */
const MD_MAX_BYTES = 512 << 10; // 512KB
/** equity-curve points passed to the page (sparklines), newest window. */
const EQUITY_POINTS_MAX = 500;
/** reports entries returned. */
const REPORTS_MAX = 50;
/** trades returned (latest first). */
const TRADES_MAX = 20;

/** Degrade shape every layer may return in place of its snapshot. */
export interface Degraded {
  ok: false;
  note: string;
}

export interface PaperbotSourceOverrides {
  root?: string;      // paperbot workspace root (state.json, reports/, intraday)
  studyPath?: string; // committed results_tables.md
}

export function defaultPaperbotOverrides(): Required<PaperbotSourceOverrides> {
  const home = homedir();
  return {
    root: process.env.PI_WEB_BRIDGE_PAPERBOT_ROOT
      ?? join(home, "projects", "investing", "paperbot"),
    studyPath: process.env.PI_WEB_BRIDGE_MA_STUDY
      ?? join(home, "projects", "investing", "work", "2026-11-14-ma-crossover", "results_tables.md"),
  };
}

// ---------- CST market session (config: sessions 09:30-11:30, 13:00-15:00 Asia/Shanghai) ----------

export type MarketState = "open" | "lunch" | "pre" | "post" | "weekend";

export interface MarketSession {
  open: boolean;
  state: MarketState;
  /** "CST Sat 22:10 · closed" style label for the status strip. */
  label: string;
  /** Human next-session hint when not open ("Mon 09:30", "today 13:00"). */
  next: string | null;
}

const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const WD_NUM: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Local (Asia/Shanghai) wall-clock parts for an instant. */
export function cstParts(ms = Date.now()): { wd: number; hhmm: string; wdName: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const wd = WD_NUM[get("weekday")] ?? 0;
  const hour = get("hour") === "24" ? "00" : get("hour"); // some ICU emit 24:mm at midnight
  return { wd, hhmm: `${hour}:${get("minute")}`, wdName: get("weekday") };
}

export function cstMarketSession(ms = Date.now()): MarketSession {
  const { wd, hhmm, wdName } = cstParts(ms);
  const label = `CST ${wdName} ${hhmm}`;
  const inSession = (a: string, b: string) => hhmm >= a && hhmm <= b;
  if (wd >= 1 && wd <= 5 && (inSession("09:30", "11:30") || inSession("13:00", "15:00"))) {
    return { open: true, state: "open", label: `${label} · market open`, next: null };
  }
  if (wd === 0 || wd === 6) {
    return { open: false, state: "weekend", label: `${label} · market closed`, next: "Mon 09:30" };
  }
  if (inSession("00:00", "09:29")) {
    return { open: false, state: "pre", label: `${label} · market closed`, next: "today 09:30" };
  }
  if (inSession("11:31", "12:59")) {
    return { open: false, state: "lunch", label: `${label} · lunch break`, next: "today 13:00" };
  }
  // after close (and any other gap): Fri -> Mon, else next weekday morning
  const next = wd === 5 ? "Mon 09:30" : "tomorrow 09:30";
  return { open: false, state: "post", label: `${label} · market closed`, next };
}

// ---------- shared helpers ----------

function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function asString(v: unknown, max = 200): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}
function parseIsoMs(v: unknown): number | null {
  const s = asString(v, 64);
  if (!s) return typeof v === "number" && Number.isFinite(v) ? (v as number) : null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}
function readBounded(path: string, cap: number): { bytes: number; text: string } | { bytes: number; text: null } {
  const st = statSync(path);
  if (!st.isFile() || st.size > cap) return { bytes: st.size, text: null };
  return { bytes: st.size, text: readFileSync(path, "utf8") };
}

// ---------- 1. daily bot state.json ----------

export interface AccountRow {
  key: string;
  strategy: string;
  symbol: string;
  cash: number | null;
  shares: number | null;
  avgCost: number | null;
  desired: number | null;
  pendingAction: string | null;
  pendingSigBar: string | null;
  lastSignalBar: string | null;
  deployed: boolean | null;
  /** Latest mark price (equity-curve price, else last bar close). */
  price: number | null;
  value: number | null; // cash + shares*price
  isBenchmark: boolean;
}

export interface TradeRow {
  ts: string | null;
  account: string | null;
  strategy: string | null;
  symbol: string | null;
  side: string | null;
  shares: number | null;
  priceRaw: number | null;
  priceFill: number | null;
  cashFlow: number | null;
  /** Derived commission (|cash_flow| - shares*fill); null when not derivable. */
  fee: number | null;
  sigBar: string | null;
  fillSource: string | null;
}

export interface EquityPoint {
  ts: string | null;
  prices: Record<string, number>;
  accounts: Record<string, number>;
}

export interface DailyBot {
  ok: true;
  path: string;
  exists: true;
  bytes: number;
  schemaVersion: number | null;
  schemaNote: string | null;
  kind: string | null;
  created: string | null;
  updated: string | null;
  /** seconds since state.updated, honest staleness (page renders the age) */
  ageSec: number | null;
  calendarApproximated: boolean | null;
  config: {
    universe: string[];
    symbols: Array<{ symbol: string; name: string | null }>;
    strategies: string[];
    initialCash: number | null;
    commissionRate: number | null;
    commissionMin: number | null;
    slippage: number | null;
    boardLot: number | null;
  } | null;
  barsMeta: Array<{ symbol: string; source: string | null; rows: number; lastBarDate: string | null; lastClose: number | null }>;
  accounts: AccountRow[];
  equity: { points: number; totalTruncated: boolean; series: EquityPoint[]; firstTs: string | null; lastTs: string | null };
  trades: { total: number; latest: TradeRow[] };
}

export type DailyBotResult = DailyBot | ({ ok: false } & Degraded) | ({ ok: false; exists: false } & Degraded);

/** Derive the commission embedded in a trade's cash_flow (engine math), null when not derivable. */
export function deriveFee(trade: Record<string, unknown>): number | null {
  const cf = asNumber(trade.cash_flow);
  const sh = asNumber(trade.shares);
  const px = asNumber(trade.price_fill);
  if (cf === null || sh === null || px === null) return null;
  const notional = sh * px;
  const side = asString(trade.side, 8) ?? "buy";
  const fee = side === "sell" ? notional - Math.abs(cf) : Math.abs(cf) - notional;
  const r = Math.round(fee * 10000) / 10000;
  return Math.abs(r) < 1e-9 ? 0 : r;
}

export function mapTrade(t: Record<string, unknown>): TradeRow {
  return {
    ts: asString(t.ts, 40),
    account: asString(t.account, 80),
    strategy: asString(t.strategy, 40),
    symbol: asString(t.symbol, 16),
    side: asString(t.side, 8),
    shares: asNumber(t.shares),
    priceRaw: asNumber(t.price_raw),
    priceFill: asNumber(t.price_fill),
    cashFlow: asNumber(t.cash_flow),
    fee: deriveFee(t),
    sigBar: asString(t.sig_bar, 24),
    fillSource: asString(t.fill_source, 32),
  };
}

function extractAccounts(raw: Record<string, unknown>, prices: Record<string, number>): AccountRow[] {
  const rows: AccountRow[] = [];
  const accounts = raw.accounts;
  if (!accounts || typeof accounts !== "object") return rows;
  for (const [key, val] of Object.entries(accounts as Record<string, unknown>)) {
    if (!val || typeof val !== "object") continue;
    const a = val as Record<string, unknown>;
    const symbol = asString(a.symbol, 16) ?? (key.split("@")[1] ?? null);
    const price = symbol === null ? null : asNumber(prices[symbol]);
    const cash = asNumber(a.cash);
    const shares = asNumber(a.shares);
    rows.push({
      key: key.slice(0, 80),
      strategy: asString(a.strategy, 40) ?? (key.split("@")[0] || ""),
      symbol,
      cash,
      shares,
      avgCost: asNumber(a.avg_cost),
      desired: asNumber(a.desired),
      pendingAction: a.pending && typeof a.pending === "object" ? asString((a.pending as Record<string, unknown>).action, 8) : null,
      pendingSigBar: a.pending && typeof a.pending === "object" ? asString((a.pending as Record<string, unknown>).sig_bar, 24) : null,
      lastSignalBar: asString(a.last_signal_bar, 24),
      deployed: typeof a.deployed === "boolean" ? a.deployed : null,
      price,
      value: cash !== null && shares !== null && price !== null ? Math.round((cash + shares * price) * 100) / 100 : cash,
      isBenchmark: key.startsWith("benchmark@"),
    });
  }
  rows.sort((x, y) => (x.symbol ?? "").localeCompare(y.symbol ?? "") || (x.strategy ?? "").localeCompare(y.strategy ?? ""));
  return rows;
}

function extractBars(raw: Record<string, unknown>): Array<{ symbol: string; source: string | null; rows: number; lastBarDate: string | null; lastClose: number | null }> {
  const out: Array<{ symbol: string; source: string | null; rows: number; lastBarDate: string | null; lastClose: number | null }> = [];
  const bars = raw.bars;
  if (!bars || typeof bars !== "object") return out;
  for (const [symbol, val] of Object.entries(bars as Record<string, unknown>)) {
    if (!val || typeof val !== "object") continue;
    const b = val as Record<string, unknown>;
    const rows = Array.isArray(b.rows) ? b.rows : [];
    const last = rows.length ? rows[rows.length - 1] : null;
    const lastDate = Array.isArray(last) ? asString(last[0], 24) : null;
    const lastClose = Array.isArray(last) ? asNumber(last[4]) : null;
    out.push({ symbol: symbol.slice(0, 16), source: asString(b.source, 32), rows: rows.length, lastBarDate: lastDate, lastClose });
  }
  out.sort((x, y) => x.symbol.localeCompare(y.symbol));
  return out;
}

function extractEquity(raw: Record<string, unknown>): DailyBot["equity"] {
  const curve = raw.equity_curve;
  const pts = Array.isArray(curve) ? (curve as unknown[]) : [];
  const windowPts = pts.slice(-EQUITY_POINTS_MAX);
  const series: EquityPoint[] = [];
  for (const p of windowPts) {
    if (!p || typeof p !== "object") continue;
    const e = p as Record<string, unknown>;
    const prices: Record<string, number> = {};
    const accounts: Record<string, number> = {};
    for (const [k, v] of Object.entries((e.prices ?? {}) as Record<string, unknown>)) {
      const n = asNumber(v); if (n !== null) prices[k.slice(0, 16)] = n;
    }
    for (const [k, v] of Object.entries((e.accounts ?? {}) as Record<string, unknown>)) {
      const n = asNumber(v); if (n !== null) accounts[k.slice(0, 80)] = n;
    }
    series.push({ ts: asString(e.ts, 40), prices, accounts });
  }
  const first = series[0];
  const last = series[series.length - 1];
  return {
    points: pts.length,
    totalTruncated: pts.length > EQUITY_POINTS_MAX,
    series,
    firstTs: first?.ts ?? null,
    lastTs: last?.ts ?? null,
  };
}

/** Parse + project state.json into the panel shape. Throws on unreadable/cap-exceeded so the layer degrades. */
export function parseDailyState(text: string, bytes: number, path: string): DailyBot {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const schemaVersion = asNumber(raw.schema_version);
  const cfgRaw = raw.config_fingerprint && typeof raw.config_fingerprint === "object"
    ? (raw.config_fingerprint as Record<string, unknown>) : null;
  const universe = Array.isArray(cfgRaw?.universe) ? (cfgRaw!.universe as unknown[]).map((s) => String(s).slice(0, 16)) : [];
  const strategies = Array.isArray(cfgRaw?.strategies) ? (cfgRaw!.strategies as unknown[]).map((s) => String(s).slice(0, 40)) : [];
  const updatedMs = parseIsoMs(raw.updated);
  const equity = extractEquity(raw);
  const lastPrices = equity.series.length ? equity.series[equity.series.length - 1].prices : {};
  const tradesArr = Array.isArray(raw.trades) ? (raw.trades as unknown[]).filter((t): t is Record<string, unknown> => !!t && typeof t === "object") : [];
  return {
    ok: true,
    path,
    exists: true,
    bytes,
    schemaVersion,
    schemaNote: schemaVersion === null ? "state.json has no schema_version field" : null,
    kind: asString(raw.kind, 16),
    created: asString(raw.created, 40),
    updated: asString(raw.updated, 40),
    ageSec: updatedMs !== null ? Math.max(0, Math.round((Date.now() - updatedMs) / 1000)) : null,
    calendarApproximated: typeof raw.calendar_approximated === "boolean" ? raw.calendar_approximated : null,
    config: cfgRaw ? {
      universe,
      symbols: universe.map((s) => ({ symbol: s, name: null })),
      strategies,
      initialCash: asNumber(cfgRaw.initial_cash),
      commissionRate: asNumber(cfgRaw.commission_rate),
      commissionMin: asNumber(cfgRaw.commission_min),
      slippage: asNumber(cfgRaw.slippage),
      boardLot: asNumber(cfgRaw.board_lot),
    } : null,
    barsMeta: extractBars(raw),
    accounts: extractAccounts(raw, lastPrices),
    equity,
    trades: {
      total: tradesArr.length,
      latest: tradesArr.slice(-TRADES_MAX).reverse().map(mapTrade),
    },
  };
}

export function readDailyState(root: string): DailyBotResult {
  const path = join(root, "state.json");
  try {
    if (!existsSync(path)) return { ok: false, exists: false, note: "no state.json — daily bot not initialized" };
    const r = readBounded(path, STATE_MAX_BYTES);
    if (r.text === null) return { ok: false, note: `state.json exceeds the ${Math.round(STATE_MAX_BYTES / 1048576)}MB read cap (${r.bytes}B) — refusing unbounded parse` };
    return parseDailyState(r.text, r.bytes, path);
  } catch (e) {
    return { ok: false, note: `state.json unreadable (${(e as Error)?.message ?? "read failed"})` };
  }
}

// ---------- 2. intraday bot intraday_state.json (may not exist yet) ----------

export interface IntradayBot {
  ok: true;
  path: string;
  exists: true;
  bytes: number;
  /** any of updated/last_tick/heartbeat/ts at the top level */
  updated: string | null;
  /** bounded top-level scalar fields (schema-forward: the 15-min bot is unwritten today) */
  scalars: Array<{ key: string; value: string }>;
  /** IOPV map if the file ever carries one (keys matching /iopv/i with numeric values) */
  iopv: Record<string, number> | null;
  /** premium history arrays if present (keys matching /premium|history/i with number arrays) */
  premiumHistory: Record<string, number[]> | null;
  note?: string;
}

export type IntradayResult = IntradayBot | { ok: false; exists: false; note: string };

function extractIopv(raw: Record<string, unknown>): { iopv: Record<string, number> | null; history: Record<string, number[]> | null } {
  let iopv: Record<string, number> | null = null;
  let history: Record<string, number[]> | null = null;
  const scan = (obj: Record<string, unknown>, depth: number): void => {
    if (depth > 2) return;
    for (const [k, v] of Object.entries(obj)) {
      if (/iopv/i.test(k) && v && typeof v === "object" && !Array.isArray(v)) {
        const m: Record<string, number> = {};
        for (const [sk, sv] of Object.entries(v as Record<string, unknown>)) {
          const n = asNumber(sv);
          if (n !== null) m[sk.slice(0, 16)] = n;
        }
        if (Object.keys(m).length) iopv = { ...(iopv ?? {}), ...m };
      } else if (/premium|history/i.test(k) && Array.isArray(v)) {
        const arr = (v as unknown[]).map((x) => asNumber(x)).filter((x): x is number => x !== null).slice(0, 200);
        if (arr.length) history = { ...(history ?? {}), [k.slice(0, 40)]: arr };
      } else if (v && typeof v === "object" && !Array.isArray(v) && depth < 2) {
        scan(v as Record<string, unknown>, depth + 1);
      }
    }
  };
  scan(raw, 0);
  return { iopv, history };
}

export function readIntradayState(root: string): IntradayResult {
  const path = join(root, "intraday_state.json");
  try {
    if (!existsSync(path)) return { ok: false, exists: false, note: "no intraday_state.json — 15-min bot not wired yet" };
    const r = readBounded(path, INTRADAY_MAX_BYTES);
    if (r.text === null) return { ok: false, exists: false, note: `intraday_state.json exceeds the read cap (${r.bytes}B)` };
    const raw = JSON.parse(r.text) as Record<string, unknown>;
    const scalars: Array<{ key: string; value: string }> = [];
    for (const [k, v] of Object.entries(raw)) {
      if (scalars.length >= 40) break;
      if (v === null || ["number", "string", "boolean"].includes(typeof v)) {
        scalars.push({ key: k.slice(0, 40), value: String(v).slice(0, 120) });
      }
    }
    const { iopv, history } = extractIopv(raw);
    const updated = asString(raw.updated, 40) ?? asString(raw.last_tick, 40) ?? asString(raw.heartbeat, 40) ?? asString(raw.ts, 40);
    return { ok: true, path, exists: true, bytes: r.bytes, updated, scalars, iopv, premiumHistory: history };
  } catch (e) {
    return { ok: false, exists: false, note: `intraday_state.json unreadable (${(e as Error)?.message ?? "read failed"})` };
  }
}

// ---------- 3. reports/*.md ----------

export interface ReportEntry {
  name: string;
  kind: "daily" | "replay" | "selfcheck" | "other";
  bytes: number;
  mtime: string;
  title: string | null;
}

export type ReportsResult = { ok: true; dir: string; reports: ReportEntry[]; truncated: boolean; note?: string } | ({ ok: false } & Degraded);

export function readReports(root: string): ReportsResult {
  const dir = join(root, "reports");
  try {
    const names = readdirSync(dir).filter((f) => f.endsWith(".md") && !f.startsWith(".")).sort();
    const entries: ReportEntry[] = [];
    let truncated = names.length > REPORTS_MAX;
    for (const name of names.slice(0, REPORTS_MAX)) {
      try {
        const p = join(dir, name);
        const st = statSync(p);
        if (!st.isFile() || st.size > MD_MAX_BYTES) { truncated = true; continue; }
        // title = first "# " heading, bounded read of the head
        const head = readFileSync(p, "utf8").slice(0, 2048);
        const m = /^#\s+(.+)$/m.exec(head);
        const kind: ReportEntry["kind"] = name.startsWith("report-") ? "daily"
          : name.startsWith("replay") ? "replay"
          : name.startsWith("selfcheck") ? "selfcheck" : "other";
        entries.push({ name, kind, bytes: st.size, mtime: new Date(st.mtimeMs).toISOString(), title: m ? m[1].slice(0, 120) : null });
      } catch { /* raced entry */ }
    }
    entries.sort((a, b) => Date.parse(b.mtime) - Date.parse(a.mtime));
    return { ok: true, dir, reports: entries, truncated };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return { ok: false, note: code === "ENOENT" ? "no reports/ dir yet" : `reports dir unreadable (${(e as Error)?.message ?? "read failed"})` };
  }
}

// ---------- 4. paperbot replay table (ETF-level committed study numbers) ----------

export interface ReplayRow {
  strategy: string;
  symbol: string;
  total: string;
  cagr: string;
  maxDd: string;
  finalEquity: string;
}

export type ReplayResult = { ok: true; file: string; rows: ReplayRow[]; note?: string } | ({ ok: false } & Degraded);

export function parseReplayTable(text: string): ReplayRow[] {
  const rows: ReplayRow[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").map((c) => c.trim());
    // | strategy | ETF | total | CAGR | maxDD | round trips | final equity |  (7 cols → 9 split cells)
    if (cells.length < 9) continue;
    if (!/^\d{6}$/.test(cells[2] ?? "")) continue; // ETF code column
    if (cells[1] === "strategy" || cells[1].includes("---")) continue;
    rows.push({
      strategy: (cells[1] ?? "").slice(0, 40),
      symbol: (cells[2] ?? "").slice(0, 16),
      total: (cells[3] ?? "").slice(0, 16),
      cagr: (cells[4] ?? "").slice(0, 16),
      maxDd: (cells[5] ?? "").slice(0, 16),
      finalEquity: (cells[7] ?? "").slice(0, 20),
    });
    if (rows.length >= 40) break;
  }
  return rows;
}

export function readReplay(root: string): ReplayResult {
  try {
    const dir = join(root, "reports");
    const names = readdirSync(dir).filter((f) => /^replay.*\.md$/.test(f)).sort().reverse();
    if (!names.length) return { ok: false, note: "no replay report in reports/ yet" };
    const file = join(dir, names[0]);
    const r = readBounded(file, MD_MAX_BYTES);
    if (r.text === null) return { ok: false, note: `replay report exceeds the read cap (${r.bytes}B)` };
    const rows = parseReplayTable(r.text);
    return { ok: true, file, rows, ...(rows.length ? {} : { note: "replay report present but table structure unrecognized" }) };
  } catch (e) {
    return { ok: false, note: `replay report unreadable (${(e as Error)?.message ?? "read failed"})` };
  }
}

// ---------- 5. MA-crossover study context (work/2026-11-14-ma-crossover/results_tables.md) ----------

export interface StudyRow {
  strategy: string;
  total: string;
  cagr0: string;
  cagr01: string;
  maxDd: string;
}

export interface StudyContext {
  ok: true;
  path: string;
  /** headline windows from the index tables ("2005-04-08 → 2026-11-13") */
  fullWindow: string | null;
  recent3yWindow: string | null;
  /** 沪深300 recent-3y table (the study closest to the paperbot's A-share ETFs) */
  hs300Recent3y: StudyRow[];
  note?: string;
}

export type StudyResult = StudyContext | ({ ok: false } & Degraded);

export function parseStudy(text: string): Pick<StudyContext, "fullWindow" | "recent3yWindow" | "hs300Recent3y"> {
  // window strings appear in the ### headings
  const windows = [...text.matchAll(/###\s*[^\n]*?(\d{4}-\d{2}-\d{2})\s*→\s*(\d{4}-\d{2}-\d{2})/g)].map((m) => `${m[1]} → ${m[2]}`);
  // slice the 沪深300 section (the paperbot trades A-share ETFs)
  const hs = text.indexOf("## 沪深300");
  const section = hs >= 0 ? text.slice(hs, text.indexOf("\n## ", hs + 1) < 0 ? undefined : text.indexOf("\n## ", hs + 1)) : "";
  const r3 = section.indexOf("### 最近 3 年");
  const r3Section = r3 >= 0 ? section.slice(r3, section.indexOf("\n###", r3 + 1) < 0 ? undefined : section.indexOf("\n###", r3 + 1)) : "";
  const rows: StudyRow[] = [];
  for (const line of r3Section.split("\n")) {
    if (!line.startsWith("|")) continue;
    const c = line.split("|").map((x) => x.trim());
    if (c.length < 9) continue;
    if (c[1] === "策略" || c[1].includes("---")) continue;
    rows.push({ strategy: (c[1] ?? "").slice(0, 40), total: (c[2] ?? "").slice(0, 16), cagr0: (c[3] ?? "").slice(0, 16), cagr01: (c[4] ?? "").slice(0, 16), maxDd: (c[6] ?? "").slice(0, 16) });
    if (rows.length >= 10) break;
  }
  return {
    fullWindow: windows[0] ?? null,
    recent3yWindow: windows.find((w) => w !== windows[0]) ?? null,
    hs300Recent3y: rows,
  };
}

export function readStudy(path: string): StudyResult {
  try {
    if (!existsSync(path)) return { ok: false, note: "study file missing (results_tables.md)" };
    const r = readBounded(path, MD_MAX_BYTES);
    if (r.text === null) return { ok: false, note: `study file exceeds the read cap (${r.bytes}B)` };
    const parsed = parseStudy(r.text);
    return {
      ok: true,
      path,
      ...parsed,
      ...(parsed.hs300Recent3y.length ? {} : { note: "study file present but 沪深300 3y table unrecognized — link only" }),
    };
  } catch (e) {
    return { ok: false, note: `study file unreadable (${(e as Error)?.message ?? "read failed"})` };
  }
}

// ---------- 6. premium monitor (513100 / 513500) ----------

export interface PremiumRow {
  symbol: string;
  price: number | null;
  asOf: string | null;
  iopv: number | null;
  /** premium % = price/iopv - 1 (needs IOPV — not tracked by the daily bot today) */
  premiumPct: number | null;
  /** z-score of premium vs trailing history (needs premium history) */
  zScore: number | null;
  bands: { entryLow: number; entryHigh: number; exitLow: number; exitHigh: number } | null;
  /** 20d realized vol (annualized %) from daily closes — computable today */
  realizedVolPct: number | null;
  note?: string;
}

export type PremiumResult = { ok: true; symbols: PremiumRow[]; note?: string } | ({ ok: false } & Degraded);

/** Annualized realized vol from daily closes (log returns, sqrt(250)). */
export function realizedVolPct(closes: number[]): number | null {
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 5) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.round(Math.sqrt(varr) * Math.sqrt(250) * 10000) / 100;
}

function premiumZ(history: number[], cur: number): { z: number; bands: NonNullable<PremiumRow["bands"]> } | null {
  const win = history.slice(-40);
  if (win.length < 8) return null;
  const mean = win.reduce((a, b) => a + b, 0) / win.length;
  const sd = Math.sqrt(win.reduce((a, b) => a + (b - mean) ** 2, 0) / (win.length - 1));
  if (!(sd > 0)) return null;
  const z = Math.round(((cur - mean) / sd) * 100) / 100;
  return {
    z,
    bands: {
      entryLow: Math.round((mean - 2 * sd) * 10000) / 10000,
      entryHigh: Math.round((mean - 1 * sd) * 10000) / 10000,
      exitLow: Math.round((mean + 1 * sd) * 10000) / 10000,
      exitHigh: Math.round((mean + 2 * sd) * 10000) / 10000,
    },
  };
}

export function readPremium(daily: DailyBotResult, intraday: IntradayResult): PremiumResult {
  try {
    if (!daily.ok) return { ok: false, note: "premium monitor needs daily state.json (missing)" };
    const iopvMap = intraday.ok ? (intraday.iopv ?? null) : null;
    const histMap = intraday.ok ? (intraday.premiumHistory ?? null) : null;
    const rows: PremiumRow[] = [];
    for (const symbol of PREMIUM_SYMBOLS) {
      const bars = daily.barsMeta.find((b) => b.symbol === symbol);
      const lastPrice = daily.equity.series.length ? (daily.equity.series[daily.equity.series.length - 1].prices[symbol] ?? bars?.lastClose ?? null) : (bars?.lastClose ?? null);
      // closes for realized vol: equity-curve price series, else unavailable
      const closes = daily.equity.series.map((p) => p.prices[symbol]).filter((x): x is number => typeof x === "number");
      const iopv = iopvMap?.[symbol] ?? null;
      const premiumPct = iopv !== null && lastPrice !== null && iopv > 0 ? Math.round((lastPrice / iopv - 1) * 10000) / 100 : null;
      const histKey = histMap ? Object.keys(histMap).find((k) => k.includes(symbol)) : undefined;
      const hist = histKey ? (histMap![histKey] ?? []) : [];
      const zb = premiumPct !== null && hist.length ? premiumZ(hist, premiumPct) : null;
      rows.push({
        symbol,
        price: lastPrice,
        asOf: bars?.lastBarDate ?? null,
        iopv,
        premiumPct,
        zScore: zb?.z ?? null,
        bands: zb?.bands ?? null,
        realizedVolPct: realizedVolPct(closes),
        ...(iopv === null ? { note: "IOPV not tracked (daily OHLC only) — premium/z/bands activate when the intraday bot records iopv" } : !zb ? { note: "premium available; z/bands need trailing premium history" } : {}),
      });
    }
    return { ok: true, symbols: rows, ...(rows.every((r) => r.iopv === null) ? { note: "QDII premium needs an IOPV feed — none wired yet; vol context only" } : {}) };
  } catch (e) {
    return { ok: false, note: `premium monitor failed (${(e as Error)?.message ?? "read failed"})` };
  }
}

// ---------- 7. panel composition ----------

export interface PaperbotPanel {
  ok: true;
  generatedAt: string;
  root: string;
  market: MarketSession;
  daily: DailyBotResult;
  intraday: IntradayResult;
  reports: ReportsResult;
  replay: ReplayResult;
  study: StudyResult;
  premium: PremiumResult;
}

/** Compose the full panel. Individual layers degrade independently; this never throws. */
export function readPaperbotPanel(overrides: PaperbotSourceOverrides = {}): PaperbotPanel | ({ ok: false } & Degraded) {
  try {
    const o = { ...defaultPaperbotOverrides(), ...overrides };
    const daily = readDailyState(o.root);
    const intraday = readIntradayState(o.root);
    const reports = readReports(o.root);
    const replay = readReplay(o.root);
    const study = readStudy(o.studyPath);
    const premium = readPremium(daily, intraday);
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      root: o.root,
      market: cstMarketSession(),
      daily,
      intraday,
      reports,
      replay,
      study,
      premium,
    };
  } catch (e) {
    return { ok: false, note: `paperbot panel unavailable (${(e as Error)?.message ?? "read failed"})` };
  }
}

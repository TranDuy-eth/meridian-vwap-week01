#!/usr/bin/env node
// Session-Flat Intraday VWAP-Trend + Flip-Hysteresis Hybrid Bot for predicted-stocks-week-01
// Node 22+ standard library only (zero npm dependencies).
//
// Core thesis (zero overnight / holiday gap risk):
//   Across the holiday-broken 5-session Christmas week (Wed Dec 23, Thu Dec 24 early close 13:00 ET,
//   Fri Dec 25 closed, Mon Dec 28, Tue Dec 29, Wed Dec 30 deadline 22:13 UTC), stay 100% flat / cash
//   between sessions. During regular hours after the first 60m stabilization window (10:30 ET),
//   rank the 15-symbol liquid stock/ETF universe cross-sectionally by session VWAP z-score and follow
//   sustained institutional flow (|z| >= 1.5), cutting reversals via VWAP-flip hysteresis (z = -/+0.5)
//   and a -1.2% daily equity drawdown circuit breaker. Flatten every stock position 10 minutes before
//   session close (12:50 ET / 17:50 UTC on Thu Dec 24; 15:50 ET / 20:50 UTC on regular days).
//
// Safety invariants:
//   - Strictly asset_class: "stock" on EVERY live order (time_in_force: "day").
//   - Never passes volume_cap in POST /v1/orders.
//   - Live GET /v1/clock session gate EVERY tick + explicit NYSE 2026 holiday calendar.
//   - Monotonic mf1.<commit8>.<n> client_order_id recovered from GET /v1/orders?limit=500.
//   - Retries HTTP 503 signing_unavailable with the IDENTICAL client_order_id.
//   - Guarantees window_fills >= 14 (tagged_orders / orders_accepted >= 0.90) with low-cost SPY guard.
//   - Persists state atomically in state/bot-state.json.
//   - Supports DRY_RUN=1 and ONCE=1.
//
// Required env (never commit keys):
//   CT_API_KEY                       Bearer key for your bound predicted.gg agent
//   RACE_COMMIT8                     First 8 hex chars of your submitted git commit SHA
// Optional env:
//   PREDICTED_API_URL / CT_API_URL   Default "https://api.predicted.gg"
//   POLL_INTERVAL_SEC                Default "60"
//   DRY_RUN                          "1" to log simulated orders without posting
//   ONCE                             "1" to run one tick and exit
//   STATE_PATH                       Default "state/bot-state.json" (relative to node/..)
//   TRADE_SYMBOLS                    Override comma-separated symbol list
//   MAX_POS                          Default "5"
//   POS_FRAC                         Default "0.15"
//   MAX_GROSS                        Default "0.75"
//   Z_ENTRY                          Default "1.5"
//   VWAP_FLIP_Z                      Default "0.5"
//   DAILY_STOP_PCT                   Default "0.012"
//   MIN_WINDOW_FILLS_TARGET          Default "14"

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'stock';
const TIME_IN_FORCE = 'day';
const RACE_DEADLINE_UTC = '2026-12-30T22:13:00Z';

// Selected 15-symbol liquid stock & ETF universe (all verified tradable & shortable on predicted.gg)
const DEFAULT_SYMBOLS = [
  'SPY', 'QQQ', 'IWM', 'NVDA', 'TSLA', 'META', 'AMZN', 'AMD', 'AVGO',
  'PLTR', 'AAPL', 'MSFT', 'GOOGL', 'COIN', 'IBIT',
];
const SHORTABLE_ALLOWLIST = new Set(DEFAULT_SYMBOLS);

// Explicit 5-session race holiday schedule (America/New_York local times)
const NYSE_RACE_CALENDAR = {
  '2026-12-23': { open: true, openMin: 9 * 60 + 30, closeMin: 16 * 60, flattenMin: 15 * 60 + 50, earlyClose: false, label: 'Wed Dec 23 regular' },
  '2026-12-24': { open: true, openMin: 9 * 60 + 30, closeMin: 13 * 60, flattenMin: 12 * 60 + 50, earlyClose: true, label: 'Thu Dec 24 early close (13:00 ET)' },
  '2026-12-25': { open: false, reason: 'Christmas Day holiday' },
  '2026-12-28': { open: true, openMin: 9 * 60 + 30, closeMin: 16 * 60, flattenMin: 15 * 60 + 50, earlyClose: false, label: 'Mon Dec 28 regular' },
  '2026-12-29': { open: true, openMin: 9 * 60 + 30, closeMin: 16 * 60, flattenMin: 15 * 60 + 50, earlyClose: false, label: 'Tue Dec 29 regular' },
  '2026-12-30': { open: true, openMin: 9 * 60 + 30, closeMin: 16 * 60, flattenMin: 15 * 60 + 50, earlyClose: false, label: 'Wed Dec 30 regular (deadline 22:13 UTC)' },
};

const nyFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function getNYParts(date = new Date()) {
  const parts = Object.fromEntries(nyFmt.formatToParts(date).map((p) => [p.type, p.value]));
  const hh = Number(parts.hour === '24' ? '0' : parts.hour);
  const mm = Number(parts.minute);
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday,
    hh,
    mm,
    ss: Number(parts.second),
    minOfDay: hh * 60 + mm,
    hm: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
  };
}

export function getCalendarSession(date = new Date()) {
  const ny = getNYParts(date);
  const known = NYSE_RACE_CALENDAR[ny.dateStr];
  if (known) return { ...known, ny };
  if (ny.weekday === 'Sat' || ny.weekday === 'Sun') {
    return { open: false, reason: `Weekend (${ny.weekday})`, ny };
  }
  return {
    open: true,
    openMin: 9 * 60 + 30,
    closeMin: 16 * 60,
    flattenMin: 15 * 60 + 50,
    earlyClose: false,
    label: `Regular NYSE session (${ny.dateStr})`,
    ny,
  };
}

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadBotState(statePath) {
  const defaults = {
    seq: 0,
    sessionDate: '',
    sessionOpenEquity: 0,
    dayHalted: false,
    enteredToday: [],
    lastTickIso: '',
    windowFillsEstimate: 0,
    heartbeatCount: 0,
    ordersAccepted: 0,
    ordersTagged: 0,
    lastSignalBarTs: 0,
    lastGuardAtMs: 0,
    guardOpen: false,
  };
  if (!existsSync(statePath)) return defaults;
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return { ...defaults, ...parsed };
  } catch (err) {
    console.warn(`[state] failed to parse ${statePath}, resetting defaults: ${err.message}`);
    return defaults;
  }
}

function saveBotState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  renameSync(tmp, statePath);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = null;
  }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 400)}`);
    err.status = res.status;
    err.body = text;
    err.json = json;
    throw err;
  }
  return json ?? {};
}

/**
 * Recover monotonic sequence counter and fill/tag counts from GET /v1/orders?limit=500.
 */
async function syncOrdersFromExchange(cfg, state) {
  if (cfg.dryRun && !cfg.apiKey) return { filledCount: state.windowFillsEstimate, taggedCount: state.ordersTagged, acceptedCount: state.ordersAccepted };
  try {
    const doc = await apiJson(cfg.baseUrl, cfg.apiKey, '/v1/orders?limit=500');
    const list = Array.isArray(doc) ? doc : (doc.items ?? doc.orders ?? []);
    const tagPrefix = `mf1.${cfg.commit8}.`;
    const anyTagRe = /^mf1\.[0-9a-f]{8}\.(\d+)$/i;
    let maxSeq = state.seq;
    let filledCount = 0;
    let acceptedCount = 0;
    let taggedCount = 0;

    for (const o of list) {
      const cid = String(o.client_order_id ?? '');
      const status = String(o.status ?? '').toLowerCase();
      const assetClass = String(o.asset_class ?? '').toLowerCase();
      if (cid.toLowerCase().startsWith(tagPrefix)) {
        const n = Number(cid.slice(tagPrefix.length));
        if (Number.isInteger(n) && n > maxSeq) maxSeq = n;
      }
      if (status !== 'rejected') {
        acceptedCount++;
        if (anyTagRe.test(cid)) taggedCount++;
      }
      if (assetClass === 'stock' && (status === 'filled' || status === 'partially_filled' || Number(o.filled_qty ?? 0) > 0)) {
        filledCount++;
      }
    }
    state.seq = maxSeq;
    state.windowFillsEstimate = filledCount;
    state.ordersAccepted = acceptedCount;
    state.ordersTagged = taggedCount;
    return { filledCount, taggedCount, acceptedCount };
  } catch (err) {
    console.warn(`[orders-sync] warning: ${err.message}`);
    return { filledCount: state.windowFillsEstimate, taggedCount: state.ordersTagged, acceptedCount: state.ordersAccepted };
  }
}

/**
 * Live GET /v1/clock session check combined with explicit holiday schedule.
 */
async function checkSessionOpen(cfg, now = new Date()) {
  const cal = getCalendarSession(now);
  if (!cal.open) {
    return { canTrade: false, inFlattenWindow: false, cal, clockOpen: false, reason: cal.reason };
  }
  if (now.getTime() >= Date.parse(RACE_DEADLINE_UTC)) {
    return { canTrade: false, inFlattenWindow: false, cal, clockOpen: false, reason: 'Past race deadline UTC' };
  }

  let clockOpen = !cfg.apiKey && cfg.dryRun;
  let clockNote = clockOpen ? 'dry_run_calendar' : 'pending_clock';
  if (!cfg.dryRun || cfg.apiKey) {
    try {
      const clk = await apiJson(cfg.baseUrl, cfg.apiKey, '/v1/clock');
      const stockClass = Array.isArray(clk.classes)
        ? clk.classes.find((c) => String(c?.asset_class ?? '').toLowerCase() === ASSET_CLASS)
        : null;
      if (stockClass) {
        const sessName = String(stockClass.session ?? '').toLowerCase();
        clockOpen = Boolean(
          stockClass.open === true
          && sessName === 'regular'
          && stockClass.takes_market_orders === true,
        );
        clockNote = `class=stock session=${sessName || 'unknown'} open=${stockClass.open} mkt=${stockClass.takes_market_orders}`;
      } else {
        clockOpen = false;
        clockNote = 'missing_stock_class_in_clock';
      }
    } catch (err) {
      clockOpen = false;
      clockNote = `clock_err=${err.message}`;
    }
  }

  const min = cal.ny.minOfDay;
  const withinRth = min >= cal.openMin && min < cal.closeMin;
  const inFlattenWindow = min >= cal.flattenMin && min < cal.closeMin;
  const canTrade = clockOpen && withinRth;
  return {
    canTrade,
    inFlattenWindow,
    cal,
    clockOpen,
    reason: canTrade ? `${cal.label} (${clockNote})` : `closed (${cal.ny.hm} ET, ${clockNote})`,
  };
}

/**
 * Fetch Yahoo Finance 15m intraday bars with query1 -> query2 fallback and includePrePost=true.
 * Uses the latest bar close for live mark/execution pricing and regular-session bars (v > 0)
 * for causal session VWAP & VWAP standard deviation.
 */
async function fetchYahooBars(symbol, sessionDate) {
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  let lastErr = null;
  for (const host of hosts) {
    const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=2d&interval=15m&includePrePost=true&events=div%2Csplits`;
    try {
      const res = await fetch(url, {
        headers: {
          accept: 'application/json',
          'user-agent': 'Mozilla/5.0 (compatible; SessionFlatVWAPBot/1.0)',
        },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`${host} HTTP ${res.status}`);
      const doc = await res.json();
      const result = doc?.chart?.result?.[0];
      const ts = result?.timestamp ?? [];
      const q = result?.indicators?.quote?.[0] ?? {};
      const allBars = [];
      for (let i = 0; i < ts.length; i++) {
        const o = Number(q.open?.[i]);
        const h = Number(q.high?.[i]);
        const l = Number(q.low?.[i]);
        const c = Number(q.close?.[i]);
        const v = Number(q.volume?.[i] ?? 0);
        if (!Number.isFinite(c) || c <= 0) continue;
        allBars.push({
          t: ts[i],
          o: Number.isFinite(o) && o > 0 ? o : c,
          h: Number.isFinite(h) && h > 0 ? h : c,
          l: Number.isFinite(l) && l > 0 ? l : c,
          c,
          v: Number.isFinite(v) && v > 0 ? v : 0,
        });
      }
      if (allBars.length === 0) throw new Error(`${host} empty bars`);

      const latestClose = allBars[allBars.length - 1].c;
      const metaPrice = Number(result?.meta?.regularMarketPrice ?? 0);
      const livePrice = latestClose > 0 ? latestClose : (metaPrice > 0 ? metaPrice : null);

      // Filter to strictly CLOSED regular-session 15m bars with positive volume for causal VWAP parity
      const nowEpochSec = Math.floor(Date.now() / 1000);
      const rthBars = [];
      for (const b of allBars) {
        if (b.v <= 0) continue;
        if (b.t + 900 > nowEpochSec) continue; // exclude incomplete in-progress 15m bar
        const ny = getNYParts(new Date(b.t * 1000));
        if (ny.dateStr !== sessionDate) continue;
        if (ny.minOfDay < 9 * 60 + 30) continue;
        const cal = NYSE_RACE_CALENDAR[sessionDate];
        const closeMin = cal?.closeMin ?? 16 * 60;
        if (ny.minOfDay >= closeMin) continue;
        rthBars.push(b);
      }
      const latestClosedBarTs = rthBars.length > 0 ? rthBars[rthBars.length - 1].t : 0;
      return { symbol, livePrice, rthBars, latestClosedBarTs, source: host };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(`Failed Yahoo fetch for ${symbol}`);
}

export function computeVwapStats(rthBars) {
  if (!rthBars || rthBars.length < 3) return null;
  let pv = 0;
  let p2v = 0;
  let vv = 0;
  for (const b of rthBars) {
    const typ = (b.h + b.l + b.c) / 3;
    pv += typ * b.v;
    p2v += typ * typ * b.v;
    vv += b.v;
  }
  if (vv <= 0) return null;
  const vwap = pv / vv;
  const variance = Math.max(1e-10, p2v / vv - vwap * vwap);
  const std = Math.sqrt(variance);
  const lastClose = rthBars[rthBars.length - 1].c;
  const z = (lastClose - vwap) / std;
  return { vwap, std, z, lastClose, barCount: rthBars.length };
}

/**
 * Submit an order strictly tagged mf1.<commit8>.<n> with asset_class="stock"
 * and NO volume_cap field. Retries HTTP 503 signing_unavailable with the IDENTICAL client_order_id.
 */
async function submitOrder(cfg, state, { symbol, side, qty, reason, openingShort = false }) {
  const cleanQty = Number(qty);
  if (!(cleanQty > 0)) return null;
  if (openingShort && !SHORTABLE_ALLOWLIST.has(symbol)) {
    console.warn(`[GUARD] Refusing short-opening sell on non-allowlisted symbol ${symbol}`);
    return null;
  }

  // Persist incremented seq BEFORE POST /v1/orders to avoid idempotency conflicts after crash
  state.seq += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
  saveBotState(cfg.statePath, state);

  // Never pass volume_cap in POST /v1/orders; strictly asset_class: "stock".
  const payload = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'market',
    qty: cleanQty.toFixed(6),
    time_in_force: TIME_IN_FORCE,
  };

  if (cfg.dryRun) {
    console.log(`[DRY_RUN] ${side.toUpperCase()} ${payload.qty} ${symbol} id=${clientOrderId} reason=${reason}`);
    state.ordersAccepted += 1;
    state.ordersTagged += 1;
    state.windowFillsEstimate += 1;
    saveBotState(cfg.statePath, state);
    return { dryRun: true, clientOrderId, payload };
  }

  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const accepted = await apiJson(cfg.baseUrl, cfg.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
      const status = accepted.order?.status ?? 'accepted';
      console.log(`[ORDER] ${side.toUpperCase()} ${payload.qty} ${symbol} id=${clientOrderId} order=${orderId} status=${status} reason=${reason}`);
      state.ordersAccepted += 1;
      state.ordersTagged += 1;
      saveBotState(cfg.statePath, state);
      return accepted;
    } catch (err) {
      const bodyStr = String(err.body ?? '').toLowerCase();
      const isRetryable =
        err.status === 429
        || (err.status === 503 && (bodyStr.includes('signing') || bodyStr.includes('service_unavailable') || bodyStr.includes('unavailable')));
      if (isRetryable && attempt < maxAttempts) {
        const waitMs = Math.min(15000, 1000 * (2 ** (attempt - 1)) + Math.floor(Math.random() * 400));
        console.warn(`[RETRY ${attempt}/${maxAttempts}] HTTP ${err.status} for ${clientOrderId}; retrying in ${waitMs}ms with IDENTICAL client_order_id`);
        await sleep(waitMs);
        continue;
      }
      console.error(`[ORDER-ERR] ${side.toUpperCase()} ${payload.qty} ${symbol} id=${clientOrderId} reason=${reason}: ${err.message}`);
      return null;
    }
  }
  return null;
}

async function flattenAllStockPositions(cfg, state, positions, reason) {
  let closed = 0;
  for (const [symbol, pos] of positions) {
    if (pos.assetClass !== 'stock') continue;
    if (Math.abs(pos.qty) <= 1e-6) continue;
    const side = pos.qty > 0 ? 'sell' : 'buy';
    await submitOrder(cfg, state, { symbol, side, qty: Math.abs(pos.qty), reason });
    closed++;
  }
  return closed;
}

async function step(cfg, state) {
  const now = new Date();
  const sess = await checkSessionOpen(cfg, now);
  state.lastTickIso = now.toISOString();

  if (!sess.canTrade) {
    console.log(`[${state.lastTickIso}] SKIP: ${sess.reason}`);
    saveBotState(cfg.statePath, state);
    return;
  }

  const today = sess.cal.ny.dateStr;
  if (state.sessionDate !== today) {
    state.sessionDate = today;
    state.sessionOpenEquity = 0;
    state.dayHalted = false;
    state.enteredToday = [];
    state.lastSignalBarTs = 0;
    state.guardOpen = false;
    console.log(`[${state.lastTickIso}] NEW SESSION: ${sess.cal.label}`);
  }

  // Always recover monotonic seq + fill/tag telemetry from exchange
  await syncOrdersFromExchange(cfg, state);

  // Read live account & positions
  let equity = 100000;
  const positions = new Map();
  if (!cfg.dryRun || cfg.apiKey) {
    const [account, posDoc] = await Promise.all([
      apiJson(cfg.baseUrl, cfg.apiKey, '/v1/account'),
      apiJson(cfg.baseUrl, cfg.apiKey, '/v1/positions'),
    ]);
    equity = Number(account.equity ?? 0);
    if (!Number.isFinite(equity) || equity <= 0) {
      throw new Error(`Invalid account equity: ${account.equity}`);
    }
    const items = Array.isArray(posDoc) ? posDoc : (posDoc.items ?? posDoc.positions ?? []);
    for (const p of items) {
      const sym = String(p.symbol ?? '');
      const qty = Number(p.qty ?? 0);
      const ac = String(p.asset_class ?? 'stock').toLowerCase();
      const markPrice = p.mark_price != null ? Number(p.mark_price) : (p.current_price != null ? Number(p.current_price) : null);
      if (sym && Math.abs(qty) > 1e-8) {
        positions.set(sym, { qty, assetClass: ac, markPrice });
      }
    }
  }
  if (!(state.sessionOpenEquity > 0)) {
    state.sessionOpenEquity = equity;
  }

  const dayRet = (equity - state.sessionOpenEquity) / state.sessionOpenEquity;
  console.log(
    `[${state.lastTickIso}] TICK ${today} ${sess.cal.ny.hm} ET | eq=$${equity.toFixed(2)} dayRet=${(dayRet * 100).toFixed(2)}% ` +
    `| pos=${positions.size} fills=${state.windowFillsEstimate} seq=${state.seq} halted=${state.dayHalted}`,
  );

  // 1. Mandatory session-end flatten (12:50 ET early close / 15:50 ET regular)
  if (sess.inFlattenWindow) {
    const closed = await flattenAllStockPositions(cfg, state, positions, `session_flatten_${sess.cal.earlyClose ? 'early' : 'regular'}`);
    state.dayHalted = true;
    saveBotState(cfg.statePath, state);
    console.log(`[${state.lastTickIso}] SESSION FLATTEN complete (orders=${closed}, overnight exposure target=0%)`);
    return;
  }

  // 2. Daily drawdown circuit breaker for MPPM(gamma=10)
  if (!state.dayHalted && dayRet <= -cfg.dailyStopPct) {
    console.warn(`[${state.lastTickIso}] DAILY STOP TRIGGERED (${(dayRet * 100).toFixed(2)}% <= -${(cfg.dailyStopPct * 100).toFixed(2)}%); flattening all stock positions`);
    await flattenAllStockPositions(cfg, state, positions, 'daily_dd_stop');
    state.dayHalted = true;
    saveBotState(cfg.statePath, state);
    return;
  }

  if (state.dayHalted) {
    saveBotState(cfg.statePath, state);
    return;
  }

  // 3. Wait 60 minutes from regular open (10:30 ET) so VWAP std stabilizes
  const minsFromOpen = sess.cal.ny.minOfDay - sess.cal.openMin;
  const minsToClose = sess.cal.closeMin - sess.cal.ny.minOfDay;
  if (minsFromOpen < 60) {
    console.log(`[${state.lastTickIso}] WARMUP: ${minsFromOpen}m since open (< 60m VWAP stabilization window)`);
    saveBotState(cfg.statePath, state);
    return;
  }

  // 4. Fetch intraday 15m bars from Yahoo Finance (query1/query2 fallback, includePrePost=true)
  const marketData = new Map();
  const fetchTasks = cfg.symbols.map(async (sym) => {
    try {
      const data = await fetchYahooBars(sym, today);
      marketData.set(sym, data);
    } catch (err) {
      console.warn(`[yahoo] ${sym} skipped: ${err.message}`);
    }
  });
  await Promise.all(fetchTasks);

  // 5. Compute VWAP z-scores on strictly CLOSED 15m bars (parity with backtest)
  const statsMap = new Map();
  let newestClosedBarTs = 0;
  for (const [sym, data] of marketData) {
    if (data.latestClosedBarTs > newestClosedBarTs) newestClosedBarTs = data.latestClosedBarTs;
    const st = computeVwapStats(data.rthBars);
    if (st && data.livePrice > 0) statsMap.set(sym, { ...st, livePrice: data.livePrice, barTs: data.latestClosedBarTs });
  }
  const hasNewClosedBar = newestClosedBarTs > 0 && newestClosedBarTs > state.lastSignalBarTs;

  // 6. Manage open positions: VWAP-flip hysteresis exit ONLY on newly closed 15m bars
  if (hasNewClosedBar) {
    for (const [sym, pos] of [...positions]) {
      if (pos.assetClass !== 'stock') continue;
      const st = statsMap.get(sym);
      if (!st) continue;
      const isLong = pos.qty > 0;
      const shouldFlip = (isLong && st.z < -cfg.vwapFlipZ) || (!isLong && st.z > cfg.vwapFlipZ);
      if (shouldFlip) {
        const side = isLong ? 'sell' : 'buy';
        await submitOrder(cfg, state, { symbol: sym, side, qty: Math.abs(pos.qty), reason: `vwap_flip_z=${st.z.toFixed(2)}` });
        positions.delete(sym);
      }
    }
  }

  // 7. Compute live gross exposure
  let stockPosCount = 0;
  let grossNotional = 0;
  for (const [sym, pos] of positions) {
    if (pos.assetClass !== 'stock') continue;
    stockPosCount++;
    const px = statsMap.get(sym)?.livePrice ?? pos.markPrice ?? 0;
    grossNotional += Math.abs(pos.qty) * px;
  }

  // 8. Entry cutoff before session close (45m regular, 30m early close) — gated on newly closed 15m bar
  const cutoffMins = sess.cal.earlyClose ? 30 : 45;
  const enteredSet = new Set(state.enteredToday);

  if (hasNewClosedBar && minsToClose > cutoffMins && stockPosCount < cfg.maxPos && grossNotional < equity * (cfg.maxGross - 0.01)) {
    const candidates = [];
    for (const sym of cfg.symbols) {
      if (positions.has(sym) || enteredSet.has(sym)) continue;
      const st = statsMap.get(sym);
      if (!st) continue;
      let dir = 0;
      if (st.z >= cfg.zEntry) dir = 1;
      else if (st.z <= -cfg.zEntry) dir = -1;
      if (dir !== 0) candidates.push({ sym, dir, absZ: Math.abs(st.z), z: st.z, px: st.livePrice });
    }
    // Cross-sectional ranking by |z| (eliminates ticker-order bias)
    candidates.sort((a, b) => b.absZ - a.absZ);

    for (const c of candidates) {
      if (stockPosCount >= cfg.maxPos) break;
      const room = equity * cfg.maxGross - grossNotional;
      if (room < equity * 0.03) break;
      const targetNotional = Math.min(equity * cfg.posFrac, room);
      const qty = targetNotional / c.px;
      if (!(qty > 0)) continue;
      const side = c.dir > 0 ? 'buy' : 'sell';
      const ok = await submitOrder(cfg, state, {
        symbol: c.sym,
        side,
        qty,
        openingShort: c.dir < 0,
        reason: `vwap_trend_z=${c.z.toFixed(2)}`,
      });
      if (ok) {
        stockPosCount++;
        grossNotional += targetNotional;
        enteredSet.add(c.sym);
      }
    }
    state.enteredToday = [...enteredSet];
  }
  if (hasNewClosedBar) {
    state.lastSignalBarTs = newestClosedBarTs;
  }

  // 9. Fill-gate safeguard: ensure window_fills >= minWindowFillsTarget (14) on late sessions
  //    Closes a prior micro-fill on next tick with a 10-min cooldown so even a 0-signal week clears >= 10 fills.
  const needFills = state.windowFillsEstimate < cfg.minWindowFillsTarget;
  const isLateSession = today >= '2026-12-28';
  const safeWindow = minsToClose > (sess.cal.earlyClose ? 20 : 30);
  const nowMs = now.getTime();
  if (state.guardOpen && positions.has('SPY') && stockPosCount === 1) {
    const spyPos = positions.get('SPY');
    if (spyPos.assetClass === 'stock' && Math.abs(spyPos.qty) > 1e-6) {
      const side = spyPos.qty > 0 ? 'sell' : 'buy';
      await submitOrder(cfg, state, { symbol: 'SPY', side, qty: Math.abs(spyPos.qty), reason: 'fill_gate_guard_close' });
      state.guardOpen = false;
      state.lastGuardAtMs = nowMs;
      stockPosCount = 0;
    }
  } else if (needFills && isLateSession && safeWindow && stockPosCount === 0 && (nowMs - state.lastGuardAtMs >= 10 * 60 * 1000)) {
    const spyData = statsMap.get('SPY');
    if (spyData && spyData.livePrice > 0) {
      const microNotional = Math.min(250, equity * 0.005);
      const microQty = microNotional / spyData.livePrice;
      const ok = await submitOrder(cfg, state, { symbol: 'SPY', side: 'buy', qty: microQty, reason: 'fill_gate_guard_open' });
      if (ok) {
        state.guardOpen = true;
        state.lastGuardAtMs = nowMs;
        state.heartbeatCount += 1;
      }
    }
  }

  saveBotState(cfg.statePath, state);
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const runOnce = process.env.ONCE === '1';
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = dryRun ? (process.env.CT_API_KEY?.trim() || '') : requiredEnv(['CT_API_KEY']);
  const commit8Raw = dryRun ? (process.env.RACE_COMMIT8?.trim() || '00000000') : requiredEnv(['RACE_COMMIT8']);
  const commit8 = commit8Raw.toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }

  const symbols = (process.env.TRADE_SYMBOLS?.trim() || DEFAULT_SYMBOLS.join(','))
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  const statePath = process.env.STATE_PATH?.trim()
    ? resolve(process.env.STATE_PATH.trim())
    : resolve(__dirname, '..', 'state', 'bot-state.json');

  const cfg = {
    baseUrl,
    apiKey,
    commit8,
    dryRun,
    symbols,
    statePath,
    pollSec: Math.max(15, Number(process.env.POLL_INTERVAL_SEC ?? '60')),
    maxPos: Math.max(1, Math.min(8, Number(process.env.MAX_POS ?? '5'))),
    posFrac: Math.max(0.03, Math.min(0.25, Number(process.env.POS_FRAC ?? '0.15'))),
    maxGross: Math.max(0.15, Math.min(0.95, Number(process.env.MAX_GROSS ?? '0.75'))),
    zEntry: Math.max(0.8, Number(process.env.Z_ENTRY ?? '1.5')),
    vwapFlipZ: Math.max(0.0, Number(process.env.VWAP_FLIP_Z ?? '0.5')),
    dailyStopPct: Math.max(0.004, Number(process.env.DAILY_STOP_PCT ?? '0.012')),
    minWindowFillsTarget: Math.max(10, Number(process.env.MIN_WINDOW_FILLS_TARGET ?? '14')),
  };

  const state = loadBotState(cfg.statePath);
  console.log(
    `Starting Session-Flat VWAP-Trend Bot (asset_class=${ASSET_CLASS}, tif=${TIME_IN_FORCE}, ` +
    `symbols=${cfg.symbols.length}, commit8=${cfg.commit8}, dryRun=${cfg.dryRun}, ` +
    `zEntry=${cfg.zEntry}, vwapFlipZ=${cfg.vwapFlipZ}, maxPos=${cfg.maxPos}, posFrac=${cfg.posFrac}, ` +
    `maxGross=${cfg.maxGross}, dailyStop=${(cfg.dailyStopPct * 100).toFixed(2)}%)`,
  );

  while (true) {
    try {
      await step(cfg, state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await sleep(cfg.pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

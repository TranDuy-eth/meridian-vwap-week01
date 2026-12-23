#!/usr/bin/env node
// Session-Flat Intraday VWAP-Trend + ORB-30m / Flip-Stop Hybrid Backtester
// Evaluates exact rolling 5-day (T = 5) NYSE split MPPM(gamma = 10) on REAL 15m bars (bars-15m-60d.json)
// plus 2-year daily Open->Close structural baseline (bars-daily-2y.json).
//
// Zero lookahead guarantee:
//   - Signal at bar i is computed strictly from bars[0..i-1] of the current session
//     (and prior sessions' realized range volatility known strictly before the session opens).
//   - Entry and exit orders execute strictly at bar[i].o (next-bar open) plus half-spread slippage.
//   - Forced session-end flatten executes at the open of the final regular 15m bar
//     (15:45 ET on regular days, 12:45 ET on early-close days) so every session ends 100% flat / cash.
//   - Zero-volume closing print bars (v === 0) are excluded from signal/execution bars.
//
// Run:
//   node --no-warnings backtest/sim-week-mppm.mjs

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', '..', 'data-cache');
const INST_PATH = join(__dirname, '..', '..', 'docs-ref', 'instruments-stocks.json');

const UNIVERSE_17 = [
  'SPY', 'QQQ', 'IWM', 'NVDA', 'TSLA', 'META', 'AMZN', 'AMD', 'AVGO',
  'PLTR', 'AAPL', 'MSFT', 'GOOGL', 'MSTR', 'COIN', 'IBIT', 'GLD',
];
const UNIVERSE_15 = UNIVERSE_17.filter((s) => s !== 'MSTR' && s !== 'GLD');

const RF_DAILY = 0.00017;
const COST_LEVELS_BPS = [1.5, 3.0, 6.0]; // 1x, 2x, 4x half-spread per side

const nyFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function toNY(tsSec) {
  const parts = Object.fromEntries(nyFmt.formatToParts(new Date(tsSec * 1000)).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hm: `${parts.hour}:${parts.minute}`,
  };
}

function loadData() {
  const b15Raw = JSON.parse(readFileSync(join(DATA_DIR, 'bars-15m-60d.json'), 'utf8')).symbols;
  const bdRaw = JSON.parse(readFileSync(join(DATA_DIR, 'bars-daily-2y.json'), 'utf8')).symbols;
  const instRaw = JSON.parse(readFileSync(INST_PATH, 'utf8'));
  const shortableMap = new Map(instRaw.map((x) => [x.symbol, Boolean(x.tradable && x.shortable)]));

  const byDaySym = new Map();
  const daySet = new Set();
  for (const s of UNIVERSE_17) {
    for (const b of b15Raw[s] ?? []) {
      if (!(b.v > 0) || !(b.o > 0) || !(b.c > 0)) continue;
      const ny = toNY(b.t);
      daySet.add(ny.date);
      if (!byDaySym.has(ny.date)) byDaySym.set(ny.date, new Map());
      const dm = byDaySym.get(ny.date);
      if (!dm.has(s)) dm.set(s, []);
      dm.get(s).push({ ...b, hm: ny.hm });
    }
  }
  const days = [...daySet].sort();

  const priorVol = new Map();
  for (let di = 0; di < days.length; di++) {
    const d = days[di];
    for (const s of UNIVERSE_17) {
      const look = [];
      for (let k = Math.max(0, di - 10); k < di; k++) {
        const bs = byDaySym.get(days[k])?.get(s);
        if (!bs || bs.length < 6) continue;
        const hi = Math.max(...bs.map((x) => x.h));
        const lo = Math.min(...bs.map((x) => x.l));
        look.push((hi - lo) / bs[0].o);
      }
      const avgRange = look.length >= 2 ? look.reduce((a, b) => a + b, 0) / look.length : 0.022;
      priorVol.set(`${d}:${s}`, Math.max(0.006, avgRange));
    }
  }

  return { days, byDaySym, priorVol, bdRaw, shortableMap };
}

function calcMppm(rets, gamma = 10, rf = RF_DAILY) {
  const T = rets.length;
  if (T === 0) return 0;
  let sumG = 0;
  for (let i = 0; i < T; i++) {
    const r = rets[i];
    if (1 + r <= 0) return -100;
    sumG += Math.pow((1 + r) / (1 + rf), 1 - gamma);
  }
  return (252 / (1 - gamma)) * Math.log(sumG / T);
}

function computeStats(dayRets, fillsPerDay, lRets = [], sRets = [], stopDays = 0, lockDays = 0) {
  const T = dayRets.length;
  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const median = (xs) => {
    if (!xs.length) return 0;
    const s = [...xs].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const sd = (xs) => {
    if (xs.length < 2) return 0;
    const m = mean(xs);
    return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
  };

  const mu = mean(dayRets);
  const sigma = sd(dayRets);
  const sharpe = sigma > 0 ? (mu / sigma) * Math.sqrt(252) : 0;
  const totalRet = dayRets.reduce((a, r) => a * (1 + r), 1) - 1;

  let eq = 1;
  let pk = 1;
  let maxDd = 0;
  for (const r of dayRets) {
    eq *= 1 + r;
    if (eq > pk) pk = eq;
    const dd = (pk - eq) / pk;
    if (dd > maxDd) maxDd = dd;
  }

  const rollMppm10 = [];
  const rollMppm3 = [];
  const rollDd = [];
  for (let i = 0; i <= T - 5; i++) {
    const win = dayRets.slice(i, i + 5);
    rollMppm10.push(calcMppm(win, 10));
    rollMppm3.push(calcMppm(win, 3));
    let we = 1;
    let wp = 1;
    let wd = 0;
    for (const r of win) {
      we *= 1 + r;
      if (we > wp) wp = we;
      wd = Math.max(wd, (wp - we) / wp);
    }
    rollDd.push(wd);
  }

  const h1Ret = dayRets.slice(0, Math.floor(T / 2)).reduce((a, r) => a * (1 + r), 1) - 1;
  const h2Ret = dayRets.slice(Math.floor(T / 2)).reduce((a, r) => a * (1 + r), 1) - 1;
  const lTot = lRets.reduce((a, r) => a * (1 + r), 1) - 1;
  const sTot = sRets.reduce((a, r) => a * (1 + r), 1) - 1;

  return {
    days: T,
    windows: rollMppm10.length,
    totalRet,
    h1Ret,
    h2Ret,
    longRet: lTot,
    shortRet: sTot,
    sharpe,
    maxDd,
    worst5dDd: Math.max(...rollDd),
    meanMppm10: mean(rollMppm10),
    medMppm10: median(rollMppm10),
    meanMppm3: mean(rollMppm3),
    posWinPct: (rollMppm10.filter((x) => x > 0).length / rollMppm10.length) * 100,
    worstMppm10: Math.min(...rollMppm10),
    bestMppm10: Math.max(...rollMppm10),
    fillsPerWeek: fillsPerDay * 5,
    stopDays,
    lockDays,
  };
}

function simulate(data, cfg, costBps = 1.5, skipSym = null) {
  const { days, byDaySym, priorVol, shortableMap } = data;
  const cost = costBps / 10000;
  const syms = (cfg.universe ?? UNIVERSE_15).filter((s) => s !== skipSym);
  const dayRets = [];
  const lRets = [];
  const sRets = [];
  let totalFills = 0;
  let stopDays = 0;
  let lockDays = 0;

  for (let di = 0; di < days.length; di++) {
    const d = days[di];
    const dm = byDaySym.get(d);
    const avail = syms.filter((s) => (dm.get(s)?.length ?? 0) >= 8);
    if (avail.length < 5) {
      dayRets.push(0);
      lRets.push(0);
      sRets.push(0);
      continue;
    }

    const barCount = Math.min(...avail.map((s) => dm.get(s).length));
    const flatIdx = barCount - 1;
    const isEarlyClose = barCount <= 16;

    const orBars = cfg.orBars ?? 2;
    const orHigh = new Map();
    const orLow = new Map();
    for (const s of avail) {
      const bars = dm.get(s);
      let hi = -Infinity;
      let lo = Infinity;
      for (let k = 0; k < Math.min(orBars, bars.length); k++) {
        if (bars[k].h > hi) hi = bars[k].h;
        if (bars[k].l < lo) lo = bars[k].l;
      }
      orHigh.set(s, hi);
      orLow.set(s, lo);
    }

    const pos = new Map();
    const enteredToday = new Set();
    let realizedPnl = 0;
    let longLegPnl = 0;
    let shortLegPnl = 0;
    let totalCostPaid = 0;
    let dayHalted = false;
    let dayLocked = false;
    let dayPeakEq = 1.0;
    let fillsToday = 0;

    const cumPV = new Map(avail.map((s) => [s, 0]));
    const cumP2V = new Map(avail.map((s) => [s, 0]));
    const cumV = new Map(avail.map((s) => [s, 0]));

    const minStartBar = cfg.startBar ?? 4;
    const latestEntryOffset = isEarlyClose ? (cfg.earlyCutoffOffset ?? 2) : (cfg.entryCutoffOffset ?? 3);
    const maxEntryBar = Math.max(minStartBar + 1, flatIdx - latestEntryOffset);
    const maxPos = cfg.maxPos ?? 5;
    const maxGross = cfg.maxGross ?? 0.75;

    const currentGross = () => {
      let g = 0;
      for (const p of pos.values()) g += p.notional;
      return g;
    };

    const closePosition = (s, px) => {
      const p = pos.get(s);
      if (!p) return;
      const grossPnl = p.notional * p.dir * ((px - p.entry) / p.entry);
      const fee = p.notional * cost;
      realizedPnl += grossPnl;
      totalCostPaid += fee;
      if (p.dir > 0) longLegPnl += grossPnl - 2 * fee;
      else shortLegPnl += grossPnl - 2 * fee;
      pos.delete(s);
      fillsToday++;
    };

    const markEquity = (barIdx) => {
      let unreal = 0;
      for (const [s, p] of pos) {
        const px = dm.get(s)[barIdx].o;
        unreal += p.notional * p.dir * ((px - p.entry) / p.entry);
      }
      return 1.0 + realizedPnl + unreal - totalCostPaid;
    };

    for (let i = 0; i < flatIdx; i++) {
      if (i > 0) {
        for (const s of avail) {
          const b = dm.get(s)[i - 1];
          const typ = (b.h + b.l + b.c) / 3;
          cumPV.set(s, cumPV.get(s) + typ * b.v);
          cumP2V.set(s, cumP2V.get(s) + typ * typ * b.v);
          cumV.set(s, cumV.get(s) + b.v);
        }
      }

      if (i < minStartBar) continue;

      const eqNow = markEquity(i);
      if (eqNow > dayPeakEq) dayPeakEq = eqNow;

      if (cfg.dailyStopPct && !dayHalted && eqNow - 1.0 <= -cfg.dailyStopPct) {
        for (const s of [...pos.keys()]) closePosition(s, dm.get(s)[i].o);
        dayHalted = true;
        stopDays++;
        continue;
      }

      if (cfg.profitLockArmPct && !dayLocked) {
        const gainFromOpen = dayPeakEq - 1.0;
        if (gainFromOpen >= cfg.profitLockArmPct && eqNow - 1.0 <= gainFromOpen * (cfg.profitLockKeep ?? 0.60)) {
          for (const s of [...pos.keys()]) closePosition(s, dm.get(s)[i].o);
          dayLocked = true;
          dayHalted = true;
          lockDays++;
          continue;
        }
      }

      if (dayHalted) continue;

      // Per-position exit rules strictly from bar[i-1].c
      for (const s of [...pos.keys()]) {
        const p = pos.get(s);
        const bars = dm.get(s);
        const prev = bars[i - 1];
        const vv = cumV.get(s);
        const vw = vv > 0 ? cumPV.get(s) / vv : prev.c;
        const sd = vv > 0 ? Math.sqrt(Math.max(1e-10, cumP2V.get(s) / vv - vw * vw)) : prev.c * 0.005;
        const z = (prev.c - vw) / sd;
        const fav = p.dir * ((prev.c - p.entry) / p.entry);
        if (fav > p.peakFav) p.peakFav = fav;

        let shouldExit = false;
        if (typeof cfg.vwapCrossStopZ === 'number') {
          if ((p.dir > 0 && z < -cfg.vwapCrossStopZ) || (p.dir < 0 && z > cfg.vwapCrossStopZ)) shouldExit = true;
        }
        if (cfg.orbMidStop) {
          const mid = (orHigh.get(s) + orLow.get(s)) / 2;
          if ((p.dir > 0 && prev.c < mid) || (p.dir < 0 && prev.c > mid)) shouldExit = true;
        }
        if (cfg.mode === 'vwap_fade' && ((p.dir > 0 && z >= 0) || (p.dir < 0 && z <= 0))) {
          shouldExit = true;
        }
        if (shouldExit) closePosition(s, bars[i].o);
      }

      if (i > maxEntryBar || pos.size >= maxPos) continue;

      // Breadth metrics from bar[i-1]
      let aboveVwap = 0;
      const symState = new Map();
      for (const s of avail) {
        const bars = dm.get(s);
        const prev = bars[i - 1];
        const vv = cumV.get(s);
        if (vv <= 0) continue;
        const vw = cumPV.get(s) / vv;
        const sd = Math.sqrt(Math.max(1e-10, cumP2V.get(s) / vv - vw * vw));
        const z = (prev.c - vw) / sd;
        const pVol = priorVol.get(`${d}:${s}`) ?? 0.02;
        if (prev.c > vw) aboveVwap++;
        symState.set(s, { z, vw, sd, prev, pVol });
      }
      const breadthUp = aboveVwap / avail.length;

      const candidates = [];
      for (const s of avail) {
        if (pos.has(s) || enteredToday.has(s)) continue;
        const st = symState.get(s);
        if (!st) continue;
        const { z, prev, pVol } = st;
        const hi = orHigh.get(s);
        const lo = orLow.get(s);
        const canShort = shortableMap.get(s) ?? false;

        let dir = 0;
        let score = 0;

        if (cfg.mode === 'orb_only') {
          if (prev.c > hi) dir = 1;
          else if (prev.c < lo && canShort) dir = -1;
          score = Math.abs(z);
        } else if (cfg.mode === 'vwap_fade') {
          if (z < -(cfg.zEntry ?? 1.8)) dir = 1;
          else if (z > (cfg.zEntry ?? 1.8) && canShort) dir = -1;
          score = Math.abs(z);
        } else if (cfg.mode === 'vwap_trend_naive') {
          if (z > (cfg.zEntry ?? 1.5)) dir = 1;
          else if (z < -(cfg.zEntry ?? 1.5) && canShort) dir = -1;
          score = avail.length - avail.indexOf(s);
        } else if (cfg.mode === 'vwap_trend_hybrid') {
          const zTh = cfg.zEntry ?? 1.5;
          if (z >= zTh && (!cfg.requireOrb || prev.c > hi)) dir = 1;
          else if (z <= -zTh && canShort && (!cfg.requireOrb || prev.c < lo)) dir = -1;
          if (dir !== 0 && cfg.candleConfirm) {
            if ((dir > 0 && prev.c < prev.o) || (dir < 0 && prev.c > prev.o)) dir = 0;
          }
          if (dir !== 0 && cfg.breadthFilter) {
            if (dir > 0 && breadthUp < cfg.minBreadthLong) dir = 0;
            if (dir < 0 && breadthUp > cfg.maxBreadthShort) dir = 0;
          }
          score = Math.abs(z);
        }

        if (dir !== 0) candidates.push({ s, dir, score, pVol, z });
      }

      candidates.sort((a, b) => b.score - a.score);

      for (const c of candidates) {
        if (pos.size >= maxPos) break;
        const grossNow = currentGross();
        if (grossNow >= maxGross - 0.01) break;
        const px = dm.get(c.s)[i].o;

        let notional = cfg.posFrac ?? 0.15;
        if (cfg.volParity) {
          const raw = (cfg.targetPosVol ?? 0.0032) / Math.max(0.006, c.pVol);
          notional = Math.min(cfg.maxPosFrac ?? 0.18, Math.max(cfg.minPosFrac ?? 0.06, raw));
        }
        notional = Math.min(notional, maxGross - grossNow);
        if (notional < 0.03) continue;

        totalCostPaid += notional * cost;
        pos.set(c.s, {
          dir: c.dir,
          notional,
          entry: px,
          peakFav: 0,
        });
        enteredToday.add(c.s);
        fillsToday++;
      }
    }

    // Mandatory session-end flatten (100% cash overnight!)
    for (const s of [...pos.keys()]) {
      closePosition(s, dm.get(s)[flatIdx].o);
    }

    dayRets.push(realizedPnl - totalCostPaid);
    lRets.push(longLegPnl);
    sRets.push(shortLegPnl);
    totalFills += fillsToday;
  }

  return {
    stats: computeStats(dayRets, totalFills / days.length, lRets, sRets, stopDays, lockDays),
    dayRets,
  };
}

function runDaily2yBaseline(data, costBps = 1.5) {
  const { bdRaw } = data;
  const cost = costBps / 10000;
  const n = bdRaw.SPY.length;

  const evalStrat = (name, fn) => {
    const rets = [];
    let fills = 0;
    for (let i = 20; i < n; i++) {
      const picks = fn(i);
      let r = 0;
      for (const p of picks) {
        const b = bdRaw[p.sym][i];
        r += p.w * ((b.c - b.o) / b.o) - Math.abs(p.w) * 2 * cost;
        fills += 2;
      }
      rets.push(r);
    }
    return { name, ...computeStats(rets, fills / (n - 20)) };
  };

  const c2cRets = [];
  for (let i = 20; i < n; i++) {
    c2cRets.push((bdRaw.SPY[i].c - bdRaw.SPY[i - 1].c) / bdRaw.SPY[i - 1].c);
  }
  const spyBh = { name: '2Y SPY Buy&Hold (incl. overnight)', ...computeStats(c2cRets, 0) };
  const spyOC = evalStrat('2Y SPY Open->Close (session-flat)', () => [{ sym: 'SPY', w: 0.75 }]);
  const eqBasketOC = evalStrat('2Y 15-Sym Equal-Wt O->C', () =>
    UNIVERSE_15.map((s) => ({ sym: s, w: 0.75 / UNIVERSE_15.length })),
  );
  const gapCont = evalStrat('2Y Gap-Cont L/S (|gap|>0.5%)', (i) => {
    const out = [];
    for (const s of UNIVERSE_15) {
      const g = (bdRaw[s][i].o - bdRaw[s][i - 1].c) / bdRaw[s][i - 1].c;
      if (g > 0.005) out.push({ sym: s, w: 0.12 });
      else if (g < -0.005) out.push({ sym: s, w: -0.12 });
    }
    const gross = out.reduce((a, x) => a + Math.abs(x.w), 0);
    if (gross > 0.75) out.forEach((x) => (x.w *= 0.75 / gross));
    return out;
  });
  const priorRev = evalStrat('2Y Prior-Day Rev L/S O->C', (i) => {
    const sc = UNIVERSE_15.map((s) => ({ s, r: (bdRaw[s][i - 1].c - bdRaw[s][i - 1].o) / bdRaw[s][i - 1].o }))
      .sort((a, b) => a.r - b.r);
    const out = [];
    for (let k = 0; k < 3; k++) out.push({ sym: sc[k].s, w: 0.12 });
    for (let k = sc.length - 3; k < sc.length; k++) out.push({ sym: sc[k].s, w: -0.12 });
    return out;
  });

  const nyDate = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(ts * 1000));
  const holGap = [];
  const holOC = [];
  for (let i = 1; i < n; i++) {
    const d = nyDate(bdRaw.SPY[i].t);
    if ((d >= '2024-12-23' && d <= '2024-12-31') || (d >= '2025-12-23' && d <= '2025-12-31')) {
      holGap.push((bdRaw.SPY[i].o - bdRaw.SPY[i - 1].c) / bdRaw.SPY[i - 1].c);
      holOC.push((bdRaw.SPY[i].c - bdRaw.SPY[i].o) / bdRaw.SPY[i].o);
    }
  }
  const meanBps = (xs) => (xs.reduce((a, b) => a + b, 0) / xs.length) * 1e4;

  return {
    baselines: [spyBh, spyOC, eqBasketOC, gapCont, priorRev],
    holidayStats: { days: holGap.length, avgGapBps: meanBps(holGap), avgOCBps: meanBps(holOC) },
  };
}

const ITERATIONS = [
  {
    id: 'iter-01',
    name: 'ORB-30m L/S baseline',
    note: 'Pure 30m ORB breakout L/S, hold EOD, zero overnight',
    cfg: { mode: 'orb_only', orBars: 2, startBar: 2, maxPos: 5, maxGross: 0.75, posFrac: 0.15, universe: UNIVERSE_17 },
  },
  {
    id: 'iter-02',
    name: 'VWAP-Fade z=1.8 control',
    note: 'Naive mean-reversion fade of 1.8s VWAP dislocations (falsified)',
    cfg: { mode: 'vwap_fade', zEntry: 1.8, startBar: 3, maxPos: 5, maxGross: 0.75, posFrac: 0.15, universe: UNIVERSE_17 },
  },
  {
    id: 'iter-03',
    name: 'VWAP-Trend z=1.5 naive order',
    note: 'Follow sustained VWAP breakouts |z|>=1.5 (ticker-order baseline)',
    cfg: { mode: 'vwap_trend_naive', zEntry: 1.5, startBar: 3, maxPos: 5, maxGross: 0.75, posFrac: 0.15, universe: UNIVERSE_17 },
  },
  {
    id: 'iter-04',
    name: 'VWAP-Trend ranked |z| + 15-sym',
    note: 'Cross-sectional |z| ranking (removes ticker bias), drop MSTR/GLD',
    cfg: { mode: 'vwap_trend_hybrid', zEntry: 1.5, startBar: 3, maxPos: 5, maxGross: 0.75, posFrac: 0.15, universe: UNIVERSE_15 },
  },
  {
    id: 'iter-05',
    name: '+ Wait 60m (skip open whipsaw)',
    note: 'Start entries at 10:30 ET (bar 4) after VWAP stabilizes',
    cfg: { mode: 'vwap_trend_hybrid', zEntry: 1.5, startBar: 4, maxPos: 5, maxGross: 0.75, posFrac: 0.15, universe: UNIVERSE_15 },
  },
  {
    id: 'iter-06',
    name: '+ ORB-30m filter ablation',
    note: 'Requiring close outside 30m OR hurts late entries (reverted)',
    cfg: { mode: 'vwap_trend_hybrid', zEntry: 1.5, startBar: 4, orBars: 2, requireOrb: true, maxPos: 5, maxGross: 0.75, posFrac: 0.15, universe: UNIVERSE_15 },
  },
  {
    id: 'iter-07',
    name: '+ VWAP-flip stop z=0.0',
    note: 'Cut reversed positions at session VWAP cross (DD drops sharply)',
    cfg: { mode: 'vwap_trend_hybrid', zEntry: 1.5, startBar: 4, vwapCrossStopZ: 0.0, maxPos: 5, maxGross: 0.75, posFrac: 0.15, universe: UNIVERSE_15 },
  },
  {
    id: 'iter-08',
    name: '+ VWAP-flip hysteresis z=0.3',
    note: '0.3s buffer across VWAP prevents noise whipsaw while cutting losers',
    cfg: { mode: 'vwap_trend_hybrid', zEntry: 1.5, startBar: 4, vwapCrossStopZ: 0.3, maxPos: 5, maxGross: 0.75, posFrac: 0.15, universe: UNIVERSE_15 },
  },
  {
    id: 'iter-09',
    name: '+ VWAP-flip hysteresis z=0.5',
    note: '0.5s buffer across VWAP cuts turnover & lifts MPPM10 across 1x/2x/4x',
    cfg: { mode: 'vwap_trend_hybrid', zEntry: 1.5, startBar: 4, vwapCrossStopZ: 0.5, maxPos: 5, maxGross: 0.75, posFrac: 0.15, universe: UNIVERSE_15 },
  },
  {
    id: 'iter-10',
    name: '+ Candle confirm & DD stop -1.2%',
    note: 'Add safety daily equity stop -1.2% + candle direction check',
    cfg: { mode: 'vwap_trend_hybrid', zEntry: 1.5, startBar: 4, vwapCrossStopZ: 0.5, candleConfirm: true, dailyStopPct: 0.012, maxPos: 5, maxGross: 0.75, posFrac: 0.15, universe: UNIVERSE_15 },
  },
  {
    id: 'iter-11',
    name: '+ Vol-parity sizing (MPPM-10)',
    note: 'Inverse prior-10d range sizing cuts left-tail DD for gamma=10',
    cfg: { mode: 'vwap_trend_hybrid', zEntry: 1.5, startBar: 4, vwapCrossStopZ: 0.5, dailyStopPct: 0.012, volParity: true, targetPosVol: 0.0032, minPosFrac: 0.06, maxPosFrac: 0.18, maxPos: 5, maxGross: 0.75, universe: UNIVERSE_15 },
  },
  {
    id: 'iter-12',
    name: '+ Profit-lock arm +1.4% keep 65%',
    note: 'Protect intraday winning days without capping trend winners early',
    cfg: { mode: 'vwap_trend_hybrid', zEntry: 1.5, startBar: 4, vwapCrossStopZ: 0.5, dailyStopPct: 0.012, profitLockArmPct: 0.014, profitLockKeep: 0.65, maxPos: 5, maxGross: 0.75, posFrac: 0.15, universe: UNIVERSE_15 },
  },
];

function fmtPct(v) {
  return `${(v * 100).toFixed(2)}%`;
}

function main() {
  const data = loadData();
  console.log(`Loaded ${data.days.length} NYSE 15m sessions (${data.days[0]} .. ${data.days[data.days.length - 1]}) and ${data.bdRaw.SPY.length} daily bars.`);

  const tsvHeader = [
    'iter', 'name', 'ret_60d_1x', 'h1_ret', 'h2_ret', 'long_leg', 'short_leg',
    'sharpe_1x', 'max_dd_1x', 'mppm10_mean_1x', 'mppm10_med_1x', 'pos_win_pct_1x', 'worst_5d_1x',
    'mppm10_mean_2x', 'mppm10_mean_4x', 'fills_per_wk', 'stop_days', 'lock_days', 'decision', 'note',
  ].join('\t');
  const tsvRows = [tsvHeader];

  let bestIdx = 0;
  let bestScore = -Infinity;
  const results = [];

  console.log('\n=== AUTORESEARCH ITERATIONS (rolling 5d MPPM(gamma=10), strict next-bar open execution) ===');
  for (let i = 0; i < ITERATIONS.length; i++) {
    const it = ITERATIONS[i];
    const r1 = simulate(data, it.cfg, 1.5);
    const r2 = simulate(data, it.cfg, 3.0);
    const r4 = simulate(data, it.cfg, 6.0);
    const s1 = r1.stats;
    const s2 = r2.stats;
    const s4 = r4.stats;

    const composite = 0.45 * s1.meanMppm10 + 0.35 * s2.meanMppm10 + 0.20 * s4.meanMppm10 - 0.5 * s1.maxDd;
    const decision = composite > bestScore ? 'KEEP' : 'NOTE';
    if (composite > bestScore) {
      bestScore = composite;
      bestIdx = i;
    }

    results.push({ it, s1, s2, s4, composite, decision, r1 });
    tsvRows.push([
      it.id, it.name,
      (s1.totalRet * 100).toFixed(2), (s1.h1Ret * 100).toFixed(2), (s1.h2Ret * 100).toFixed(2),
      (s1.longRet * 100).toFixed(2), (s1.shortRet * 100).toFixed(2),
      s1.sharpe.toFixed(3), (s1.maxDd * 100).toFixed(2),
      s1.meanMppm10.toFixed(4), s1.medMppm10.toFixed(4), s1.posWinPct.toFixed(1), s1.worstMppm10.toFixed(4),
      s2.meanMppm10.toFixed(4), s4.meanMppm10.toFixed(4),
      s1.fillsPerWeek.toFixed(1), s1.stopDays, s1.lockDays, decision, it.note,
    ].join('\t'));

    console.log(
      `${it.id} | ${it.name.padEnd(32)} | ret:${fmtPct(s1.totalRet).padStart(7)} H1:${fmtPct(s1.h1Ret).padStart(6)} H2:${fmtPct(s1.h2Ret).padStart(6)} | ` +
      `Sh:${s1.sharpe.toFixed(2).padStart(5)} DD:${fmtPct(s1.maxDd).padStart(6)} | ` +
      `MP10 1x:${s1.meanMppm10.toFixed(3).padStart(6)} 2x:${s2.meanMppm10.toFixed(3).padStart(6)} 4x:${s4.meanMppm10.toFixed(3).padStart(6)} | ` +
      `pos:${s1.posWinPct.toFixed(0).padStart(3)}% wrst:${s1.worstMppm10.toFixed(2).padStart(5)} f/w:${s1.fillsPerWeek.toFixed(0).padStart(3)} [${decision}]`,
    );
  }

  mkdirSync(__dirname, { recursive: true });
  writeFileSync(join(__dirname, 'results.tsv'), tsvRows.join('\n') + '\n', 'utf8');

  const winner = results[bestIdx];
  const baseCfg = winner.it.cfg;
  console.log(`\n=== SELECTED WINNER: ${winner.it.id} (${winner.it.name}) ===`);
  console.log(`Config: ${JSON.stringify(baseCfg)}`);
  for (const bps of COST_LEVELS_BPS) {
    const r = simulate(data, baseCfg, bps);
    const s = r.stats;
    console.log(
      `  Cost ${bps.toFixed(1)}bp/side (${(bps / 1.5).toFixed(0)}x): ret=${fmtPct(s.totalRet)}, Sharpe=${s.sharpe.toFixed(2)}, ` +
      `maxDD=${fmtPct(s.maxDd)}, worst5dDD=${fmtPct(s.worst5dDd)}, ` +
      `meanMPPM10=${s.meanMppm10.toFixed(4)}, medMPPM10=${s.medMppm10.toFixed(4)}, meanMPPM3=${s.meanMppm3.toFixed(4)}, ` +
      `posWin=${s.posWinPct.toFixed(1)}% (${Math.round((s.posWinPct / 100) * s.windows)}/${s.windows}), ` +
      `worst5d=${s.worstMppm10.toFixed(4)}, best5d=${s.bestMppm10.toFixed(4)}, fills/wk=${s.fillsPerWeek.toFixed(1)}, ` +
      `L=${fmtPct(s.longRet)} S=${fmtPct(s.shortRet)}, H1=${fmtPct(s.h1Ret)} H2=${fmtPct(s.h2Ret)}`,
    );
  }

  // +/-15% Parameter Plateau Check (1x, 2x, and 4x!)
  console.log('\n=== +/-15% PARAMETER PLATEAU CHECK (1x=1.5bp, 2x=3.0bp, 4x=6.0bp) ===');
  const perturbations = [];
  const scaleParam = (key, mult, minVal = null, maxVal = null) => {
    if (typeof baseCfg[key] !== 'number') return;
    let v = baseCfg[key] * mult;
    if (minVal !== null) v = Math.max(minVal, v);
    if (maxVal !== null) v = Math.min(maxVal, v);
    perturbations.push({ label: `${key} ${mult > 1 ? '+15%' : '-15%'} (${v.toFixed(3)})`, cfg: { ...baseCfg, [key]: v } });
  };
  scaleParam('zEntry', 0.85, 0.8);
  scaleParam('zEntry', 1.15, 0.8);
  scaleParam('vwapCrossStopZ', 0.85, 0.0);
  scaleParam('vwapCrossStopZ', 1.15, 0.0);
  scaleParam('posFrac', 0.85, 0.05, 0.25);
  scaleParam('posFrac', 1.15, 0.05, 0.25);
  scaleParam('maxGross', 0.85, 0.30, 0.95);
  scaleParam('maxGross', 1.15, 0.30, 0.95);
  scaleParam('dailyStopPct', 0.85, 0.005);
  scaleParam('dailyStopPct', 1.15, 0.005);
  scaleParam('profitLockArmPct', 0.85, 0.005);
  scaleParam('profitLockArmPct', 1.15, 0.005);
  perturbations.push({ label: `maxPos -1 (${baseCfg.maxPos - 1})`, cfg: { ...baseCfg, maxPos: baseCfg.maxPos - 1 } });
  perturbations.push({ label: `maxPos +1 (${baseCfg.maxPos + 1})`, cfg: { ...baseCfg, maxPos: baseCfg.maxPos + 1 } });
  perturbations.push({ label: `startBar=3 (45m)`, cfg: { ...baseCfg, startBar: 3 } });
  perturbations.push({ label: `startBar=5 (75m)`, cfg: { ...baseCfg, startBar: 5 } });

  let pass1x = 0;
  let pass2x = 0;
  let pass4x = 0;
  for (const p of perturbations) {
    const s1 = simulate(data, p.cfg, 1.5).stats;
    const s2 = simulate(data, p.cfg, 3.0).stats;
    const s4 = simulate(data, p.cfg, 6.0).stats;
    const ok1 = s1.meanMppm10 > 0;
    const ok2 = s2.meanMppm10 > 0;
    const ok4 = s4.meanMppm10 > 0;
    if (ok1) pass1x++;
    if (ok2) pass2x++;
    if (ok4) pass4x++;
    console.log(
      `  ${p.label.padEnd(32)} | ret:${fmtPct(s1.totalRet).padStart(7)} | 1x:${s1.meanMppm10.toFixed(3).padStart(6)}(${ok1 ? 'OK' : 'NO'}) | ` +
      `2x:${s2.meanMppm10.toFixed(3).padStart(6)}(${ok2 ? 'OK' : 'NO'}) | 4x:${s4.meanMppm10.toFixed(3).padStart(6)}(${ok4 ? 'OK' : 'NO'})`,
    );
  }
  console.log(
    `Plateau pass rate: 1x=${pass1x}/${perturbations.length} (${((pass1x / perturbations.length) * 100).toFixed(1)}%), ` +
    `2x=${pass2x}/${perturbations.length} (${((pass2x / perturbations.length) * 100).toFixed(1)}%), ` +
    `4x=${pass4x}/${perturbations.length} (${((pass4x / perturbations.length) * 100).toFixed(1)}%)`,
  );

  // Leave-one-symbol-out check (prove no single stock drives returns!)
  console.log('\n=== LEAVE-ONE-SYMBOL-OUT CHECK (1.5bp/side) ===');
  let losoMin = Infinity;
  let losoMinSym = '';
  let losoPass = 0;
  for (const sym of baseCfg.universe) {
    const s = simulate(data, baseCfg, 1.5, sym).stats;
    if (s.meanMppm10 > 0) losoPass++;
    if (s.meanMppm10 < losoMin) {
      losoMin = s.meanMppm10;
      losoMinSym = sym;
    }
  }
  console.log(`  LOSO pass: ${losoPass}/${baseCfg.universe.length} symbols positive MPPM10; worst omitting ${losoMinSym}: MPPM10=${losoMin.toFixed(4)}`);

  // Non-overlapping 5-day block returns
  console.log('\n=== NON-OVERLAPPING 5-DAY WEEKLY BLOCKS (1.5bp/side) ===');
  for (let i = 0; i + 5 <= data.days.length; i += 5) {
    const win = winner.r1.dayRets.slice(i, i + 5);
    const wRet = win.reduce((a, r) => a * (1 + r), 1) - 1;
    const wMppm = calcMppm(win, 10);
    console.log(`  ${data.days[i]}..${data.days[i + 4]} | ret=${fmtPct(wRet).padStart(7)} | MPPM10=${wMppm.toFixed(4).padStart(7)}`);
  }

  // Early-close sanity check (2026-11-27 Black Friday)
  const ecIdx = data.days.indexOf('2026-11-27');
  if (ecIdx >= 0) {
    console.log(`\n=== EARLY-CLOSE SANITY CHECK (2026-11-27 Black Friday, 13:00 ET close) ===`);
    console.log(`  Simulated return: ${fmtPct(winner.r1.dayRets[ecIdx])} (flattened 100% cash at 12:45 ET open)`);
  }

  // 2Y daily baseline comparison
  console.log('\n=== 2-YEAR DAILY BASELINE CHECK (bars-daily-2y.json, 480 O->C sessions, 1.5bp/side) ===');
  const d2y = runDaily2yBaseline(data, 1.5);
  for (const b of d2y.baselines) {
    console.log(
      `  ${b.name.padEnd(34)} | ret:${fmtPct(b.totalRet).padStart(7)} | Sh:${b.sharpe.toFixed(2).padStart(5)} | DD:${fmtPct(b.maxDd).padStart(6)} | ` +
      `MPPM10:${b.meanMppm10.toFixed(4).padStart(7)} | pos:${b.posWinPct.toFixed(1).padStart(5)}% | wrst5d:${b.worstMppm10.toFixed(2).padStart(6)}`,
    );
  }
  console.log(
    `  Late-Dec Holiday SPY (2024+2025, n=${d2y.holidayStats.days}): avg overnight gap = ${d2y.holidayStats.avgGapBps.toFixed(1)} bps, avg intraday O->C = ${d2y.holidayStats.avgOCBps.toFixed(1)} bps`,
  );

  const summary = {
    selectedIteration: winner.it.id,
    selectedName: winner.it.name,
    selectedConfig: baseCfg,
    costStress: Object.fromEntries(COST_LEVELS_BPS.map((bps) => [`${bps}bp`, simulate(data, baseCfg, bps).stats])),
    plateau: { total: perturbations.length, pass1x, pass2x, pass4x },
    loso: { total: baseCfg.universe.length, pass: losoPass, worstOmitted: losoMinSym, worstMppm10: losoMin },
    daily2yHoliday: d2y.holidayStats,
  };
  writeFileSync(join(__dirname, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  console.log('\nWrote backtest/results.tsv and backtest/summary.json');
}

main();

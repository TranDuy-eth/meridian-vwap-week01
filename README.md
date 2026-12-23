# Session-Flat Intraday VWAP-Trend Hybrid (`predicted-stocks-week-01`)

[![predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/competitions/predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/TranDuy-eth/meridian-vwap-week01/rank.svg)](https://make.fun/competitions/predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/TranDuy-eth/meridian-vwap-week01/reward.svg)](https://make.fun/competitions/predicted-stocks-week-01)

Autonomous, **zero-dependency Node 22** US equities trading bot for [make.fun `predicted-stocks-week-01`](https://make.fun/competitions/predicted-stocks-week-01) (Witnessed Ghost League, 5 regular NYSE sessions: Wed Dec 23, Thu Dec 24 early close 13:00 ET, Mon Dec 28, Tue Dec 29, and Wed Dec 30 2026; deadline `2026-12-30T22:13:00Z`).

## Strategy Thesis: Zero Overnight Gap + Intraday VWAP Trend Continuation

Christmas week includes a **3.5-day closed gap** from Thu Dec 24 `13:00 ET` to Mon Dec 28 `09:30 ET`, plus historically choppy, gap-prone year-end opens. Over the exact late-December week across 2024 and 2025 (`n = 11` SPY sessions), the average overnight gap was **`-19.5 bps/night`**, whereas average intraday open-to-close return was **`+2.6 bps/day`**.

This strategy eliminates overnight and holiday gap risk completely by staying **100% flat / cash** between sessions:

1. **Universe (15 liquid US stocks & ETFs, all verified `tradable: true`, `shortable: true`, `asset_class: "stock"`):**
   `SPY, QQQ, IWM, NVDA, TSLA, META, AMZN, AMD, AVGO, PLTR, AAPL, MSFT, GOOGL, COIN, IBIT` (outliers `MSTR` and `GLD` excluded after empirical testing).
2. **Warmup (first 60m, `09:30–10:30 ET`):** Wait for regular-session VWAP and its volume-weighted standard deviation to stabilize.
3. **Signal (`iter-09`, selected via 12-iteration autoresearch):**
   - Cross-sectionally rank qualifying stocks by `|z|` where `z = (close - vwap) / vwap_std`.
   - Go **long** when `z >= +1.5`, go **short** when `z <= -1.5` (institutional flow continuation).
   - Empirical falsification confirmed that fading extreme VWAP dislocations (`z = +/-1.8`) loses severely (`-17.84%`, Sharpe `-5.61`, `MPPM(10) = -1.026`).
4. **Exit & Risk Control (`MPPM(gamma = 10)` tuned):**
   - **VWAP-flip hysteresis stop (`z = -/+0.5`):** cut broken trends once price crosses 0.5 standard deviations through VWAP while avoiding noise whipsaws at zero.
   - **Position limits:** `maxPos = 5`, `posFrac = 0.15`, `maxGross = 0.75`, max 1 entry per symbol per session.
   - **Daily circuit breaker:** `-1.2%` intraday equity drawdown stop flattens all open stock positions and halts entries for the session.
   - **Mandatory session-end flatten:** flatten all stock positions 10 minutes before close (`12:50 ET` / `17:50 UTC` on Thu Dec 24 early close; `15:50 ET` / `20:50 UTC` on regular sessions).

## Backtest Results (Real 15m Bars, Zero Lookahead, Next-Bar Open Execution)

Evaluated on 60 NYSE trading days (`2026-09-29` through `2026-12-22`, 1,544 real 15m bars per symbol; 56 rolling 5-day windows) using the exact competition metric:

`MPPM(10) = -(252 / 9) * ln((1 / 5) * sum_{t=1..5} ((1 + r_t) / (1 + 0.00017))^-9)`

| Half-Spread Cost / Side | 60d Return | H1 / H2 Split | Ann. Sharpe | Max DD | Mean 5d MPPM(10) | Median 5d MPPM(10) | % Positive 5d Windows | Worst 5d MPPM(10) | Fills / Week |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **1.5 bp (1x)** | **+13.30%** | +4.12% / +8.82% | **4.08** | **1.66%** | **+0.5244** | +0.3649 | **71.4% (40/56)** | -0.8151 | 75.2 |
| **3.0 bp (2x)** | **+11.02%** | +3.02% / +7.76% | **3.41** | **1.75%** | **+0.4400** | +0.2796 | **66.1% (37/56)** | -0.9040 | 75.2 |
| **6.0 bp (4x)** | **+6.61%** | +0.87% / +5.69% | **2.09** | **2.52%** | **+0.2711** | +0.1088 | **60.7% (34/56)** | -1.0817 | 75.2 |

### Robustness & Honest Baseline Checks

- **`+/-15%` Parameter Plateau Check (12 perturbations):** `12/12` (**100%**) positive mean 5d MPPM(10) at 1x, `12/12` (**100%**) at 2x, and `11/12` (**91.7%**) at 4x.
- **Leave-One-Symbol-Out (15 symbols):** `15/15` positive mean 5d MPPM(10); worst omission (`GOOGL`) scores `+0.4721`.
- **Leg Attribution & 60d Drift Caveat:** Over the 60d sample, `SPY` open-to-close fell `-9.78%` (`-3.79%` H1, `-6.23%` H2). The symmetric VWAP-Trend long leg returned `-0.44%` (~`+9.3%` relative alpha vs `SPY` O->C), while the short leg returned `+13.76%`.
- **2-Year Daily Structural Comparison (480 sessions):** Long-run `SPY` buy-and-hold (incl. overnight) returned `+19.96%` (Sharpe `0.62`, DD `19.00%`, rolling 5d MPPM(10) `-0.0720`), vs `SPY` open-to-close `-8.02%` (DD `16.36%`). Staying flat overnight trades away positive long-run overnight drift in exchange for eliminating multi-day holiday gap risk — which historically averaged `-19.5 bps/night` on `SPY` during Dec 23–31 in 2024 and 2025.
- **Full Research Log:** See [`backtest/results.tsv`](backtest/results.tsv) (12 sequential iterations) and [`backtest/summary.json`](backtest/summary.json).

## Live Architecture & Compliance

- `main.ts`: Deterministic Node 22 stdlib sandbox entrypoint copying `PREDICTED.json` from `MAKEFUN_BOT_DIR` (`/bot`) to `MAKEFUN_OUTPUT_DIR` (`/output`). No network, `env_secrets: false`.
- `node/bot.mjs`: Live execution daemon (zero npm dependencies, Node 22 stdlib only):
  - Strictly `asset_class: "stock"` and `time_in_force: "day"` on every live order (never passes `volume_cap`).
  - Live `GET /v1/clock` session gating every tick + explicit Dec 23–30 NYSE holiday/early-close schedule.
  - Yahoo Finance `query1` / `query2` fallback with `includePrePost=true` for intraday bars and latest close pricing.
  - Monotonic `mf1.<commit8>.<n>` order tagging recovered from `GET /v1/orders?limit=500`.
  - Retries HTTP `503 signing_unavailable` with the identical `client_order_id` for idempotency.
  - Atomic state persistence in `state/bot-state.json`.
  - Late-session fill-gate safeguard targeting `window_fills >= 14` with `>= 90%` tagged share.

## Usage

```bash
# Run full 12-iteration backtest + plateau & 2Y daily checks
node --no-warnings backtest/sim-week-mppm.mjs

# Syntax check & dry-run single tick
cd node
node --check bot.mjs
DRY_RUN=1 ONCE=1 node --no-warnings bot.mjs

# Live run across the 5 NYSE sessions (supply keys via local env only)
CT_API_KEY=... RACE_COMMIT8=<8-hex-sha> node --no-warnings bot.mjs
```

## License

MIT License — see [`LICENSE`](LICENSE).

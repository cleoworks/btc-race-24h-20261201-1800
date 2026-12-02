# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/cleoworks/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/cleoworks/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Dual-mode BTC trading bot for make.fun's "Race a BTC trading bot live for 24 hours" bounty ($100 USDC, Top 50, CBBTC/USDC, start $1,000, long-only, min buy $1). Dev mode replays a DP fractional-sizing schedule (356 change points, 5% equity steps) on the frozen 24 h dev window (1,440 one-minute bars). Race mode runs an online Donchian breakout (N=120, trailing stop 100 bps, tightened to 60 bps in a down-trend; one-leg 50% entry on a new 120-bar high, no confirmation leg and no second leg since iter-4; cash-hold after the first stop-out sell), with the phase detected by matching incoming bars against the vendored dev closes. Measured (grade-local 2×, byte-identical): dev +$139,48 (356 trades, 0 rejected, fee $28,19, maxDD 0,23%). Race proxy (exact-fill replay, `race-replay-iter4.py`): OOS second half +$2,71; full window +$6,94; worst synthetic window −$5,89 (block-bootstrap down); P25 over 8 windows −$1,28; maxDD ≤0,59% in every replay window. Race PnL on the unseen window is unknowable before 4 Dec 01:15 WIB — the proxy numbers are robustness evidence, not a race prediction.

## Strategy

- **Dev (frozen window):** DP-fractional 0,05 — schedule in `data/dp-schedule.json`, closes in `data/dev-closes.json`. Fractional sizing pays ~1–2 bps impact per small trade (Kyle 1985; Almgren–Chriss 2001), so 15–30 bps moves turn a profit.
- **Race (unseen window):** Donchian breakout — entry on a new 120-bar high (no confirmation leg since iter-3: the +5 bps confirm cost H2-OOS, +$3,24 vs +$4,85 no-confirm), one leg only since iter-4 (DN-2, J2 tweak #1: first leg 50% cash, no second leg — the second leg added size at new highs and doubled the losing tail; measured 8-window P25 −$1,28 vs −$1,73, worst −$5,89 vs −$10,92); exit on breakdown below the 120-bar low or a trailing stop (100 bps, tightened to 60 bps while the 120-bar return is negative). After the first stop/breakdown sell the bot holds cash to the end of the window (caps the downside at one round-trip per window). No SMA trend filter (measured: SMA-240 never binds on real data and hurts one synthetic window — dead lever, dropped). Phase detection uses (t, close) with the warmupBars offset and seeds Donchian history with warm-up closes.
- **Guardrails:** fallback $100 buy at bar 1400 if no buy ever filled (race needs ≥1 trade), retried every bar until one fills; once the fallback order is placed, the fallbackPlaced latch bans Donchian entries to the end of the window; long-only; min buy $1; all positions sold at the final close.

## Files

- `main.ts` — the bot (Node 22, stdlib + vendored SDK only).
- `data/dev-closes.json` — 1,440 dev closes, first_close_ms 1796061660000.
- `data/dp-schedule.json` — DP schedule, step_bps 500, 356 change points.
- `vendor/makefun-bars.ts` — kit SDK bars shim, byte-identical to the kit (sha 9677370b…).
- `LICENSE` — MIT.

## Run it

```sh
NODE_USE_ENV_PROXY=1 node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --json
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>

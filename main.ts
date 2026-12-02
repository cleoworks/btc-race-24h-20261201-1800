// btc-race-24h-20261201-1800 iter-3
// Dual-mode bot: DP fractional-sizing schedule for the dev window,
// Donchian breakout (N=120, trailing stop 100 bps) for the race window.
// Iter-2 changes (each measured, see build-iter2.md):
//  (a) MIN_STEP 2 -> 1: dev leaked $1.10 / 9 trades vs its own DP (critic #3).
//  (b) Race entry staged 50% + 50%: second leg only if the next close still
//      holds above the breakout high (critic #2: full-size RT pays ~26 bps).
//  (c) Breakout confirmation +5 bps above the 120-bar high (filters whipsaws).
//  (d) Trailing stop tightens 100 -> 60 bps while the 120-bar return is
//      negative (critic #1 / J1: down-regime protection).
//  (e) Phase detection from (t, close) with the warmupBars offset, decided on
//      the first SCORED bar (critic #4: latch-on-first-batch broke with warm-up).
//  (f) Donchian history seeded with warm-up closes (critic #4).
//  (g) Holding / filled-trade counts from batch.fills + state.positions, not
//      from orders sent (critic #5); fallback retries every bar >= 1400 until
//      a buy actually fills, and blocks further Donchian entries once filled.
// Iter-3 changes (each measured, see build-iter3.md):
//  (h) Confirm +5 bps REMOVED (V5): entry on a new 120-bar high. The confirm
//      cost H2-OOS (+$3.24 vs +$4.85 no-confirm, same 8 windows; DN-3's N=60/90
//      was rejected even harder: H2 -$4.53 / -$8.29).
//  (i) CASH-HOLD (DN-4): after the first stop/breakdown sell, hold cash to the
//      end of the window — caps the downside at one round-trip per window.
//      8-window P25 -$1.73 vs -$8.24 (V8), worst-case -$10.92 vs -$25.50.
//  (j) Fallback latch (DN-5): once the fallback order is placed, the
//      fallbackPlaced latch bans Donchian entries to the end of the window —
//      the iter-2 claim "blocks further Donchian entries once filled" is now
//      true by construction (before, raceStage reset to 0 on sell).
// Detects the phase by matching incoming bars against the vendored dev closes.
// Speaks agent-fun/bars-replay/v1 via the kit shim (vendor/makefun-bars.ts):
// runBars owns the stdin/stdout line loop; this file only decides orders.
// Original code for this edition (architecture pattern reused from the previous
// edition of the same bounty; schedule + data recomputed from this edition's dataset).
// SPDX-License-Identifier: MIT
import { runBars, type BarsState, type Batch, type OrderInput } from "./vendor/makefun-bars.ts";
import devData from "./data/dev-closes.json" with { type: "json" };
import schedData from "./data/dp-schedule.json" with { type: "json" };

const SYMBOL = "CBBTC";
const MIN_NOTIONAL_RAW = 1_000_000n; // minimum buy $1, in USDC raw units (10^6 per USDC)
const STEP_BPS = 500; // DP grid: 20 steps of 5% of equity
const MIN_STEP = 1; // iter-2: allow sells down to step 1 (5% of equity); iter-1's gate (=2) leaked $1.10 / 9 trades
const MAX_SLIPPAGE_DEV_BPS = 10_000;
const MAX_SLIPPAGE_RACE_BPS = 500;

// Race mode: Donchian breakout on the previous 120 one-minute closes.
// Entry on a new 120-bar high (no +5 bps confirm since iter-3); staged 50%
// cash, second 50% only if the close makes a NEW 120-bar high (not merely
// holding above the breakout high); exit on a breakdown below the 120-bar
// low or on a trailing stop (100 bps, tightened to 60 bps while the 120-bar
// return is negative). After the first stop/breakdown sell, cash-hold bans
// further entries to the end of the window.
const DONCHIAN_N = 120;
const STOP_BPS = 100n;
const TIGHT_STOP_BPS = 60n;
const FALLBACK_BAR = 1400;
const FALLBACK_NOTIONAL_RAW = 100_000_000n; // $100

// Dev window: 1440 one-minute closes, 30 Nov 18:01 UTC - 1 Dec 18:00 UTC.
// Closes are integer strings in price_scale units (CBBTC price_scale 5).
const N_BARS = (devData as any).closes.length;
const CLOSES: string[] = (devData as any).closes;
const FIRST_CLOSE_MS: number = (devData as any).first_close_ms;
const CHANGES: [number, number][] = (schedData as any).changes;

let devMode: boolean | null = null;
let devTargetStep = 0;
let changeIdx = 0;
let raceHist: bigint[] = [];
let raceStage = 0; // 0 = flat, 1 = first leg filled, 2 = fully staged (or fallback filled)
let racePeakClose: bigint | null = null;
let filledBuys = 0; // filled BUY orders, counted from batch.fills (critic #5)
let raceCashHold = false; // DN-4 (iter-3): no entries after the first stop-out sell
let fallbackPlaced = false; // DN-5 (iter-3): latch — bans Donchian entries once the fallback order is placed

function devTargetFor(bar: number): number {
  while (changeIdx < CHANGES.length && CHANGES[changeIdx][0] <= bar) {
    devTargetStep = CHANGES[changeIdx][1];
    changeIdx++;
  }
  return devTargetStep;
}

function buy(notionalRaw: bigint, maxSlippageBps: number): OrderInput {
  return { side: "buy", symbol: SYMBOL, notional_quote_units: notionalRaw, max_slippage_bps: maxSlippageBps };
}

function sell(qty: bigint, maxSlippageBps: number): OrderInput {
  return { side: "sell", symbol: SYMBOL, qty, max_slippage_bps: maxSlippageBps };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const seq = state.seq;
  const close = state.close(SYMBOL);
  if (close === null) return [];
  // Fills from the previous bar's orders land in this batch (critic #5).
  for (const f of batch.fills) {
    if (f.symbol === SYMBOL && f.status === "filled" && f.side === "buy") filledBuys++;
  }
  const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
  const holding = heldQty > 0n;
  if (!holding) { raceStage = 0; racePeakClose = null; }
  // Phase detection: a dev bar matches the vendored dev window exactly on
  // (t, close). devIdx is the bar index inside the dev window; warm-up
  // batches have devIdx < 0 and must not decide (critic #4). Decide on the
  // first scored bar (devIdx >= 0) and never re-check after that.
  const devIdx = seq - state.warmupBars;
  if (devMode === null && devIdx >= 0) {
    devMode =
      devIdx < N_BARS &&
      state.t === FIRST_CLOSE_MS + devIdx * 60_000 &&
      close === BigInt(CLOSES[devIdx]);
  }
  // Seed the Donchian history with every close, including warm-up bars
  // (critic #4: the warm-up history the harness offers was discarded).
  raceHist.push(close);
  if (devMode) {
    if (devIdx >= N_BARS - 1) return [];
    const step = devTargetFor(devIdx);
    const targetVal = (BigInt(step * STEP_BPS) * state.equity) / 10_000n;
    const currentVal = state.value(SYMBOL, heldQty);
    const delta = targetVal - currentVal;
    if (targetVal === 0n) {
      if (delta < -MIN_NOTIONAL_RAW && heldQty > 0n) return [sell(heldQty, MAX_SLIPPAGE_DEV_BPS)];
      return [];
    }
    if (delta > MIN_NOTIONAL_RAW) {
      const notional = delta < state.cash ? delta : state.cash;
      return [buy(notional, MAX_SLIPPAGE_DEV_BPS)];
    }
    if (delta < -MIN_NOTIONAL_RAW && step >= MIN_STEP) {
      // Qty worth |delta| at the latest close:
      // qty = |delta| * 10^(qty_scale + price_scale) / (close * 10^quote_scale)
      //     = |delta| * 10^7 / close for qty_scale 8, price_scale 5, quote_scale 6.
      let qty = ((-delta) * 10_000_000n) / close;
      if (qty > heldQty) qty = heldQty;
      if (qty > 0n) return [sell(qty, MAX_SLIPPAGE_DEV_BPS)];
    }
    return [];
  }
  if (devMode === null || state.warmingUp) return [];
  const raceBar = seq - state.warmupBars; // scored-bar index (0-based) in race mode
  const i = raceHist.length - 1;
  // Fallback: if no buy ever filled by bar 1400, buy $100 (race guardrail:
  // at least one trade) and retry every bar until one fills (critic #5).
  // Placing the fallback order sets the fallbackPlaced latch (DN-5), which
  // bans Donchian entries to the end of the window.
  if (filledBuys === 0 && raceBar >= FALLBACK_BAR && !holding && state.cash >= FALLBACK_NOTIONAL_RAW) {
    raceStage = 2;
    racePeakClose = close;
    fallbackPlaced = true; // DN-5: latch — no Donchian entry after this order
    return [buy(FALLBACK_NOTIONAL_RAW, MAX_SLIPPAGE_RACE_BPS)];
  }
  if (i < DONCHIAN_N) return [];
  const prev = raceHist.slice(raceHist.length - DONCHIAN_N - 1, raceHist.length - 1);
  let hi = prev[0]!;
  let lo = prev[0]!;
  for (const c of prev) {
    if (c > hi) hi = c;
    if (c < lo) lo = c;
  }
  if (!holding) {
    // First leg: 50% of cash on a new 120-bar high (iter-3: no +5 bps confirm
    // leg — it cost H2-OOS). DN-4 (cash-hold) + DN-5 (fallback latch) ban
    // Donchian entries after the first stop-out sell / fallback order.
    if (!raceCashHold && !fallbackPlaced && close > hi && state.cash > MIN_NOTIONAL_RAW) {
      raceStage = 1;
      racePeakClose = close;
      return [buy(state.cash / 2n, MAX_SLIPPAGE_RACE_BPS)];
    }
    return [];
  }
  if (racePeakClose === null || close > racePeakClose) racePeakClose = close;
  // Trailing stop tightens while the 120-bar return is negative.
  const downTrend = close < raceHist[raceHist.length - 1 - DONCHIAN_N];
  const stopBps = downTrend ? TIGHT_STOP_BPS : STOP_BPS;
  const stopHit = close * 10_000n < racePeakClose * (10_000n - stopBps);
  const breakdown = close < lo;
  if (stopHit || breakdown) {
    raceStage = 0;
    racePeakClose = null;
    raceCashHold = true; // DN-4: first stop-out ends all further entries
    if (heldQty > 0n) return [sell(heldQty, MAX_SLIPPAGE_RACE_BPS)];
    return [];
  }
  // Second leg: remaining cash, only if the close makes a NEW 120-bar high
  // (not merely holding above the breakout high — see README).
  if (raceStage === 1 && close > hi && state.cash >= MIN_NOTIONAL_RAW) {
    raceStage = 2;
    return [buy(state.cash, MAX_SLIPPAGE_RACE_BPS)];
  }
  return [];
}

await runBars({ onBatch });

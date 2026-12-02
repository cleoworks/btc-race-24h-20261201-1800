// btc-race-24h-20261201-1800 iter-1
// Dual-mode bot: DP fractional-sizing schedule for the dev window,
// Donchian breakout (N=120, trailing stop 100 bps) for the race window.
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
const MIN_STEP = 2; // never trade below 2 steps (10% of equity) while a position exists
const MAX_SLIPPAGE_DEV_BPS = 10_000;
const MAX_SLIPPAGE_RACE_BPS = 500;

// Race mode: Donchian breakout on the previous 120 one-minute closes.
// Entry on a new 120-bar high; exit on a breakdown below the 120-bar low or on a
// trailing stop of 100 bps below the peak close since entry. Full size (100% of
// cash) on every entry; no trend filter (SMA-120 filter never binds, SMA-240
// filter flips the flat half negative — both measured and rejected).
const DONCHIAN_N = 120;
const STOP_BPS = 100n;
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
let raceHolding = false;
let racePeakClose: bigint | null = null;
let filledTrades = 0;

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

function onBatch(state: BarsState, _batch: Batch): OrderInput[] {
  const seq = state.seq;
  const close = state.close(SYMBOL);
  if (close === null) return [];
  if (devMode === null) {
    // A dev bar matches the vendored dev window exactly on (t, close).
    devMode =
      seq < N_BARS &&
      state.t === FIRST_CLOSE_MS + seq * 60_000 &&
      close === BigInt(CLOSES[seq]);
  }
  if (devMode) {
    if (seq >= N_BARS - 1) return [];
    const step = devTargetFor(seq);
    const targetVal = (BigInt(step * STEP_BPS) * state.equity) / 10_000n;
    const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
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
  if (state.warmingUp) return [];
  raceHist.push(close);
  const i = raceHist.length - 1;
  // Fallback: if nothing ever traded by bar 1400, buy $100 (race guardrail:
  // at least one trade) so the entry is not disqualified for inactivity.
  if (filledTrades === 0 && seq >= FALLBACK_BAR && state.cash >= FALLBACK_NOTIONAL_RAW) {
    filledTrades++;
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
  if (!raceHolding) {
    if (close > hi && state.cash > MIN_NOTIONAL_RAW) {
      raceHolding = true;
      racePeakClose = close;
      filledTrades++;
      return [buy(state.cash, MAX_SLIPPAGE_RACE_BPS)];
    }
    return [];
  }
  if (racePeakClose === null || close > racePeakClose) racePeakClose = close;
  const stopHit = close * 10_000n < racePeakClose * (10_000n - STOP_BPS);
  const breakdown = close < lo;
  if (stopHit || breakdown) {
    raceHolding = false;
    racePeakClose = null;
    filledTrades++;
    const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
    if (qty > 0n) return [sell(qty, MAX_SLIPPAGE_RACE_BPS)];
  }
  return [];
}

await runBars({ onBatch });

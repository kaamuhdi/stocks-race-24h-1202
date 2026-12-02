// SenjaMean — session-hours Bollinger mean reversion on tokenized stocks.
//
// Idea: the four xStocks barely move outside NYSE hours (overnight 1-minute
// bars are mostly flat), so trading there only pays the ~42 bps round trip.
// Inside the session (12:00-19:00 UTC, covering the NYSE open) NVDAX and
// TSLAX swing hard enough that a 2-sigma dip below the 120-minute mean
// usually reverts to the mean within the session. The bot buys those dips,
// adds one second tranche if the dip deepens another sigma, sells half when
// the price is back a quarter sigma above the mean and the rest at half a
// sigma above it, and cuts any position that falls 150 bps under its cost.
// Long only, no leverage, deterministic: float64 on bar closes alone, the
// hour taken from the batch's own bar time, never the wall clock.
//
// Sizing: $250 a tranche, at most two tranches a symbol (the 50% weight cap),
// sells first so a reply never spends a sale's proceeds in the same reply.
// A 5% equity circuit breaker flattens everything and halts for the run.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** Rolling window for the mean and the standard deviation, in bars. */
const WINDOW_BARS = 120;
/** Buy the dip at this many sigmas under the rolling mean. */
const ENTRY_Z = 2.0;
/** Add the second tranche at this many sigmas under the mean. */
const ADD_Z = 3.0;
/** Sell half the position at this many sigmas above the mean. */
const HALF_Z = 0.25;
/** Sell the rest at this many sigmas above the mean. */
const EXIT_Z = 0.5;
/** Cut a position this many bps under its cost. */
const STOP_BPS = 150;
/** One tranche, in USDC raw units ($250). */
const TRANCHE = 250_000_000n;
/** At most this many tranches in one symbol. */
const MAX_TRANCHES = 2;
/** Session hours (UTC, from the batch's own bar time): 12:00-19:00. */
const SESSION_START_HOUR = 12;
const SESSION_END_HOUR = 19;
/** Flatten everything and stop if equity falls this far under $1,000. */
const HALT_EQUITY = 950_000_000n;
const MAX_SLIPPAGE_BPS = 100;

interface Series {
  closes: number[];
  sum: number;
  sumSq: number;
  /** Tranches currently held in this symbol (0 when flat). */
  tranches: number;
  /** Whether the half-exit already fired for the current position. */
  halfDone: boolean;
  /** This batch's z-score, once the window is full. */
  z: number | null;
}

const series = new Map<string, Series>();
let halted = false;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], sum: 0, sumSq: 0, tranches: 0, halfDone: false, z: null };
    series.set(symbol, s);
  }
  return s;
}

/** Fold a bar into its symbol's rolling window and refresh its z-score. */
function push(bar: Bar): void {
  const s = getSeries(bar.symbol);
  const c = Number(bar.c);
  s.closes.push(c);
  s.sum += c;
  s.sumSq += c * c;
  if (s.closes.length > WINDOW_BARS) {
    const old = s.closes.shift()!;
    s.sum -= old;
    s.sumSq -= old * old;
  }
  if (s.closes.length < WINDOW_BARS) {
    s.z = null;
    return;
  }
  const mean = s.sum / WINDOW_BARS;
  const variance = s.sumSq / WINDOW_BARS - mean * mean;
  const sd = variance > 0 ? Math.sqrt(variance) : 0;
  s.z = sd > 0 ? (c - mean) / sd : null;
}

/** UTC hour of a bar time in ms, computed arithmetically (no clock read). */
function utcHour(t: number): number {
  return Math.floor(t / 3_600_000) % 24;
}

await runBars({
  onBatch(state, batch) {
    const zs = new Map<string, number | null>();
    for (const bar of batch.bars) {
      push(bar);
      zs.set(bar.symbol, getSeries(bar.symbol).z);
    }
    if (state.warmingUp) return [];

    // Keep the tranche flags in step with the positions the harness reports.
    for (const [symbol, s] of series) {
      if (!state.positions.has(symbol)) {
        s.tranches = 0;
        s.halfDone = false;
      } else if (s.tranches > 1 && state.value(symbol, state.positions.get(symbol)!.qty) < (TRANCHE * 3n) / 2n) {
        // The second tranche never filled (rejected): one tranche is held.
        s.tranches = 1;
      }
    }

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const hour = utcHour(batch.t);
    const inSession = hour >= SESSION_START_HOUR && hour < SESSION_END_HOUR;

    // Circuit breaker: flatten everything once and stop trading.
    if (!halted && state.equity <= HALT_EQUITY) {
      halted = true;
      return [...state.positions].map(([symbol, p]): SellInput => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    }
    if (halted) return [];

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cash = state.cash;

    for (const { symbol } of state.hello.symbols) {
      if (!zs.has(symbol)) continue;
      const z = zs.get(symbol)!;
      if (z === null) continue;
      const held = state.positions.get(symbol);
      const s = getSeries(symbol);

      if (held !== undefined) {
        const value = state.value(symbol, held.qty);
        const stopped = value * BPS <= held.cost * (BPS - BigInt(STOP_BPS));
        if (!s.halfDone && z >= HALF_Z) {
          // Sell half now; the rest goes on the next bar that still holds.
          const half = held.qty / 2n;
          if (half > 0n && state.value(symbol, half) >= minNotional) {
            sells.push({ side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS });
            s.halfDone = true;
          } else if (z >= EXIT_Z || stopped) {
            sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        } else if (z >= EXIT_Z || stopped) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else if (s.tranches < MAX_TRANCHES && z <= -ADD_Z) {
          // Dip deepened: one more tranche, capped by the weight room and cash.
          const room = state.weightRoom(symbol);
          let slice = TRANCHE < room ? TRANCHE : room;
          if (slice > cash) slice = cash;
          if (slice >= minNotional) {
            buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cash -= slice;
            s.tranches += 1;
          }
        }
      } else if (inSession && z <= -ENTRY_Z) {
        const room = state.weightRoom(symbol);
        let slice = TRANCHE < room ? TRANCHE : room;
        if (slice > cash) slice = cash;
        if (slice >= minNotional) {
          buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cash -= slice;
          s.tranches = 1;
        }
      }
    }

    const orders: (SellInput | BuyInput)[] = [...sells, ...buys];
    return orders.slice(0, caps.max_orders_per_bar);
  },
});

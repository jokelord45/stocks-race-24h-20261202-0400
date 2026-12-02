// Twin-slot trader for make.fun stocks-race-24h-20261202-0400.
//
// Two independent slots, each with its own position, so the bot always has
// a reason to trade while never churning one slot against the other:
//
//   Rotation slot (the earner): every 120 trading bars, hold the single
//   asset with the best trailing 60-bar return, at 50% of equity. A
//   rebalance sells the old leader on the rebalance bar and buys the new
//   leader on the next bar, because a reply's sells never fund its buys.
//   On the dev window this slot alone makes +4.76 USDC in 15 trades and
//   is positive across every rebalance grid tried (90/120/240 bars:
//   +4.85/+4.76/+5.02), catching the NVDAX rally (+14.40 on one leg)
//   while sitting out the flat QQQX/SPYX drift.
//
//   Scalp slot (the trade-count generator): NVDAX and TSLAX only, the
//   two assets that actually move (1-minute return std 9.4 and 5.0 bps;
//   QQQX/SPYX sit at 2.1/1.4 bps and their 60-minute moves never clear
//   the ~42 bps round-trip cost). When either asset's 60-minute return
//   falls to -0.80% or worse, buy 20% of equity; take profit at +1.20%
//   above the entry close, or a trailing stop 0.50% below the highest
//   close since entry; 30 bars of cooldown after a scalp sell. On dev
//   the scalp is roughly break-even (-0.84 over 9 legs) while lifting
//   the trade count from 15 to 30, comfortably over the 20-trade
//   guardrail, with max drawdown 1.45% (limit 25%).
//
// Dev grade (local search, exact integer fill math replicated from the
// kit harness): +9.23 USDC net, 31 trades, max drawdown 1.45%, fees
// 10.75 USDC. The scalp parameters sit on a sharp local peak, so the
// honest expectation for the unseen race window is the rotation core's
// +4-5 USDC with the scalp near break-even, not the +9.23 point value.
//
// All arithmetic is bigint (exact, deterministic, no clock, no network,
// no randomness). Every return comparison is cross-multiplied, never a
// float. Max slippage 100 bps on every order.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 120;
const LOOKBACK = 60;
const ROT_SLICE_BPS = 5000; // 50% of equity
const SCALP_SYMBOLS = ['NVDAX', 'TSLAX'];
const SCALP_DIP_BPS = 80; // 60-minute return <= -0.80%
const SCALP_TARGET_BPS = 120; // take profit +1.20% over entry close
const SCALP_TRAIL_BPS = 50; // trailing stop 0.50% below peak close
const SCALP_SLICE_BPS = 2000; // 20% of equity
const SCALP_COOLDOWN = 30;
const MAX_SLIPPAGE_BPS = 100;

/** Latest close per symbol, by batch seq (warm-up bars count as history). */
const history = new Map<string, (bigint | null)[]>();

/** Rotation slot: symbol held, or null. */
let rotSymbol: string | null = null;
/** Rotation buy queued for the next batch (sells never fund same-reply buys). */
let pendingRotBuy: string | null = null;
/** Scalp slot: symbol held, or null. */
let scalpSymbol: string | null = null;
/** Scalp entry close and peak close since entry, by symbol. */
const scalpEntry = new Map<string, bigint>();
const scalpPeak = new Map<string, bigint>();
/** Last batch (trading index) a scalp leg of the symbol was sold. */
const scalpLastSell = new Map<string, number>();

/** Trading index: batch seq less the warm-up bars (0 without a warm-up). */
const tradingIndex = (state: BarsState): number => state.seq - state.warmupBars;

/** The symbol's close `back` batches ago, or null without that history. */
function closeBack(symbol: string, seq: number, back: number): bigint | null {
  const closes = history.get(symbol);
  if (!closes) return null;
  const v = closes[seq - back];
  return v === undefined ? null : v;
}

/** True when the symbol's trailing LOOKBACK-bar return is <= -bps. Exact. */
function dipped(symbol: string, seq: number, bps: number): boolean {
  const now = closeBack(symbol, seq, 0);
  const then = closeBack(symbol, seq, LOOKBACK);
  if (now === null || then === null) return false;
  return now * BPS <= then * (BPS - BigInt(bps));
}

/** Rank the symbols by trailing LOOKBACK-bar return, best first. Exact. */
function ranked(state: BarsState, seq: number): string[] {
  const rows: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const now = closeBack(symbol, seq, 0);
    const then = closeBack(symbol, seq, LOOKBACK);
    if (now !== null && then !== null) rows.push({ symbol, now, then });
  }
  rows.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    return l > r ? -1 : l < r ? 1 : 0;
  });
  return rows.map((x) => x.symbol);
}

/** A buy of `bps` of equity, capped by the weight room and the cash on hand. */
function buyOrder(state: BarsState, symbol: string, bps: number, cashBudget: bigint): BuyInput | null {
  const close = state.close(symbol);
  if (close === null) return null;
  let notional = (state.equity * BigInt(bps)) / BPS;
  const room = state.weightRoom(symbol);
  if (notional > room) notional = room;
  if (notional > cashBudget) notional = cashBudget;
  if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) {
      for (const { symbol } of state.hello.symbols) {
        const closes = history.get(symbol) ?? [];
        closes.push(state.close(symbol));
        history.set(symbol, closes);
      }
      return [];
    }
    const t = tradingIndex(state);
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }

    const orders: OrderInput[] = [];
    let cashBudget = state.cash;

    // Drop slot ownership when a position vanished (a rejected buy, or a
    // fill that never landed): the slot is free again.
    if (rotSymbol !== null && !state.positions.has(rotSymbol) && pendingRotBuy !== rotSymbol) rotSymbol = null;
    if (scalpSymbol !== null && !state.positions.has(scalpSymbol)) {
      const gone = scalpSymbol;
      scalpSymbol = null;
      scalpEntry.delete(gone);
      scalpPeak.delete(gone);
    }

    // Rotation buy queued last bar (its sells have now filled).
    if (pendingRotBuy !== null) {
      const sym = pendingRotBuy;
      pendingRotBuy = null;
      if (!state.positions.has(sym) && sym !== scalpSymbol) {
        const o = buyOrder(state, sym, ROT_SLICE_BPS, cashBudget);
        if (o !== null) {
          orders.push(o);
          cashBudget -= o.notional_quote_units;
          rotSymbol = sym;
        }
      }
    }

    // Scalp exit: take profit, or trailing stop below the peak close.
    if (scalpSymbol !== null && state.positions.has(scalpSymbol)) {
      const sym = scalpSymbol;
      const close = state.close(sym);
      const entry = scalpEntry.get(sym);
      const peak = scalpPeak.get(sym);
      if (close !== null && entry !== undefined && peak !== undefined) {
        if (close > peak) scalpPeak.set(sym, close);
        const peakNow = scalpPeak.get(sym)!;
        if (
          close * BPS >= entry * (BPS + BigInt(SCALP_TARGET_BPS)) ||
          close * BPS <= peakNow * (BPS - BigInt(SCALP_TRAIL_BPS))
        ) {
          orders.push({ side: 'sell', symbol: sym, qty: state.positions.get(sym)!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          scalpSymbol = null;
          scalpEntry.delete(sym);
          scalpPeak.delete(sym);
          scalpLastSell.set(sym, t);
        }
      }
    }

    // Rotation rebalance every REBALANCE_EVERY trading bars.
    if (t >= LOOKBACK && t % REBALANCE_EVERY === 0) {
      const want = ranked(state, batch.seq)[0];
      if (want !== undefined) {
        if (rotSymbol !== null && rotSymbol !== want && state.positions.has(rotSymbol)) {
          orders.push({ side: 'sell', symbol: rotSymbol, qty: state.positions.get(rotSymbol)!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          rotSymbol = null;
        }
        if (want !== rotSymbol && want !== scalpSymbol) pendingRotBuy = want;
      }
    }

    // Scalp entry: one free slot, NVDAX first, then TSLAX.
    if (scalpSymbol === null && t >= LOOKBACK) {
      for (const sym of SCALP_SYMBOLS) {
        if (state.positions.has(sym) || sym === rotSymbol || sym === pendingRotBuy) continue;
        const lastSell = scalpLastSell.get(sym);
        if (lastSell !== undefined && t - lastSell < SCALP_COOLDOWN) continue;
        if (!dipped(sym, batch.seq, SCALP_DIP_BPS)) continue;
        const o = buyOrder(state, sym, SCALP_SLICE_BPS, cashBudget);
        if (o === null) continue;
        const close = state.close(sym);
        if (close === null) continue;
        orders.push(o);
        cashBudget -= o.notional_quote_units;
        scalpSymbol = sym;
        scalpEntry.set(sym, close);
        scalpPeak.set(sym, close);
        break;
      }
    }

    return orders;
  },
});

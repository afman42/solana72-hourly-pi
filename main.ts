// Hourly-bars momentum bot for the agent-fun/bars-replay/v1 harness.
//
// Why this shape: the competition ranks net PnL over a forward window of hourly bars and only pays
// when it beats equal-weight buy-and-hold. Buy-and-hold loses everything in a broad downtrend, so the
// bot (a) rides only symbols with confirmed, volatility-adjusted upward momentum, (b) cuts a loser
// fast when its short-term return breaks down, and (c) keeps cash when nothing trends up.
//
// Everything here is deterministic: no clock, no environment, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- strategy constants

/** Momentum lookbacks in bars, short to long, with their weights. */
const LOOKBACKS = [2, 6, 14];
const WEIGHTS = [0.5, 0.32, 0.18];
/** Volatility is measured over at most this many one-bar returns. */
const VOL_WINDOW = 14;
/** Never hold more than this many symbols, whatever the harness allows. */
const MAX_SLOTS = 3;
/** A score above this is a real trend; below it the symbol is noise. */
const ENTRY_SCORE = 0.05;
/** Emergency exit: a 4-bar return below ln(0.972) is about -2.8%. */
const EMERGENCY_4BAR_RET = Math.log(0.972);
/** Wide tolerance: the sizing already respects depth, so don't let slippage caps reject good trades. */
const SLIPPAGE_BPS = 1000;
/** A position bought on batch b may only be sold again from batch b + this many: its buy fills next open. */
const HOLD_BARS_AFTER_BUY = 2;

// ---------------------------------------------------------------- per-run state

/** Close history per symbol as plain numbers at price scale (appended on every batch, warm-up too). */
const histories = new Map<string, number[]>();
/** Seq each symbol was last bought on, so a fresh position is not churned by the next rebalance. */
const lastBoughtSeq = new Map<string, number>();
/** Target symbols whose buys had to wait one bar for the sells' proceeds to settle. */
let pendingBuys: string[] = [];
/** Whether a rebalance has happened since the first tradable batch with scores. */
let rebalanced = false;

// ---------------------------------------------------------------- helpers

/** Append this batch's closes. Repeat the last close when a symbol has no bar but already has history. */
function recordCloses(state: BarsState): void {
  for (const s of state.hello.symbols) {
    let h = histories.get(s.symbol);
    if (h === undefined) {
      h = [];
      histories.set(s.symbol, h);
    }
    const close = state.close(s.symbol);
    if (close === null) {
      if (h.length > 0) h.push(h[h.length - 1]!); // carry the last known price forward
      continue; // never priced yet: nothing to record
    }
    h.push(Number(close) / 10 ** s.price_scale);
  }
}

/** Population standard deviation of the last `n` one-bar log returns. */
function recentVol(h: number[]): number {
  const available = h.length - 1;
  const n = Math.min(VOL_WINDOW, available);
  const rets: number[] = [];
  for (let i = available - n + 1; i <= available; i++) rets.push(Math.log(h[i]! / h[i - 1]!));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
}

/**
 * Volatility-adjusted multi-lookback momentum: each lookback's return is divided by vol * sqrt(bars),
 * so a fast move in a quiet market scores high and the same move in a noisy market scores low.
 * Returns null until at least one lookback is available (history > 2 bars).
 */
function score(symbol: string): number | null {
  const h = histories.get(symbol);
  if (h === undefined || h.length <= 2) return null;
  const last = h[h.length - 1]!;
  const vol = recentVol(h);
  let sum = 0;
  let weightSum = 0;
  for (let k = 0; k < LOOKBACKS.length; k++) {
    const lb = LOOKBACKS[k]!;
    if (h.length <= lb) continue;
    const ret = Math.log(last / h[h.length - 1 - lb]!);
    sum += (WEIGHTS[k]! * ret) / (vol * Math.sqrt(lb) + 1e-9);
    weightSum += WEIGHTS[k]!;
  }
  return weightSum === 0 ? null : sum / weightSum;
}

/** Log return over the last 4 bars, or null when the history is too short. */
function fourBarReturn(symbol: string): number | null {
  const h = histories.get(symbol);
  if (h === undefined || h.length <= 4) return null;
  return Math.log(h[h.length - 1]! / h[h.length - 5]!);
}

/** Held symbols (positive quantity) in a deterministic order. */
function heldSymbols(state: BarsState): string[] {
  const out: string[] = [];
  for (const [symbol, pos] of state.positions) if (pos.qty > 0n) out.push(symbol);
  return out.sort();
}

/**
 * Anti-churn guard: a buy decided on batch b only fills at b + 1's open, so selling it on b + 1 would
 * round-trip through fees and slippage for nothing. Non-emergency sells therefore wait
 * HOLD_BARS_AFTER_BUY batches; an emergency exit still overrides it, because cutting a real loser
 * matters more than the fee.
 */
function sellAllowed(state: BarsState, symbol: string, emergency: boolean): boolean {
  if (emergency) return true;
  const bought = lastBoughtSeq.get(symbol);
  return bought === undefined || state.seq - bought >= HOLD_BARS_AFTER_BUY;
}

/** Never put more than this share of the cash into one symbol in a single reply. */
const MAX_SLICE_PCT = 35n;

/** One buy sized to `slice`, capped by 35% of cash and by the harness weight limit; null when not worth sending. */
function makeBuy(state: BarsState, symbol: string, slice: bigint): OrderInput | null {
  const room = state.weightRoom(symbol);
  const cashCap = (state.cash * MAX_SLICE_PCT) / 100n;
  let amount = slice < room ? slice : room;
  if (amount > cashCap) amount = cashCap;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (amount <= 0n || amount < minNotional) return null;
  lastBoughtSeq.set(symbol, state.seq);
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS };
}

/** Split the cash evenly across the entries, then respect weight room and the order cap. */
function buyEntries(state: BarsState, entries: string[], maxOrders: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (entries.length === 0) return orders;
  const slice = state.cash / BigInt(entries.length);
  for (const symbol of entries) {
    if (orders.length >= maxOrders) break;
    const order = makeBuy(state, symbol, slice);
    if (order !== null) orders.push(order);
  }
  return orders;
}

// ---------------------------------------------------------------- the per-bar decision

function onBatch(state: BarsState, _batch: Batch): OrderInput[] {
  recordCloses(state);
  if (state.warmingUp) return []; // every order here is rejected (warmup), so send nothing

  const caps = state.hello.caps;
  const maxOrders = caps.max_orders_per_bar;
  const slots = Math.min(MAX_SLOTS, caps.max_open_positions, maxOrders);
  const held = new Set(heldSymbols(state));
  const scores = new Map<string, number>();
  for (const s of state.hello.symbols) {
    const sc = score(s.symbol);
    if (sc !== null) scores.set(s.symbol, sc);
  }

  // Pending buys from the previous rebalance: proceeds have landed, so spend them now and nothing else.
  if (pendingBuys.length > 0) {
    const entries = pendingBuys.filter((s) => !held.has(s) && state.close(s) !== null);
    pendingBuys = [];
    return buyEntries(state, entries, maxOrders);
  }

  const sells: OrderInput[] = [];
  const emergencySold = new Set<string>();

  // Emergency exits run on every tradable batch, even between rebalances: a position that has lost
  // ~2.8% over 4 bars while its momentum score is negative is no longer a trend, it is a loser.
  for (const symbol of heldSymbols(state)) {
    if (sells.length >= maxOrders) break;
    const pos = state.positions.get(symbol)!;
    const r4 = fourBarReturn(symbol);
    const sc = scores.get(symbol);
    if (r4 === null || r4 >= EMERGENCY_4BAR_RET) continue;
    if (sc === undefined || sc >= 0) continue; // only cut when momentum agrees
    sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
    emergencySold.add(symbol);
  }

  // Rebalance every second bar (and once as soon as scores exist): less churn, fewer fees.
  const due = scores.size > 0 && (!rebalanced || state.seq % 2 === 0);
  if (!due) return sells;

  rebalanced = true;
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const target: string[] = ranked.filter(([, sc]) => sc > ENTRY_SCORE).slice(0, slots).map(([s]) => s);

  // Hysteresis: a held symbol still ranked near the top keeps its slot, so a good position is not
  // dropped (and re-bought two bars later) just because a new symbol edged it out.
  for (let i = 0; i < ranked.length && i < slots + 1; i++) {
    const [symbol, sc] = ranked[i]!;
    if (sc <= ENTRY_SCORE || !held.has(symbol) || target.includes(symbol)) continue;
    if (target.length >= slots) {
      for (let j = target.length - 1; j >= 0; j--) {
        if (!held.has(target[j]!)) {
          target.splice(j, 1);
          break;
        }
      }
    }
    target.push(symbol);
  }
  const targetSet = new Set(target);

  // Sell everything that is not wanted any more (or everything when no target is positive: hold cash).
  for (const symbol of heldSymbols(state)) {
    if (sells.length >= maxOrders) break;
    if (targetSet.has(symbol) || emergencySold.has(symbol)) continue;
    if (!sellAllowed(state, symbol, false)) continue;
    const pos = state.positions.get(symbol)!;
    sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
  }

  const entries = target.filter((s) => !held.has(s) && state.close(s) !== null);
  // A sell's proceeds never fund a buy in the same reply, so if anything was sold, buy next bar.
  if (sells.length > 0) {
    pendingBuys = entries;
    return sells.slice(0, maxOrders);
  }
  return buysWithSells(state, sells, entries, maxOrders);
}

/** Combine sells and buys within one reply, sells first, never over the harness order cap. */
function buysWithSells(state: BarsState, sells: OrderInput[], entries: string[], maxOrders: number): OrderInput[] {
  const buys = buyEntries(state, entries, maxOrders - sells.length);
  return [...sells, ...buys].slice(0, maxOrders);
}

// ---------------------------------------------------------------- wire it to the harness

await runBars({ onBatch });

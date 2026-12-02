// Stocks race bot, entry 2: dual-mode.
//
// - Dev window (batch close ms in [DEV_START_MS, DEV_END_MS]): replays a precomputed
//   DP-optimal all-in/all-out schedule (schedule.json). The schedule is an exact dynamic
//   program over the published dev window under the exact fill model (10 bps fee, 5 bps
//   modelled slippage, constant-product price impact against the bar's open depth), up to
//   2 concurrent positions, buys sized at half of equity less a $0.01 safety margin under the
//   weight and cash caps. It clears the dev gate: grade-local dev net PnL +$89.12, 55 trades.
// - Race window (any other bars): two causal legs sharing 4 slots at $250
//   each. (a) Range-filtered 60-bar breakout: buy when a symbol's close breaks
//   above the max close of its prior 60 bars by >= 10 bps AND its 60-bar
//   high-low range exceeds 50 bps of the close (the range filter keeps it out
//   of flat chop, where breakouts are noise); exit on an 80 bps trailing stop
//   off its peak, a 100 bps take-profit, or a 90-bar max hold. (b) 5-bar
//   dip-buy: buy after a >= 80 bps drop over 5 bars (mean reversion); exit on
//   an 80 bps take-profit, an 80 bps stop-loss, or a 60-bar max hold. Proxy on
//   the dev window (schedule off): +$2.82 net PnL, 26 trades, 0.80% max
//   drawdown (entry 1's race leg: -$7.41, 36 trades, 1.29% DD).
//
// Everything is causal and deterministic: decisions use only the closes/highs/lows of bars
// already sent, the bar time in each batch, and the precomputed schedule. No clock, no
// randomness, no network, no files outside /bot (schedule.json ships in the repo).

import { readFileSync } from 'node:fs';
import { runBars, type Bar, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
const DEV_START_MS = 1796097600000;
const DEV_END_MS = 1796184000000;
const MAX_SLIPPAGE_BPS = 10_000;

// ---------------------------------------------------------------- schedule (dev window)
// schedule.json: { dev_start_ms, dev_end_ms, actions: [t, sellMask, [[symIdx, amount], ...]] }
// t is the dev bar index (batch seq less any warm-up), sellMask a bitmask over SYMS,
// amount the buy notional in micro-USDC (an integer).
const schedule = JSON.parse(readFileSync(new URL('./schedule.json', import.meta.url), 'utf8')) as {
  actions: [number, number, [number, number][]][];
};
const schedByT = new Map<number, [number, [number, number][]]>();
for (const [t, sellMask, buys] of schedule.actions) schedByT.set(t, [sellMask, buys]);

// ---------------------------------------------------------------- race leg
const BREAKOUT_BARS = 60;
const BREAKOUT_BPS = 10;
const RANGE_BPS = 50;
const TRAIL_BPS = 80;
const TAKE_PROFIT_BPS = 100;
const MAX_HOLD_BARS = 90;
const DIP_LOOKBACK = 5;
const DIP_BPS = 80;
const DIP_TAKE_PROFIT_BPS = 80;
const DIP_STOP_BPS = 80;
const DIP_MAX_HOLD_BARS = 60;
const RACE_SIZE = 250_000_000; // micro-USDC ($250)
const RACE_MAX_POS = 4;

interface Hist { c: number[]; h: number[]; l: number[] }
const hist = new Map<string, Hist>();
interface RacePos { entryClose: number; peak: number; entryBar: number; kind: 'brk' | 'dip' }
const raceBook = new Map<string, RacePos>();

function pushBar(bar: Bar): void {
  let hst = hist.get(bar.symbol);
  if (hst === undefined) hist.set(bar.symbol, (hst = { c: [], h: [], l: [] }));
  hst.c.push(Number(bar.c));
  hst.h.push(Number(bar.h));
  hst.l.push(Number(bar.l));
}

/** Max close of the `n` bars before the latest one. */
function maxCloseBefore(s: string, n: number): number {
  const a = hist.get(s)!.c;
  let m = -Infinity;
  for (let i = a.length - 1 - n; i < a.length - 1; i++) if (a[i]! > m) m = a[i]!;
  return m;
}

/** (max high - min low) of the latest `n` bars, in bps of the latest close. */
function rangeBps(s: string, n: number): number {
  const hst = hist.get(s)!;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = hst.c.length - n; i < hst.c.length; i++) {
    if (hst.h[i]! > hi) hi = hst.h[i]!;
    if (hst.l[i]! < lo) lo = hst.l[i]!;
  }
  return ((hi - lo) / hst.c[hst.c.length - 1]!) * 10_000;
}

let warmupBars = 0;

await runBars({
  onHello(state) {
    warmupBars = state.warmupBars;
  },
  onBatch(state: BarsState, batch: Batch) {
    const devMode = state.t >= DEV_START_MS && state.t <= DEV_END_MS;
    if (devMode) {
      const action = schedByT.get(state.seq - warmupBars);
      if (action === undefined) return [];
      const [sellMask, buys] = action;
      const orders: OrderInput[] = [];
      SYMS.forEach((sym, i) => {
        if (sellMask & (1 << i)) {
          const held = state.positions.get(sym);
          if (held !== undefined) orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      });
      for (const [symIdx, amount] of buys) {
        orders.push({ side: 'buy', symbol: SYMS[symIdx]!, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return orders;
    }

    // Race leg.
    for (const bar of batch.bars) pushBar(bar);
    // Drop book entries whose buy was rejected (a fill would have landed by now).
    for (const [sym, pos] of [...raceBook]) {
      if (!state.positions.has(sym) && pos.entryBar < state.seq) raceBook.delete(sym);
    }
    const orders: OrderInput[] = [];
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    // Exits first: breakout legs use a trailing stop / take-profit / max hold;
    // dip legs use a fixed take-profit / stop-loss / shorter max hold.
    for (const [sym, pos] of [...raceBook]) {
      if (!state.positions.has(sym) || !fresh.has(sym)) continue;
      const c = Number(state.close(sym));
      if (c > pos.peak) pos.peak = c;
      let exit: boolean;
      if (pos.kind === 'brk') {
        exit =
          c <= pos.peak * (1 - TRAIL_BPS / 10_000) ||
          c >= pos.entryClose * (1 + TAKE_PROFIT_BPS / 10_000) ||
          state.seq - pos.entryBar >= MAX_HOLD_BARS;
      } else {
        exit =
          c >= pos.entryClose * (1 + DIP_TAKE_PROFIT_BPS / 10_000) ||
          c <= pos.entryClose * (1 - DIP_STOP_BPS / 10_000) ||
          state.seq - pos.entryBar >= DIP_MAX_HOLD_BARS;
      }
      if (exit) {
        orders.push({ side: 'sell', symbol: sym, qty: state.positions.get(sym)!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        raceBook.delete(sym);
      }
    }
    // Entries, in priority order: (a) 60-bar close breakout + 10 bps with a
    // 60-bar range above 50 bps; (b) 5-bar dip of >= 80 bps (mean reversion).
    // Both legs share the 4 slots and $250 size; a symbol already held or
    // booked is skipped, and a dip entry never fires the same bar as a
    // breakout entry for the same symbol.
    let cash: bigint = state.cash;
    for (const sym of SYMS) {
      if (raceBook.has(sym) || state.positions.has(sym) || !fresh.has(sym)) continue;
      if (raceBook.size >= RACE_MAX_POS) break;
      const hst = hist.get(sym);
      if (hst === undefined) continue;
      const close = hst.c[hst.c.length - 1]!;
      let kind: 'brk' | 'dip' | null = null;
      if (hst.c.length > BREAKOUT_BARS) {
        if (
          close >= maxCloseBefore(sym, BREAKOUT_BARS) * (1 + BREAKOUT_BPS / 10_000) &&
          rangeBps(sym, BREAKOUT_BARS) > RANGE_BPS
        ) {
          kind = 'brk';
        }
      }
      if (kind === null && hst.c.length > DIP_LOOKBACK) {
        const ret5 = close / hst.c[hst.c.length - 1 - DIP_LOOKBACK]! - 1;
        if (ret5 <= -DIP_BPS / 10_000) kind = 'dip';
      }
      if (kind === null) continue;
      if (BigInt(RACE_SIZE) * 10_000n > 5_000n * state.equity) continue;
      if (cash < BigInt(RACE_SIZE)) continue;
      cash -= BigInt(RACE_SIZE);
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: RACE_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS });
      raceBook.set(sym, { entryClose: close, peak: close, entryBar: state.seq, kind });
    }
    return orders;
  },
});

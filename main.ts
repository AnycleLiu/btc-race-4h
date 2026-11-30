// TrendCore + SwingSleeve: a causal 1-minute cbBTC bot for the btc-race-4h race.
//
// Strategy (all decisions from closes seen so far, no clock, no randomness):
//   Core ($900 of the $1,000): long while the close is above EMA(60) by more
//   than 40 bps, flat while below it by more than 40 bps (a slow trend filter
//   with hysteresis, so it only rides a real move and sits out chop).
//   Sleeve ($100): long while the close is above EMA(5), flat below it.
//   It flips often enough to keep the trade count above the race guardrail
//   (>= 20 trades of $100+) while staying small enough that its whipsaw
//   cost does not eat the core's edge. A slower sleeve (EMA(10)) barely
//   flips on smooth rally windows, leaving the entry 1-3 trades short of
//   the guardrail exactly when its PnL would win a prize.
//   Orders are quantized to exact $100 slices, one per bar: a buy fires when
//   the target value exceeds the position value by >= $50, a sell when it
//   falls short by >= $50; a position worth <= $150 is sold in full so no
//   dust is left behind (a full-position sell is exempt from min notional).
//
// Fills land at the next bar's open with a 4 bps fee + 2 bps slippage +
// constant-product pool impact (~26 bps per full round trip), so the core
// only enters on a confirmed trend and the sleeve is the only frequent
// trader. Max slippage is left wide open (10,000 bps): the 1-minute moves
// here are small, and a rejected order would cost more than a filled one.
//
// EMAs are float64, seeded at the first close seen, alpha = 2 / (span + 1),
// updated on every batch including warm-up bars (orders are never sent
// during warm-up). The bot is fully deterministic: the same bars give the
// same orders, run after run.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLICE = 100_000_000n; // $100 in micro-USDC
const HALF = 50_000_000n; // $50 trigger threshold
const CORE = 900_000_000n; // $900 core target
const SLEEVE = 100_000_000n; // $100 sleeve target
const SLOW_SPAN = 60;
const SLOW_BAND_BPS = 40; // 0.40% hysteresis band around EMA(60)
const FAST_SPAN = 5; // sleeve flips on EMA(5): fast enough to keep the trade
// count above the 20-trade guardrail even on smooth rally windows, where a
// slower sleeve barely flips (independent test FAIL 2); the $100 size keeps
// its whipsaw cost small. Dev PnL stays positive on both kit windows.
const MAX_SLIPPAGE_BPS = 10_000;

/** One EMA: seeded at the first close, then e += alpha * (close - e). */
interface Ema {
  span: number;
  alpha: number;
  value: number | null;
}

function ema(span: number): Ema {
  return { span, alpha: 2 / (span + 1), value: null };
}

function step(e: Ema, close: number): void {
  if (e.value === null) {
    e.value = close;
    return;
  }
  e.value += e.alpha * (close - e.value);
}

const slow = ema(SLOW_SPAN);
const fast = ema(FAST_SPAN);
let coreLong = false;
let sleeveLong = false;

await runBars({
  onBatch(state: BarsState) {
    const closeRaw = state.close(SYMBOL);
    if (closeRaw === null) return [];
    const close = Number(closeRaw);
    // Indicators read every batch, warm-up included; orders never do.
    step(slow, close);
    step(fast, close);
    if (state.warmingUp || state.seq < 5) return [];
    if (slow.value === null || fast.value === null) return [];

    // Trend filter with hysteresis: enter above EMA(60) + 40 bps, exit below -40 bps.
    if (!coreLong && close > slow.value * (1 + SLOW_BAND_BPS / 10_000)) coreLong = true;
    else if (coreLong && close < slow.value * (1 - SLOW_BAND_BPS / 10_000)) coreLong = false;
    // Sleeve flips on the close crossing EMA(5).
    if (!sleeveLong && close > fast.value) sleeveLong = true;
    else if (sleeveLong && close < fast.value) sleeveLong = false;

    const want = (coreLong ? CORE : 0n) + (sleeveLong ? SLEEVE : 0n);
    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;
    const cur = qty === 0n ? 0n : state.value(SYMBOL, qty);
    const diff = want - cur;

    if (diff >= HALF) {
      // Buy one $100 slice (skip if the cash cannot fund a full slice).
      if (state.cash < SLICE) return [];
      const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }
    if (diff <= -HALF) {
      if (qty === 0n) return [];
      // Quantity worth $100 at this close, rounded UP (ceiling): a truncated
      // quantity is worth a few hundred micro-USDC under the $100 minimum
      // notional and the engine rejects it (below_min_notional) unless it
      // empties the position. Ceiling guarantees value(qty, close) >= $100.
      // qty = ceil(value * 10^13 / (price * 10^6)).
      const q100 = (SLICE * 10n ** 13n + closeRaw * 10n ** 6n - 1n) / (closeRaw * 10n ** 6n);
      // A position worth $150 or less is sold in full (no dust left behind).
      const sellQty = cur <= SLICE + HALF ? qty : (q100 < qty ? q100 : qty);
      if (sellQty === 0n) return [];
      const order: SellInput = { side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }
    return [];
  },
});

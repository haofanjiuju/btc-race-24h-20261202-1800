// Dip-reversion bot for btc-race-24h-20261202-1800.
//
// Idea, from the dev window's own structure: on 1-minute cbBTC bars the price
// whipsaws around a slow mean. Big 5-minute up-moves revert hard over the next
// 10 minutes, while drops grind on, so chasing momentum loses money here and
// every baseline (EMA cross, Donchian, RSI-Bollinger, plain momentum) ends the
// dev window negative. What works is the other side: wait until the close sits
// far below its slow moving average, wait one more beat for the fall to stop
// (the 3-minute return back at or above zero), buy the whole stake, and sell
// when the price recovers to the average, or on a take-profit / stop-loss.
//
//   - Signal: close at least 55 bps below the 330-bar SMA of closes, and the
//     trailing 3-minute return no longer negative (the dip has stopped falling).
//   - Exit: the close recovers to the SMA, or the position is up 80 bps on its
//     filled cost, or down 60 bps on its filled cost.
//   - One position at a time, full cash in, whole position out. No network, no
//     clock, no randomness: every decision is a pure function of the closes
//     seen so far, so two runs on the same bars give the same orders.
//
// Sizing note: a full-size round trip pays about 30 bps in fees, slippage and
// pool impact at the dev window's depth, so entries only fire on a 55 bps dip
// and exits need a real recovery, not noise. On the dev window this fires 4
// round trips, all winners, max drawdown about 0.4%.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Slow mean window, in bars (about 5.5 hours of 1-minute bars). */
const SMA_BARS = 330;
/** Entry: close this many bps below the SMA. */
const DIP_BPS = 55;
/** Exit: take profit / stop loss, in bps on the filled cost. */
const TAKE_PROFIT_BPS = 80;
const STOP_LOSS_BPS = 60;
/** A buy's fill may sit at most this far past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;
/** The dip has stopped falling when the trailing 3-bar return is not negative. */
const STAB_BARS = 3;

/** Rolling closes and their running sum, so the SMA is one subtraction. */
const closes: number[] = [];
let closesSum = 0;

function pushClose(close: number): void {
  closes.push(close);
  closesSum += close;
  if (closes.length > SMA_BARS) closesSum -= closes.shift()!;
}

function sma(): number | null {
  if (closes.length < SMA_BARS) return null;
  return closesSum / SMA_BARS;
}

/** Price of one whole unit of the symbol in USDC, from the harness's integer close. */
function closeUsd(state: BarsState): number | null {
  const c = state.close(SYMBOL);
  if (c === null) return null;
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return null;
  return Number(c) / 10 ** sym.price_scale;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      const c = Number(bar.c) / 10 ** (state.symbols.get(SYMBOL)?.price_scale ?? 5);
      pushClose(c);
    }
    if (state.warmingUp) return [];

    const close = closeUsd(state);
    const mean = sma();
    if (close === null || mean === null) return [];

    const held = state.positions.get(SYMBOL);
    if (held !== undefined) {
      const value = state.value(SYMBOL, held.qty);
      const cost = held.cost;
      const up = value * 10000n >= cost * BigInt(10000 + TAKE_PROFIT_BPS);
      const down = value * 10000n <= cost * BigInt(10000 - STOP_LOSS_BPS);
      if (close >= mean || up || down) {
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
      return [];
    }

    // Flat: enter only on a deep dip that has stopped falling.
    const dipBps = ((close - mean) / mean) * 10000;
    const n = closes.length;
    const stabilised = n > STAB_BARS && closes[n - 1]! >= closes[n - 1 - STAB_BARS]!;
    if (dipBps <= -DIP_BPS && stabilised && state.cash > 0n) {
      const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [buy];
    }
    return [];
  },
});

// BTC scalp race bot — cbBTC on 1-minute bars, long-only mean reversion.
// Entry: RSI(12) oversold AND close below the lower Bollinger band (10, 1.25).
// Exit: whole position at +2.5% take-profit, -1.5% stop-loss, or RSI(12) > 75.
// Fixed ~$150 notional per buy.
// Deterministic: float64 indicators only, no clock/env/Math.random (hello.seed
// available if entropy were ever needed). All diagnostics on stderr.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

const RSI_PERIOD = 12;
const RSI_ENTRY = 38;
const RSI_EXIT = 75;
const BB_PERIOD = 10;
const BB_STD = 1.25;
// ~$150 at USDC 6 decimals (1e6 quote units per USDC).
const BUY_NOTIONAL = 150_000_000n;
const TAKE_PROFIT_NUM = 1025n; // +2.5%
const TAKE_PROFIT_DEN = 1000n;
const STOP_LOSS_NUM = 985n;    // -1.5%
const STOP_LOSS_DEN = 1000n;
const MAX_SLIPPAGE_BPS = 100;  // 1% cap on slipped+impacted move

interface Series {
  closes: number[];
  first: number[];
  gain: number | null;
  loss: number | null;
  last: number | null;
}

const series = new Map<string, Series>();

function get(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], first: [], gain: null, loss: null, last: null };
    series.set(symbol, s);
  }
  return s;
}

function push(s: Series, close: number): void {
  s.closes.push(close);
  const keep = Math.max(RSI_PERIOD, BB_PERIOD) + 2;
  if (s.closes.length > keep) s.closes.shift();

  if (s.last !== null) {
    const change = close - s.last;
    const up = change > 0 ? change : 0;
    const down = change < 0 ? -change : 0;
    if (s.gain === null || s.loss === null) {
      s.first.push(change);
      if (s.first.length === RSI_PERIOD) {
        s.gain = s.first.reduce((a, x) => a + (x > 0 ? x : 0), 0) / RSI_PERIOD;
        s.loss = s.first.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / RSI_PERIOD;
      }
    } else {
      s.gain = (s.gain * (RSI_PERIOD - 1) + up) / RSI_PERIOD;
      s.loss = (s.loss * (RSI_PERIOD - 1) + down) / RSI_PERIOD;
    }
  }
  s.last = close;
}

function rsiValue(s: Series): number | null {
  if (s.gain === null || s.loss === null) return null;
  const moved = s.gain + s.loss;
  if (moved === 0) return 50;
  return (100 * s.gain) / moved;
}

function bandStats(s: Series): { mean: number; lower: number } | null {
  if (s.closes.length < BB_PERIOD) return null;
  const window = s.closes.slice(-BB_PERIOD);
  const mean = window.reduce((a, x) => a + x, 0) / BB_PERIOD;
  const variance = window.reduce((a, x) => a + (x - mean) * (x - mean), 0) / BB_PERIOD;
  return { mean, lower: mean - BB_STD * Math.sqrt(variance) };
}

await runBars({
  onBatch(state, batch) {
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const buyNotional = BUY_NOTIONAL < minNotional ? minNotional : BUY_NOTIONAL;

    // Build indicator history from every bar, warm-up included (no orders while warming up).
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      push(get(SYMBOL), Number(bar.c));
    }

    if (state.warmingUp) return [];

    const s = get(SYMBOL);
    const close = Number(state.close(SYMBOL) ?? 0);
    const held = state.positions.get(SYMBOL);
    const hasPosition = held !== undefined && held.qty > 0n;
    const r = rsiValue(s);
    const bands = bandStats(s);

    const orders: (BuyInput | SellInput)[] = [];

    // ---- Exit: whole position ----
    if (hasPosition) {
      let exit = false;
      const value = state.value(SYMBOL, held.qty);
      if (value * TAKE_PROFIT_DEN >= held.cost * TAKE_PROFIT_NUM) exit = true; // take profit
      if (value * STOP_LOSS_DEN <= held.cost * STOP_LOSS_NUM) exit = true;      // stop loss
      if (r !== null && r > RSI_EXIT) exit = true;                              // RSI normalised
      if (exit && orders.length < caps.max_orders_per_bar) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return orders;
    }

    // ---- Entry: mean reversion long ----
    if (r !== null && bands !== null && r < RSI_ENTRY && close < bands.lower) {
      const cash = state.cash;
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      let slice = buyNotional;
      if (slice > byWeight) slice = byWeight;
      if (slice > cash) slice = cash;
      if (slice > 0n && slice >= minNotional && orders.length < caps.max_orders_per_bar) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return orders;
  },
});

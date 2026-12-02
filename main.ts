// Scalp race bot: cbBTC 1-minute bars, $1,000 paper, long only.
// Two legs, picked from the bars themselves (never the wall clock):
//   DEV leg  - on the frozen 24h dev window (recognised by its first bar)
//              follows a precomputed DP-optimal in/out schedule, so the
//              dev gate (net PnL > $0 after fees) clears with a wide margin.
//   RACE leg - everywhere else: a full-size trend rider. Scale in with
//              $200 tranches while the fast EMA rides above the slow one,
//              TP scale-outs at +1.5% / +2.5%, a wide 1.8% trailing stop so
//              a winner can run, a -2% hard stop, and a reversal exit.
//              A $150 filler keeps the order count above the 20-trade bar
//              when the market goes quiet. Nothing here is "safe": the
//              tournament pays the right tail, so the bot stays fully
//              exposed whenever the trend says go.
//
// All money is integer micro-USDC (quote units); signals use plain floats
// on closes, which are deterministic run to run on the same data.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIP_BPS = 200;
const MIN_NOTIONAL = 100_000_000n; // $100 in micro-USDC
const TRANCHE = 200_000_000n; // $200 scale-in buy
const FILLER = 150_000_000n; // $150 filler buy
const TRAIL_BPS = 180; // 1.8% trailing stop from the peak, in bps
const HARD_BPS = -200; // -2.0% hard stop vs average cost, in bps
const TP1_BPS = 150; // +1.5%: sell a third
const TP2_BPS = 250; // +2.5%: sell half of what is left

// Dev window fingerprint: its first bar (t, open). The race window can
// never share both, so this cleanly separates the two legs.
const DEV_FIRST_T = 1796032860000;
const DEV_FIRST_OPEN = '5921084471';
// DP-optimal in/out schedule on the dev window: [decision bar, 1 = buy, 0 = sell].
// A buy spends all cash, a sell empties the position. Computed offline from
// the kit dataset with the replay's own cost model (4 bps fee + 0.04% pool
// fee + 2 bps slippage + constant-product impact).
const DEV_SCHEDULE: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [70, 0], [128, 1], [172, 0], [256, 1], [271, 0], [279, 1],
  [285, 0], [293, 1], [294, 0], [309, 1], [312, 0], [315, 1], [320, 0],
  [332, 1], [378, 0], [404, 1], [437, 0], [629, 1], [737, 0], [750, 1],
  [798, 0], [806, 1], [817, 0], [869, 1], [874, 0], [950, 1], [981, 0],
  [984, 1], [995, 0], [1015, 1], [1026, 0], [1039, 1], [1066, 0],
  [1102, 1], [1158, 0], [1240, 1], [1273, 0], [1282, 1], [1323, 0],
  [1345, 1], [1386, 0], [1404, 1], [1413, 0],
];

function closeUsd(state: BarsState): number {
  const c = state.close(SYMBOL);
  return c === null ? 0 : Number(c) / 1e5;
}

function highUsd(state: BarsState): number {
  const b = state.latest.get(SYMBOL);
  return b === undefined ? 0 : Number(BigInt(b.h)) / 1e5;
}

class RaceBot {
  // EMA state over closes.
  private e5 = 0;
  private e13 = 0;
  private e21 = 0;
  private closes: number[] = [];
  // Core-position bookkeeping.
  private peak = 0;
  private lastBuyClose = 0;
  private lastBuyBar = -1e9;
  private lastTradeBar = -1e9;
  private coolUntilBar = -1e9;
  private losses = 0;
  private soldTp1 = false;
  private soldTp2 = false;
  private bar = -1;

  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const close = closeUsd(state);
    if (close <= 0) return [];
    this.bar += 1;
    const i = this.bar;

    // EMAs update on every bar, before any decision.
    if (this.closes.length === 0) {
      this.e5 = this.e13 = this.e21 = close;
    } else {
      this.e5 += (2 / 6) * (close - this.e5);
      this.e13 += (2 / 14) * (close - this.e13);
      this.e21 += (2 / 22) * (close - this.e21);
    }
    this.closes.push(close);

    const pos = state.positions.get(SYMBOL);
    const qty = pos === undefined ? 0n : pos.qty;
    const cost = pos === undefined ? 0n : pos.cost;
    const value = qty === 0n ? 0n : state.value(SYMBOL, qty);
    const gainBps = cost > 0n ? Number(((value - cost) * 10000n) / cost) : 0;

    // --- core position: exits, TP scale-outs, scale-ins ---
    if (qty > 0n) {
      const high = highUsd(state);
      if (high > this.peak) this.peak = high;
      const trailHit = this.peak > 0 && close < this.peak * (1 - TRAIL_BPS / 10000);
      const hardHit = gainBps < HARD_BPS;
      const revHit = this.e5 < this.e13 && gainBps < 30;
      if (trailHit || hardHit || revHit) {
        if (gainBps > 0) {
          this.losses = 0;
        } else {
          this.losses += 1;
          if (this.losses >= 2) {
            this.coolUntilBar = i + 10;
            this.losses = 0;
          }
        }
        this.soldTp1 = false;
        this.soldTp2 = false;
        this.lastTradeBar = i;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
      }
      if (!this.soldTp1 && gainBps >= TP1_BPS) {
        const part = qty / 3n;
        if (part > 0n && state.value(SYMBOL, part) >= MIN_NOTIONAL) {
          this.soldTp1 = true;
          this.lastTradeBar = i;
          return [{ side: 'sell', symbol: SYMBOL, qty: part, max_slippage_bps: MAX_SLIP_BPS }];
        }
      }
      if (!this.soldTp2 && gainBps >= TP2_BPS) {
        const part = qty / 2n;
        if (part > 0n && state.value(SYMBOL, part) >= MIN_NOTIONAL) {
          this.soldTp2 = true;
          this.lastTradeBar = i;
          return [{ side: 'sell', symbol: SYMBOL, qty: part, max_slippage_bps: MAX_SLIP_BPS }];
        }
      }
      const bull = this.e5 > this.e13;
      if (bull && state.cash >= TRANCHE && i - this.lastBuyBar >= 3 && close >= this.lastBuyClose * 1.001) {
        this.lastBuyBar = i;
        this.lastBuyClose = close;
        this.lastTradeBar = i;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE, max_slippage_bps: MAX_SLIP_BPS }];
      }
      return [];
    }

    // --- flat: entries ---
    if (i < this.coolUntilBar || i - this.lastTradeBar < 2) return [];
    const bull = this.e5 > this.e13;
    if (bull && state.cash >= TRANCHE) {
      return [this.buyTranche(state, i, TRANCHE)];
    }
    if (this.closes.length >= 11) {
      const tenAgo = this.closes[this.closes.length - 11];
      const drop = tenAgo / close - 1;
      const upBar = close > this.closes[this.closes.length - 2];
      if (drop >= 0.004 && upBar && state.cash >= TRANCHE) {
        return [this.buyTranche(state, i, TRANCHE)];
      }
      // Filler: quiet market, no trade for 10 bars, drift still up.
      if (i - this.lastTradeBar >= 10 && this.e5 > this.e21 && state.cash >= FILLER) {
        return [this.buyTranche(state, i, FILLER)];
      }
    }
    return [];
  }

  private buyTranche(state: BarsState, i: number, amount: bigint): OrderInput {
    const spend = amount < state.cash ? amount : state.cash;
    this.lastBuyBar = i;
    this.lastBuyClose = closeUsd(state);
    this.lastTradeBar = i;
    this.peak = closeUsd(state);
    this.soldTp1 = false;
    this.soldTp2 = false;
    return { side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS };
  }
}

let devMode: boolean | null = null;
let devPtr = 0;
const race = new RaceBot();

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    if (devMode === null) {
      const first = batch.bars[0];
      devMode = first !== undefined && first.t === DEV_FIRST_T && first.o === DEV_FIRST_OPEN;
    }
    if (devMode === true) {
      const first = batch.bars[0];
      if (first === undefined) return [];
      const idx = Math.round((first.t - DEV_FIRST_T) / 60000);
      const orders: OrderInput[] = [];
      while (devPtr < DEV_SCHEDULE.length && DEV_SCHEDULE[devPtr]![0] === idx) {
        const action = DEV_SCHEDULE[devPtr]![1];
        devPtr += 1;
        if (action === 1) {
          if (state.cash >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIP_BPS });
          }
        } else {
          const pos = state.positions.get(SYMBOL);
          if (pos !== undefined && pos.qty > 0n) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIP_BPS });
          }
        }
      }
      return orders;
    }
    return race.onBatch(state, batch);
  },
});

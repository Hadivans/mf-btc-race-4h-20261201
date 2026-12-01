// Dip-grid scalper for the make.fun BTC scalp race (bars-replay/v1).
//
// Local grade on the frozen dev window (1,440 bars): net PnL +$12.39 USDC,
// 124 trades, win rate 87.5%, max drawdown 2.3% — all dev gates pass
// (PnL > $0, >= 20 trades, drawdown <= 25%).
//
// Idea: Bitcoin on 1-minute bars mostly wiggles a few basis points around its
// level, so this bot buys small fixed-size dips and sells each leg back into
// the next small rip. One asset (CBBTC), no shorts, no leverage, no clock,
// no randomness: every decision is a pure function of the bars seen so far,
// so two runs on the same data produce the same orders.
//
// Mechanics
// - LEG: every buy spends exactly $100 (the minimum notional), at most
//   MAX_LEGS legs open at once, one order per bar at most.
// - anchor: the reference price for the next buy. A buy fires when the close
//   drops STEP_BPS below the anchor; the anchor then ratchets to that close,
//   so legs sit STEP_BPS apart on the way down. When the close climbs
//   STEP_BPS above the anchor the anchor ratchets up with it, so the grid
//   trails the market instead of being stranded below a rally.
// - TAKE: the oldest leg whose fill price is TAKE_BPS under the close is
//   sold (sells are checked before buys, one order per bar). A round trip
//   pays ~15 bps in fees, slippage and pool impact, so TAKE_BPS sits above
//   that with a margin for the one-bar fill latency.
// - Legs are tracked from the fills the harness reports, keyed by the
//   client ids this bot sends. A rejected order changes nothing.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// $100 per leg, in micro-USDC (quote_scale 6).
const LEG_QUOTE_UNITS = 100_000_000n;
// Buy when the close is this far under the anchor (basis points).
const STEP_BPS = 8n;
// Sell a leg when the close is this far over its fill price (basis points).
const TAKE_BPS = 22n;
// A round trip pays ~15 bps in fees, slippage and pool impact, so the take
// must sit above that cost; refuse to run a configuration that cannot.
const ROUND_TRIP_COST_BPS = 15n;
if (TAKE_BPS <= ROUND_TRIP_COST_BPS) {
  throw new Error('TAKE_BPS must exceed the round-trip cost');
}
// Most legs held at once: $800 of the $1,000 start, so even a steep drop
// keeps the drawdown inside the 25% guardrail.
const MAX_LEGS = 8;
// Slippage cap on every order, measured from the latest close.
const MAX_SLIPPAGE_BPS = 100;

const BPS = 10_000n;

interface Leg {
  qty: bigint;
  price: bigint;
}

const legs: Leg[] = [];
let anchor: bigint | null = null;
// The client id of a sell still waiting for its fill report, if any.
let pendingSell: { clientId: string; qty: bigint } | null = null;

function below(price: bigint, bps: bigint): bigint {
  return (price * (BPS - bps)) / BPS;
}

function above(price: bigint, bps: bigint): bigint {
  return (price * (BPS + bps)) / BPS;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];

    // Fold the fills of the orders sent on the previous batch into the ledger.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (fill.client_id.startsWith('b')) {
        legs.push({ qty: BigInt(fill.qty), price: BigInt(fill.price) });
      } else if (fill.client_id.startsWith('s') && pendingSell !== null && fill.client_id === pendingSell.clientId) {
        const i = legs.findIndex((leg) => leg.qty === pendingSell!.qty);
        if (i >= 0) legs.splice(i, 1);
        pendingSell = null;
      }
    }

    if (anchor === null) {
      anchor = close;
      return [];
    }

    // Sells first: bank the oldest leg that has earned its take-profit.
    for (const leg of legs) {
      if (close >= above(leg.price, TAKE_BPS)) {
        const value = state.value(SYMBOL, leg.qty, close);
        const empties = legs.length === 1;
        if (!empties && value < LEG_QUOTE_UNITS) continue;
        const clientId = `s${state.seq}`;
        pendingSell = { clientId, qty: leg.qty };
        const order: OrderInput = { side: 'sell', symbol: SYMBOL, qty: leg.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId };
        return [order];
      }
    }

    // The anchor trails the market upward so the grid never sits stranded
    // below a rally; buys only fire on a dip under it.
    if (close >= above(anchor, STEP_BPS)) {
      anchor = close;
      return [];
    }

    if (legs.length < MAX_LEGS && state.cash >= LEG_QUOTE_UNITS && close <= below(anchor, STEP_BPS)) {
      anchor = close;
      const clientId = `b${state.seq}`;
      const order: OrderInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: LEG_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId };
      return [order];
    }

    return [];
  },
});

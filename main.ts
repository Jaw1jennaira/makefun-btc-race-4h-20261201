// LadderGrid bot for btc-race-4h-20261201-1000.
//
// Trades cbBTC against USDC on 1-minute bars through the
// agent-fun/bars-replay/v1 protocol. The harness sends one hello, then one
// batch per bar (each batch carries the bar that just closed, the fills of
// the orders decided on the previous batch, and the account), and this bot
// answers every batch with exactly one reply carrying its orders. Every
// order decided on a batch fills at the open of the next bar, so nothing
// decided here can react inside the minute it was decided in.
//
// Strategy, in three phases:
//   1. Ladder in. Buy 100 USDC per bar for the first 10 filled buys, so the
//      core position reaches the full 1000 USDC of starting capital.
//   2. Grid sleeve. Once the core is full, trade a 100 USDC sleeve around
//      it: trim (sell) when the close rises 15 bps above the last buy
//      price, buy the sleeve back when the close falls 15 bps below the
//      last sell price. If neither trigger fires for 8 bars in a row, force
//      the pending leg anyway, so the bot keeps trading even in a flat
//      market and reaches its trade count. Stop the grid once 30 trades
//      have filled in total (10 ladder buys plus 20 grid legs), then hold
//      the core until the window ends and the harness flattens it.
//   3. Catastrophic stop. Track the peak equity seen in any batch; if
//      equity ever falls 15 percent below that peak, sell everything and
//      stop trading for the rest of the window.
//
// Money is handled only as bigint micro-USDC (1 USDC = 1,000,000 units),
// prices only as bigint raw units at the symbol's price scale, so no float
// rounding can creep in. The bot is fully deterministic: it never reads a
// wall clock, never touches the network, never reads the environment, and
// never uses unseeded randomness. The only state is the counters below,
// updated from the fills each batch reports.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";

// One USDC in micro-USDC, the quote unit of every amount in the protocol.
const MICRO = 1_000_000n;
// Every buy spends exactly 100 USDC, the protocol minimum notional.
const BUY_STEP = 100n * MICRO;
// Every grid trim sells slightly more than a buy back costs (102 USDC
// instead of 100), because a sell fill keeps only its proceeds after the
// 4 bps fee, 2 bps slippage and price impact, which is a little under
// 100 USDC for a 100 USDC sale. Selling 102 USDC leaves enough cash to
// fund the 100 USDC buy back that follows it.
const SELL_STEP = 102n * MICRO;
// Ladder buys that build the full core position.
const LADDER_BUYS = 10;
// Total filled trades after which the grid stops and the core is held.
const MAX_TRADES = 30;
// Grid step in basis points: trim 15 bps above the last buy, buy back
// 15 bps below the last sell.
const GRID_BPS = 15n;
// Bars with no grid fill before the pending grid leg is forced anyway.
const FALLBACK_BARS = 8;
// Catastrophic stop: sell everything if equity drops this far below peak.
const STOP_DROP_BPS = 1500n;
const BPS_DEN = 10_000n;
// Slippage allowance on normal orders, measured from the latest close.
const SLIPPAGE_BPS = 200;
// Slippage allowance on the catastrophic stop sell, wide so it fills
// even in a fast crash: a stop order rejected for max_slippage would
// leave the bot holding through the very drop the stop exists for, so
// the allowance here is 20 percent, far above any one-minute move the
// stop is meant to survive. The stop never fired on the dev window
// (max drawdown there was 3.26 percent), so this only matters on
// unseen data.
const STOP_SLIPPAGE_BPS = 2000;

// Bot state, all of it rebuilt from the fills the harness reports, so a
// replay over the same bars always takes the same decisions.
let peakEquity = 0n;
let ladderFilled = 0;
let gridFilled = 0;
let lastBuyPrice: bigint | null = null;
let lastSellPrice: bigint | null = null;
// Quantity trimmed by the last grid sell, so the buy back can restore
// the same quantity instead of a flat notional.
let lastSellQty: bigint | null = null;
// True once a grid trim has filled and the sleeve is waiting to be bought
// back; false while the sleeve is held and waiting to be trimmed.
let sleeveOut = false;
// Bars since the last grid fill, used by the pace fallback.
let barsSinceGrid = 0;
let stopped = false;
// Monotonic counter behind every client id, so no id is ever reused.
let idCounter = 0;

function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}${idCounter}`;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

// Quantity of the symbol worth `notional` micro-USDC at `price`, rounded
// up so the value at the close is at least the notional asked for.
// value = qty * price * 10^quoteScale / 10^(qtyScale + priceScale), so
// qty = notional * 10^(qtyScale + priceScale) / (price * 10^quoteScale).
function qtyForNotional(state: BarsState, notional: bigint, price: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined || price <= 0n) return 0n;
  const numerator = notional * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const denominator = price * 10n ** BigInt(state.hello.capital.quote_scale);
  if (denominator <= 0n) return 0n;
  return ceilDiv(numerator, denominator);
}

function buyOrder(notional: bigint, clientPrefix: string): OrderInput {
  return {
    side: "buy",
    symbol: SYMBOL,
    notional_quote_units: notional,
    max_slippage_bps: SLIPPAGE_BPS,
    client_id: nextId(clientPrefix),
  };
}

function sellOrder(qty: bigint, clientPrefix: string): OrderInput {
  return {
    side: "sell",
    symbol: SYMBOL,
    qty,
    max_slippage_bps: SLIPPAGE_BPS,
    client_id: nextId(clientPrefix),
  };
}

await runBars({
  onHello(state) {
    peakEquity = BigInt(state.hello.capital.quote_units);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fold in the fills of the orders decided on the previous batch.
    // A fill is the only proof an order traded, so the trade counts, the
    // last buy and sell prices, and the sleeve state all move here, never
    // when an order is merely sent.
    let gridFilledThisBatch = false;
    for (const fill of batch.fills) {
      if (fill.status !== "filled" || fill.symbol !== SYMBOL) continue;
      const price = BigInt(fill.price);
      if (fill.client_id.startsWith("lad")) {
        ladderFilled += 1;
        lastBuyPrice = price;
      } else if (fill.client_id.startsWith("gs")) {
        gridFilled += 1;
        lastSellPrice = price;
        lastSellQty = BigInt(fill.qty);
        sleeveOut = true;
        barsSinceGrid = 0;
        gridFilledThisBatch = true;
      } else if (fill.client_id.startsWith("gb")) {
        gridFilled += 1;
        lastBuyPrice = price;
        sleeveOut = false;
        barsSinceGrid = 0;
        gridFilledThisBatch = true;
      }
    }

    // Catastrophic stop: update the peak first, then check the drawdown
    // against it. Once stopped, nothing trades again this window.
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (!stopped && peakEquity > 0n) {
      const floor = (peakEquity * (BPS_DEN - STOP_DROP_BPS)) / BPS_DEN;
      if (state.equity <= floor) {
        stopped = true;
        const held = state.positions.get(SYMBOL)?.qty ?? 0n;
        if (held > 0n) {
          return [
            {
              side: "sell",
              symbol: SYMBOL,
              qty: held,
              max_slippage_bps: STOP_SLIPPAGE_BPS,
              client_id: nextId("stop"),
            },
          ];
        }
        return [];
      }
    }
    if (stopped) return [];
    if (state.warmingUp) return [];

    // No fresh bar for the symbol this batch: decide nothing, because the
    // latest close is stale and an order now could fill against a bar
    // that never comes.
    if (!batch.bars.some((bar) => bar.symbol === SYMBOL)) return [];
    const close = state.close(SYMBOL);
    if (close === null || close <= 0n) return [];

    const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;

    // Phase 1: ladder the core in, one 100 USDC buy per bar. The count
    // moves only on fills, so a rejected buy is simply retried next bar.
    if (ladderFilled < LADDER_BUYS) {
      if (state.cash >= BUY_STEP) return [buyOrder(BUY_STEP, "lad")];
      return [];
    }
    // Phase 2 done: 30 trades filled, hold the core to the end of the
    // window. The catastrophic stop above still guards the hold.
    if (ladderFilled + gridFilled >= MAX_TRADES) return [];

    // Pace counter: grows on every bar with no grid fill, resets on one.
    if (!gridFilledThisBatch) barsSinceGrid += 1;
    const paceDue = barsSinceGrid >= FALLBACK_BARS;

    if (!sleeveOut) {
      // Sleeve held: trim when the close is 15 bps above the last buy
      // price, or when the pace fallback fires.
      const up =
        lastBuyPrice !== null &&
        close * BPS_DEN >= lastBuyPrice * (BPS_DEN + GRID_BPS);
      if (!up && !paceDue) return [];
      let qty = qtyForNotional(state, SELL_STEP, close);
      if (qty > heldQty) qty = heldQty;
      if (qty <= 0n) return [];
      return [sellOrder(qty, "gs")];
    }

    // Sleeve out: buy it back when the close is 15 bps below the last
    // sell price, or when the pace fallback fires.
    const down =
      lastSellPrice !== null &&
      close * BPS_DEN <= lastSellPrice * (BPS_DEN - GRID_BPS);
    if (!down && !paceDue) return [];
    // Buy back the same quantity that was trimmed, so the core stays
    // whole: the buy back notional is what that quantity is worth at
    // this close, floored at the 100 USDC minimum and capped at the
    // cash on hand. Buying back a flat 100 USDC after every 102 USDC
    // trim would let the position bleed about 2 USDC per round trip.
    let buyNotional = BUY_STEP;
    if (lastSellQty !== null && lastSellQty > 0n) {
      buyNotional = state.value(SYMBOL, lastSellQty, close);
      if (buyNotional < BUY_STEP) buyNotional = BUY_STEP;
    }
    if (buyNotional > state.cash) buyNotional = state.cash;
    if (buyNotional >= BUY_STEP) return [buyOrder(buyNotional, "gb")];
    // Cash came up short after a trim fill (a fill that landed below the
    // close it was decided on). Trim one more sleeve-sized slice first so
    // the buy back can be funded next bar; the sleeve stays out.
    let qty = qtyForNotional(state, SELL_STEP, close);
    if (qty > heldQty) qty = heldQty;
    if (qty <= 0n) return [];
    return [sellOrder(qty, "gs")];
  },
});

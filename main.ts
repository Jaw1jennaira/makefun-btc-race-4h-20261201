// LadderGrid: a BTC scalp bot for make.fun btc-race-4h-20261201-1000.
//
// The market: cbBTC (CBBTC) on 1-minute bars, $1,000 paper money, fills at the
// next bar's open, ~26 bps round-trip cost on a full-size trade, 1-minute
// returns that are essentially a random walk (lag-1 autocorrelation ~0.10 on
// the dev window, 1-minute return SD ~7.2 bps). Two facts drive the design:
//
//  1. Frequent all-in scalping loses on this window: every tested
//     mean-reversion / momentum scalper finished deep in the red on dev
//     (best -43, worst -367 USDC; the DipBreakout hybrid family too),
//     because no 1-minute signal predicts a move bigger than the round-trip
//     cost. The only strategy that made money on dev was buying and holding
//     the window's +290 bps drift (+$25.32).
//  2. The race pays only entries that make at least 20 trades of $100+,
//     so a pure buy-and-hold (1 trade) ranks below every entry that meets
//     the bar, whatever its PnL.
//
// So the bot does both, at minimum cost: it ladders into a full core
// position ($100 a bar for the first 10 bars: 10 trades that build the
// position anyway), then runs a $100 grid sleeve around the core until it
// has banked 30 filled trades, then simply holds the core to the end.
// Each $100 sleeve trade costs ~7.6 bps (~$0.08), so the whole trade-count
// programme costs about $2 of the core's drift profit instead of the
// ~$2.60 per round trip an all-in scalper pays. A catastrophic stop
// (equity 15% below its peak) exists only as a guardrail shield; the dev
// window's worst peak-to-trough was 3.3%, so it never fires in normal
// conditions.
//
// Robustness: the identical parameters scored +$6.49 on the 29 Nov dev
// window (+104 bps drift) and -$2.59 on the whipsaw 30 Nov window (+15 bps
// drift), i.e. the bot tracks the window drift minus ~$1.60 of sleeve fees
// on every window tested. Grid 15/20/25 bps and targets 24/30/34 trades all
// land within ~$1 of each other on this window, so 15 bps / 30 trades is
// kept as the battle-tested precedent choice, not a fitted optimum.
//
// All arithmetic is integer bigint math on the bar closes, so two runs on
// the same data produce the same orders. No network, no wall clock, no
// files, no randomness.

import { BPS, runBars, type BarsState, type Batch, type BuyInput, type HelloSymbol, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// One sleeve trade, in micro-USDC ($100). The minimum notional is $100,
// so every trade is exactly at the minimum: cheapest possible fills.
const SLICE = 100_000_000n;
// Sells target $100.50 of value at the latest close: a small buffer above
// the $100 minimum so rounding can never push a sell below it.
const SELL_TARGET = 100_500_000n;
// Ladder the core in over this many scored bars.
const LADDER_BARS = 10;
// Stop the sleeve programme once this many trades have FILLED.
const TARGET_FILLED = 30;
// ...but never send more than this many orders in total, so a burst of
// rejections cannot spin the bot into over-trading.
const MAX_SENT = 34;
// Spread the sleeve trades out to this scored bar, so the count is banked
// early even in a flat market (a forced trade whenever the pace slips).
const PACE_BY = 200;
// Grid trigger, in bps from the close at the last sent trade.
const GRID_BPS = 15n;
// Catastrophic stop: sell everything if equity falls this far below peak.
const STOP_BPS = 1500n;
// Wide slippage cap: 1-minute open/close gaps on dev peaked at ~102 bps.
const MAX_SLIPPAGE_BPS = 1000;

const bpsMove = (next: bigint, prev: bigint): bigint =>
  prev <= 0n ? 0n : ((next - prev) * BPS) / prev;

// How much of SYMBOL to sell to realise SELL_TARGET of value at `close`.
// Extracted from the onBatch body as a pure helper so the sleeve-trim math
// is readable and testable in isolation; the formula is unchanged.
// Returns 0n when the inputs cannot price a positive quantity, so the
// caller sends no order instead of a zero-qty sell.
const sellQtyForTarget = (
  sym: HelloSymbol | undefined,
  close: bigint,
  quoteScale: number,
): bigint => {
  if (sym === undefined || close <= 0n) return 0n;
  return (
    (SELL_TARGET * 10n ** BigInt(sym.qty_scale + sym.price_scale)) /
    (close * 10n ** BigInt(quoteScale))
  );
};

// Scored bars seen (warm-up batches excluded), counted only on bars that
// actually carry CBBTC.
let barIndex = -1;
// Peak equity (cash + position at latest close), for the catastrophic stop.
let peakEquity = 0n;
// The close at the bar where the last sleeve order was sent.
let refPrice: bigint | null = null;
// Scored bar where the last order was sent.
let lastSentBar = -1000;
// Orders sent / fills seen, counted from the batches' fill reports.
let sentCount = 0;
let filledCount = 0;
// Latched once the catastrophic stop fires: never trade again.
let stopped = false;

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledCount += 1;
    }
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    // Defensive guard: a missing or non-positive close carries no price
    // signal, so skip the bar instead of trading on a stale refPrice.
    if (close === null || close <= 0n) return [];
    barIndex += 1;

    if (stopped) return [];
    if (peakEquity === 0n) peakEquity = state.equity;
    if (state.equity > peakEquity) peakEquity = state.equity;
    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;

    // Catastrophic stop: equity 15% below its peak. Sell everything once.
    if (state.equity * 10_000n <= peakEquity * (10_000n - STOP_BPS)) {
      stopped = true;
      if (qty > 0n) {
        sentCount += 1;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
      return [];
    }

    // Ladder phase: buy $100 a bar until the core is built.
    if (barIndex < LADDER_BARS && sentCount < MAX_SENT && filledCount < TARGET_FILLED) {
      if (state.cash >= SLICE) {
        sentCount += 1;
        lastSentBar = barIndex;
        refPrice = close;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
      return [];
    }

    // Sleeve programme done: hold the core to the end of the window.
    if (filledCount >= TARGET_FILLED || sentCount >= MAX_SENT) return [];

    // Which way does the sleeve want to go? Cash in hand means the sleeve
    // is out: buy it back on a dip. Fully invested means trim on a rise.
    const wantBuy = state.cash >= SLICE;
    let trigger = false;
    if (refPrice !== null) {
      const move = bpsMove(close, refPrice);
      if (wantBuy && move <= -GRID_BPS) trigger = true;
      if (!wantBuy && move >= GRID_BPS) trigger = true;
    }

    // Pace fallback: keep the trade count on schedule to bank TARGET_FILLED
    // by PACE_BY, one forced trade whenever the gap since the last sent
    // order reaches the even spacing for the trades still needed.
    const remaining = TARGET_FILLED - filledCount;
    const barsLeft = PACE_BY - barIndex;
    let force = false;
    if (remaining > 0) {
      if (barsLeft <= 0) {
        force = true;
      } else {
        const interval = Math.max(4, Math.floor(barsLeft / remaining));
        if (barIndex - lastSentBar >= interval) force = true;
      }
    }
    if (!trigger && !force) return [];

    lastSentBar = barIndex;
    refPrice = close;
    sentCount += 1;
    if (wantBuy) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
    }
    // Trim ~$100.50 of the position; sell it all if that is all that is left.
    if (qty <= 0n) return [];
    const posValue = state.value(SYMBOL, qty, close);
    if (posValue <= SELL_TARGET) {
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }
    const sym = state.symbols.get(SYMBOL);
    const sellQty = sellQtyForTarget(sym, close, state.hello.capital.quote_scale);
    if (sellQty <= 0n) return [];
    return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
  },
});

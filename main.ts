// cbBTC/USDC scalp-race bot — make.fun btc-race-4h-20261201-1000.
//
// What the dev window (1,440 one-minute bars, 30 Nov–1 Dec 2026) taught:
//   * BTC drifted +2.9% over the window while 1-minute returns had a
//     ~7.5 bps standard deviation. A full round trip costs ~26 bps in
//     fee + slippage + pool impact, so a tight grid (25 bps spacing)
//     trades at a loss: it pays the round trip to capture less than
//     the round trip. The grid therefore only works wide — 160 bps
//     between rungs — where a fill actually banks more than it costs.
//   * The window is mostly a slow drift with shallow pullbacks, so the
//     bulk of the money is made by simply being long. The bot holds a
//     90% core long, works the wide grid around it in 15%-of-equity
//     slices, and only steps aside on a genuine breakdown: price more
//     than 1.5% under its 100-bar EMA. Tight guards were swept and
//     rejected — they fire on noise and churn the core away.
//   * The race guardrail needs >= 20 fills in 240 bars, and a quiet
//     4 hours may offer the wide grid almost nothing. A pace overlay
//     therefore trades minimum-size ($100) slices when no fill has
//     landed for a while, alternating sell/buy and leaning with the
//     last 3 bars' tilt, so the fill count stays healthy without ever
//     touching the core. On the dev window every 240-bar slice lands
//     22–27 fills with this overlay on.
//   * Everything below is a pure function of the bars and fills the
//     harness sends: no clock, no randomness, no environment. Two runs
//     agree byte for byte.
//
// Amounts are harness integers: quote units are micro-USDC
// (1 USDC = 1e6), prices are raw at the symbol's price scale and
// quantities raw at its qty scale.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** Tuned constants (swept against the frozen dev window; see README). */
const CFG = {
  /** Core long size, share of equity, when flat and in the market. */
  coreFrac: 0.90,
  /** Grid rung spacing as a fraction of price: 0.016 = 160 bps. (A full
   *  round trip costs ~26 bps, so the rung must clear that with room.) */
  gridStep: 0.016,
  /** Bars with no fill at all before the grid spacing halves. */
  droughtBars: 48,
  /** One grid slice, share of equity. */
  sliceFrac: 0.15,
  /** Grid and pace sells never take the position under this share of equity. */
  floorFrac: 0.25,
  /** Breakdown guard: EMA span and the drop under it that exits everything. */
  guardSpan: 100,
  guardDrop: 0.015,
  /** Pace overlay: first 240 batches are the race-length opening stretch. */
  paceOpenBars: 240,
  /** Bars without a fill before a pace trade is due (5; 6 again to re-buy a pace sell). */
  pacePeriod: 5,
  paceRestorePeriod: 6,
  /** Bars without a fill before a pace trade fires regardless of tilt. */
  paceForceBars: 14,
  /** 3-bar tilt that gates a non-forced pace trade. */
  paceTilt: 0.0003,
  /** Past the opening stretch the overlay slows to a rare heartbeat. */
  paceLatePeriod: 90,
  /** A pace sell only trims exposure above this share of equity. */
  paceSellFloorFrac: 0.78,
  /** Pace slice: the minimum buy the rules count, 100 USDC in quote units. */
  paceAmt: 100_000_000n,
  /** Every order caps its fill this far past the close it was decided on. */
  maxSlippageBps: 150,
} as const;

// ------------------------------------------------------------------ state

/** EMA of closes; seeded as the mean of its first guardSpan closes. */
let emaSeed: number[] = [];
let ema: number | null = null;

function feedEma(close: number): void {
  if (ema !== null) {
    ema += (2 / (CFG.guardSpan + 1)) * (close - ema);
    return;
  }
  emaSeed.push(close);
  if (emaSeed.length === CFG.guardSpan) {
    ema = emaSeed.reduce((a, x) => a + x, 0) / CFG.guardSpan;
    emaSeed = [];
  }
}

/** Raw price of the last grid/core fill; grid rungs hang off it. */
let gridAnchor: number | null = null;
/** True while the breakdown guard has taken the bot out of the market. */
let sidelined = false;
/** Seq of the most recent batch that carried at least one of our fills. */
let lastFillSeq = -1_000_000;
/** Which side the pace overlay tries first next time. */
let paceSide: 'sell' | 'buy' = 'sell';
/** The last few closes, for the pace overlay's 3-bar tilt. */
const closesTail: number[] = [];
/** Kind of order sent on the previous batch, so its fill can be classified. */
let lastOrderKind: 'core' | 'grid' | 'pace' | 'exit' | null = null;

/** Raw quantity that `quoteUnits` buys at raw `price`. */
function qtyForAmount(state: BarsState, quoteUnits: bigint, price: bigint): bigint {
  const sym = state.symbols.get(SYMBOL)!;
  const num = quoteUnits * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

/**
 * Raw quantity to sell for about `target` quote units at `price`.
 * The plain inversion truncates twice, which can land a hair under the
 * target — under the 100 USDC minimum that reads as below_min_notional
 * and the sell is refused. So aim 3% over, then bump the quantity with
 * the shim's own value check until it clears the target, never past
 * what is held.
 */
function qtyToSell(state: BarsState, target: bigint, price: bigint, heldQty: bigint): bigint {
  let qty = qtyForAmount(state, (target * 103n) / 100n, price);
  if (qty > heldQty) qty = heldQty;
  while (qty < heldQty && state.value(SYMBOL, qty, price) < target) {
    const bump = qty / 100n + 1n;
    qty = qty + bump > heldQty ? heldQty : qty + bump;
  }
  return qty;
}

/** Share of equity as quote units, in integers. */
function shareOf(equity: bigint, frac: number): bigint {
  return (equity * BigInt(Math.round(frac * 10_000))) / 10_000n;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Classify this batch's fills: they answer last batch's order.
    let filledHere = 0;
    let refusedHere = false;
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status === 'rejected') {
        refusedHere = true;
        continue;
      }
      filledHere++;
      if (lastOrderKind === 'grid' || lastOrderKind === 'core') gridAnchor = Number(f.price);
    }
    if (filledHere > 0 || refusedHere) lastFillSeq = state.seq;
    lastOrderKind = null;

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    feedEma(close);
    closesTail.push(close);
    if (closesTail.length > 4) closesTail.shift();
    if (state.warmingUp) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const posValue = heldQty === 0n ? 0n : state.value(SYMBOL, heldQty);
    const equity = state.equity;
    const closePx = BigInt(bar.c);

    // Flat: enter the core, unless sidelined and price has not yet
    // recovered back over the EMA.
    if (heldQty === 0n) {
      if (sidelined) {
        if (ema === null || close <= ema) return [];
        sidelined = false;
      }
      let notional = shareOf(equity, CFG.coreFrac);
      if (notional > state.cash) notional = state.cash;
      if (notional < minNotional) return [];
      lastOrderKind = 'core';
      const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: CFG.maxSlippageBps };
      return [order];
    }

    // Breakdown guard: price under the EMA by more than the drop exits all.
    if (ema !== null && close < ema * (1 - CFG.guardDrop)) {
      sidelined = true;
      lastOrderKind = 'exit';
      const order: SellInput = { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: CFG.maxSlippageBps };
      return [order];
    }

    // The grid anchor starts at the position's average cost.
    if (gridAnchor === null) {
      gridAnchor = held !== undefined && heldQty > 0n ? Number((held.cost * 10_000_000n) / heldQty) : close;
    }
    const anchor = gridAnchor;
    const barsSinceFill = state.seq - lastFillSeq;
    const step = barsSinceFill > CFG.droughtBars ? CFG.gridStep / 2 : CFG.gridStep;
    const floorValue = shareOf(equity, CFG.floorFrac);
    const sliceValue = shareOf(equity, CFG.sliceFrac);

    // Grid sell: strength over the anchor, down to the floor at most.
    if (close >= anchor * (1 + step) && posValue > floorValue) {
      let amt = sliceValue;
      if (posValue - amt < floorValue) amt = posValue - floorValue;
      if (amt >= minNotional) {
        lastOrderKind = 'grid';
        const order: SellInput = { side: 'sell', symbol: SYMBOL, qty: qtyToSell(state, amt, closePx, heldQty), max_slippage_bps: CFG.maxSlippageBps };
        return [order];
      }
    }

    // Grid buy: weakness under the anchor, sized by the slice, cash permitting.
    if (close <= anchor * (1 - step) && state.cash >= sliceValue && sliceValue >= minNotional) {
      lastOrderKind = 'grid';
      const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: sliceValue, max_slippage_bps: CFG.maxSlippageBps };
      return [order];
    }

    // Pace overlay: minimum-size alternating slices that never move the
    // grid anchor. In the opening stretch a trade is due every pacePeriod
    // bars without a fill (paceRestorePeriod when the last pace trade was
    // a sell, so the slice is bought back promptly), gated by the 3-bar
    // tilt unless paceForceBars have already passed. Late in a long
    // window only a rare heartbeat remains.
    const opening = state.seq < CFG.paceOpenBars;
    const period = opening
      ? (paceSide === 'buy' ? CFG.paceRestorePeriod : CFG.pacePeriod)
      : CFG.paceLatePeriod;
    if (barsSinceFill >= period) {
      const tilt3 = closesTail.length === 4 ? close / closesTail[0]! - 1 : 0;
      const forced = !opening || barsSinceFill >= CFG.paceForceBars;
      const paceFloor = shareOf(equity, CFG.paceSellFloorFrac);
      const canSell = posValue - CFG.paceAmt >= paceFloor && (forced || tilt3 >= CFG.paceTilt);
      const canBuy = state.cash >= CFG.paceAmt && posValue + CFG.paceAmt <= (equity * 99n) / 100n && (forced || tilt3 <= -CFG.paceTilt);
      const trySell = (): SellInput | null => {
        if (!canSell) return null;
        paceSide = 'buy';
        lastOrderKind = 'pace';
        return { side: 'sell', symbol: SYMBOL, qty: qtyToSell(state, CFG.paceAmt, closePx, heldQty), max_slippage_bps: CFG.maxSlippageBps };
      };
      const tryBuy = (): BuyInput | null => {
        if (!canBuy) return null;
        paceSide = 'sell';
        lastOrderKind = 'pace';
        return { side: 'buy', symbol: SYMBOL, notional_quote_units: CFG.paceAmt, max_slippage_bps: CFG.maxSlippageBps };
      };
      const order = paceSide === 'sell' ? (trySell() ?? tryBuy()) : (tryBuy() ?? trySell());
      if (order !== null) return [order];
    }

    return [];
  },
});

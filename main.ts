// TideRunner port for the 24h tokenized-stock race (agent-fun/bars-replay/v1).
//
// Two sleeves, decided once per batch on the bar closes the hello announced:
//  - Core: one large position (48% of equity, under the 50% cap) in the single
//    asset with the sharpest 20-bar dip (<= -65 bps), but only when the regime
//    gate says it is a dip and not a freefall: the asset's 60-bar return is
//    >= -50 bps, the four-asset basket's 60-bar return is >= -70 bps, and the
//    basket itself dipped over 20 bars (<= -15 bps, a market-wide dip rather
//    than one asset's bad news). Exit at +125 bps over average cost, a wide
//    -120 bps stop, or a 60-bar time stop that only cuts flat/losing trades
//    (winners may run to a 240-bar hard cap). 10-bar cooldown after an exit.
//  - Filler: $25 dip scalps (10-bar dip <= -30 bps, 60-bar trend >= -100 bps),
//    at most four at once (~$100 total), exit +70 / -90 bps or 60 bars. This
//    keeps the filled-trade count comfortably over the guardrail even on a
//    day the core gate never opens.
// A core entry may top up a filler position in the same asset, converting it
// to the core. Orders carry a tight max_slippage_bps (15 on buys, 25 on
// take-profit sells, 400 on stop/time sells so exits always fill): a buy that
// would fill well above the last close is rejected and simply retried on the
// next bar while the dip signal lasts. No new core after bar 1400 and no new
// filler after bar 1425 of the 1440-bar window, so late entries are not
// force-sold at the end before they can work. Deterministic: no clock, no
// randomness, state only from the batches received.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// Core sleeve parameters (basis points unless noted).
const CORE_DIP_W = 20;
const CORE_DIP_BPS = 65;
const GATE_TREND_W = 60;
const GATE_MIN_RET = -50;
const GATE_BASKET_MIN = -70;
const BASKET_DIP_MAX = -15;
const CORE_SIZE_FRAC = 0.48;
const CORE_TP_BPS = 125;
const CORE_STOP_BPS = -120;
const CORE_TIME = 60;
const CORE_COOLDOWN = 10;
const CORE_LAST_ENTRY = 1400;
// Filler sleeve parameters.
const FILL_DIP_W = 10;
const FILL_DIP_BPS = 30;
const FILL_SIZE = 25;
const FILL_MAX_POS = 4;
const FILL_TP_BPS = 70;
const FILL_STOP_BPS = -90;
const FILL_TIME = 60;
const FILL_GATE_MIN = -100;
const FILL_COOLDOWN = 5;
const FILL_LAST_ENTRY = 1425;
// Shared exit/execution parameters.
const TIME_ONLY_BELOW = 20; // time stop cuts only trades under +20 bps...
const HARD_TIME_MULT = 4; // ...but nothing is held past 4x its time stop
const BUY_SLIP_BPS = 15;
const SELL_TP_SLIP_BPS = 25;
const SELL_EXIT_SLIP_BPS = 400;

interface Sleeve {
  mode: 'core' | 'fill';
  entryIdx: number; // bar index of the decision that opened/converted it
  peak: number; // best return over average cost seen, bps
}

interface Pending {
  side: 'buy' | 'sell';
  symbol: string;
  mode: 'core' | 'fill';
  decisionIdx: number;
}

const closes = new Map<string, number[]>(); // close history per symbol, dollars
const sleeves = new Map<string, Sleeve>();
const pending = new Map<string, Pending>();
let lastCoreExit = -1000000;
const lastFillExit = new Map<string, number>();
let orderSeq = 0;

function retBps(symbol: string, w: number): number | null {
  const c = closes.get(symbol);
  if (c === undefined || c.length <= w) return null;
  return (c[c.length - 1]! / c[c.length - 1 - w]! - 1) * 10000;
}

function basketRetBps(symbols: string[], w: number): number | null {
  let sum = 0;
  for (const s of symbols) {
    const r = retBps(s, w);
    if (r === null) return null;
    sum += r;
  }
  return sum / symbols.length;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const symbols = [...state.symbols.keys()];
    const quoteScale = 10 ** state.hello.capital.quote_scale;
    const idx = state.seq - state.warmupBars;

    // Record this batch's bars.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(price);
      closes.set(bar.symbol, hist);
    }

    // Fold in fills of the orders decided on the previous bar.
    for (const fill of batch.fills) {
      const intent = pending.get(fill.client_id);
      pending.delete(fill.client_id);
      if (intent === undefined || fill.status !== 'filled') continue;
      if (intent.side === 'buy') {
        const held = sleeves.get(intent.symbol);
        if (held !== undefined && intent.mode === 'core') {
          held.mode = 'core';
          held.entryIdx = intent.decisionIdx;
          held.peak = -1e9;
        } else if (held === undefined) {
          sleeves.set(intent.symbol, {
            mode: intent.mode,
            entryIdx: intent.decisionIdx,
            peak: -1e9,
          });
        }
      } else {
        sleeves.delete(intent.symbol);
        if (intent.mode === 'core') lastCoreExit = intent.decisionIdx;
        else lastFillExit.set(intent.symbol, intent.decisionIdx);
      }
    }
    // Drop sleeves whose position is gone (e.g. flattened); adopt any
    // position we somehow have no sleeve for as a filler.
    for (const s of [...sleeves.keys()]) {
      if (!state.positions.has(s)) sleeves.delete(s);
    }
    for (const s of state.positions.keys()) {
      if (!sleeves.has(s)) sleeves.set(s, { mode: 'fill', entryIdx: idx, peak: -1e9 });
    }

    if (state.warmingUp) return [];

    const cash = Number(state.cash) / quoteScale;
    const equity = Number(state.equity) / quoteScale;
    const orders: OrderInput[] = [];
    const exiting = new Set<string>();
    const ordered = new Set<string>();

    const closeOf = (s: string): number | null => {
      const hist = closes.get(s);
      return hist === undefined || hist.length === 0 ? null : hist[hist.length - 1]!;
    };
    const heldValue = (s: string): number => {
      const pos = state.positions.get(s);
      const close = closeOf(s);
      if (pos === undefined || close === null) return 0;
      const meta = state.symbols.get(s)!;
      return (Number(pos.qty) / 10 ** meta.qty_scale) * close;
    };
    const place = (order: OrderInput, intent: Pending): void => {
      orders.push(order);
      ordered.add(intent.symbol);
      pending.set(order.client_id!, intent);
    };
    const nextId = (): string => `a${++orderSeq}`;

    // Exits first: one order per symbol per reply.
    for (const [symbol, pos] of state.positions) {
      const sleeve = sleeves.get(symbol)!;
      const meta = state.symbols.get(symbol)!;
      const close = closeOf(symbol);
      if (close === null) continue;
      const qtyTokens = Number(pos.qty) / 10 ** meta.qty_scale;
      const avgCost = Number(pos.cost) / quoteScale / qtyTokens;
      const ret = (close / avgCost - 1) * 10000;
      sleeve.peak = Math.max(sleeve.peak, ret);
      const age = idx - sleeve.entryIdx;
      const tp = sleeve.mode === 'core' ? CORE_TP_BPS : FILL_TP_BPS;
      const stop = sleeve.mode === 'core' ? CORE_STOP_BPS : FILL_STOP_BPS;
      const tstop = sleeve.mode === 'core' ? CORE_TIME : FILL_TIME;
      let reason: string | null = null;
      if (ret >= tp) reason = 'tp';
      else if (ret <= stop) reason = 'stop';
      else if (age >= tstop && (ret < TIME_ONLY_BELOW || age >= tstop * HARD_TIME_MULT)) {
        reason = 'time';
      }
      if (reason !== null) {
        exiting.add(symbol);
        place(
          {
            side: 'sell',
            client_id: nextId(),
            symbol,
            qty: pos.qty,
            max_slippage_bps: reason === 'tp' ? SELL_TP_SLIP_BPS : SELL_EXIT_SLIP_BPS,
          },
          { side: 'sell', symbol, mode: sleeve.mode, decisionIdx: idx },
        );
      }
    }

    let buysCash = 0;
    const basketTrend = basketRetBps(symbols, GATE_TREND_W);
    const basketDip = basketRetBps(symbols, CORE_DIP_W);
    const coreOpen = symbols.some(
      (s) => sleeves.get(s)?.mode === 'core' && !exiting.has(s),
    );

    // Core entry: the single best gated dip across the four assets.
    if (!coreOpen && idx <= CORE_LAST_ENTRY && idx - lastCoreExit >= CORE_COOLDOWN) {
      let best: { symbol: string; dip: number } | null = null;
      for (const symbol of symbols) {
        if (exiting.has(symbol) || ordered.has(symbol)) continue;
        const dip = retBps(symbol, CORE_DIP_W);
        const trend = retBps(symbol, GATE_TREND_W);
        if (dip === null || trend === null) continue;
        if (dip > -CORE_DIP_BPS) continue;
        if (trend < GATE_MIN_RET) continue;
        if (basketTrend !== null && basketTrend < GATE_BASKET_MIN) continue;
        if (basketDip !== null && basketDip > BASKET_DIP_MAX) continue;
        if (best === null || dip < best.dip) best = { symbol, dip };
      }
      if (best !== null) {
        const held = heldValue(best.symbol);
        const room = 0.5 * equity - held;
        const notional = Math.min(CORE_SIZE_FRAC * equity - held, room, cash - buysCash);
        if (notional >= 1) {
          place(
            {
              side: 'buy',
              client_id: nextId(),
              symbol: best.symbol,
              notional_quote_units: BigInt(Math.floor(notional * quoteScale)),
              max_slippage_bps: BUY_SLIP_BPS,
            },
            { side: 'buy', symbol: best.symbol, mode: 'core', decisionIdx: idx },
          );
          buysCash += notional;
        }
      }
    }

    // Filler entries: small dip scalps in assets we do not already hold.
    let nFill = symbols.filter(
      (s) => sleeves.get(s)?.mode === 'fill' && !exiting.has(s),
    ).length;
    if (idx <= FILL_LAST_ENTRY) {
      const cands: { symbol: string; dip: number }[] = [];
      for (const symbol of symbols) {
        if (state.positions.has(symbol) || exiting.has(symbol) || ordered.has(symbol)) {
          continue;
        }
        if (idx - (lastFillExit.get(symbol) ?? -1000000) < FILL_COOLDOWN) continue;
        const dip = retBps(symbol, FILL_DIP_W);
        const trend = retBps(symbol, GATE_TREND_W);
        if (dip === null || trend === null) continue;
        if (dip > -FILL_DIP_BPS || trend < FILL_GATE_MIN) continue;
        cands.push({ symbol, dip });
      }
      cands.sort((a, b) => a.dip - b.dip);
      for (const cand of cands) {
        if (nFill >= FILL_MAX_POS) break;
        const notional = Math.min(FILL_SIZE, 0.5 * equity, cash - buysCash);
        if (notional < 1) continue;
        place(
          {
            side: 'buy',
            client_id: nextId(),
            symbol: cand.symbol,
            notional_quote_units: BigInt(Math.floor(notional * quoteScale)),
            max_slippage_bps: BUY_SLIP_BPS,
          },
          { side: 'buy', symbol: cand.symbol, mode: 'fill', decisionIdx: idx },
        );
        buysCash += notional;
        nFill += 1;
      }
    }

    return orders;
  },
});

// Pump.fun 6h paper sprint bot (agent-fun/replay/v2).
//
// Idea: ride short, well-attended momentum bursts on bonding curves that already
// hold real SOL, and get out fast. A coin only qualifies when the last couple of
// minutes show heavy net buying from many distinct wallets and a price that has
// risen enough to prove demand but not so far that we would be chasing the tail.
// Positions are capped by the harness size limit, taken profit / stopped /
// trailed / time-stopped mechanically, and never re-entered until enough
// distinct coins have been traded to clear the guardrail comfortably.
//
// Determinism: no clock, no environment, no randomness. Every decision is a
// pure function of the hello/batch stream, so two executions agree byte for
// byte on the orders they send for each slot.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- tunable strategy parameters (edited across tuning rounds) ----
const P = {
  windowSlots: 150, // lookback for flow/momentum (~60 seconds of slots)
  minRealSol: 2, // curve must already hold this much real SOL
  maxRealSol: 120, // above this the easy part of the curve is gone
  minAgeSlots: 10, // ignore the very first slots after creation
  maxAgeSlots: 40000, // ignore stale curves
  minBuyVolSol: 0.6, // buy volume inside the window
  minBuySellRatio: 1.8, // buy volume must dominate sell volume
  minBuyers: 3, // distinct buying wallets inside the window
  minBuys: 4, // buy trades inside the window
  minMomentum: 0.015, // price gain across the window, lower bound
  maxMomentum: 0.5, // price gain across the window, upper bound (no tail-chasing)
  maxPositionSol: 1.2, // our own cap, below the harness 1%-of-reserve cap
  minPositionSol: 0.08, // below this, tx fees eat the trade
  buySlippageBps: 800,
  sellSlippageBps: 1000,
  takeProfit: 0.12, // sell when marked gain reaches this
  stopLoss: -0.08, // sell when marked gain falls to this
  trailArm: 0.08, // trailing stop arms once peak gain reaches this
  trailGiveback: 0.055, // sell if gain falls this far below the peak
  maxHoldSlots: 750, // time stop (~5 minutes)
  cooldownSlots: 1500, // no re-entry into a coin we just left
  distinctTarget: 28, // trade this many distinct coins before any repeat
  stopBuyingAfterSlots: 48000, // late in the 6h window, stop opening
  flattenAfterSlots: 52000, // late in the window, close everything
};

interface TradeMark {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinStat {
  firstSlot: number;
  trades: TradeMark[];
  lastTradeSlot: number;
}

interface HeldInfo {
  entrySlot: number;
  peakGain: number;
}

const stats = new Map<string, CoinStat>();
const held = new Map<string, HeldInfo>();
const cooldownUntil = new Map<string, number>();
const boughtOnce = new Set<string>();
let firstBatchSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function recordEvents(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!stats.has(e.mint)) {
        stats.set(e.mint, { firstSlot: e.slot, trades: [], lastTradeSlot: e.slot });
      }
    } else if (e.event === 'TradeEvent') {
      let s = stats.get(e.mint);
      if (s === undefined) {
        s = { firstSlot: e.slot, trades: [], lastTradeSlot: e.slot };
        stats.set(e.mint, s);
      }
      s.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        user: e.user,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
      });
      s.lastTradeSlot = e.slot;
      touched.add(e.mint);
      // Keep the ring bounded: drop trades far outside any window we read.
      if (s.trades.length > 600) {
        const cutoff = e.slot - P.windowSlots * 4;
        let drop = 0;
        while (drop < s.trades.length && s.trades[drop].slot < cutoff) drop++;
        if (drop > 0) s.trades.splice(0, drop);
        if (s.trades.length > 900) s.trades.splice(0, s.trades.length - 900);
      }
    }
  }
  return touched;
}

interface WindowFlow {
  buyVol: number;
  sellVol: number;
  buys: number;
  buyers: number;
  startPrice: number;
}

function windowFlow(s: CoinStat, slot: number): WindowFlow {
  const from = slot - P.windowSlots;
  let buyVol = 0;
  let sellVol = 0;
  let buys = 0;
  let startPrice = 0;
  const buyers = new Set<string>();
  for (const t of s.trades) {
    if (t.slot < from) {
      startPrice = t.price; // last price before the window opens
      continue;
    }
    if (startPrice === 0) startPrice = t.price;
    if (t.buy) {
      buyVol += t.sol;
      buys++;
      buyers.add(t.user);
    } else {
      sellVol += t.sol;
    }
  }
  return { buyVol, sellVol, buys, buyers: buyers.size, startPrice };
}

function pendingMints(state: BotState, side: 'buy' | 'sell'): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === side) out.add(p.order.mint);
  return out;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSell = pendingMints(state, 'sell');
  const elapsed = batch.slot - firstBatchSlot;

  // Forget coins we no longer hold; remember when each current holding began.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  for (const mint of state.positions.keys()) {
    if (!held.has(mint)) held.set(mint, { entrySlot: batch.slot, peakGain: 0 });
  }

  for (const [mint, pos] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    const info = held.get(mint) ?? { entrySlot: batch.slot, peakGain: 0 };
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    let gain = 0;
    if (curve !== undefined && cost > 0) {
      const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = (Number(pos.token_amount) * mark) / LAMPORTS;
      gain = value / cost - 1;
    }
    if (gain > info.peakGain) info.peakGain = gain;
    const holdSlots = batch.slot - info.entrySlot;
    const realSol = curve === undefined ? 0 : Number(curve.real_quote_reserves) / LAMPORTS;

    let sell = false;
    if (curve?.complete) sell = false; // harness closes completed curves itself
    else if (elapsed >= P.flattenAfterSlots) sell = true;
    else if (gain >= P.takeProfit) sell = true;
    else if (gain <= P.stopLoss) sell = true;
    else if (info.peakGain >= P.trailArm && gain <= info.peakGain - P.trailGiveback) sell = true;
    else if (holdSlots >= P.maxHoldSlots) sell = true;
    else if (realSol > 0 && realSol < 2) sell = true; // liquidity draining away
    else if (holdSlots > 200 && gain < 0.05) {
      const s = stats.get(mint);
      if (s !== undefined) {
        const flow = windowFlow(s, batch.slot);
        if (flow.sellVol > flow.buyVol * 1.5 && flow.sellVol > 0.5) sell = true;
      }
    }

    if (sell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: P.sellSlippageBps,
      });
      cooldownUntil.set(mint, batch.slot + P.cooldownSlots);
    }
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch, touched: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  const elapsed = batch.slot - firstBatchSlot;
  if (elapsed >= P.stopBuyingAfterSlots) return orders;

  const maxPositions = state.hello.caps.max_open_positions;
  let slotsFree = maxPositions - state.committedPositionCount();
  if (slotsFree <= 0) return orders;

  const pendingBuy = pendingMints(state, 'buy');
  const freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
  if (freeCashSol < P.minPositionSol) return orders;

  // Guardrail insurance: late in the window, if too few distinct coins have
  // been traded, accept weaker setups at small size rather than risk missing
  // the minimum distinct-coin round-trip count on an unseen window.
  const urgent = elapsed > 38000 && boughtOnce.size < 24;
  const desperate = elapsed > 45000 && boughtOnce.size < 22;

  interface Candidate {
    mint: string;
    score: number;
    sizeSol: number;
  }
  const candidates: Candidate[] = [];

  for (const mint of touched) {
    if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
    if (boughtOnce.size < P.distinctTarget && boughtOnce.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? -1) > batch.slot) continue;
    const curve = state.curves.get(mint);
    const s = stats.get(mint);
    if (curve === undefined || s === undefined || curve.complete) continue;

    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < P.minRealSol || realSol > P.maxRealSol) continue;
    const bornSlot = curve.created_slot ?? s.firstSlot;
    const age = batch.slot - bornSlot;
    if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;

    const flow = windowFlow(s, batch.slot);
    const minBuyVol = desperate ? 0.15 : urgent ? P.minBuyVolSol * 0.5 : P.minBuyVolSol;
    const minRatio = desperate ? 1.1 : urgent ? 1.3 : P.minBuySellRatio;
    const minBuyers = desperate ? 2 : P.minBuyers;
    const minBuys = desperate ? 2 : urgent ? 3 : P.minBuys;
    if (flow.buyVol < minBuyVol) continue;
    if (flow.buyVol < minRatio * Math.max(flow.sellVol, 0.01)) continue;
    if (flow.buyers < minBuyers || flow.buys < minBuys) continue;

    const nowPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (flow.startPrice <= 0 || nowPrice <= 0) continue;
    const momentum = nowPrice / flow.startPrice - 1;
    const minMomentum = desperate ? -0.05 : urgent ? 0.005 : P.minMomentum;
    const maxMomentum = urgent || desperate ? 0.7 : P.maxMomentum;
    if (momentum < minMomentum || momentum > maxMomentum) continue;

    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const ownCap = urgent || desperate ? 0.08 : P.maxPositionSol;
    const sizeSol = Math.min(capSol * 0.92, ownCap, freeCashSol * 0.3);
    const minSize = desperate ? 0.02 : urgent ? 0.04 : P.minPositionSol;
    if (sizeSol < minSize) continue;

    // Rank: strong net flow and broad participation first, mild momentum bonus.
    const score =
      Math.log1p(flow.buyVol) * 2 +
      Math.log1p(flow.buyers) +
      Math.min(momentum, 0.3) * 2 -
      flow.sellVol * 0.2;
    candidates.push({ mint, score, sizeSol });
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  for (const c of candidates) {
    if (slotsFree <= 0) break;
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    const lamports = BigInt(Math.floor(c.sizeSol * LAMPORTS));
    if (lamports <= 0n) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: lamports,
      max_slippage_bps: P.buySlippageBps,
    });
    boughtOnce.add(c.mint);
    slotsFree--;
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
    const touched = recordEvents(batch);
    const exits = exitOrders(state, batch);
    const room = state.hello.caps.max_orders_per_batch - exits.length;
    const entries = room > 0 ? entryOrders(state, batch, touched).slice(0, room) : [];
    return [...exits, ...entries];
  },
});

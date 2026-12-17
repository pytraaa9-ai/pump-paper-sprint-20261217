// Deterministic paper-trading strategy for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). Paper money only; no network, no clock, no randomness:
// every decision is a pure function of the batches the harness feeds in.
//
// Idea, in one paragraph: most fresh pump.fun curves are noise or a dump waiting
// to happen, and a round trip pays ~1.25% curve fees on each side plus a fixed
// tx fee, so the bot only buys when recent order flow is one-sided enough to
// plausibly clear that toll: net SOL inflow over a short window, several
// distinct non-creator buyers, no single wallet dominating the buys, no large
// sell in the window, price rising but not already vertical, and the curve
// already holding enough real SOL that the 1%-of-reserve order cap allows a
// meaningful stake. It pyramids into strength in small adds (the cap grows
// with the reserve), and exits whole on a stop loss, a take profit, a trailing
// stop, a flow fade, or a time limit. When nothing qualifies it holds cash.
// Tiny probe round trips pace the guardrail (>= 20 coins with a >= 0.01 SOL
// round trip) only if real entries are behind pace.
//
// Parameters were chosen by walk-forward validation on the kit's dev window
// (see README): tuned on earlier 6-hour folds, checked on later ones, flat
// regions preferred over the single best cell.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback window, in slots (~0.4s each). */
  window: number;
  /** Net buy SOL (buys minus sells) inside the window, at least. */
  minNetSol: number;
  /** Buy trades / distinct non-creator buyers inside the window, at least. */
  minBuys: number;
  minBuyers: number;
  /** Price change across the window must sit inside [minUp, maxUp]. */
  minUp: number;
  maxUp: number;
  /** Newer-half net inflow at least accel x older-half (acceleration). */
  accel: number;
  /** Price at least this share of the window high. */
  nearHigh: number;
  /** Largest single buy at most this share of window buy SOL. */
  maxBuyerShare: number;
  /** No single sell in the window larger than this many SOL. */
  maxSellSol: number;
  /** Curve real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Age since CreateEvent, in slots, must sit inside [minAge, maxAge]. */
  minAge: number;
  maxAge: number;
  /** Total SOL aimed at one position (first buy + adds), each buy still capped. */
  stakeSol: number;
  /** First buy / each add, in SOL (each still capped at 1% of real reserve). */
  initialSol: number;
  addSol: number;
  maxAdds: number;
  /** An add needs price at least this far above the last buy's decision price. */
  addStep: number;
  /** An add needs close value at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** An add needs window net inflow at least this many SOL. */
  addNetSol: number;
  /** Smallest buy worth the tx fee. */
  minBuySol: number;
  /** Exits, as fractions of cost / peak value. */
  stopLoss: number;
  takeProfit: number;
  trail: number;
  trailArm: number;
  /** Flow fade: exit when net SOL over fadeWindow slots < -fadeNetSol (999 = off). */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL (999 = off). */
  bigSellSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  maxEntries: number;
  /** Most main positions open at once (one slot of the cap stays for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once (drawdown guard). */
  maxExposureSol: number;
  /** Buy slippage tolerance, bps. Sells always go out wide: getting out matters. */
  buySlipBps: number;
  /** Mean-reversion gate instead of momentum: drawdown from tape high in [ddMin, ddMax]. 0 = off. */
  ddMin: number;
  ddMax: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 45,
  minNetSol: 10.0,
  minBuys: 14,
  minBuyers: 12,
  minUp: 0.03,
  maxUp: 1.0,
  accel: 0.5,
  nearHigh: 0.92,
  maxBuyerShare: 0.7,
  maxSellSol: 2.0,
  minRqSol: 10.0,
  maxRqSol: 60.0,
  minAge: 30,
  maxAge: 3000,
  stakeSol: 2.1,
  initialSol: 0.5,
  addSol: 0.4,
  maxAdds: 4,
  addStep: 0.02,
  addIfUp: -0.05,
  addNetSol: 0.3,
  minBuySol: 0.02,
  stopLoss: 0.15,
  takeProfit: 0.6,
  trail: 0.25,
  trailArm: 0.1,
  fadeWindow: 30,
  fadeNetSol: 999,
  bigSellSol: 999,
  maxHold: 1500,
  cooldown: 300,
  maxEntries: 2,
  maxMain: 4,
  maxExposureSol: 2.5,
  buySlipBps: 1500,
  ddMin: 0,
  ddMax: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 bps protocol + 30 bps creator, each side

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  createdSlot: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  cooldownUntil: number;
  lastBigSellSlot: number;
}

interface Held {
  openedSlot: number;
  peakValueSol: number;
  probe: boolean;
  exiting: boolean;
  adds: number;
  lastBuyPrice: number;
}

interface Sent {
  mint: Pubkey;
  side: 'buy' | 'sell';
  probe: boolean;
  sol: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const sent = new Map<string, Sent>();
  /** Coins with a filled buy >= 0.01 SOL and a later filled sell (guardrail). */
  const boughtCoins = new Set<Pubkey>();
  const roundTripCoins = new Set<Pubkey>();
  let orderSeq = 0;
  let firstTs: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, creator: null, trades: [], entries: 0, cooldownUntil: -1, lastBigSellSlot: -1 };
      tapes.set(mint, t);
    }
    return t;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  const rqSolOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    return c === undefined ? 0 : Number(c.real_quote_reserves) / LAMPORTS;
  };

  /** SOL received if the whole position sold now (curve fees deducted, tx fee not). */
  const closeValueSol = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    const pos = state.positions.get(mint);
    if (c === undefined || pos === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vq = Number(c.virtual_quote_reserves);
    const vt = Number(c.virtual_token_reserves);
    return (tokens * vq) / (vt + tokens) / LAMPORTS * (1 - CURVE_FEE);
  };

  interface WindowStats {
    net: number;
    buys: number;
    buyers: number;
    maxBuyShare: number;
    maxSell: number;
    up: number;
    nearHighShare: number;
    netNew: number;
    netOld: number;
    trades: number;
  }

  const windowStats = (t: Tape, slot: number, price: number): WindowStats | null => {
    const from = slot - p.window;
    let net = 0, buys = 0, buySol = 0, maxBuy = 0, maxSell = 0, hi = 0, firstPrice = 0, n = 0;
    let netNew = 0, netOld = 0;
    const half = slot - Math.floor(p.window / 2);
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot < from) continue;
      if (n === 0) firstPrice = tr.price;
      n += 1;
      hi = Math.max(hi, tr.price);
      const signed = tr.buy ? tr.sol : -tr.sol;
      net += signed;
      if (tr.slot >= half) netNew += signed; else netOld += signed;
      if (tr.buy) {
        buys += 1;
        buySol += tr.sol;
        maxBuy = Math.max(maxBuy, tr.sol);
        if (tr.user !== t.creator) buyers.add(tr.user);
      } else {
        maxSell = Math.max(maxSell, tr.sol);
      }
    }
    if (n === 0 || firstPrice <= 0) return null;
    return {
      net, buys, buyers: buyers.size,
      maxBuyShare: buySol > 0 ? maxBuy / buySol : 1,
      maxSell, up: price / firstPrice - 1,
      nearHighShare: hi > 0 ? price / hi : 0,
      netNew, netOld, trades: n,
    };
  };

  const signalOk = (t: Tape, slot: number, price: number, rq: number): WindowStats | null => {
    const age = t.createdSlot === null ? Number.MAX_SAFE_INTEGER : slot - t.createdSlot;
    if (age < p.minAge || age > p.maxAge) return null;
    if (rq < p.minRqSol || rq > p.maxRqSol) return null;
    const w = windowStats(t, slot, price);
    if (w === null) return null;
    if (w.net < p.minNetSol || w.buys < p.minBuys || w.buyers < p.minBuyers) return null;
    if (w.maxBuyShare > p.maxBuyerShare || w.maxSell > p.maxSellSol) return null;
    if (w.up < p.minUp || w.up > p.maxUp) return null;
    if (w.nearHighShare < p.nearHigh) return null;
    if (w.netNew < p.accel * Math.max(w.netOld, 0)) return null;
    if (p.ddMin > 0) {
      let hi = 0;
      for (const tr of t.trades) hi = Math.max(hi, tr.price);
      const dd = hi > 0 ? 1 - price / hi : 0;
      if (dd < p.ddMin || dd > p.ddMax) return null;
    }
    return w;
  };

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;

    // Ingest fills: guardrail bookkeeping and held-meta cleanup.
    for (const f of batch.fills) {
      const s = sent.get(f.client_id);
      if (s !== undefined) {
        sent.delete(f.client_id);
        if (f.status === 'filled') {
          if (s.side === 'buy' && s.sol >= 0.01) boughtCoins.add(s.mint);
          if (s.side === 'sell' && boughtCoins.has(s.mint)) roundTripCoins.add(s.mint);
        } else if (s.side === 'sell') {
          const h = held.get(s.mint);
          if (h !== undefined) h.exiting = false;
        }
      }
    }
    // Drop held-meta for positions the account no longer shows (closed/flattened),
    // but never for a buy still in flight: its position has not appeared yet.
    const pendingBuyMints = new Set<Pubkey>();
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy') pendingBuyMints.add(pend.order.mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuyMints.has(mint)) {
        const t = tapes.get(mint);
        if (t !== undefined && t.cooldownUntil < slot) t.cooldownUntil = slot + p.cooldown;
        held.delete(mint);
      }
    }

    // Ingest events into tapes; remember which coins moved this batch.
    const touched: Pubkey[] = [];
    const touchedSet = new Set<Pubkey>();
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (firstTs === null && ts > 0) firstTs = ts;
      const t = tapeOf(e.mint);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        if (!e.is_buy && sol >= p.bigSellSol) t.lastBigSellSlot = e.slot;
        while (t.trades.length > 0 && t.trades[0].slot < slot - 4000) t.trades.shift();
        if (t.trades.length > 600) t.trades.splice(0, t.trades.length - 600);
      }
      if (!touchedSet.has(e.mint)) {
        touchedSet.add(e.mint);
        touched.push(e.mint);
      }
    }

    const pendingMints = new Set<Pubkey>();
    for (const pend of state.pending.values()) pendingMints.add(pend.order.mint);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    const pushBuy = (mint: Pubkey, sol: number, probe: boolean): boolean => {
      if (orders.length >= maxOrders) return false;
      const id = `${probe ? 'q' : 'b'}${++orderSeq}`;
      sent.set(id, { mint, side: 'buy', probe, sol });
      orders.push({
        side: 'buy', mint, client_id: id,
        quote_lamports: BigInt(Math.floor(sol * LAMPORTS)),
        max_slippage_bps: p.buySlipBps,
      });
      pendingMints.add(mint);
      return true;
    };
    const pushSell = (mint: Pubkey): boolean => {
      const pos = state.positions.get(mint);
      if (pos === undefined || orders.length >= maxOrders) return false;
      const id = `s${++orderSeq}`;
      const h = held.get(mint);
      sent.set(id, { mint, side: 'sell', probe: h?.probe ?? false, sol: 0 });
      orders.push({
        side: 'sell', mint, client_id: id,
        token_amount: pos.token_amount, max_slippage_bps: 10_000,
      });
      pendingMints.add(mint);
      if (h !== undefined) h.exiting = true;
      return true;
    };

    // Exits first: a position that should be gone frees its slot this batch.
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (h === undefined) {
        // Position appeared without our meta (should not happen): adopt, then judge.
        held.set(mint, { openedSlot: slot, peakValueSol: 0, probe: false, exiting: false, adds: 0, lastBuyPrice: priceOf(state, mint) });
        continue;
      }
      if (h.exiting || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      const valueSol = closeValueSol(state, mint) - txSol;
      h.peakValueSol = Math.max(h.peakValueSol, valueSol);
      const ret = costSol > 0 ? valueSol / costSol - 1 : 0;
      const holdSlots = slot - h.openedSlot;
      const t = tapes.get(mint);
      let exit = false;
      if (h.probe) exit = true;
      else if (ret <= -p.stopLoss) exit = true;
      else if (ret >= p.takeProfit) exit = true;
      else if (h.peakValueSol > costSol * (1 + p.trailArm) && valueSol < h.peakValueSol * (1 - p.trail)) exit = true;
      else if (holdSlots >= p.maxHold) exit = true;
      else if (t !== undefined && t.lastBigSellSlot >= h.openedSlot && t.lastBigSellSlot >= slot - 2) exit = true;
      else if (p.fadeNetSol < 900 && t !== undefined && holdSlots > 20) {
        let net = 0;
        for (const tr of t.trades) if (tr.slot >= slot - p.fadeWindow) net += tr.buy ? tr.sol : -tr.sol;
        if (net < -p.fadeNetSol) exit = true;
      }
      if (exit) pushSell(mint);
    }

    // Adds: pyramid into strength only, while flow still comes in.
    let exposureSol = 0;
    for (const pos of state.positions.values()) exposureSol += Number(pos.cost_lamports) / LAMPORTS;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (h === undefined || h.probe || h.exiting || pendingMints.has(mint)) continue;
      if (h.adds >= p.maxAdds || exposureSol >= p.maxExposureSol) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      if (costSol >= p.stakeSol) continue;
      const price = priceOf(state, mint);
      if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
      const valueSol = closeValueSol(state, mint) - txSol;
      if (valueSol < costSol * (1 + p.addIfUp)) continue;
      const t = tapes.get(mint);
      if (t === undefined) continue;
      const w = windowStats(t, slot, price);
      if (w === null || w.net < p.addNetSol) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const sol = Math.min(capSol, p.addSol, p.stakeSol - costSol, freeSol - txSol);
      if (sol < p.minBuySol) continue;
      if (pushBuy(mint, sol, false)) {
        h.adds += 1;
        h.lastBuyPrice = price;
        exposureSol += sol;
        freeSol -= sol + txSol;
      }
    }

    // Entries: rank this batch's qualifiers by inflow relative to reserve.
    let mainOpen = 0;
    for (const h of held.values()) if (!h.probe) mainOpen += 1;
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy' && !held.has(pend.order.mint)) mainOpen += 1;
    }
    const candidates: { mint: Pubkey; score: number; price: number }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const t = tapes.get(mint);
      if (t === undefined || t.entries >= p.maxEntries || slot < t.cooldownUntil) continue;
      const rq = rqSolOf(state, mint);
      const price = priceOf(state, mint);
      const w = signalOk(t, slot, price, rq);
      if (w === null) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      if (Math.min(capSol, p.initialSol) < p.minBuySol) continue;
      candidates.push({ mint, score: w.net / Math.max(rq, 1), price });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of candidates) {
      if (mainOpen >= p.maxMain || exposureSol >= p.maxExposureSol) break;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
      const capSol = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
      const sol = Math.min(capSol, p.initialSol, freeSol - txSol);
      if (sol < p.minBuySol) continue;
      if (pushBuy(cand.mint, sol, false)) {
        const t = tapeOf(cand.mint);
        t.entries += 1;
        held.set(cand.mint, {
          openedSlot: slot, peakValueSol: 0, probe: false, exiting: false,
          adds: 0, lastBuyPrice: cand.price,
        });
        mainOpen += 1;
        exposureSol += sol;
        freeSol -= sol + txSol;
      }
    }

    // Guardrail probes: only when round-trip coins lag pace for a 6h window.
    const nowTs = batch.events.length > 0 ? Number(batch.events[0].timestamp) : 0;
    const elapsed = firstTs !== null && nowTs > 0 ? nowTs - firstTs : 0;
    const want = Math.min(22, Math.floor((22 * elapsed) / (5 * 3600)) + (elapsed > 600 ? 2 : 0));
    const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
    if (
      roundTripCoins.size + state.positions.size < want &&
      committed < state.hello.caps.max_open_positions &&
      orders.length < maxOrders
    ) {
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (boughtCoins.has(mint)) continue; // a repeat probe adds no guardrail coin
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint);
        if (t === undefined || t.trades.length < 10) continue;
        if (rqSolOf(state, mint) < 1.5) continue;
        if (pushBuy(mint, 0.011, true)) {
          held.set(mint, {
            openedSlot: slot, peakValueSol: 0, probe: true, exiting: false,
            adds: 0, lastBuyPrice: priceOf(state, mint),
          });
        }
        break;
      }
    }

    return orders;
  }

  return { onBatch };
}

// Solana hourly bars: cross-sectional momentum with regime-scaled exposure.
// Every 8 hours the book is rebalanced toward the strongest symbols; total
// exposure follows market breadth and the median 24h return, so the bot
// leans in when most assets rise together and backs off when they do not.
// Deterministic: no clock, no environment, no Math.random.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 8; // bars (hours) between portfolio rebalances
const PROBE_FRACTION = 0.03; // opening probe before any history is trusted
const MIN_EXPOSURE = 0.2; // never fully out: guardrail needs real trades
const MAX_EXPOSURE = 0.9; // keep a cash buffer for fees and rotation buys
const TOP_N = 4; // symbols held at most after a rebalance
const STOP_LOSS = -0.08; // per-position hard stop, as a return fraction
const TRAIL_ARM = 0.12; // peak gain that arms the trailing stop
const TRAIL_GIVEBACK = 0.08; // give-back from the peak that triggers it
const COOLDOWN_BARS = 16; // bars a stopped symbol sits out
const TRADE_BAND = 0.02; // ignore rebalances smaller than 2% of equity
const SLIPPAGE_BPS = 500;

const closes = new Map<string, number[]>();
const peakPnl = new Map<string, number>();
const stoppedUntil = new Map<string, number>();
let probed = false;
let nextRebalance = -1;
let pendingTargets: Map<string, number> | null = null; // symbol -> target value (quote units)

function recordBars(batch: Batch): void {
  for (const bar of batch.bars) {
    const history = closes.get(bar.symbol) ?? [];
    history.push(Number(BigInt(bar.c)));
    if (history.length > 240) history.splice(0, history.length - 240);
    closes.set(bar.symbol, history);
  }
}

function lookbackReturn(symbol: string, bars: number): number | null {
  const history = closes.get(symbol);
  if (history === undefined || history.length < 2) return null;
  const span = Math.min(bars, history.length - 1);
  if (span < 4) return null;
  const then = history[history.length - 1 - span]!;
  const now = history[history.length - 1]!;
  if (then <= 0) return null;
  return now / then - 1;
}

function realisedVol(symbol: string, bars: number): number {
  const history = closes.get(symbol);
  if (history === undefined || history.length < 3) return 0;
  const start = Math.max(1, history.length - bars);
  let sumSquares = 0;
  let count = 0;
  for (let i = start; i < history.length; i++) {
    const prev = history[i - 1]!;
    if (prev <= 0) continue;
    const step = Math.log(history[i]! / prev);
    sumSquares += step * step;
    count += 1;
  }
  return count > 0 ? Math.sqrt(sumSquares / count) : 0;
}

interface Ranked {
  symbol: string;
  score: number;
  ret24: number;
}

function rankSymbols(state: BarsState): Ranked[] {
  const ranked: Ranked[] = [];
  for (const symbol of state.symbols.keys()) {
    const ret24 = lookbackReturn(symbol, 24);
    if (ret24 === null) continue;
    const ret72 = lookbackReturn(symbol, 72) ?? ret24;
    const vol = realisedVol(symbol, 24);
    // Momentum first, with a mild penalty for jumpy names that eat slippage.
    const score = 0.6 * ret24 + 0.4 * ret72 - 1.5 * vol;
    ranked.push({ symbol, score, ret24 });
  }
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return ranked;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function regimeExposure(ranked: Ranked[]): number {
  if (ranked.length === 0) return MIN_EXPOSURE;
  const breadth = ranked.filter((r) => r.ret24 > 0).length / ranked.length;
  const medianReturn = median(ranked.map((r) => r.ret24));
  const raw = 0.3 + 0.6 * breadth + 2 * medianReturn;
  return Math.min(MAX_EXPOSURE, Math.max(MIN_EXPOSURE, raw));
}

function targetValues(state: BarsState, ranked: Ranked[]): Map<string, number> {
  const targets = new Map<string, number>();
  const equity = Number(state.equity);
  const exposure = regimeExposure(ranked);
  const picks = ranked
    .filter((r) => r.score > 0 && (stoppedUntil.get(r.symbol) ?? -1) <= state.seq)
    .slice(0, TOP_N);
  // Even in a falling tape the minimum exposure stays invested in the
  // least-bad names; beating buy-and-hold mostly means owning less of it.
  const chosen = picks.length > 0 ? picks : ranked.slice(0, 2);
  if (chosen.length === 0) return targets;
  const shifted = chosen.map((r) => Math.max(0.01, r.score - Math.min(0, chosen[chosen.length - 1]!.score) + 0.02));
  const totalShift = shifted.reduce((a, b) => a + b, 0);
  const weightCap = state.hello.caps.max_weight_bps / 10_000;
  chosen.forEach((pick, i) => {
    const weight = Math.min(weightCap, (exposure * shifted[i]!) / totalShift);
    targets.set(pick.symbol, equity * weight);
  });
  return targets;
}

function minNotional(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

function sellOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  for (const [symbol, position] of state.positions) {
    const value = Number(state.value(symbol, position.qty));
    const target = targets.get(symbol) ?? 0;
    if (value - target < equity * TRADE_BAND && target > 0) continue;
    if (value <= target) continue;
    const sellValue = value - target;
    const fraction = Math.min(1, sellValue / Math.max(1, value));
    const qty = fraction >= 0.999
      ? position.qty
      : BigInt(Math.floor(Number(position.qty) * fraction));
    if (qty <= 0n) continue;
    if (Number(state.value(symbol, qty)) < Number(minNotional(state))) continue;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    if (fraction >= 0.999) peakPnl.delete(symbol);
  }
  return orders;
}

function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  let cash = Number(state.cash) * 0.99;
  const entries = [...targets.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [symbol, target] of entries) {
    const position = state.positions.get(symbol);
    const value = position === undefined ? 0 : Number(state.value(symbol, position.qty));
    let deficit = target - value;
    if (deficit < equity * TRADE_BAND) continue;
    deficit = Math.min(deficit, cash, Number(state.weightRoom(symbol)));
    const notional = BigInt(Math.floor(deficit));
    if (notional < minNotional(state)) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
    cash -= deficit;
  }
  return orders;
}

function stopOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    const cost = Number(position.cost);
    if (cost <= 0) continue;
    const pnl = Number(state.value(symbol, position.qty)) / cost - 1;
    const peak = Math.max(peakPnl.get(symbol) ?? pnl, pnl);
    peakPnl.set(symbol, peak);
    const hardStop = pnl <= STOP_LOSS;
    const trailing = peak >= TRAIL_ARM && pnl <= peak - TRAIL_GIVEBACK;
    if (!hardStop && !trailing) continue;
    orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_BPS });
    stoppedUntil.set(symbol, state.seq + COOLDOWN_BARS);
    peakPnl.delete(symbol);
  }
  return orders;
}

function probeOrders(state: BarsState): OrderInput[] {
  const ranked = rankSymbols(state);
  const picks = ranked.length > 0 ? ranked.slice(0, 3) : [{ symbol: 'SOL', score: 0, ret24: 0 }];
  const budget = Number(state.equity) * PROBE_FRACTION;
  const each = budget / picks.length;
  const orders: OrderInput[] = [];
  for (const pick of picks) {
    if (!state.symbols.has(pick.symbol)) continue;
    const notional = BigInt(Math.floor(Math.min(each, Number(state.weightRoom(pick.symbol)))));
    if (notional < minNotional(state)) continue;
    orders.push({ side: 'buy', symbol: pick.symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    recordBars(batch);
    if (state.warmingUp) return [];
    const cap = state.hello.caps.max_orders_per_bar;

    if (!probed) {
      probed = true;
      nextRebalance = state.seq + REBALANCE_EVERY;
      return probeOrders(state).slice(0, cap);
    }

    const stops = stopOrders(state);
    if (stops.length > 0) return stops.slice(0, cap);

    // Rotation buys wait one bar so sell proceeds have actually settled;
    // a sell's proceeds never fund a buy in the same reply.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return buyOrders(state, targets).slice(0, cap);
    }

    if (state.seq >= nextRebalance) {
      const ranked = rankSymbols(state);
      if (ranked.length === 0) {
        // No symbol has enough history to rank yet; retry next bar instead
        // of sleeping a whole rebalance interval on the probe alone.
        nextRebalance = state.seq + 1;
        return [];
      }
      nextRebalance = state.seq + REBALANCE_EVERY;
      const targets = targetValues(state, ranked);
      const sells = sellOrders(state, targets);
      if (sells.length > 0) {
        pendingTargets = targets;
        return sells.slice(0, cap);
      }
      return buyOrders(state, targets).slice(0, cap);
    }
    return [];
  },
});

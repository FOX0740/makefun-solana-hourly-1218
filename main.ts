// Solana hourly bars bot: cross-sectional momentum with regime-scaled
// exposure, tuned for a 72-hour forward window with no warm-up.
//
// Calibration note for this kit: its development tape is a broad
// downtrend (every symbol down over the dev window, buy-and-hold deep
// underwater). Replaying variants on that tape showed that slower
// rebalancing and tighter stops both hurt — the hourly risk exits and
// 8-hour rotation earn their fees — while scaling total exposure down
// harder in a weak tape (lower floor, steeper breadth term) and probing
// smaller at the start both helped, because cash does more of the work
// against the buy-and-hold baseline when breadth is poor. In a broad
// uptrend the same rules still reach a near-full book in the top four
// names, which is how the baseline is beaten on the other side.
//
// Scoring detail: every 8 hours the seven assets are ranked by a blended
// score (6h and 18h returns, fast/slow EMA trend, minus a volatility
// penalty — memecoin volatility is mostly noise, so calm strength outranks
// jumpy strength). Only top names with a positive score are held, sized
// with a gentle decay by rank and capped under the 25% per-asset harness
// cap. Positions are cut hourly on a hard stop or a trailing stop from
// the peak close since entry, keeping drawdown far inside the 25%
// guardrail. Early on, before any score turns positive, the bot probes
// the two strongest assets with small positions so it is never flat-footed
// if the window opens with a rally, and a late-window guard makes sure
// the 8-trade minimum is met even in a tape that never gives a signal.
// Deterministic: no clock, no randomness, no environment reads; all state
// comes from the bars themselves.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// Strategy parameters (see header for the reasoning behind each).
const MIN_HIST = 3; // bars of history before the first decision
const LB_FAST = 6; // short return lookback, hours
const LB_SLOW = 18; // long return lookback, hours
const W_SLOW = 0.5; // weight of the long return in the score
const EMA_FAST = 5;
const EMA_SLOW = 13;
const W_TREND = 1.0; // weight of the EMA trend term
const W_VOL = 0.8; // volatility penalty weight
const REBAL_EVERY = 8; // hours between rotation decisions: less fee churn
const BAND = 0.05; // ignore weight drift smaller than this fraction of equity
const DECAY = 0.9; // each lower-ranked holding gets this fraction of the one above
const MAX_WEIGHT = 0.235; // per-asset cap, safely under the 25% harness cap
const SCORE_MIN = 0; // a name must score clearly positive to be held
const PROBE_WEIGHT = 0.03; // early probe size per asset
const PROBE_UNTIL = 10; // probes only in the first 10 hours
const STOP = 0.035; // hard stop vs average cost
const TRAIL = 0.05; // trailing stop from peak close since entry
const EXIT_SCORE = -0.01; // sell a holding whose score falls below this
const RANK_SLACK = 1; // keep a holding that slips this far below the cut
const MAX_SLIPPAGE_BPS = 250;
const MIN_TRADE_FRACTION = 0.003; // skip orders under 0.3% of equity

interface AssetState {
  closes: number[]; // closes normalized by the first close seen
  firstClose: number;
  emaFast: number;
  emaSlow: number;
  peak: number; // peak normalized close since the position was opened
}

const assets = new Map<string, AssetState>();
const lastBarT = new Map<string, number>();
let lastEvalHist = -1_000;
let ordersPlaced = 0;

function assetState(symbol: string): AssetState {
  let a = assets.get(symbol);
  if (a === undefined) {
    a = { closes: [], firstClose: 0, emaFast: 0, emaSlow: 0, peak: 0 };
    assets.set(symbol, a);
  }
  return a;
}

// Record this batch's bars into per-asset history and EMAs. A symbol can
// miss a bar; its history then simply stays one step shorter, and every
// lookback below is clamped to what exists.
function ingest(state: BarsState): void {
  for (const [symbol, bar] of state.latest) {
    const a = assetState(symbol);
    const raw = Number(BigInt(bar.c));
    if (a.closes.length > 0 && bar.t <= lastBarT.get(symbol)!) continue;
    lastBarT.set(symbol, bar.t);
    if (a.firstClose === 0) {
      a.firstClose = raw;
      a.emaFast = 1;
      a.emaSlow = 1;
    }
    const norm = raw / a.firstClose;
    a.closes.push(norm);
    if (a.closes.length > 1) {
      const af = 2 / (EMA_FAST + 1);
      const asl = 2 / (EMA_SLOW + 1);
      a.emaFast = af * norm + (1 - af) * a.emaFast;
      a.emaSlow = asl * norm + (1 - asl) * a.emaSlow;
    }
    if (state.positions.has(symbol)) a.peak = Math.max(a.peak, norm);
  }
}

function scoreOf(a: AssetState): number {
  const h = a.closes;
  const n = h.length;
  const lbF = Math.min(LB_FAST, n - 1);
  const lbS = Math.min(LB_SLOW, n - 1);
  const rFast = h[n - 1] / h[n - 1 - lbF] - 1;
  const rSlow = h[n - 1] / h[n - 1 - lbS] - 1;
  const trend = a.emaFast / a.emaSlow - 1;
  // Volatility of hourly log returns over the last 12 bars.
  const lo = Math.max(1, n - 12);
  const rets: number[] = [];
  for (let j = lo; j < n; j++) rets.push(Math.log(h[j] / h[j - 1]));
  let vol = 0.01;
  if (rets.length > 2) {
    const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / rets.length);
  }
  return rFast + W_SLOW * rSlow + W_TREND * trend - W_VOL * vol;
}

function median(values: number[]): number {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    ingest(state);
    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()];
    const hist = Math.max(...symbols.map((s) => assetState(s).closes.length));
    if (hist < MIN_HIST) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const minTrade = equity * MIN_TRADE_FRACTION;
    const orders: OrderInput[] = [];
    const exited = new Set<string>();

    // Hourly risk exits first: hard stop vs cost, trailing stop vs peak.
    for (const [symbol, pos] of state.positions) {
      const a = assetState(symbol);
      const value = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      const last = a.closes[a.closes.length - 1];
      const stoppedOut = cost > 0 && value / cost - 1 < -STOP;
      const trailedOut = a.peak > 0 && last / a.peak - 1 < -TRAIL;
      if (stoppedOut || trailedOut) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        exited.add(symbol);
        a.peak = 0;
      }
    }

    const hasPosition = symbols.some((s) => state.positions.has(s) && !exited.has(s));
    const dueForEval = hist - lastEvalHist >= REBAL_EVERY || !hasPosition;
    if (!dueForEval) {
      ordersPlaced += orders.length;
      return orders;
    }
    lastEvalHist = hist;

    // Rank every asset that has enough history to score.
    const scores = new Map<string, number>();
    for (const s of symbols) {
      const a = assetState(s);
      if (a.closes.length >= MIN_HIST) scores.set(s, scoreOf(a));
    }
    if (scores.size === 0) {
      ordersPlaced += orders.length;
      return orders;
    }
    const ranked = [...scores.keys()].sort((x, y) => scores.get(y)! - scores.get(x)!);
    const breadth = ranked.filter((s) => scores.get(s)! > SCORE_MIN).length / ranked.length;
    const med = median([...scores.values()]);

    // Regime-scaled exposure: broad, strong tape earns a near-full book;
    // weak tape keeps most of the capital in cash, which is what beats a
    // buy-and-hold baseline in a downtrend.
    const exposure = Math.max(0.2, Math.min(0.96, 0.3 + 0.6 * breadth + 2.0 * med));
    const topK = breadth >= 0.5 ? 4 : 3;

    const targets = new Map<string, number>(symbols.map((s) => [s, 0]));
    const chosen = ranked.filter((s) => scores.get(s)! > SCORE_MIN).slice(0, topK);
    if (chosen.length === 0 && hist <= PROBE_UNTIL) {
      // No positive signal yet: probe the two strongest names small, so a
      // rally that starts before momentum confirms is not missed entirely.
      for (const s of ranked.slice(0, 2)) targets.set(s, PROBE_WEIGHT);
    } else if (chosen.length > 0) {
      const top = Math.min(MAX_WEIGHT, exposure / chosen.length);
      chosen.forEach((s, i) => targets.set(s, top * DECAY ** i));
    }

    // Guardrail guard: if the window is more than two-thirds gone and the
    // trade count is still short of the 8-trade minimum, take small probe
    // positions in the strongest names (they are sold by the normal rules
    // or flattened at the end, and each fill counts toward the minimum).
    const seq = state.seq - state.warmupBars;
    if (seq >= 54 && ordersPlaced + orders.length < 8 && chosen.length === 0) {
      for (const s of ranked.slice(0, 3)) {
        if (!state.positions.has(s)) targets.set(s, Math.max(targets.get(s)!, PROBE_WEIGHT));
      }
    }

    // Sells: full exit when the target is zero and the name has genuinely
    // broken down (bad score or fallen well below the cut); trim overweight.
    for (const s of symbols) {
      if (exited.has(s)) continue;
      const pos = state.positions.get(s);
      if (pos === undefined) continue;
      const cur = Number(state.value(s, pos.qty)) / equity;
      const tgt = targets.get(s)!;
      if (tgt === 0) {
        const rank = ranked.indexOf(s);
        if (scores.get(s)! < EXIT_SCORE || rank >= topK + RANK_SLACK) {
          orders.push({ side: 'sell', symbol: s, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          exited.add(s);
          assetState(s).peak = 0;
        }
      } else if (cur > tgt + BAND * 2) {
        const sellValue = (cur - tgt) * equity;
        if (sellValue > minTrade) {
          const qty = (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(cur * equity)));
          if (qty > 0n) orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    // Buys: top up toward target, strongest first. Sell proceeds do not
    // fund buys in the same reply, so total buys are capped by current cash.
    let cashLeft = Number(state.cash) * 0.99;
    for (const s of ranked) {
      if (exited.has(s)) continue;
      const tgt = targets.get(s)!;
      if (tgt <= 0) continue;
      const pos = state.positions.get(s);
      const cur = pos === undefined ? 0 : Number(state.value(s, pos.qty)) / equity;
      if (tgt <= cur + BAND) continue;
      const buy = Math.min((tgt - cur) * equity, cashLeft);
      if (buy <= minTrade) continue;
      orders.push({
        side: 'buy',
        symbol: s,
        notional_quote_units: BigInt(Math.floor(buy)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeft -= buy;
      const a = assetState(s);
      if (pos === undefined) a.peak = a.closes[a.closes.length - 1];
    }

    ordersPlaced += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

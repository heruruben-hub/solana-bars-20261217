// SPDX-License-Identifier: MIT
//
// Solana hourly bars bot for the agent-fun/bars-replay/v1 line protocol.
// Self-contained: Node 22 built-ins only, no network, no clock, no randomness,
// so two runs on the same window produce byte-identical replies.
//
// Strategy (long-only, built for a 72-hour forward window with no warm-up):
//   * Every 12 bars, score each symbol by volatility-normalised momentum:
//     a blend of its log return over the last up-to-20 hourly closes and over
//     the last half of that span, divided by realised volatility over the
//     span. Early in the window the span is whatever history exists (>= 4
//     closes), so the bot can act long before a full 20 bars have printed;
//     short-span scores are shrunk toward zero by span/(span+4), so those
//     early, noisy estimates must clear a higher effective bar to trade.
//   * Only symbols scoring above z = 0.35 are held, at most the top five,
//     weighted in proportion to score and capped at 24% of equity each
//     (the harness cap is 25%).
//   * Total exposure scales with breadth (the share of symbols passing the
//     threshold): 35% + 85% x breadth, capped at 100%, and ramps in over
//     the first 18 bars while the momentum estimate is still short-span
//     and noisy. In a broad downtrend nothing passes and the bot sits in
//     cash instead of riding the equal-weight basket down.
//   * A 5% trailing stop per position cuts a holding that rolls over
//     between rebalances; a portfolio-level brake liquidates and pauses
//     buying for 24 bars if equity falls 15% from its peak, keeping
//     drawdown well inside the 25% guardrail.
//   * Turnover is kept low on purpose: rebalances only every 12 bars and
//     only when a weight is at least 6 points of equity away from target,
//     because each side of a trade pays fee + slippage (15 bps modelled).
//   * Guardrail floor: if fewer than 8 trades have filled by bar 44, small
//     $60 top-up buys (or trims when fully invested) are added so the
//     minimum-trades rule is met even in a flat, no-signal window.

import { createInterface } from 'node:readline';

// ---- tunables -------------------------------------------------------------
const LOOKBACK = 20;        // max momentum span, hourly closes
const MIN_SPAN = 4;         // shortest span scored at the window's start
const Z_MIN = 0.35;         // minimum vol-normalised momentum to hold
const SHRINK_K = 4;         // short-span score shrinkage, span/(span+K)
const TOP_K = 5;            // most symbols held at once
const REBAL_EVERY = 12;     // bars between rebalances
const FIRST_REBAL = 4;      // first decision bar (0-based, after warm-up)
const RAMP_BARS = 18;       // exposure ramp while history is short
const BAND = 0.06;          // min weight drift (of equity) worth trading
const MAX_WEIGHT = 0.24;    // per-symbol cap, under the 25% harness cap
const TRAIL_STOP = 0.05;    // per-position trailing stop
const DD_BRAKE = 0.15;      // portfolio drawdown that triggers liquidation
const DD_PAUSE = 24;        // bars to stay out after the brake fires
const MAX_SLIP_BPS = 1000;  // tolerate a 10% gap to the next open
const MIN_TRADE_USD = 25;   // ignore dust orders
const FLOOR_BAR = 44;       // by here, ensure the 8-trade guardrail
const FLOOR_TRADES = 10;    // target fills including the floor top-ups
const FLOOR_USD = 60;       // size of each floor top-up

// ---- protocol types (the subset this bot reads) ---------------------------
interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; c: string }
interface Fill { status: string }
interface Batch {
  type: 'batch'; seq: number; bars: Bar[]; fills: Fill[];
  account: {
    cash_quote_units: string; equity_quote_units: string;
    positions: { symbol: string; qty: string }[];
  };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---- state ----------------------------------------------------------------
let hello: Hello | null = null;
let warmup = 0;
const scales = new Map<string, HelloSymbol>();
const closes = new Map<string, number[]>();   // close prices in USDC
const lastClose = new Map<string, number>();
const trailPeak = new Map<string, number>();  // highest close since entry
let cash = 0;                                  // USDC
let equity = 0;                                // USDC
let peakEquity = 0;
let pauseUntil = -1;                           // decision-bar index
let filledTrades = 0;
let orderSeq = 0;
const heldQty = new Map<string, bigint>();

function heldValueUsd(symbol: string): number {
  const q = heldQty.get(symbol) ?? 0n;
  const px = lastClose.get(symbol);
  if (q === 0n || px === undefined) return 0;
  const s = scales.get(symbol)!;
  return (Number(q) / 10 ** s.qty_scale) * px;
}

/** Volatility-normalised momentum of one symbol, or null without history. */
function score(symbol: string): number | null {
  const h = closes.get(symbol);
  if (!h || h.length - 1 < MIN_SPAN) return null;
  const span = Math.min(LOOKBACK, h.length - 1);
  const half = Math.max(2, Math.floor(span / 2));
  const n = h.length;
  const momLong = Math.log(h[n - 1] / h[n - 1 - span]);
  const momShort = Math.log(h[n - 1] / h[n - 1 - half]);
  let mean = 0;
  const rets: number[] = [];
  for (let i = n - span; i < n; i++) {
    const r = Math.log(h[i] / h[i - 1]);
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) ** 2;
  const vol = Math.sqrt(varSum / rets.length);
  const denom = Math.max(vol * Math.sqrt(span), 0.004);
  const z = (0.65 * momLong + 0.35 * momShort) / denom;
  // Shrink short-span scores toward zero: with no warm-up the first
  // decisions rest on as few as MIN_SPAN returns, where the vol estimate
  // (and therefore z) is noisy, so early entries must clear a higher
  // effective bar. The factor span/(span+SHRINK_K) is 0.50 at span 4 and
  // 0.83 at the full 20-bar span; since every symbol shares the same span
  // on a given bar, relative weights are unchanged and only the Z_MIN
  // gate tightens, most where the evidence is thinnest.
  return z * (span / (span + SHRINK_K));
}

function decide(barIndex: number): Order[] {
  const orders: Order[] = [];
  const soldOut = new Set<string>();
  const quoteScale = 10 ** hello!.capital.quote_scale;
  const minNotional = Number(BigInt(hello!.fees.min_notional_quote_units)) / quoteScale;

  const sellFrac = (symbol: string, frac: number): boolean => {
    const q = heldQty.get(symbol) ?? 0n;
    if (q === 0n || frac <= 0) return false;
    const qty = frac >= 0.999 ? q : (q * BigInt(Math.round(frac * 1_000_000))) / 1_000_000n;
    if (qty === 0n) return false;
    orders.push({
      side: 'sell', client_id: `o${++orderSeq}`, symbol,
      qty: qty.toString(), max_slippage_bps: MAX_SLIP_BPS,
    });
    if (frac >= 0.999) { soldOut.add(symbol); trailPeak.delete(symbol); }
    return true;
  };

  // Portfolio drawdown brake.
  if (equity > peakEquity) peakEquity = equity;
  if (peakEquity > 0 && equity < peakEquity * (1 - DD_BRAKE) && barIndex > pauseUntil) {
    pauseUntil = barIndex + DD_PAUSE;
    peakEquity = equity; // re-arm from here so the brake can fire again
    for (const symbol of scales.keys()) sellFrac(symbol, 1);
    return orders;
  }

  // Per-position trailing stops, checked every bar.
  for (const symbol of scales.keys()) {
    const px = lastClose.get(symbol);
    if (px === undefined || (heldQty.get(symbol) ?? 0n) === 0n) continue;
    const peak = Math.max(trailPeak.get(symbol) ?? px, px);
    trailPeak.set(symbol, peak);
    if (px < peak * (1 - TRAIL_STOP)) sellFrac(symbol, 1);
  }

  const isRebal = barIndex >= FIRST_REBAL && (barIndex - FIRST_REBAL) % REBAL_EVERY === 0;
  const buys: { symbol: string; usd: number }[] = [];

  if (isRebal && barIndex > pauseUntil && equity > 0) {
    const scores = new Map<string, number>();
    for (const symbol of scales.keys()) {
      const z = score(symbol);
      if (z !== null) scores.set(symbol, z);
    }
    const passing = [...scores.entries()]
      .filter(([, z]) => z > Z_MIN)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const breadth = scores.size === 0 ? 0 : passing.length / scores.size;
    let exposure = passing.length === 0 ? 0 : Math.min(1, 0.35 + 0.85 * breadth);
    exposure *= Math.min(1, (barIndex + 1) / RAMP_BARS);

    const target = new Map<string, number>();
    const chosen = passing.slice(0, TOP_K);
    if (chosen.length > 0 && exposure > 0) {
      const totalZ = chosen.reduce((acc, [, z]) => acc + z, 0);
      for (const [symbol, z] of chosen) {
        target.set(symbol, Math.min(MAX_WEIGHT, (exposure * z) / totalZ));
      }
      // Hand capped excess to the names still under the cap.
      for (let round = 0; round < 3; round++) {
        const placed = [...target.values()].reduce((a, b) => a + b, 0);
        const excess = exposure - placed;
        const room = chosen.map(([s]) => s).filter((s) => (target.get(s) ?? 0) < MAX_WEIGHT);
        if (excess <= 1e-9 || room.length === 0) break;
        for (const s of room) target.set(s, Math.min(MAX_WEIGHT, (target.get(s) ?? 0) + excess / room.length));
      }
    }

    for (const symbol of scales.keys()) {
      if (soldOut.has(symbol)) continue;
      const cur = heldValueUsd(symbol) / equity;
      const diff = (target.get(symbol) ?? 0) - cur;
      if (diff < -BAND && cur > 0) {
        sellFrac(symbol, Math.min(1, -diff / cur));
      } else if (diff > BAND) {
        buys.push({ symbol, usd: diff * equity });
      }
    }
  }

  // Minimum-trades floor: top up with small orders late in the window if
  // the signal has been too quiet to reach the guardrail count.
  if (barIndex >= FLOOR_BAR && barIndex > pauseUntil) {
    let projected = filledTrades + orders.length + buys.length;
    if (projected < FLOOR_TRADES) {
      const candidates = [...scales.keys()]
        .filter((s) => !soldOut.has(s) && lastClose.has(s))
        .sort((a, b) => (score(b) ?? -9) - (score(a) ?? -9) || (a < b ? -1 : 1));
      for (const symbol of candidates) {
        if (projected >= FLOOR_TRADES) break;
        const roomUsd = MAX_WEIGHT * equity - heldValueUsd(symbol);
        if (roomUsd > FLOOR_USD && cash > FLOOR_USD * 2) {
          buys.push({ symbol, usd: FLOOR_USD });
          projected++;
        } else if (heldValueUsd(symbol) > FLOOR_USD * 2) {
          if (sellFrac(symbol, FLOOR_USD / heldValueUsd(symbol))) projected++;
        }
      }
    }
  }

  // Buys are funded from cash on hand only (same-reply sells do not fund
  // buys in this harness), scaled down proportionally if they overreach.
  const wanted = buys.reduce((a, b) => a + b.usd, 0);
  const budget = cash * 0.995;
  const scaleDown = wanted > budget && wanted > 0 ? budget / wanted : 1;
  for (const buy of buys) {
    const usd = buy.usd * scaleDown;
    if (usd < Math.max(MIN_TRADE_USD, minNotional)) continue;
    const roomUsd = MAX_WEIGHT * equity - heldValueUsd(buy.symbol);
    const capped = Math.min(usd, roomUsd);
    if (capped < Math.max(MIN_TRADE_USD, minNotional)) continue;
    orders.push({
      side: 'buy', client_id: `o${++orderSeq}`, symbol: buy.symbol,
      notional_quote_units: BigInt(Math.floor(capped * quoteScale)).toString(),
      max_slippage_bps: MAX_SLIP_BPS,
    });
    const px = lastClose.get(buy.symbol);
    if (px !== undefined && !trailPeak.has(buy.symbol)) trailPeak.set(buy.symbol, px);
  }

  return orders.slice(0, hello!.caps.max_orders_per_bar);
}

// ---- line loop --------------------------------------------------------------
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    hello = msg as Hello;
    warmup = hello.warmup_bars ?? 0;
    for (const s of hello.symbols) {
      scales.set(s.symbol, s);
      closes.set(s.symbol, []);
    }
    cash = equity = peakEquity = Number(BigInt(hello.capital.quote_units)) / 10 ** hello.capital.quote_scale;
  } else if (msg.type === 'batch') {
    const batch = msg as Batch;
    const quoteScale = 10 ** hello!.capital.quote_scale;
    cash = Number(BigInt(batch.account.cash_quote_units)) / quoteScale;
    equity = Number(BigInt(batch.account.equity_quote_units)) / quoteScale;
    heldQty.clear();
    for (const p of batch.account.positions) heldQty.set(p.symbol, BigInt(p.qty));
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const s = scales.get(bar.symbol);
      if (!s) continue;
      const px = Number(BigInt(bar.c)) / 10 ** s.price_scale;
      closes.get(bar.symbol)!.push(px);
      lastClose.set(bar.symbol, px);
    }
    const barIndex = batch.seq - warmup;
    const orders = barIndex < 0 ? [] : decide(barIndex);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}

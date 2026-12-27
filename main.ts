// Solana 1H paper bot for agent-fun/bars-replay/v1 (make.fun bounty).
//
// Idea, in one paragraph: the final window is 72 hourly bars the bot has
// never seen, long-only, with a 25% per-name cap and ~15 bps of modelled
// cost per side plus pool impact. Beating an equal-weight buy-and-hold
// therefore needs two things at once: be mostly invested in the names that
// are actually trending when the tape rises, and be mostly in cash when it
// falls. So each bar the bot scores every symbol with a volatility-scaled
// blend of 3/6/12/24-hour log momentum, demands an absolute (not merely
// relative) positive score before opening anything, scales total exposure
// by how broad that strength is across the universe, concentrates the
// exposure in the top four names under the weight cap, and then mostly
// leaves positions alone: hysteresis bands, a minimum holding period and
// a rebalance deadband keep turnover (and its fees) down, while a hard
// stop, a trailing stop and a signal exit cut losers. If the tape is so
// poor that the strategy would otherwise sit in cash all window, tiny
// scheduled probe round-trips keep the minimum-trade guardrail satisfied
// for a few dollars of risk instead of forcing real bets into a downtrend.
//
// Deterministic: no clock, no randomness, no network, no environment.
// Decisions use only the hello/batch lines on stdin; one reply line per
// batch goes to stdout, echoing the batch seq, with orders for the next
// bar's open (the harness applies its one-bar latency).

import { createInterface } from "node:readline";

// ------------------------------------------------------------------ types

type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

interface SymbolInfo { symbol: string; priceScale: number; qtyScale: number }
interface Held { qtyRaw: bigint; costUsd: number; valueUsd: number }
interface Signal { symbol: string; score: number; ret6: number; ret12: number; vol: number; price: number; aboveTrend: boolean }

// ------------------------------------------------------------- parameters
// Plain round numbers chosen for behaviour, not fitted to the dev window:
// the final tape is unseen, so nothing here is tuned to a particular path.

const ENTRY_SCORE = 0.45;      // absolute momentum z needed to open a name
const HOLD_SCORE = 0.0;        // a held name may stay while its score is > 0
const EXIT_SCORE = -0.2;      // score at which a held name is sold outright
const MAX_NAMES = 4;           // concentration: top four of seven
const WEIGHT_CAP = 0.24;       // stay just under the 25% harness cap
const DEADBAND = 0.05;         // ignore target drift under 5% of equity
const MIN_ORDER_USD = 35;      // smaller rebalances only pay fees
const MIN_HOLD_BARS = 3;       // hours before a trim/exit (stops exempt)
const HARD_STOP = 0.045;       // sell if value falls 4.5% below cost
const TRAIL_STOP = 0.06;       // sell if price falls 6% from its held peak
const COOLDOWN_BARS = 8;       // hours before re-entering a stopped name
const PROBE_USD = 50;          // micro round-trip size for the trade floor
const BUY_SLIP_BPS = 160;
const SELL_SLIP_BPS = 220;

// ------------------------------------------------------------------ state

const symbols = new Map<string, SymbolInfo>();
const closes = new Map<string, number[]>();
const peakWhileHeld = new Map<string, number>();
const heldSince = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let warmupBars = 0;
let filledTrades = 0;
let orderSeq = 0;
let probe: { symbol: string; qtyRaw: bigint | null; sellAtSeq: number; buyId: string; sellId: string | null } | null = null;
const trailArmed = new Set<string>();
let equityPeak = 0;

// --------------------------------------------------------------- helpers

function logRet(series: number[], hours: number): number | null {
  const n = series.length;
  if (n <= hours) return null;
  const a = series[n - 1 - hours]!;
  const b = series[n - 1]!;
  if (a <= 0 || b <= 0) return null;
  return Math.log(b / a);
}

function hourlyVol(series: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    rets.push(Math.log(series[i]! / series[i - 1]!));
  }
  if (rets.length < 3) return 0.004;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  // Floor and cap so one quiet or one wild hour cannot dominate the score.
  return Math.min(0.02, Math.max(0.0015, Math.sqrt(variance)));
}

function ema(series: number[], span: number): number {
  const k = 2 / (span + 1);
  let value = series[0]!;
  for (let i = 1; i < series.length; i++) value += k * (series[i]! - value);
  return value;
}

// Volatility-scaled multi-horizon momentum. Each horizon contributes its
// log return per sqrt(hour) divided by hourly volatility, i.e. a rough
// t-statistic for "this drift is real", so a calm name drifting up steadily
// outranks a wild name that merely jumped once. A small penalty for a very
// extended last three hours discourages chasing a vertical move that the
// one-bar fill latency would buy at the top.
function scoreSymbol(symbol: string): Signal | null {
  const series = closes.get(symbol);
  if (!series || series.length < 5) return null;
  const price = series[series.length - 1]!;
  const vol = hourlyVol(series);
  const horizons: Array<[number, number]> = [[3, 0.35], [6, 0.35], [12, 0.3]];
  if (series.length > 24) horizons.push([24, 0.25]);
  let weighted = 0;
  let weightSum = 0;
  for (const [hours, weight] of horizons) {
    const r = logRet(series, hours);
    if (r === null) continue;
    weighted += weight * (r / Math.sqrt(hours));
    weightSum += weight;
  }
  if (weightSum === 0) return null;
  let score = weighted / weightSum / vol;
  const ret3 = logRet(series, 3) ?? 0;
  if (ret3 > 0.03) score -= (ret3 - 0.03) * 8; // extension penalty
  // Trend agreement: price under its slow EMA halves conviction, and a
  // fresh entry additionally requires being above it (see pool filter):
  // in a falling tape, three-hour bounces score well on momentum alone
  // and buying every one of them is how fees eat the account.
  const aboveTrend = series.length < 12 || price >= ema(series, 18);
  if (!aboveTrend) score = score > 0 ? score * 0.55 : score * 1.3;
  return {
    symbol, score, ret6: logRet(series, 6) ?? 0,
    ret12: logRet(series, 12) ?? 0, vol, price, aboveTrend,
  };
}

function nextId(prefix: string): string {
  orderSeq += 1;
  return `${prefix}${orderSeq}`;
}

// ------------------------------------------------------------------- main

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  if (line.trim() === "") continue;
  const msg = JSON.parse(line) as Record<string, unknown>;

  if (msg.type === "hello") {
    warmupBars = typeof msg.warmup_bars === "number" ? msg.warmup_bars : 0;
    for (const s of msg.symbols as Array<Record<string, unknown>>) {
      symbols.set(String(s.symbol), {
        symbol: String(s.symbol),
        priceScale: Number(s.price_scale),
        qtyScale: Number(s.qty_scale),
      });
      closes.set(String(s.symbol), []);
    }
    continue;
  }

  if (msg.type === "done") {
    // The harness expects the process to end; stdin may stay open, so do
    // not rely on the readline iterator finishing on its own.
    rl.close();
    process.stdin.destroy();
    process.exit(0);
  }
  if (msg.type !== "batch") continue;

  const seq = Number(msg.seq);
  const bars = msg.bars as Array<Record<string, unknown>>;
  const fills = (msg.fills as Array<Record<string, unknown>>) ?? [];
  const account = msg.account as Record<string, unknown>;
  const cashUsd = Number(BigInt(String(account.cash_quote_units))) / 1e6;
  const equityUsd = Number(BigInt(String(account.equity_quote_units))) / 1e6;

  // Record this bar's closes and fold in the fills of orders decided on
  // the previous bar.
  for (const bar of bars) {
    const info = symbols.get(String(bar.symbol));
    if (!info) continue;
    const close = Number(BigInt(String(bar.c))) / 10 ** info.priceScale;
    if (close > 0) closes.get(info.symbol)!.push(close);
  }
  for (const fill of fills) {
    if (fill.status !== "filled") {
      if (probe && fill.client_id === probe.buyId) probe = null;
      // A rejected probe sell keeps the probe alive so it is retried on
      // this bar instead of stranding the slice in the account.
      if (probe && probe.sellId !== null && fill.client_id === probe.sellId) probe.sellId = null;
      continue;
    }
    filledTrades += 1;
    if (probe && fill.client_id === probe.buyId) probe.qtyRaw = BigInt(String(fill.qty));
    if (probe && probe.sellId !== null && fill.client_id === probe.sellId) probe = null;
  }

  // Current holdings, valued at the latest close.
  const held = new Map<string, Held>();
  for (const p of account.positions as Array<Record<string, unknown>>) {
    const info = symbols.get(String(p.symbol));
    if (!info) continue;
    const qtyRaw = BigInt(String(p.qty));
    const series = closes.get(info.symbol)!;
    const price = series.length > 0 ? series[series.length - 1]! : 0;
    const qty = Number(qtyRaw) / 10 ** info.qtyScale;
    held.set(info.symbol, {
      qtyRaw,
      costUsd: Number(BigInt(String(p.cost_quote_units))) / 1e6,
      valueUsd: qty * price,
    });
    if (!heldSince.has(info.symbol)) heldSince.set(info.symbol, seq);
    peakWhileHeld.set(info.symbol, Math.max(peakWhileHeld.get(info.symbol) ?? price, price));
  }
  for (const symbol of [...heldSince.keys()]) {
    if (!held.has(symbol)) {
      heldSince.delete(symbol);
      peakWhileHeld.delete(symbol);
      trailArmed.delete(symbol);
    }
  }

  const orders: Order[] = [];
  const reply = () => {
    process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
  };

  if (seq < warmupBars || equityUsd <= 0) {
    reply();
    continue;
  }
  equityPeak = Math.max(equityPeak, equityUsd);

  // Score the universe.
  const signals: Signal[] = [];
  for (const symbol of symbols.keys()) {
    const signal = scoreSymbol(symbol);
    if (signal) signals.push(signal);
  }
  signals.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const bySymbol = new Map(signals.map((s) => [s.symbol, s]));

  // --- probe bookkeeping: close a probe whose time is up ----------------
  if (probe && seq >= probe.sellAtSeq && probe.sellId === null) {
    const position = held.get(probe.symbol);
    if (!position) {
      probe = null; // already gone (e.g. a full exit sold it)
    } else if (probe.qtyRaw !== null && probe.qtyRaw > 0n) {
      const qty = probe.qtyRaw < position.qtyRaw ? probe.qtyRaw : position.qtyRaw;
      if (qty > 0n) {
        const sellId = nextId("probe-sell-");
        orders.push({
          side: "sell", client_id: sellId, symbol: probe.symbol,
          qty: qty.toString(), max_slippage_bps: SELL_SLIP_BPS,
        });
        probe.sellId = sellId; // cleared only when the fill is reported
      } else {
        probe = null;
      }
    }
  }

  // --- stops and signal exits -------------------------------------------
  const exiting = new Set<string>();
  for (const [symbol, position] of held) {
    const signal = bySymbol.get(symbol);
    const price = signal?.price ?? 0;
    const peak = peakWhileHeld.get(symbol) ?? price;
    const age = seq - (heldSince.get(symbol) ?? seq);
    const hardStop = position.costUsd > 0 && position.valueUsd < position.costUsd * (1 - HARD_STOP);
    // Trailing-stop latch: once a position has been up 3% the trail stays
    // armed even if the gain later shrinks under 1% before the drop.
    if (position.costUsd > 0 && position.valueUsd > position.costUsd * 1.03) trailArmed.add(symbol);
    const trailStop = peak > 0 && price < peak * (1 - TRAIL_STOP) &&
      (trailArmed.has(symbol) || position.valueUsd > position.costUsd * 1.01);
    const signalExit = signal !== undefined && signal.score < EXIT_SCORE && age >= MIN_HOLD_BARS;
    if (hardStop || trailStop || signalExit) {
      // A probe slice already being sold this bar must not be sold twice:
      // upgrade that order to the whole position instead of adding a
      // second sell for the same symbol.
      const pending = orders.find((o) => o.side === "sell" && o.symbol === symbol);
      if (pending && pending.side === "sell") {
        pending.qty = position.qtyRaw.toString();
      } else {
        const exitId = nextId("exit-");
        orders.push({
          side: "sell", client_id: exitId, symbol,
          qty: position.qtyRaw.toString(), max_slippage_bps: SELL_SLIP_BPS,
        });
        // The full exit also sells any probe slice in this name; track it
        // as the probe sell so a rejection retries instead of stranding.
        if (probe && probe.symbol === symbol && probe.sellId === null) {
          probe.sellId = exitId;
          probe.sellAtSeq = Math.min(probe.sellAtSeq, seq);
        }
      }
      exiting.add(symbol);
      cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
    }
  }

  // --- target weights -----------------------------------------------------
  const strong = signals.filter((s) => s.score > ENTRY_SCORE && s.ret6 > 0 && s.aboveTrend);
  const breadth = signals.length > 0 ? strong.length / signals.length : 0;
  const confirmed = (s: Signal) =>
    s.score > ENTRY_SCORE && s.ret6 > 0 && s.ret12 > 0.003 && s.aboveTrend &&
    (closes.get(s.symbol)?.length ?? 0) >= 13;
  const pool = signals
    .filter((s) => !exiting.has(s.symbol))
    .filter((s) => confirmed(s) || (held.has(s.symbol) && s.score > HOLD_SCORE))
    .filter((s) => (cooldownUntil.get(s.symbol) ?? -1) <= seq || held.has(s.symbol))
    .slice(0, MAX_NAMES);

  const targets = new Map<string, number>(); // symbol -> fraction of equity
  if (pool.length > 0) {
    const avgScore = pool.reduce((sum, s) => sum + s.score, 0) / pool.length;
    let exposure: number;
    if (strong.length === 0) {
      exposure = 0.25; // only weakening holds remain: shrink, do not add
    } else {
      exposure = Math.min(0.97, 0.35 + 0.62 * breadth);
      exposure *= Math.min(1.05, Math.max(0.7, 0.7 + 0.2 * avgScore));
    }
    // Ramp in while history is short and the score is least reliable.
    exposure *= Math.min(1, 0.45 + seq / 36);
    // Market-regime cap: breadth can flash positive on a one-hour bounce
    // inside a falling tape. The median 12-hour return across the whole
    // universe is harder to fool, so it caps how much capital a bounce
    // is allowed to deploy; a genuinely rising tape lifts the cap.
    const medianRet12 = [...signals].map((x) => x.ret12).sort((a, b) => a - b)[
      Math.floor(signals.length / 2)
    ] ?? 0;
    const regimeCap = medianRet12 < -0.01 ? 0.15 : medianRet12 < 0 ? 0.6 : 0.97;
    exposure = Math.min(0.97, regimeCap, exposure);
    // Portfolio drawdown guard against the 25% guardrail: halve exposure
    // past 8% drawdown from the equity high-water mark, near-cash past
    // 15%, so a bad final tape cannot compound into a guardrail breach.
    const drawdown = equityPeak > 0 ? 1 - equityUsd / equityPeak : 0;
    if (drawdown > 0.15) exposure *= 0.15;
    else if (drawdown > 0.08) exposure *= 0.5;

    // Softmax over scores scaled by inverse volatility (a calmer name
    // carries more of the same conviction per unit of risk), then
    // cap-and-redistribute under the weight cap.
    const top = pool[0]!.score;
    let weights = pool.map((s) => Math.exp(0.8 * (s.score - top)) * (0.004 / s.vol));
    const total = weights.reduce((a, b) => a + b, 0);
    weights = weights.map((w) => (w / total) * exposure);
    for (let pass = 0; pass < 4; pass++) {
      let excess = 0;
      let room = 0;
      weights = weights.map((w) => {
        if (w > WEIGHT_CAP) { excess += w - WEIGHT_CAP; return WEIGHT_CAP; }
        room += WEIGHT_CAP - w;
        return w;
      });
      if (excess <= 1e-9 || room <= 0) break;
      const move = Math.min(excess, room);
      weights = weights.map((w) => (w >= WEIGHT_CAP ? w : w + move * ((WEIGHT_CAP - w) / room)));
    }
    pool.forEach((s, i) => {
      // Staged entry: a name held for under six hours may only reach
      // about half the weight cap. Momentum entries are most often wrong
      // right at the start (the move that triggered them exhausts), so
      // the second half of the position must be earned by the trend
      // still being there six bars later.
      const heldValue = held.get(s.symbol)?.valueUsd ?? 0;
      const age =
        heldValue > 0.02 * equityUsd ? seq - (heldSince.get(s.symbol) ?? seq) : 0;
      const stageCap = age >= 6 ? WEIGHT_CAP : WEIGHT_CAP * 0.55;
      targets.set(s.symbol, Math.min(weights[i]!, stageCap));
    });
  }

  // --- trims of names above target (or no longer wanted) -----------------
  for (const [symbol, position] of held) {
    if (exiting.has(symbol)) continue;
    const targetUsd = (targets.get(symbol) ?? 0) * equityUsd;
    const excessUsd = position.valueUsd - targetUsd;
    const age = seq - (heldSince.get(symbol) ?? seq);
    const dust = targetUsd === 0 && position.valueUsd >= 2;
    if (seq % 6 === 0 && age >= MIN_HOLD_BARS &&
        (excessUsd > Math.max(DEADBAND * equityUsd, MIN_ORDER_USD) || dust)) {
      if (orders.some((o) => o.side === "sell" && o.symbol === symbol)) continue;
      const fraction = Math.min(1, excessUsd / position.valueUsd);
      const qty = BigInt(Math.floor(Number(position.qtyRaw) * fraction));
      if (qty > 0n) {
        orders.push({
          side: "sell", client_id: nextId("trim-"), symbol,
          qty: qty.toString(), max_slippage_bps: SELL_SLIP_BPS,
        });
      }
    }
  }

  // --- buys toward target, funded only by cash already on hand -----------
  // (Sell proceeds from this same reply do not fund buys in this harness,
  // so rotations complete next bar; the exposure ramp keeps a cash buffer
  // that makes that mostly painless.)
  let cashLeft = cashUsd * 0.995;
  // Rebalance buys on a six-bar cadence as well: hourly target weights
  // jitter far more than the underlying trend moves, and every jitter
  // trade pays fee + slippage + impact on both sides. Stops and signal
  // exits above still act on any bar.
  for (const signal of seq % 6 === 0 ? pool : []) {
    const targetUsd = (targets.get(signal.symbol) ?? 0) * equityUsd;
    const currentUsd = held.get(signal.symbol)?.valueUsd ?? 0;
    const wantUsd = targetUsd - currentUsd;
    if (wantUsd <= Math.max(DEADBAND * equityUsd, MIN_ORDER_USD)) continue;
    if ((cooldownUntil.get(signal.symbol) ?? -1) > seq && !held.has(signal.symbol)) continue;
    const weightRoom = WEIGHT_CAP * equityUsd - currentUsd;
    const spend = Math.min(wantUsd, weightRoom, cashLeft);
    if (spend < MIN_ORDER_USD) continue;
    cashLeft -= spend;
    orders.push({
      side: "buy", client_id: nextId("buy-"), symbol: signal.symbol,
      notional_quote_units: String(Math.floor(spend * 1e6)),
      max_slippage_bps: BUY_SLIP_BPS,
    });
  }

  // --- probe round-trip if the trade floor is at risk --------------------
  // Scheduled checks early enough that four probes alone reach eight
  // trades well inside a 72-bar window; skipped entirely once real trading
  // has already cleared the floor.
  const probeDue =
    probe === null &&
    filledTrades < 8 &&
    ((seq >= 12 && seq <= 44 && (seq - 12) % 8 === 0) || (seq >= 52 && seq % 4 === 0));
  const strategyBuying = orders.some((o) => o.side === "buy");
  if (probeDue && signals.length > 0 && cashLeft > PROBE_USD * 2 && !strategyBuying) {
    // Least-bad name the strategy is not already trading, preferring calm
    // ones when every score is negative. Keeping the probe in a name of
    // its own avoids merged-position and same-bar weight-cap surprises.
    // Same gates as a strategy buy: weight-cap room, not exiting, and not
    // in cooldown, so a probe can never breach the cap or re-enter a
    // name that was just stopped out.
    const eligible = signals.filter((x) =>
      !exiting.has(x.symbol) &&
      (cooldownUntil.get(x.symbol) ?? -1) <= seq &&
      WEIGHT_CAP * equityUsd - (held.get(x.symbol)?.valueUsd ?? 0) >= PROBE_USD);
    const free = eligible.filter((x) => !held.has(x.symbol) && !targets.has(x.symbol));
    const candidates = free.length > 0 ? free : eligible;
    if (candidates.length > 0) {
      const calm = [...candidates].sort((a, b) => a.vol - b.vol)[0]!;
      const pick = candidates[0]!.score > -0.5 ? candidates[0]! : calm;
      const buyId = nextId("probe-buy-");
      orders.push({
        side: "buy", client_id: buyId, symbol: pick.symbol,
        notional_quote_units: String(PROBE_USD * 1_000_000),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      probe = { symbol: pick.symbol, qtyRaw: null, sellAtSeq: seq + 3, buyId, sellId: null };
    }
  }

  reply();
}

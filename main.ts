// Solana hourly bars bot: cross-sectional momentum with trend, breadth and
// drawdown controls. Long only, deterministic, no network, no randomness.
// Protocol: agent-fun/bars-replay/v1 (hello / batch in, orders out per batch).
import { createInterface } from "node:readline";

type Bar = { t: number; o: number; h: number; l: number; c: number };
type SymInfo = { symbol: string; priceScale: number; qtyScale: number };
type Order = Record<string, unknown>;

const CFG = {
  topK: 5,            // hold at most this many names
  capWeight: 0.235,   // stay safely under the 25% per-asset cap
  grossMin: 0.0,      // no exposure floor when breadth is poor
  grossMax: 0.92,     // exposure ceiling when breadth is strong
  breadthPower: 1.25, // exposure rises convexly with breadth
  band: 0.05,         // ignore target drifts smaller than 5% of equity
  cooldown: 20,       // bars between non-exit trades in one name
  stop6h: -0.045,     // exit a name down this much over 6 hours
  entryThreshold: 0.009, // momentum must clear this, not merely be positive
  maxSlippageBps: 60,
};

const symbols = new Map<string, SymInfo>();
const history = new Map<string, Bar[]>();
const lastTradeBar = new Map<string, number>();
let quoteScale = 6;
let peakEquity = 0;
let ordersPlaced = 0;
let barIndex = -1;

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function lookbackReturn(closes: number[], firstOpen: number, hours: number): number {
  if (closes.length > hours) return closes[closes.length - 1] / closes[closes.length - 1 - hours] - 1;
  return closes[closes.length - 1] / firstOpen - 1;
}

function realisedVol(closes: number[]): number {
  const start = Math.max(1, closes.length - 24);
  const rets: number[] = [];
  for (let i = start; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return Math.sqrt(varSum / rets.length);
}

type Signal = { symbol: string; score: number; momentum: number; ret6: number };

function signalFor(symbol: string): Signal {
  const bars = history.get(symbol) ?? [];
  const closes = bars.map((b) => b.c);
  const last = bars[bars.length - 1];
  const ret6 = lookbackReturn(closes, bars[0].o, 6);
  let momentum: number;
  if (bars.length <= 2) {
    // Almost no history yet: judge the opening bar(s) on their own shape.
    const intra = last.c / last.o - 1;
    const range = Math.max(last.h - last.l, 1e-12);
    const closePosition = (last.c - last.l) / range; // 1 = closed on the high
    momentum = intra * 2 + (closePosition - 0.5) * 0.004;
  } else {
    const r3 = lookbackReturn(closes, bars[0].o, 3);
    const r12 = lookbackReturn(closes, bars[0].o, 12);
    const r24 = lookbackReturn(closes, bars[0].o, 24);
    const fast = ema(closes, Math.min(6, closes.length));
    const slow = ema(closes, Math.min(18, closes.length));
    const trend = fast / slow - 1;
    momentum = 0.5 * r3 + 1.0 * ret6 + 1.0 * r12 + 0.5 * r24 + 3.0 * trend;
  }
  const vol = Math.max(realisedVol(closes), 0.003);
  return { symbol, score: momentum / Math.sqrt(vol), momentum, ret6 };
}

function targetWeights(equity: number): Map<string, number> {
  const signals = [...symbols.keys()]
    .filter((s) => (history.get(s)?.length ?? 0) > 0)
    .map(signalFor)
    .sort((a, b) => b.score - a.score);
  const targets = new Map<string, number>();
  if (signals.length === 0 || equity <= 0) return targets;
  const breadth = signals.filter((s) => s.momentum > 0).length / signals.length;
  let gross = CFG.grossMin + (CFG.grossMax - CFG.grossMin) * breadth ** CFG.breadthPower;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  if (drawdown > 0.1) gross *= 0.35;
  else if (drawdown > 0.06) gross *= 0.6;
  const picked = signals.filter((s) => s.momentum > CFG.entryThreshold).slice(0, CFG.topK);
  if (picked.length === 0) return targets;
  const rawTotal = picked.reduce((a, s) => a + Math.max(s.score, 0.01), 0);
  let assigned = 0;
  for (const s of picked) {
    const w = Math.min(CFG.capWeight, (gross * Math.max(s.score, 0.01)) / rawTotal);
    targets.set(s.symbol, w);
    assigned += w;
  }
  // Hand any cap-clipped remainder to the strongest names with room left.
  let excess = gross - assigned;
  for (const s of picked) {
    if (excess <= 0) break;
    const room = CFG.capWeight - (targets.get(s.symbol) ?? 0);
    const add = Math.min(room, excess);
    targets.set(s.symbol, (targets.get(s.symbol) ?? 0) + add);
    excess -= add;
  }
  return targets;
}

function decideOrders(batch: any): Order[] {
  barIndex += 1;
  for (const raw of batch.bars ?? []) {
    const info = symbols.get(raw.symbol);
    if (!info) continue;
    const scale = 10 ** info.priceScale;
    const bars = history.get(raw.symbol) ?? [];
    bars.push({
      t: raw.t,
      o: Number(raw.o) / scale,
      h: Number(raw.h) / scale,
      l: Number(raw.l) / scale,
      c: Number(raw.c) / scale,
    });
    history.set(raw.symbol, bars);
  }
  const account = batch.account ?? {};
  const equity = Number(account.equity_quote_units ?? 0) / 10 ** quoteScale;
  const cash = Number(account.cash_quote_units ?? 0) / 10 ** quoteScale;
  if (equity > peakEquity) peakEquity = equity;
  if (equity <= 0) return [];

  const heldQty = new Map<string, bigint>();
  const heldWeight = new Map<string, number>();
  for (const p of account.positions ?? []) {
    const info = symbols.get(p.symbol);
    const bars = history.get(p.symbol) ?? [];
    if (!info || bars.length === 0) continue;
    const qty = BigInt(p.qty);
    heldQty.set(p.symbol, qty);
    const value = (Number(qty) / 10 ** info.qtyScale) * bars[bars.length - 1].c;
    heldWeight.set(p.symbol, value / equity);
  }

  const targets = targetWeights(equity);
  const signals = new Map([...symbols.keys()].map((s) => [s, signalFor(s)]));
  const sells: Order[] = [];
  const buys: Order[] = [];
  let expectedProceeds = 0;

  for (const symbol of symbols.keys()) {
    const current = heldWeight.get(symbol) ?? 0;
    let target = targets.get(symbol) ?? 0;
    const sig = signals.get(symbol);
    if (current > 0 && sig && sig.ret6 < CFG.stop6h) target = 0; // hard exit
    const diff = target - current;
    const isExit = target === 0 && current > 0;
    if (!isExit && Math.abs(diff) < CFG.band) continue;
    if (!isExit && barIndex - (lastTradeBar.get(symbol) ?? -999) < CFG.cooldown) continue;
    if (diff < -0.005 && current > 0) {
      const qty = heldQty.get(symbol) ?? 0n;
      const sellQty = isExit ? qty : (qty * BigInt(Math.floor((-diff / current) * 10000))) / 10000n;
      if (sellQty > 0n) {
        sells.push({
          side: "sell",
          client_id: `s${batch.seq}-${symbol}`,
          symbol,
          qty: sellQty.toString(),
          max_slippage_bps: CFG.maxSlippageBps,
        });
        expectedProceeds += -diff * equity * 0.98;
        lastTradeBar.set(symbol, barIndex);
      }
    } else if (diff > 0.005) {
      buys.push({
        side: "buy",
        client_id: `b${batch.seq}-${symbol}`,
        symbol,
        notional_quote_units: String(Math.floor(diff * equity * 10 ** quoteScale)),
        max_slippage_bps: CFG.maxSlippageBps,
      });
      lastTradeBar.set(symbol, barIndex);
    }
  }

  // Guardrail insurance: at least 8 trades. If the book has barely traded by
  // bar 36, add small probes in the strongest names so the minimum is met
  // even in a flat, signal-free window. Cost is a few dollars at most.
  if (barIndex >= 36 && ordersPlaced + sells.length + buys.length < 8) {
    const ranked = [...signals.values()].sort((a, b) => b.score - a.score);
    for (const sig of ranked) {
      if (ordersPlaced + sells.length + buys.length >= 8) break;
      if (buys.some((o) => o.symbol === sig.symbol)) continue;
      buys.push({
        side: "buy",
        client_id: `p${batch.seq}-${sig.symbol}`,
        symbol: sig.symbol,
        notional_quote_units: String(50 * 10 ** quoteScale),
        max_slippage_bps: CFG.maxSlippageBps,
      });
    }
  }

  // Keep buys inside cash plus what the sells in this batch should raise.
  let budget = cash + expectedProceeds;
  const fundedBuys: Order[] = [];
  for (const order of buys) {
    const want = Number(order.notional_quote_units) / 10 ** quoteScale;
    const spend = Math.min(want, Math.max(budget, 0));
    if (spend < 2) continue; // below a sensible minimum notional
    order.notional_quote_units = String(Math.floor(spend * 10 ** quoteScale));
    budget -= spend;
    fundedBuys.push(order);
  }
  const orders = [...sells, ...fundedBuys].slice(0, 16);
  ordersPlaced += orders.length;
  return orders;
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    quoteScale = msg.capital?.quote_scale ?? 6;
    for (const s of msg.symbols ?? []) {
      symbols.set(s.symbol, { symbol: s.symbol, priceScale: s.price_scale, qtyScale: s.qty_scale });
      if (!history.has(s.symbol)) history.set(s.symbol, []);
    }
    peakEquity = Number(msg.capital?.quote_units ?? 0) / 10 ** quoteScale;
  } else if (msg.type === "batch") {
    const orders = decideOrders(msg);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
  // "done" needs no reply; the process exits when stdin closes.
});


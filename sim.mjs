// Practice simulator for the paper-sprint bot.
//
// Replays recorded pump.fun-style events (gzipped NDJSON parts) grouped by
// slot, speaks the same hello/batch/reply protocol as the real harness,
// and fills the bot's orders two slots after the decision slot at the
// mint's then-current bonding-curve price. Fees are modelled as 1.25% of
// the traded amount plus 105,000 lamports per order; an order whose
// execution price moved adversely beyond its slippage limit fails and
// costs 2% of its size. At the end of the tape any open position is
// liquidated at its last seen price so the final number is cash.
//
// Usage: node sim.mjs <events-dir> [bot-entrypoint]

import { spawn } from "node:child_process";
import { createReadStream, readdirSync } from "node:fs";
import { join } from "node:path";
import * as readline from "node:readline";
import { createGunzip } from "node:zlib";

const eventsDir = process.argv[2];
const botPath = process.argv[3] ?? new URL("./main.ts", import.meta.url).pathname;
if (!eventsDir) {
  console.error("usage: node sim.mjs <events-dir> [bot-entrypoint]");
  process.exit(2);
}

const LAMPORTS = 1_000_000_000;
const FEE_RATE = 0.0125;
const TX_FEE = 105_000;
const FAIL_RATE = 0.02;
const LATENCY_SLOTS = 2;

const bot = spawn(process.execPath, [botPath], {
  stdio: ["pipe", "pipe", "inherit"],
});
const replyLines = readline.createInterface({ input: bot.stdout });
const replyWaiters = [];
replyLines.on("line", (line) => {
  const waiter = replyWaiters.shift();
  if (waiter) waiter(line);
});
function nextReply() {
  return new Promise((resolve) => replyWaiters.push(resolve));
}
function send(obj) {
  bot.stdin.write(JSON.stringify(obj) + "\n");
}

// Market state learned from the tape.
const lastPrice = new Map(); // mint -> lamports per token unit
const lastReserves = new Map(); // mint -> {vsol, vtok, rsol, rtok}

// Book state.
let cash = 10 * LAMPORTS;
const positions = new Map(); // mint -> {tokens, cost}
let pendingExec = []; // {execSlot, order, decisionPrice}
let fillsToReport = [];
let seq = 0;
let batches = 0;
let buyFills = 0;
let sellFills = 0;
let failedOrders = 0;
let rejectedOrders = 0;
const roundTrips = new Map(); // mint -> {buySol, sellSol}
let peakEquity = cash;
let maxDrawdown = 0;
let forcedSells = 0;

function equity() {
  let total = cash;
  for (const [mint, pos] of positions) {
    const price = lastPrice.get(mint) ?? 0;
    total += price > 0 ? price * pos.tokens : pos.cost;
  }
  return total;
}

function recordRoundTrip(mint, side, solAmount) {
  const entry = roundTrips.get(mint) ?? { buySol: 0, sellSol: 0 };
  if (side === "buy") entry.buySol += solAmount;
  else entry.sellSol += solAmount;
  roundTrips.set(mint, entry);
}

function executeOrder(order, decisionPrice, slot) {
  const price = lastPrice.get(order.mint) ?? 0;
  const base = {
    client_id: order.client_id,
    mint: order.mint,
    side: order.side,
    decided_slot: slot - LATENCY_SLOTS,
    slot,
  };
  if (price <= 0 || decisionPrice <= 0) {
    rejectedOrders += 1;
    fillsToReport.push({ ...base, status: "rejected", reason: "no_price",
      quote_lamports: "0", token_amount: "0", fee_lamports: "0", tx_fee_lamports: "0" });
    return;
  }
  const adverseBps =
    order.side === "buy"
      ? ((price - decisionPrice) / decisionPrice) * 10_000
      : ((decisionPrice - price) / decisionPrice) * 10_000;
  if (adverseBps > order.max_slippage_bps) {
    failedOrders += 1;
    const size =
      order.side === "buy"
        ? Number(order.quote_lamports)
        : Number(order.token_amount) * price;
    const penalty = Math.floor(size * FAIL_RATE) + TX_FEE;
    cash -= penalty;
    fillsToReport.push({ ...base, status: "failed", reason: "slippage",
      quote_lamports: "0", token_amount: "0",
      fee_lamports: String(Math.floor(size * FAIL_RATE)),
      tx_fee_lamports: String(TX_FEE) });
    return;
  }

  if (order.side === "buy") {
    const quote = Number(order.quote_lamports);
    if (quote + TX_FEE > cash || positions.size >= 5) {
      rejectedOrders += 1;
      fillsToReport.push({ ...base, status: "rejected", reason: "limits",
        quote_lamports: "0", token_amount: "0", fee_lamports: "0", tx_fee_lamports: "0" });
      return;
    }
    const fee = Math.floor(quote * FEE_RATE);
    const tokens = Math.floor((quote - fee) / price);
    cash -= quote + TX_FEE;
    const existing = positions.get(order.mint);
    if (existing) {
      existing.tokens += tokens;
      existing.cost += quote + TX_FEE;
    } else {
      positions.set(order.mint, { tokens, cost: quote + TX_FEE });
    }
    buyFills += 1;
    recordRoundTrip(order.mint, "buy", quote / LAMPORTS);
    fillsToReport.push({ ...base, status: "filled", reason: "",
      quote_lamports: String(quote), token_amount: String(tokens),
      fee_lamports: String(fee), tx_fee_lamports: String(TX_FEE) });
  } else {
    const pos = positions.get(order.mint);
    const tokens = Math.min(Number(order.token_amount), pos?.tokens ?? 0);
    if (!pos || tokens <= 0) {
      rejectedOrders += 1;
      fillsToReport.push({ ...base, status: "rejected", reason: "no_position",
        quote_lamports: "0", token_amount: "0", fee_lamports: "0", tx_fee_lamports: "0" });
      return;
    }
    const gross = Math.floor(tokens * price);
    const fee = Math.floor(gross * FEE_RATE);
    const net = gross - fee - TX_FEE;
    cash += net;
    pos.tokens -= tokens;
    if (pos.tokens <= 0) positions.delete(order.mint);
    sellFills += 1;
    recordRoundTrip(order.mint, "sell", gross / LAMPORTS);
    fillsToReport.push({ ...base, status: "filled", reason: "",
      quote_lamports: String(gross), token_amount: String(tokens),
      fee_lamports: String(fee), tx_fee_lamports: String(TX_FEE) });
  }
}

function accountSnapshot() {
  return {
    cash_lamports: String(Math.floor(cash)),
    positions: [...positions.entries()].map(([mint, pos]) => ({
      mint,
      token_amount: String(Math.floor(pos.tokens)),
      cost_lamports: String(Math.floor(pos.cost)),
    })),
  };
}

function marksSnapshot(slot) {
  const marks = [];
  for (const mint of positions.keys()) {
    const r = lastReserves.get(mint);
    if (!r) continue;
    marks.push({
      mint,
      slot,
      virtual_token_reserves: r.vtok,
      virtual_quote_reserves: r.vsol,
      real_token_reserves: r.rtok,
      real_quote_reserves: r.rsol,
    });
  }
  return marks;
}

async function runBatch(slot, events) {
  // Learn prices from this slot's tape, then fill orders whose latency has
  // elapsed, then hand the bot the batch with those fills included.
  for (const event of events) {
    const vsol = Number(event.virtual_sol_reserves ?? event.virtual_quote_reserves);
    const vtok = Number(event.virtual_token_reserves);
    if (event.mint && vsol > 0 && vtok > 0) {
      lastPrice.set(event.mint, vsol / vtok);
      lastReserves.set(event.mint, {
        vsol: String(event.virtual_sol_reserves ?? event.virtual_quote_reserves),
        vtok: String(event.virtual_token_reserves),
        rsol: String(event.real_sol_reserves ?? event.real_quote_reserves ?? "0"),
        rtok: String(event.real_token_reserves ?? "0"),
      });
    }
  }
  const due = pendingExec.filter((p) => p.execSlot <= slot);
  pendingExec = pendingExec.filter((p) => p.execSlot > slot);
  for (const item of due) executeOrder(item.order, item.decisionPrice, slot);

  seq += 1;
  batches += 1;
  send({
    type: "batch",
    seq,
    slot,
    events,
    marks: marksSnapshot(slot),
    fills: fillsToReport,
    account: accountSnapshot(),
  });
  fillsToReport = [];
  const reply = JSON.parse(await nextReply());
  if (reply.seq !== seq) throw new Error(`reply seq ${reply.seq} != batch seq ${seq}`);
  for (const order of reply.orders ?? []) {
    pendingExec.push({
      execSlot: slot + LATENCY_SLOTS,
      order,
      decisionPrice: lastPrice.get(order.mint) ?? 0,
    });
  }

  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  const dd = peakEquity > 0 ? 1 - eq / peakEquity : 0;
  if (dd > maxDrawdown) maxDrawdown = dd;
}

const KEEP_FIELDS = [
  "event", "mint", "sol_amount", "token_amount", "is_buy", "user",
  "timestamp", "virtual_sol_reserves", "virtual_token_reserves",
  "real_sol_reserves", "real_token_reserves",
];

send({
  type: "hello",
  protocol: "agent-fun/replay/v2",
  seed: "1",
  capital: { lamports: String(10 * LAMPORTS) },
  caps: {
    max_open_positions: 5,
    max_order_bps_of_real_reserve: 100,
    max_orders_per_batch: 16,
    shorts: false,
    leverage: false,
  },
  latency_slots: LATENCY_SLOTS,
  fees: {},
  universe: {},
});

const parts = readdirSync(eventsDir)
  .filter((name) => name.endsWith(".ndjson.gz"))
  .sort();
let currentSlot = null;
let bucket = [];
for (const part of parts) {
  const stream = createReadStream(join(eventsDir, part)).pipe(createGunzip());
  const lines = readline.createInterface({ input: stream });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const raw = JSON.parse(line);
    const slot = typeof raw.slot === "number" ? raw.slot : currentSlot ?? 0;
    if (currentSlot === null) currentSlot = slot;
    if (slot !== currentSlot) {
      await runBatch(currentSlot, bucket);
      bucket = [];
      currentSlot = slot;
    }
    const event = {};
    for (const field of KEEP_FIELDS) {
      if (raw[field] !== undefined) event[field] = raw[field];
    }
    bucket.push(event);
  }
}
if (bucket.length > 0 && currentSlot !== null) await runBatch(currentSlot, bucket);

// Settle anything still in flight, then liquidate open positions at the
// last seen price so the headline number is realised cash.
for (const item of pendingExec) executeOrder(item.order, item.decisionPrice, currentSlot ?? 0);
pendingExec = [];
for (const [mint, pos] of [...positions.entries()]) {
  const price = lastPrice.get(mint) ?? 0;
  const gross = Math.floor(pos.tokens * price);
  cash += gross - Math.floor(gross * FEE_RATE) - TX_FEE;
  recordRoundTrip(mint, "sell", gross / LAMPORTS);
  forcedSells += 1;
  positions.delete(mint);
}

send({ type: "done" });
bot.stdin.end();

const distinctRoundTrips = [...roundTrips.values()].filter(
  (r) => r.buySol >= 0.01 && r.sellSol >= 0.01,
).length;
console.log(JSON.stringify({
  batches,
  net_pnl_sol: Number(((cash - 10 * LAMPORTS) / LAMPORTS).toFixed(6)),
  final_cash_sol: Number((cash / LAMPORTS).toFixed(6)),
  distinct_round_trips: distinctRoundTrips,
  max_drawdown_pct: Number((maxDrawdown * 100).toFixed(3)),
  buy_fills: buyFills,
  sell_fills: sellFills,
  failed_orders: failedOrders,
  rejected_orders: rejectedOrders,
  forced_liquidations: forcedSells,
}, null, 2));

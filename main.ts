// Paper-sprint replay bot.
//
// Idea in one line: join only fresh, broad-based buying waves while they are
// still young, keep every ticket small, leave quickly, and never revisit a
// mint, so the book naturally rotates across many different names.
//
// The harness speaks newline-delimited JSON on stdin/stdout. A hello message
// opens the session, each batch message carries fresh trades, marks, fills
// and the account snapshot for one slot, and we answer each batch with
// exactly one reply line holding our orders (possibly none). A done message
// ends the session with no reply.
//
// Everything here is deterministic: no clocks, no randomness, no network,
// Node standard library only.

import * as readline from "node:readline";

// ---------------------------------------------------------------------------
// Tunable knobs
// ---------------------------------------------------------------------------

const LAMPORTS_PER_SOL = 1_000_000_000;

// Ticket sizing. Small on purpose: the round trip only needs to clear
// 0.01 SOL, and a 10 SOL bankroll spread over dozens of names should never
// let one bad mint matter.
const BASE_TICKET_SOL = 0.034;
const MIN_TICKET_SOL = 0.02;
const MAX_TICKET_SOL = 0.055;
// Stay safely under the 1%-of-real-reserve order cap.
const RESERVE_FRACTION = 0.009;
// Below this much real SOL in the curve the ticket cap gets too small and
// the exit door is too narrow, so we simply do not play.
const MIN_REAL_RESERVE_SOL = 2.4;

// Rolling observation window, measured in slots.
const WINDOW_SLOTS = 90;

// Entry gate: broad participation, one-sided flow, a move that has started
// but has not already run away from us.
const MIN_DISTINCT_BUYERS = 8;
const MIN_BUY_TRADES = 12;
const MIN_BUY_VOLUME_SOL = 1.4;
const MIN_NET_FLOW_SOL = 0.9;
const MIN_FLOW_RATIO = 2.1; // buy volume versus sell volume
const MAX_SELL_TRADE_RATIO = 0.38; // sell trades versus buy trades
const MIN_WINDOW_GAIN = 0.03; // price must be lifting, not flat
const MAX_WINDOW_GAIN = 0.3; // beyond this we would be chasing
const MAX_PULLBACK_FROM_HIGH = 0.13; // already rolling over: skip
const MAX_MINT_AGE_SLOTS = 2000; // fresh names only

// Exit gate: bank a solid pop, cut a loser early, and never marry a mint.
const TAKE_PROFIT = 0.12;
const STOP_LOSS = -0.08;
const TRAIL_ARM = 0.08; // peak gain that arms the trailing exit
const TRAIL_DROP = 0.07; // fall from peak that triggers it
const MAX_HOLD_SLOTS = 260;
const FLIP_MIN_SELL_TRADES = 4;
const FLIP_FLOW_RATIO = 1.6; // sell volume versus buy volume

const BUY_SLIPPAGE_BPS = 350;
const SELL_SLIPPAGE_BPS = 450;
const MAX_BUYS_PER_BATCH = 2;
const PENDING_TIMEOUT_SLOTS = 40;
const MAX_TOTAL_BUYS = 70;
// Once this many distinct mints have been traded the rotation guardrail is
// comfortably met, so the entry gate tightens to protect the score.
const ROTATION_COMFORT = 34;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function toNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string" && value.length > 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function priceFromReserves(solReserves: unknown, tokenReserves: unknown): number {
  const sol = toNumber(solReserves);
  const tokens = toNumber(tokenReserves);
  if (sol <= 0 || tokens <= 0) return 0;
  return sol / tokens;
}

// ---------------------------------------------------------------------------
// Per-mint memory
// ---------------------------------------------------------------------------

interface TradeTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface MintState {
  mint: string;
  firstSeenSlot: number;
  lastSeenSlot: number;
  lastPrice: number;
  realSolReserves: number; // lamports
  ticks: TradeTick[];
}

interface PositionState {
  mint: string;
  tokenAmount: string;
  costLamports: number;
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
}

interface PendingOrder {
  clientId: string;
  mint: string;
  side: "buy" | "sell";
  sentSlot: number;
}

const mints = new Map<string, MintState>();
const positions = new Map<string, PositionState>();
const pending = new Map<string, PendingOrder>();
const attemptedMints = new Set<string>(); // bought or tried: never again
const completedMints = new Set<string>();

let maxOpenPositions = 5;
let startSlot: number | null = null;
let currentSlot = 0;
let cashLamports = 10 * LAMPORTS_PER_SOL;
let initialEquityLamports = 10 * LAMPORTS_PER_SOL;
let peakEquityLamports = initialEquityLamports;
let orderCounter = 0;
let totalBuysSent = 0;

function mintState(mint: string, slot: number): MintState {
  let state = mints.get(mint);
  if (!state) {
    state = {
      mint,
      firstSeenSlot: slot,
      lastSeenSlot: slot,
      lastPrice: 0,
      realSolReserves: 0,
      ticks: [],
    };
    mints.set(mint, state);
  }
  return state;
}

function nextClientId(): string {
  orderCounter += 1;
  return `ord-${orderCounter}`;
}

function pendingFor(mint: string, side: "buy" | "sell"): boolean {
  for (const order of pending.values()) {
    if (order.mint === mint && order.side === side) return true;
  }
  return false;
}

function openExposureCount(): number {
  let count = positions.size;
  for (const order of pending.values()) {
    if (order.side === "buy" && !positions.has(order.mint)) count += 1;
  }
  return count;
}

// ---------------------------------------------------------------------------
// Ingesting a batch
// ---------------------------------------------------------------------------

function ingestEvent(event: any, slot: number): void {
  if (!event || typeof event !== "object") return;
  const mint = typeof event.mint === "string" ? event.mint : "";
  if (!mint) return; // unknown event shapes are ignored, never fatal
  const state = mintState(mint, slot);
  state.lastSeenSlot = slot;

  const price = priceFromReserves(
    event.virtual_sol_reserves ?? event.virtual_quote_reserves,
    event.virtual_token_reserves,
  );
  if (price > 0) state.lastPrice = price;

  const realSol = toNumber(event.real_sol_reserves ?? event.real_quote_reserves);
  if (realSol > 0) state.realSolReserves = realSol;

  // Only genuine trades carry a direction and a trader; create/complete
  // style events still refreshed price and reserves above.
  if (typeof event.is_buy !== "boolean") return;
  const sol = toNumber(event.sol_amount) / LAMPORTS_PER_SOL;
  state.ticks.push({
    slot,
    isBuy: event.is_buy,
    sol,
    user: typeof event.user === "string" ? event.user : "",
    price: price > 0 ? price : state.lastPrice,
  });
}

function ingestMark(mark: any, slot: number): void {
  if (!mark || typeof mark !== "object") return;
  const mint = typeof mark.mint === "string" ? mark.mint : "";
  if (!mint) return;
  const state = mintState(mint, slot);
  state.lastSeenSlot = slot;
  const price = priceFromReserves(
    mark.virtual_quote_reserves ?? mark.virtual_sol_reserves,
    mark.virtual_token_reserves,
  );
  if (price > 0) state.lastPrice = price;
  const realSol = toNumber(mark.real_quote_reserves ?? mark.real_sol_reserves);
  if (realSol > 0) state.realSolReserves = realSol;
}

function ingestFill(fill: any, slot: number): void {
  if (!fill || typeof fill !== "object") return;
  const clientId = typeof fill.client_id === "string" ? fill.client_id : "";
  const known = clientId ? pending.get(clientId) : undefined;
  if (clientId) pending.delete(clientId);

  const mint =
    typeof fill.mint === "string" && fill.mint ? fill.mint : known?.mint ?? "";
  if (!mint) return;
  const side = fill.side === "sell" || fill.side === "buy" ? fill.side : known?.side;
  const status = typeof fill.status === "string" ? fill.status : "";

  if (status !== "filled") {
    // A refused or failed sell leaves the position in the account snapshot,
    // and clearing the pending flag above lets us try the exit again on a
    // later batch. A refused buy simply frees the slot; the mint stays in
    // the attempted set so we rotate to a fresh name instead of retrying.
    return;
  }

  if (side === "buy") {
    const tokenAmount =
      typeof fill.token_amount === "string" ? fill.token_amount : "0";
    const quote = toNumber(fill.quote_lamports);
    const tokens = toNumber(tokenAmount);
    const state = mints.get(mint);
    const entryPrice =
      tokens > 0 && quote > 0 ? quote / tokens : state?.lastPrice ?? 0;
    positions.set(mint, {
      mint,
      tokenAmount,
      costLamports: quote,
      entryPrice,
      entrySlot: slot,
      peakPrice: Math.max(entryPrice, state?.lastPrice ?? 0),
    });
  } else if (side === "sell") {
    positions.delete(mint);
    completedMints.add(mint);
  }
}

function ingestAccount(account: any, slot: number): void {
  if (!account || typeof account !== "object") return;
  const cash = toNumber(account.cash_lamports);
  if (cash > 0 || account.cash_lamports === "0") cashLamports = cash;
  if (!Array.isArray(account.positions)) return;

  const seen = new Set<string>();
  for (const raw of account.positions) {
    if (!raw || typeof raw !== "object") continue;
    const mint = typeof raw.mint === "string" ? raw.mint : "";
    if (!mint) continue;
    const tokenAmount =
      typeof raw.token_amount === "string" ? raw.token_amount : String(raw.token_amount ?? "0");
    if (toNumber(tokenAmount) <= 0) continue;
    seen.add(mint);
    const cost = toNumber(raw.cost_lamports);
    const existing = positions.get(mint);
    if (existing) {
      existing.tokenAmount = tokenAmount;
      if (cost > 0) existing.costLamports = cost;
    } else {
      // A holding we did not record (for example a fill we missed): adopt
      // it with the account's own cost basis so exits still work.
      const tokens = toNumber(tokenAmount);
      const entryPrice = tokens > 0 && cost > 0 ? cost / tokens : mints.get(mint)?.lastPrice ?? 0;
      positions.set(mint, {
        mint,
        tokenAmount,
        costLamports: cost,
        entryPrice,
        entrySlot: slot,
        peakPrice: Math.max(entryPrice, mints.get(mint)?.lastPrice ?? 0),
      });
      attemptedMints.add(mint);
    }
  }
  // The account snapshot is authoritative: a mint that vanished from it is
  // no longer held (its sell landed), so drop our local copy.
  for (const mint of [...positions.keys()]) {
    if (!seen.has(mint) && !pendingFor(mint, "buy")) {
      positions.delete(mint);
      completedMints.add(mint);
    }
  }
}

function pruneWindow(state: MintState, slot: number): void {
  const cutoff = slot - WINDOW_SLOTS;
  let drop = 0;
  while (drop < state.ticks.length && state.ticks[drop].slot < cutoff) drop += 1;
  if (drop > 0) state.ticks.splice(0, drop);
}

// ---------------------------------------------------------------------------
// Reading the recent tape for one mint
// ---------------------------------------------------------------------------

interface TapeRead {
  buyTrades: number;
  sellTrades: number;
  distinctBuyers: number;
  buyVolumeSol: number;
  sellVolumeSol: number;
  windowGain: number;
  pullbackFromHigh: number;
}

function readTape(state: MintState): TapeRead {
  let buyTrades = 0;
  let sellTrades = 0;
  let buyVolumeSol = 0;
  let sellVolumeSol = 0;
  const buyers = new Set<string>();
  let firstPrice = 0;
  let highPrice = 0;
  for (const tick of state.ticks) {
    if (tick.isBuy) {
      buyTrades += 1;
      buyVolumeSol += tick.sol;
      if (tick.user) buyers.add(tick.user);
    } else {
      sellTrades += 1;
      sellVolumeSol += tick.sol;
    }
    if (tick.price > 0) {
      if (firstPrice === 0) firstPrice = tick.price;
      if (tick.price > highPrice) highPrice = tick.price;
    }
  }
  const last = state.lastPrice;
  return {
    buyTrades,
    sellTrades,
    distinctBuyers: buyers.size,
    buyVolumeSol,
    sellVolumeSol,
    windowGain: firstPrice > 0 && last > 0 ? last / firstPrice - 1 : 0,
    pullbackFromHigh: highPrice > 0 && last > 0 ? 1 - last / highPrice : 0,
  };
}

// How hard to insist on a textbook setup. Early on, or once the rotation
// target is comfortably met, we can afford to be picky. If slots are passing
// and few distinct mints have been traded, the gate eases so the rotation
// guardrail is never the reason an entry fails.
function gateScale(slot: number): number {
  const distinct = completedMints.size + positions.size;
  if (distinct >= ROTATION_COMFORT) return 1.35;
  const elapsed = startSlot === null ? 0 : slot - startSlot;
  if (elapsed > 22000 && distinct < 18) return 0.55;
  if (elapsed > 12000 && distinct < 12) return 0.7;
  if (elapsed > 6000 && distinct < 7) return 0.85;
  return 1;
}

interface Candidate {
  mint: string;
  score: number;
  ticketSol: number;
}

function findCandidates(slot: number): Candidate[] {
  const scale = gateScale(slot);
  const candidates: Candidate[] = [];
  for (const state of mints.values()) {
    if (attemptedMints.has(state.mint)) continue;
    if (positions.has(state.mint)) continue;
    if (pendingFor(state.mint, "buy")) continue;
    // Must be trading right now, not a stale name from an old batch.
    if (slot - state.lastSeenSlot > 3) continue;
    if (slot - state.firstSeenSlot > MAX_MINT_AGE_SLOTS) continue;
    const reserveSol = state.realSolReserves / LAMPORTS_PER_SOL;
    if (reserveSol < MIN_REAL_RESERVE_SOL) continue;
    if (state.lastPrice <= 0) continue;

    pruneWindow(state, slot);
    const tape = readTape(state);
    if (tape.distinctBuyers < Math.max(3, Math.round(MIN_DISTINCT_BUYERS * scale))) continue;
    if (tape.buyTrades < Math.max(4, Math.round(MIN_BUY_TRADES * scale))) continue;
    if (tape.buyVolumeSol < MIN_BUY_VOLUME_SOL * scale) continue;
    const netFlow = tape.buyVolumeSol - tape.sellVolumeSol;
    if (netFlow < MIN_NET_FLOW_SOL * scale) continue;
    if (tape.buyVolumeSol < MIN_FLOW_RATIO * Math.max(tape.sellVolumeSol, 0.0001)) continue;
    if (tape.sellTrades > MAX_SELL_TRADE_RATIO * tape.buyTrades) continue;
    if (tape.windowGain < MIN_WINDOW_GAIN) continue;
    if (tape.windowGain > MAX_WINDOW_GAIN) continue;
    if (tape.pullbackFromHigh > MAX_PULLBACK_FROM_HIGH) continue;

    // Stronger, broader waves earn a slightly larger ticket; a move that
    // has already stretched earns a smaller one.
    const strength =
      tape.distinctBuyers * 0.6 +
      Math.min(tape.buyVolumeSol, 6) * 1.4 +
      netFlow * 1.1 -
      tape.windowGain * 6;
    let ticket = BASE_TICKET_SOL + Math.min(0.016, Math.max(0, strength - 6) * 0.0016);
    if (tape.windowGain > 0.3) ticket *= 0.8;
    ticket = Math.min(ticket, MAX_TICKET_SOL);
    ticket = Math.min(ticket, reserveSol * RESERVE_FRACTION);
    if (ticket < MIN_TICKET_SOL) continue;

    candidates.push({ mint: state.mint, score: strength, ticketSol: ticket });
  }
  // Deterministic ordering: score first, mint name breaks any tie.
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return candidates;
}

// ---------------------------------------------------------------------------
// Deciding the orders for one batch
// ---------------------------------------------------------------------------

interface Order {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function equityLamports(): number {
  let equity = cashLamports;
  for (const position of positions.values()) {
    const price = mints.get(position.mint)?.lastPrice ?? 0;
    const tokens = toNumber(position.tokenAmount);
    equity += price > 0 && tokens > 0 ? price * tokens : position.costLamports;
  }
  return equity;
}

function decideOrders(slot: number): Order[] {
  const orders: Order[] = [];

  // Forget pending orders the harness never answered; the account snapshot
  // remains the source of truth for what we actually hold.
  for (const [clientId, order] of [...pending.entries()]) {
    if (slot - order.sentSlot > PENDING_TIMEOUT_SLOTS) pending.delete(clientId);
  }

  const equity = equityLamports();
  if (equity > peakEquityLamports) peakEquityLamports = equity;
  const drawdown = peakEquityLamports > 0 ? 1 - equity / peakEquityLamports : 0;

  // Exits first: freeing a seat and banking a result beats opening anything.
  for (const position of positions.values()) {
    if (pendingFor(position.mint, "sell")) continue;
    const state = mints.get(position.mint);
    const price = state?.lastPrice ?? 0;
    if (price > position.peakPrice) position.peakPrice = price;
    const heldSlots = slot - position.entrySlot;
    const gain =
      price > 0 && position.entryPrice > 0 ? price / position.entryPrice - 1 : 0;
    const peakGain =
      position.entryPrice > 0 ? position.peakPrice / position.entryPrice - 1 : 0;

    let shouldSell = false;
    if (price > 0 && gain >= TAKE_PROFIT) shouldSell = true;
    else if (price > 0 && gain <= STOP_LOSS) shouldSell = true;
    else if (price > 0 && peakGain >= TRAIL_ARM && price <= position.peakPrice * (1 - TRAIL_DROP)) {
      shouldSell = true;
    } else if (heldSlots >= MAX_HOLD_SLOTS) shouldSell = true;
    else if (state && gain < 0.05) {
      // Momentum flip: sellers have taken over the tape while we are not
      // sitting on a comfortable profit.
      pruneWindow(state, slot);
      const tape = readTape(state);
      if (
        tape.sellTrades >= FLIP_MIN_SELL_TRADES &&
        tape.sellVolumeSol > FLIP_FLOW_RATIO * Math.max(tape.buyVolumeSol, 0.0001)
      ) {
        shouldSell = true;
      }
    }
    if (!shouldSell) continue;

    const clientId = nextClientId();
    pending.set(clientId, { clientId, mint: position.mint, side: "sell", sentSlot: slot });
    orders.push({
      side: "sell",
      client_id: clientId,
      mint: position.mint,
      token_amount: position.tokenAmount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }

  // Entries: only with a free seat, cash to spare, and a drawdown that is
  // still modest. Ticket size shrinks while the book is underwater.
  if (totalBuysSent < MAX_TOTAL_BUYS && drawdown < 0.25) {
    const sizeScale = drawdown > 0.12 ? 0.55 : drawdown > 0.06 ? 0.8 : 1;
    let buysThisBatch = 0;
    for (const candidate of findCandidates(slot)) {
      if (buysThisBatch >= MAX_BUYS_PER_BATCH) break;
      if (openExposureCount() >= maxOpenPositions) break;
      const ticketSol = candidate.ticketSol * sizeScale;
      if (ticketSol < MIN_TICKET_SOL * 0.75) continue;
      const quoteLamports = Math.floor(ticketSol * LAMPORTS_PER_SOL);
      // Keep a cash cushion so fees and exits are never squeezed.
      if (quoteLamports > cashLamports - 0.25 * LAMPORTS_PER_SOL) continue;

      const clientId = nextClientId();
      pending.set(clientId, { clientId, mint: candidate.mint, side: "buy", sentSlot: slot });
      attemptedMints.add(candidate.mint);
      totalBuysSent += 1;
      buysThisBatch += 1;
      orders.push({
        side: "buy",
        client_id: clientId,
        mint: candidate.mint,
        quote_lamports: String(quoteLamports),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  return orders;
}

// ---------------------------------------------------------------------------
// Session loop
// ---------------------------------------------------------------------------

function handleHello(message: any): void {
  const caps = message?.caps;
  if (caps && typeof caps === "object") {
    const cap = toNumber(caps.max_open_positions);
    if (cap > 0) maxOpenPositions = Math.min(5, Math.floor(cap));
  }
  const capital = toNumber(message?.capital?.lamports);
  if (capital > 0) {
    cashLamports = capital;
    initialEquityLamports = capital;
    peakEquityLamports = capital;
  }
}

function handleBatch(message: any): void {
  const seq = typeof message.seq === "number" ? message.seq : toNumber(message.seq);
  const slot = typeof message.slot === "number" ? message.slot : toNumber(message.slot);
  currentSlot = slot;
  if (startSlot === null) startSlot = slot;

  if (Array.isArray(message.events)) {
    for (const event of message.events) ingestEvent(event, slot);
  }
  if (Array.isArray(message.marks)) {
    for (const mark of message.marks) ingestMark(mark, slot);
  }
  if (Array.isArray(message.fills)) {
    for (const fill of message.fills) ingestFill(fill, slot);
  }
  ingestAccount(message.account, slot);

  const orders = decideOrders(slot);
  process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message: any;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return; // a malformed line must never take the bot down
  }
  if (!message || typeof message !== "object") return;
  if (message.type === "hello") handleHello(message);
  else if (message.type === "batch") handleBatch(message);
  else if (message.type === "done") rl.close();
  // Anything else is ignored.
});

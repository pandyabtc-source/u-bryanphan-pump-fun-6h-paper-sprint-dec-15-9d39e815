// Crowd-Confirmed Sprint Trader — pump.fun paper replay (agent-fun/replay/v2).
//
// The bet in one line: a brand-new bonding curve is usually a slow bleed,
// but a curve that pulls in many *different* buyers in its first couple of
// minutes, with buy-side SOL clearly outweighing sell-side SOL, tends to
// keep drifting up long enough to harvest a modest pop. So this bot does
// not snipe creations and does not chase vertical candles. It watches each
// newborn curve, waits for crowd confirmation, takes one small position,
// and leaves on the first of: take-profit, stop-loss, trailing give-back,
// stall, or a hard maximum hold. One attempt per coin, ever — a faded coin
// that re-triggers is the same fade wearing a second hat, and paying the
// round-trip fees twice for it is how paper accounts quietly die.
//
// Sizing note: the harness caps a buy at 1% of the curve's real SOL
// reserve, and a round trip only counts toward the 20-coin guardrail at
// 0.01 SOL or more. Early curves often cannot absorb even that, so the bot
// simply waits until the cap clears the minimum, then stakes a little
// above the minimum (scaled up a touch when the crowd signal is strong).
// Small tickets keep price impact and proportional curve fees tiny; the
// edge, if any, comes from hit rate and fast turnover across many coins,
// not from betting big on one.
//
// Determinism is a hard rule of the replay (two executions, byte-identical
// action logs), so there is no clock, no Math.random and no environment
// access anywhere below. Every decision is a pure function of the batches
// the harness has delivered so far.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ knobs
// Money is lamports throughout (1 SOL = 1_000_000_000). Ratios against a
// position's cost are basis points, where 10_000 bps means exactly 1.00x.

const LAMPORTS = 1_000_000_000n;
/** Base ticket: just over the 0.01 SOL round-trip guardrail minimum. */
const BASE_STAKE = 11_000_000n; // 0.011 SOL
/** Strong-crowd ticket ceiling; the reserve cap usually binds first. */
const MAX_STAKE = 25_000_000n; // 0.025 SOL
/** Never send a buy under the guardrail's round-trip minimum. */
const MIN_BUY = 10_000_000n; // 0.01 SOL

/** Only newborn curves are candidates: slots since the CreateEvent. */
const MAX_AGE_SLOTS = 240;
/** Crowd confirmation: total trades and distinct buyers observed. */
const MIN_TRADES = 16;
const MIN_BUYERS = 8;
/** Buys must be at least this share of all trades seen (bps). */
const MIN_BUY_SHARE_BPS = 5_500;
/** Buy-side SOL must outweigh sell-side SOL by at least this ratio (bps). */
const MIN_FLOW_BPS = 13_000; // buys >= 1.30x sells
/** The crowd must still be there now, not only at birth. */
const RECENT_WINDOW = 40; // slots
const MIN_RECENT_TRADES = 6;
/** Price (virtual reserves) must be up a little since birth, not vertical. */
const MIN_RISE_BPS = 300; // +3%
const MAX_RISE_BPS = 6_000; // +60%, beyond that we are exit liquidity
/**
 * Lifetime attempt budget. Every round trip pays curve fees both ways plus
 * two transaction fees, so an uncapped bot bleeds fees across hundreds of
 * marginal coins. Capping attempts keeps total fee drag bounded while
 * leaving comfortable headroom over the 20-coin guardrail even if a third
 * of the buys are refused or fail in flight.
 */
const MAX_ATTEMPTS = 44;

/** Exits, as bps of cost. */
const TAKE_PROFIT_BPS = 12_000; // 1.20x: bank the pop, do not marry it
const STOP_LOSS_BPS = 9_400; // 0.94x
const TRAIL_ARM_BPS = 11_800; // trailing starts once peak reaches 1.18x
const TRAIL_GIVEBACK_BPS = 700; // leave after giving back 0.07x from peak
const STALL_SLOTS = 160; // held this long without reaching STALL_MIN_BPS…
const STALL_MIN_BPS = 10_400; // …1.04x means the pop is not coming
const MAX_HOLD_SLOTS = 600; // hard cap whatever the mark says

/** Buys refuse a bad fill during the 2-slot latency; sells must get out. */
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 10_000;

// ------------------------------------------------------------- bookkeeping

interface CurveWatch {
  createdSlot: number;
  /** Virtual SOL reserves at creation: the yardstick for the rise check. */
  birthVirtualSol: bigint;
  trades: number;
  buys: number;
  buyers: Set<string>;
  buySol: bigint;
  sellSol: bigint;
  /** Slots of recent trades, pruned to RECENT_WINDOW. */
  recent: number[];
}

interface PositionWatch {
  enteredSlot: number;
  /** Highest mark ratio seen, bps of cost. */
  peakBps: number;
}

const watched = new Map<string, CurveWatch>();
const positions = new Map<string, PositionWatch>();
/** Every mint we have ever tried to buy. Never cleared, by design. */
const attempted = new Set<string>();

/** What the holding would fetch at the curve's latest reserves, roughly. */
function markValue(state: BotState, mint: string, tokens: bigint): bigint | null {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return null;
  return (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
}

/**
 * How many tokens to offer in one sell order. The harness refuses a sell
 * whose curve quote would exceed the curve's real SOL reserves, so a
 * position sometimes has to leave in pieces. Selling t tokens pays about
 * q = t*vq/(vt+t); inverting gives t = q*vt/(vq-q). We aim each order at
 * 90% of the real reserves, leaving headroom for the two latency slots,
 * and sell everything at once whenever the whole position already fits.
 * Returns 0n when even a 90%-of-reserves order would not cover its own
 * transaction fee — then the exit waits for the reserves to recover.
 */
function sellableTokens(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve) return 0n;
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  const rq = curve.real_quote_reserves;
  if (vq <= 0n || vt <= 0n || rq <= 0n) return 0n;
  const wholeQuote = (tokens * vq) / (vt + tokens);
  if (wholeQuote <= rq) return tokens;
  const target = (rq * 9n) / 10n;
  if (target < 200_000n || target >= vq) return target >= vq ? tokens : 0n;
  const chunk = (target * vt) / (vq - target);
  if (chunk <= 0n) return 0n;
  return chunk < tokens ? chunk : tokens;
}

/** Fold one batch's chain events into the watch tables; return moved mints. */
function absorbEvents(state: BotState, batch: Batch): Set<string> {
  const moved = new Set<string>();
  for (const event of batch.events) {
    moved.add(event.mint);
    if (event.event === 'CreateEvent') {
      watched.set(event.mint, {
        createdSlot: event.slot,
        birthVirtualSol: BigInt(event.virtual_sol_reserves),
        trades: 0,
        buys: 0,
        buyers: new Set(),
        buySol: 0n,
        sellSol: 0n,
        recent: [],
      });
    } else if (event.event === 'TradeEvent') {
      const w = watched.get(event.mint);
      if (!w) continue; // born before the window opened: not our game
      w.trades += 1;
      const sol = BigInt(event.quote_amount);
      if (event.is_buy) {
        w.buys += 1;
        w.buyers.add(event.user);
        w.buySol += sol;
      } else {
        w.sellSol += sol;
      }
      w.recent.push(event.slot);
      while (w.recent.length > 0 && w.recent[0] <= state.slot - RECENT_WINDOW) {
        w.recent.shift();
      }
    } else {
      // CompleteEvent: migrated, tradable life over. Forget it entirely.
      watched.delete(event.mint);
      positions.delete(event.mint);
    }
  }
  return moved;
}

/** Drop position notes for coins no longer held and with no buy in flight. */
function prunePositions(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    // A refused or failed buy never became a position; forget it now so a
    // later, genuinely fresh signal is not blocked by a dead note. The
    // mint stays in `attempted`, so we still never retry the same coin.
    if (fill.side === 'buy' && fill.status !== 'filled') positions.delete(fill.mint);
  }
  for (const mint of [...positions.keys()]) {
    if (state.positions.has(mint)) continue;
    let buyInFlight = false;
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy' && pending.order.mint === mint) {
        buyInFlight = true;
        break;
      }
    }
    if (!buyInFlight) positions.delete(mint);
  }
}

/** Decide exits for everything currently held. Runs before entries. */
function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'sell') selling.add(pending.order.mint);
  }
  for (const [mint, holding] of state.positions) {
    if (selling.has(mint) || holding.cost_lamports === 0n) continue;
    const mark = markValue(state, mint, holding.token_amount);
    if (mark === null) continue;
    const ratioBps = Number((mark * 10_000n) / holding.cost_lamports);
    const note = positions.get(mint);
    if (note && ratioBps > note.peakBps) note.peakBps = ratioBps;
    const peak = note ? note.peakBps : ratioBps;
    const heldSlots = note ? state.slot - note.enteredSlot : 0;

    const hitTarget = ratioBps >= TAKE_PROFIT_BPS;
    const hitStop = ratioBps <= STOP_LOSS_BPS;
    const gaveBack = peak >= TRAIL_ARM_BPS && ratioBps <= peak - TRAIL_GIVEBACK_BPS;
    const stalled = heldSlots >= STALL_SLOTS && ratioBps < STALL_MIN_BPS;
    const tooOld = heldSlots >= MAX_HOLD_SLOTS;
    if (!(hitTarget || hitStop || gaveBack || stalled || tooOld)) continue;

    const chunk = sellableTokens(state, mint, holding.token_amount);
    if (chunk > 0n) {
      orders.push({ side: 'sell', mint, token_amount: chunk, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders;
}

/** Crowd-confirmation test for one candidate; returns stake or null. */
function entryStake(state: BotState, mint: string): bigint | null {
  const w = watched.get(mint);
  const curve = state.curves.get(mint);
  if (!w || !curve || curve.complete) return null;
  if (state.slot - w.createdSlot > MAX_AGE_SLOTS) return null;
  if (w.trades < MIN_TRADES || w.buyers.size < MIN_BUYERS) return null;
  if (w.recent.length < MIN_RECENT_TRADES) return null;
  if (w.buys * 10_000 < MIN_BUY_SHARE_BPS * w.trades) return null;
  // Flow: buy SOL must dominate sell SOL. A coin with zero sells passes
  // trivially, which is fine — nobody has taken profit yet.
  if (w.sellSol > 0n && w.buySol * 10_000n < BigInt(MIN_FLOW_BPS) * w.sellSol) return null;
  if (w.birthVirtualSol === 0n) return null;
  const riseBps = Number(
    ((curve.virtual_quote_reserves - w.birthVirtualSol) * 10_000n) / w.birthVirtualSol,
  );
  if (riseBps < MIN_RISE_BPS || riseBps > MAX_RISE_BPS) return null;

  const cap = state.maxBuyLamports(mint);
  if (cap < MIN_BUY) return null;
  // A bigger, broader crowd earns a slightly bigger ticket, capped both by
  // our own ceiling and by what the curve may absorb under the 1% rule.
  const strong = w.buyers.size >= 16 && w.recent.length >= 12;
  const wanted = strong ? MAX_STAKE : BASE_STAKE;
  return cap < wanted ? cap : wanted;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    prunePositions(state, batch);
    const moved = absorbEvents(state, batch);

    // Exits first: freeing a slot this batch lets an entry use it next
    // batch, and getting out never waits behind getting in.
    const orders = exitOrders(state);
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports() - txFee * BigInt(orders.length);
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

    for (const mint of moved) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (openSlots <= 0) break;
      if (attempted.size >= MAX_ATTEMPTS) break; // fee-drag budget spent
      if (attempted.has(mint) || state.positions.has(mint)) continue;
      const stake = entryStake(state, mint);
      if (stake === null || free < stake + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
      attempted.add(mint);
      positions.set(mint, { enteredSlot: state.slot, peakBps: 0 });
      free -= stake + txFee;
      openSlots -= 1;
    }
    return orders;
  },
});

// Referenced so the constant documents the unit even where bigint literals
// above already carry the value.
void LAMPORTS;

// Pump.fun pullback scalp bot (paper trading, pumpfun-replay/v2).
//
// Idea, written from scratch for this competition:
//   New pump.fun coins spike on their first buys and then retrace. Chasing
//   the spike is a losing game under the harness's 2-slot fill latency:
//   measured on the dev tape, a buy decided on a +8% momentum trigger fills
//   on average 10% above the trigger price — the move is over before the
//   order lands. Buying the pullback instead fills only ~0.2% above the
//   trigger price, and the tape shows those entries recover.
//
//   So this bot buys the dip, not the spike — but only the liquid dips.
//   Measured on the dev tape (faithful replay sim: 5-position cap, one
//   entry per mint, end-of-slot fills, 2-slot latency), the edge lives
//   exactly here and nowhere nearby:
//   - Pullback entries on thin coins (real reserves under ~10 SOL) lose
//     about -3% a trade: the coins are rugs and never come back.
//   - Pullback entries on liquid coins (real reserves >= 10 SOL) with
//     buyers still dominating (>= 70% of volume) average +2.7% a trade
//     after fees, win rate 50%, median +0.8%.
//   - Momentum entries lose even on liquid coins (-12%): never chase.
//   - A retrace to 92% of the early peak beats 90% (more coins, same
//     edge) and beats 95% (too shallow, catches falling knives).
//
//   What else the dev tape taught (measured, not assumed):
//   - The average coin dips 24% below its entry price along the way, so a
//     tight stop-loss just locks in noise. Exits are a trailing stop off
//     the peak plus a deep disaster stop, never a tight stop.
//   - New curves gap hard: a single trade can move price 50%+, so sells
//     need wide slippage allowance or they never fill and the position
//     rides to the flatten.
//   - A dead coin stops trading, so a trade-count hold alone never frees
//     its slot; a slot-count hold is what recycles slots. Losers get a
//     short slot hold (600 slots), winners a longer one (1500).
//   - One entry per mint, ever: re-entering a coin that just stopped out
//     is how a bot churns its capital away on fees.
//
//   Everything is deterministic: decisions use only the event stream (slots,
//   reserves, trade counts). No clock, no randomness, no environment reads,
//   no iteration order that depends on anything but the tape itself.
//
// Entry (per mint, at most one position, at most 5 open at once):
//   - 5..60 trades since creation, latest trade a buy
//   - price retraced to <= 92% of the peak set within the first 30 trades
//   - real SOL reserves >= 10 SOL (liquid coins only)
//   - buys >= 70% of the quote volume seen so far (buyers still in charge)
//   - size = min(0.10 SOL, 90% of the 1%-of-real-reserve cap, free cash),
//     skipped when the size would be under 0.01 SOL (guardrail round trip)
// Exit (whole position):
//   - trailing: once the peak is +10% or better, sell if price falls 15% off peak
//   - disaster stop at -40% vs entry cost basis
//   - max hold: 100 further trades on the mint, or 600 slots (1500 when the
//     position is above its entry cost), whichever comes first
//
// Fees (protocol ~95bps + creator ~30bps each way, plus a flat tx fee per
// order) mean a round trip costs roughly 2.7%; the pullback edge has to earn
// that back, and on the dev tape it does, about +2.7% a trade after fees at
// two-slot fill latency.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

/** Smallest/largest age (in trades) at which a mint may be entered. */
const ENTRY_MIN_TRADES = 5;
const ENTRY_MAX_TRADES = 60;
/** The early peak must be set within this many trades of creation. */
const PEAK_WINDOW_TRADES = 30;
/** Entry needs price <= x of the early peak (an 8% pullback). */
const ENTRY_RETRACE_BPS = 9200;
/** Entry needs buys to be >= x share of quote volume so far. */
const ENTRY_MIN_BUY_SHARE_BPS = 7000;
/** Entry needs at least this much real SOL in the curve (liquid coins only). */
const MIN_REAL_RESERVES_LAMPORTS = 10n * LAMPORTS_PER_SOL;
/** Target size per entry, before the reserve cap and free cash bind. */
const TARGET_SIZE_LAMPORTS = (LAMPORTS_PER_SOL * 10n) / 100n; // 0.10 SOL
/** Guardrail: a round trip must be at least this big to count. */
const MIN_SIZE_LAMPORTS = 10_000_000n; // 0.01 SOL
/** Disaster stop vs entry cost basis (bps). No fixed take-profit: the
    trailing exit banks winners. */
const STOP_LOSS_BPS = 4000;
/** Trailing exit: arm once peak >= +x, sell when price drops y below peak. */
const TRAIL_ARM_BPS = 1000;
const TRAIL_DROP_BPS = 1500;
/** Max hold, counted in further trades on the mint after entry. */
const MAX_HOLD_TRADES = 100;
/** Max hold, counted in slots after the buy fills: shorter for losers
    (below entry cost), longer for winners. The trade-count hold alone
    never frees a dead coin (no more trades, no more price moves), so
    slots would clog forever; the slot hold is what recycles them. */
const MAX_HOLD_SLOTS_LOSER = 600;
const MAX_HOLD_SLOTS_WINNER = 1500;
/** Slippage allowance on fills. Wide on sells: on thin curves a sell that
    is rejected for slippage is a position riding to zero. */
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 2000;

// ---------------------------------------------------------------- per-mint tape

interface MintTape {
  trades: number;
  buyQuote: bigint; // SOL spent by buyers so far
  sellQuote: bigint; // SOL taken by sellers so far
  peakQuote: bigint; // virtual quote reserves at the highest price seen
  peakToken: bigint; // virtual token reserves at the highest price seen
  peakTrades: number; // trade count when that peak was set (0 = unset)
  lastBuy: boolean; // latest trade on this mint was a buy
  lastQuote: bigint; // latest virtual quote reserves
  lastToken: bigint; // latest virtual token reserves
  complete: boolean;
}

interface OpenTrade {
  peakQuote: bigint; // highest virtual quote reserves seen since entry
  peakToken: bigint; // virtual token reserves at that peak
  tradesAtEntry: number; // mint trade count when the buy filled
  slotAtEntry: number; // slot when the buy filled
}

const tapes = new Map<string, MintTape>();
const open = new Map<string, OpenTrade>();
/** Mints ever entered: never re-enter one, however it ended. */
const entered = new Set<string>();

function newTape(): MintTape {
  return {
    trades: 0,
    buyQuote: 0n,
    sellQuote: 0n,
    peakQuote: 0n,
    peakToken: 0n,
    peakTrades: 0,
    lastBuy: false,
    lastQuote: 0n,
    lastToken: 0n,
    complete: false,
  };
}

/** priceA >= priceB * (10000 + bps) / 10000, all in bigint ratios. */
function priceAtLeast(aQuote: bigint, aToken: bigint, bQuote: bigint, bToken: bigint, bps: number): boolean {
  return aQuote * bToken * 10000n >= bQuote * aToken * BigInt(10000 + bps);
}

/** priceA <= priceB * (10000 - bps) / 10000. */
function priceAtMost(aQuote: bigint, aToken: bigint, bQuote: bigint, bToken: bigint, bps: number): boolean {
  return aQuote * bToken * 10000n <= bQuote * aToken * BigInt(10000 - bps);
}

// ---------------------------------------------------------------- the bot

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // 1. Fold this batch's events into the per-mint tapes.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapes.set(e.mint, newTape());
      } else if (e.event === 'TradeEvent') {
        let t = tapes.get(e.mint);
        if (t === undefined) {
          t = newTape();
          tapes.set(e.mint, t);
        }
        t.trades += 1;
        if (e.is_buy) t.buyQuote += BigInt(e.sol_amount);
        else t.sellQuote += BigInt(e.sol_amount);
        t.lastBuy = e.is_buy;
        t.lastQuote = BigInt(e.virtual_quote_reserves);
        t.lastToken = BigInt(e.virtual_token_reserves);
        // Maintain the running peak price and when it was set.
        if (
          t.peakToken === 0n ||
          BigInt(e.virtual_quote_reserves) * t.peakToken > t.peakQuote * BigInt(e.virtual_token_reserves)
        ) {
          t.peakQuote = BigInt(e.virtual_quote_reserves);
          t.peakToken = BigInt(e.virtual_token_reserves);
          t.peakTrades = t.trades;
        }
        // A mint past entry age with no position can never trigger again:
        // drop its tape to bound memory.
        if (t.trades > ENTRY_MAX_TRADES && !state.positions.has(e.mint)) {
          tapes.delete(e.mint);
        }
      } else {
        // CompleteEvent: the curve is done; forget the tape.
        const t = tapes.get(e.mint);
        if (t !== undefined) t.complete = true;
        tapes.delete(e.mint);
      }
    }

    // 2. Track fills: record the entry point of newly filled buys, drop
    //    exits for positions that are gone (sold, completed, flattened).
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const t = tapes.get(f.mint);
        const curve = state.curves.get(f.mint);
        open.set(f.mint, {
          peakQuote: curve !== undefined ? curve.virtual_quote_reserves : 0n,
          peakToken: curve !== undefined ? curve.virtual_token_reserves : 0n,
          tradesAtEntry: t !== undefined ? t.trades : 0,
          slotAtEntry: batch.slot,
        });
      } else {
        open.delete(f.mint);
      }
    }
    for (const mint of [...open.keys()]) {
      if (!state.positions.has(mint)) open.delete(mint);
    }

    const orders: OrderInput[] = [];

    // 3. Exits first: trailing stop, disaster stop, max hold.
    //    Iterate positions in mint order so the reply is deterministic.
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined) continue;
      if (curve.virtual_token_reserves === 0n || curve.virtual_quote_reserves === 0n) continue;
      const entry = open.get(mint);
      // Entry cost basis: SOL spent (fees included) per token held.
      const entryQuote = pos.cost_lamports;
      const entryToken = pos.token_amount;
      const nowQuote = curve.virtual_quote_reserves;
      const nowToken = curve.virtual_token_reserves;

      let exit = false;
      if (priceAtMost(nowQuote, nowToken, entryQuote, entryToken, STOP_LOSS_BPS)) exit = true;
      else if (entry !== undefined) {
        // Maintain the peak; arm the trailing stop once it is +10% or better.
        if (entry.peakToken === 0n || nowQuote * entry.peakToken > entry.peakQuote * nowToken) {
          entry.peakQuote = nowQuote;
          entry.peakToken = nowToken;
        }
        const tape = tapes.get(mint);
        if (entry.peakToken > 0n && priceAtLeast(entry.peakQuote, entry.peakToken, entryQuote, entryToken, TRAIL_ARM_BPS)) {
          if (priceAtMost(nowQuote, nowToken, entry.peakQuote, entry.peakToken, TRAIL_DROP_BPS)) exit = true;
        }
        if (tape !== undefined && tape.trades - entry.tradesAtEntry >= MAX_HOLD_TRADES) exit = true;
        // Slot hold: winners get more time, losers are recycled fast.
        const aboveEntry = !priceAtMost(nowQuote, nowToken, entryQuote, entryToken, 0);
        const slotHold = aboveEntry ? MAX_HOLD_SLOTS_WINNER : MAX_HOLD_SLOTS_LOSER;
        if (batch.slot - entry.slotAtEntry >= slotHold) exit = true;
      }
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // 4. Entries: young liquid coins that spiked early, pulled back to 92%
    //    of that early peak, and are being bought again.
    const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots > 0) {
      const candidates = [...tapes.keys()].sort();
      let placed = 0;
      // Cash this reply's own buys will consume (state cannot see them yet).
      let reserved = 0n;
      const txFee = state.txFeeLamports();
      for (const mint of candidates) {
        if (placed >= freeSlots) break;
        if (state.positions.has(mint)) continue;
        if (entered.has(mint)) continue;
        const t = tapes.get(mint);
        if (t === undefined || t.complete) continue;
        if (t.trades < ENTRY_MIN_TRADES || t.trades > ENTRY_MAX_TRADES) continue;
        if (!t.lastBuy) continue;
        if (t.peakToken === 0n || t.peakTrades > PEAK_WINDOW_TRADES) continue;
        if (t.lastQuote === 0n || t.lastToken === 0n) continue;
        // Pullback: price now <= 92% of the early peak.
        if (!priceAtMost(t.lastQuote, t.lastToken, t.peakQuote, t.peakToken, 10000 - ENTRY_RETRACE_BPS)) continue;
        // Liquid coins only: real SOL reserves >= 10 SOL.
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.real_quote_reserves < MIN_REAL_RESERVES_LAMPORTS) continue;
        // Buy dominance: buys >= 70% of quote volume so far.
        const volume = t.buyQuote + t.sellQuote;
        if (volume === 0n) continue;
        if (t.buyQuote * 10000n < volume * BigInt(ENTRY_MIN_BUY_SHARE_BPS)) continue;
        // Size: target, capped at 90% of the 1%-of-real-reserve rule (so a
        // small reserve move before the fill does not reject it) and by the
        // cash this reply has not already committed.
        const cap = (state.maxBuyLamports(mint) * 90n) / 100n;
        let size = TARGET_SIZE_LAMPORTS;
        if (size > cap) size = cap;
        const free = state.freeCashLamports() - reserved - txFee;
        if (size > free) size = free;
        if (size < MIN_SIZE_LAMPORTS) continue;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
        entered.add(mint);
        reserved += size + txFee;
        placed += 1;
      }
    }

    return orders;
  },
});

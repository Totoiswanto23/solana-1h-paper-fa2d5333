// Solana 1H paper bot: breadth-gated, volatility-scaled momentum with a
// stabilising-dip rotation lane. Deterministic and long-only: the hello
// handshake names the universe, every batch carries one fresh hourly bar per
// symbol, and the orders returned for a bar fill at the next bar's open.
//
// Shape of the strategy, in one pass per bar:
//   1. Score every symbol on 3h / 6h / 18h log returns, each divided by the
//      symbol's own hourly volatility over the same span, so a quiet asset
//      drifting up outranks a wild one that merely jumped.
//   2. Read the tape's breadth (how many symbols are up over 6h and 18h).
//      Strong breadth lets the bot hold up to four names near fully invested;
//      a weak tape keeps most capital in cash and only a washed-out name that
//      has stopped falling (the dip lane) may be bought, small.
//   3. Exits run before entries: a -1.5% stop, a +3% take-profit, a trailing
//      exit once a winner gives back 1.2% from its peak, a weak-tape exit,
//      and a slow rotation out of the weakest holding when a clearly better
//      candidate is waiting. A sold symbol cools down for a few bars.
//   4. Fallback probes: if filled trades lag the pace needed for the
//      eight-trade guardrail, buy a small probe in the best-scoring name
//      even on a dull tape, so qualification never depends on excitement.
//
// No clock, no randomness, no network: identical bar streams give identical
// orders, byte for byte.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- tuning constants -------------------------------------------------------
const HORIZONS = [3, 6, 18] as const;
const HORIZON_WEIGHTS = [0.45, 0.35, 0.2] as const;
const MAX_SLOTS = 4;
const STOP_RATIO = 0.985; // sell when value/cost falls to -1.5%
const TAKE_PROFIT_RATIO = 1.03; // sell at +3%
const TRAIL_ARM_RATIO = 1.015; // trailing exit arms after +1.5%
const TRAIL_GIVEBACK = 0.988; // ...and fires on a 1.2% fall from the peak
const ENTRY_PACE_BARS = 4; // minimum gap between entry batches once invested
const COOLDOWN_BARS = 6; // bars a sold symbol sits out
const MIN_HOLD_BARS = 4; // rotation/weak exits wait this long (stop does not)
const MAX_HOLD_BARS = 24; // stale, barely-green positions rotate out
const SLIPPAGE_BPS = 300;
const PROBE_MILESTONES: ReadonlyArray<readonly [number, number]> = [
  [12, 2],
  [24, 4],
  [40, 6],
  [54, 8],
];
const PROBE_WEIGHT = 0.1; // fraction of equity for a fallback probe

// --- per-symbol memory ------------------------------------------------------
interface Tape {
  closes: number[]; // log of the scaled close, one entry per batch seen
}

interface Holding {
  sinceSeq: number;
  peakRatio: number; // best value/cost seen since entry
}

const tapes = new Map<string, Tape>();
const holdings = new Map<string, Holding>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;
let pendingOrders = 0;
let lastEntrySeq = -100;

// --- small numeric helpers --------------------------------------------------
function logReturn(tape: Tape, barsBack: number): number | null {
  const n = tape.closes.length;
  if (n <= barsBack) return null;
  return tape.closes[n - 1]! - tape.closes[n - 1 - barsBack]!;
}

/** Hourly volatility: stdev of the last up-to-18 one-bar log returns. */
function hourlyVol(tape: Tape): number {
  const closes = tape.closes;
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 18); i < closes.length; i++) {
    rets.push(closes[i]! - closes[i - 1]!);
  }
  if (rets.length < 2) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

interface Reading {
  symbol: string;
  score: number; // vol-scaled momentum blend
  dip: number; // stabilising-dip strength, 0 when not a dip candidate
  vol: number;
  r3: number | null;
  r6: number | null;
  r18: number | null;
}

function readSymbol(symbol: string, tape: Tape): Reading {
  const vol = hourlyVol(tape);
  const rets = HORIZONS.map((h) => logReturn(tape, h));
  let weighted = 0;
  let weightSum = 0;
  for (let i = 0; i < HORIZONS.length; i++) {
    const r = rets[i]!;
    if (r === null) continue;
    // A horizon's move in units of its own expected wiggle.
    weighted += HORIZON_WEIGHTS[i]! * (r / (vol * Math.sqrt(HORIZONS[i]!)));
    weightSum += HORIZON_WEIGHTS[i]!;
  }
  const score = weightSum > 0 ? weighted / weightSum : 0;

  // Dip lane: down over 18h (or 6h early on) but the last 3h have turned up
  // and the latest bar itself closed higher — falling has stopped.
  const [r3, r6, r18] = rets as [number | null, number | null, number | null];
  const washout = r18 ?? r6;
  const lastBar = logReturn(tape, 1) ?? 0;
  let dip = 0;
  if (washout !== null && washout < -0.02 && r3 !== null && r3 > 0 && lastBar > 0) {
    dip = Math.min(-washout, 0.12) / (vol * 4) + r3 / (vol * Math.sqrt(3));
  }
  return { symbol, score, dip, vol, r3, r6, r18 };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface TapeView {
  breadth: number; // 0..1 blend of 6h and 18h up-shares
  medianR6: number;
  readings: Reading[];
}

function readTape(state: BarsState): TapeView {
  const readings = state.hello.symbols.map(({ symbol }) => readSymbol(symbol, tapes.get(symbol)!));
  const shareUp = (pick: (r: Reading) => number | null): number | null => {
    const vals = readings.map(pick).filter((v): v is number => v !== null);
    return vals.length === 0 ? null : vals.filter((v) => v > 0).length / vals.length;
  };
  const up6 = shareUp((r) => r.r6);
  const up18 = shareUp((r) => r.r18);
  const breadth =
    up6 !== null && up18 !== null ? 0.5 * up6 + 0.5 * up18 : (up6 ?? up18 ?? shareUp((r) => r.r3) ?? 0);
  const medianR6 = median(readings.map((r) => r.r6).filter((v): v is number => v !== null));
  return { breadth, medianR6, readings };
}

/** Rank best first; exact ties break on symbol name so runs never diverge. */
function rank(readings: Reading[], key: (r: Reading) => number): Reading[] {
  return [...readings].sort((a, b) => key(b) - key(a) || (a.symbol < b.symbol ? -1 : 1));
}

// --- exits ------------------------------------------------------------------
function exitOrders(state: BarsState, view: TapeView): OrderInput[] {
  const bySymbol = new Map(view.readings.map((r) => [r.symbol, r]));
  const sells: OrderInput[] = [];
  const weakTape = view.breadth <= 0.3 && view.medianR6 < -0.004;

  for (const [symbol, pos] of state.positions) {
    const value = state.value(symbol, pos.qty);
    const ratio = pos.cost > 0n ? Number(value) / Number(pos.cost) : 1;
    const held = holdings.get(symbol) ?? { sinceSeq: state.seq, peakRatio: ratio };
    held.peakRatio = Math.max(held.peakRatio, ratio);
    holdings.set(symbol, held);
    const age = state.seq - held.sinceSeq;
    const reading = bySymbol.get(symbol);

    const stopped = ratio <= STOP_RATIO;
    const banked = ratio >= TAKE_PROFIT_RATIO;
    const trailed = held.peakRatio >= TRAIL_ARM_RATIO && ratio <= held.peakRatio * TRAIL_GIVEBACK;
    const faded = weakTape && age >= MIN_HOLD_BARS && ratio < 1.01 && (reading?.score ?? 0) < 0;
    const stale = age >= MAX_HOLD_BARS && ratio < 1.005;
    if (stopped || banked || trailed || faded || stale) {
      sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
      holdings.delete(symbol);
    }
  }
  if (sells.length > 0) return sells;

  // Guardrail insurance: late in a 72-bar window with too few filled trades
  // and every slot occupied, free the weakest holding so a probe can follow.
  const probeOwed = PROBE_MILESTONES.some(
    ([seq, trades]) => state.seq >= seq && filledTrades + pendingOrders < trades,
  );
  if (probeOwed && state.positions.size >= MAX_SLOTS) {
    const weakest = rank(
      [...state.positions.keys()].map((s) => bySymbol.get(s)!),
      (r) => r.score,
    ).at(-1)!;
    const pos = state.positions.get(weakest.symbol)!;
    cooldownUntil.set(weakest.symbol, state.seq + COOLDOWN_BARS);
    holdings.delete(weakest.symbol);
    return [{ side: 'sell', symbol: weakest.symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS }];
  }

  // Rotation: one swap per bar when the weakest holding is clearly beaten by
  // the best name we do not own, and the tape is not weak.
  if (state.positions.size >= MAX_SLOTS && view.breadth > 0.3) {
    const held = [...state.positions.keys()]
      .map((s) => bySymbol.get(s)!)
      .filter((r) => state.seq - (holdings.get(r.symbol)?.sinceSeq ?? state.seq) >= 10);
    const outsiders = view.readings.filter(
      (r) => !state.positions.has(r.symbol) && state.seq >= (cooldownUntil.get(r.symbol) ?? 0),
    );
    if (held.length > 0 && outsiders.length > 0) {
      const weakest = rank(held, (r) => r.score).at(-1)!;
      const challenger = rank(outsiders, (r) => r.score)[0]!;
      if (challenger.score > 1.2 && challenger.score - weakest.score > 1.6) {
        const pos = state.positions.get(weakest.symbol)!;
        cooldownUntil.set(weakest.symbol, state.seq + COOLDOWN_BARS);
        holdings.delete(weakest.symbol);
        return [{ side: 'sell', symbol: weakest.symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS }];
      }
    }
  }
  return [];
}

// --- entries ----------------------------------------------------------------
function desiredWeight(reading: Reading, tapeFactor: number): number {
  // Calmer names may carry more; wild ones are trimmed toward 10% of equity.
  const raw = 0.23 * (0.008 / (reading.vol + 0.004));
  return Math.min(0.24, Math.max(0.1, raw)) * tapeFactor;
}

function buyOrders(state: BarsState, picks: Array<{ reading: Reading; weight: number }>): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const spendable = (state.cash * 98n) / 100n;
  if (picks.length === 0 || spendable < minNotional) return [];
  const totalWeight = picks.reduce((a, p) => a + p.weight, 0);
  const orders: OrderInput[] = [];
  for (const { reading, weight } of picks) {
    const byShare = (spendable * BigInt(Math.round((weight / totalWeight) * 10000))) / 10000n;
    const byEquity = BigInt(Math.floor(Number(state.equity) * weight));
    const byRoom = (state.weightRoom(reading.symbol) * 98n) / 100n;
    let amount = byShare < byEquity ? byShare : byEquity;
    if (byRoom < amount) amount = byRoom;
    if (amount >= minNotional) {
      orders.push({ side: 'buy', symbol: reading.symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  return orders;
}

function entryOrders(state: BarsState, view: TapeView): OrderInput[] {
  if (state.seq < 3 || state.positions.size >= MAX_SLOTS) return [];
  const free = (r: Reading) =>
    !state.positions.has(r.symbol) &&
    state.close(r.symbol) !== null &&
    state.seq >= (cooldownUntil.get(r.symbol) ?? 0);
  const slots = MAX_SLOTS - state.positions.size;

  // Pace entries once invested: hourly noise must not refill a slot the bar
  // after an exit. The first deployment from cash and guardrail probes are
  // exempt, so a strong open still gets invested promptly.
  const probeDue = PROBE_MILESTONES.some(
    ([seq, trades]) => state.seq >= seq && filledTrades + pendingOrders < trades,
  );
  if (state.positions.size > 0 && state.seq - lastEntrySeq < ENTRY_PACE_BARS && !probeDue) return [];

  // Tape regime sets the bar a candidate must clear and how much it may carry.
  let threshold: number;
  let tapeFactor: number;
  let slotCap: number;
  if (view.breadth >= 0.55) {
    threshold = 0.5;
    tapeFactor = 1;
    slotCap = slots;
  } else if (view.breadth >= 0.4) {
    threshold = 0.9;
    tapeFactor = 0.55;
    slotCap = Math.max(0, Math.min(slots, 3 - state.positions.size));
  } else {
    // Weak tape: cash is the position. No momentum entries at all; only a
    // genuinely stabilising dip (below) or a guardrail probe may trade.
    threshold = Number.POSITIVE_INFINITY;
    tapeFactor = 0.4;
    slotCap = Math.max(0, Math.min(slots, 2 - state.positions.size));
  }

  // A momentum buy also needs its own 6h trend up, so a one-bar bounce inside
  // a falling name never qualifies on the 3h term alone.
  const momentum = rank(
    view.readings.filter(
      (r) =>
        free(r) &&
        r.score >= threshold &&
        (r.r6 === null || r.r6 > 0) &&
        (r.r18 === null || r.r18 > -0.01 || r.score > 1.4),
    ),
    (r) => r.score,
  );
  const picks: Array<{ reading: Reading; weight: number }> = [];
  for (const reading of momentum.slice(0, slotCap)) {
    picks.push({ reading, weight: desiredWeight(reading, tapeFactor) });
  }

  // Dip lane fills a leftover slot on any tape that is not outright collapsing,
  // at half size: washed out, turned up over 3h, latest bar green.
  if (picks.length < slotCap && view.breadth > 0.4) {
    const dips = rank(
      view.readings.filter((r) => free(r) && r.dip > 1.6 && !picks.some((p) => p.reading.symbol === r.symbol)),
      (r) => r.dip,
    );
    for (const reading of dips.slice(0, slotCap - picks.length)) {
      picks.push({ reading, weight: desiredWeight(reading, tapeFactor) * 0.5 });
    }
  }
  if (picks.length > 0) return buyOrders(state, picks);

  // Fallback probe: keep the trade count on pace for the guardrail.
  const owed = PROBE_MILESTONES.filter(([seq, trades]) => state.seq >= seq && filledTrades + pendingOrders < trades);
  if (owed.length > 0) {
    const candidates = rank(view.readings.filter(free), (r) => r.score + r.dip);
    if (candidates.length > 0) {
      return buyOrders(state, [{ reading: candidates[0]!, weight: PROBE_WEIGHT }]);
    }
  }
  return [];
}

// --- main loop --------------------------------------------------------------
await runBars({
  onHello(state) {
    for (const { symbol } of state.hello.symbols) tapes.set(symbol, { closes: [] });
  },
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (pendingOrders > 0) pendingOrders--;
      if (fill.status === 'filled') filledTrades++;
    }
    for (const { symbol } of state.hello.symbols) {
      const tape = tapes.get(symbol)!;
      const close = state.close(symbol);
      // Repeat the last close across a missing bar so horizons stay aligned.
      tape.closes.push(close !== null ? Math.log(Number(close)) : (tape.closes.at(-1) ?? 0));
    }
    for (const symbol of state.positions.keys()) {
      if (!holdings.has(symbol)) holdings.set(symbol, { sinceSeq: state.seq, peakRatio: 1 });
    }
    if (state.warmingUp) return [];

    const view = readTape(state);
    const sells = exitOrders(state, view);
    // Sell proceeds land at the next open and cannot fund this bar's buys,
    // so a bar that sells sends sells only; entries resume next bar.
    const orders = sells.length > 0 ? sells : entryOrders(state, view);
    if (orders.some((o) => o.side === 'buy')) lastEntrySeq = state.seq;
    pendingOrders += orders.length;
    return orders;
  },
});

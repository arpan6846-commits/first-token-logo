// Autonomous-mode helpers: readiness gate, exit-mode stop management, and the
// automatic pre/live/post-trade journal plus the daily skill review.
// Everything here is deterministic. Review suggestions are text for the owner:
// nothing in this file (or anywhere) changes settings on its own.

import { roundTripCost } from './fees.ts';
import { notionalPaise, roundToTick, type Paise } from './money.ts';
import { CHECKIN_ITEMS } from './settings.ts';
import type { AISignal, Candle, Environment, JournalEntry, KillSwitchState, StrategySettings, TradeFill, TradeOrder, Trend3 } from './types.ts';

export interface AutonomyStatus { ready: boolean; blockers: string[]; checkedInToday: boolean; mode: StrategySettings['executionMode'] }

export function checkinComplete(j?: JournalEntry): boolean {
  return !!j && CHECKIN_ITEMS.every((id) => j.checkinTicks?.[id] === true);
}

/** Why autonomous arming is not allowed right now (empty = ready). */
export function autonomyBlockers(x: {
  env: Environment; settings: StrategySettings; killSwitch: KillSwitchState; haltedUntil?: string; today: string; checkin?: JournalEntry;
}): string[] {
  const s = x.settings, b: string[] = [];
  if (s.executionMode !== 'auto') b.push('Execution mode is manual approval — grant autonomy (it starts the next trading day)');
  if (!s.autonomousConsentAt) b.push('No written autonomy consent from the owner');
  if (x.killSwitch.active) b.push(`Kill switch is on (${x.killSwitch.reason ?? 'no reason'})`);
  if (x.haltedUntil && x.haltedUntil >= x.today) b.push(`New entries halted until ${x.haltedUntil} after a loss-limit breach`);
  if (x.env === 'paper' && s.phase < 3) b.push(`Paper autonomy needs Phase 3 (current ${s.phase})`);
  if (x.env === 'production') {
    if (s.phase !== 5) b.push(`Real-money autonomy needs Phase 5 (current ${s.phase})`);
    if (!s.liveTradingEnabled) b.push('Live trading is disabled in Settings');
    if (!s.firstLiveOrderConfirmedAt) b.push('First live order not yet confirmed by the owner');
    if (!checkinComplete(x.checkin)) b.push("Today's 1-minute owner check-in not done (economic calendar, data impact, fundamentals, profile)");
  }
  return b;
}

/** New protective stop under the exit mode, or undefined when the stop should stay. Never lowers a stop. */
export function managedStop(x: {
  mode: StrategySettings['strategy']['exitMode']; avgFill: number; initialStop: number; currentStop: number; highSinceFill: number;
  tick: number; costPerUnit: number;
}): number | undefined {
  const r = x.avgFill - x.initialStop;
  if (x.mode === 'target' || !(r > 0) || x.highSinceFill - x.avgFill < r) return undefined;
  const want = x.mode === 'breakeven_after_1r'
    ? roundToTick(x.avgFill + x.costPerUnit, x.tick, 'up')
    : roundToTick(x.highSinceFill - r, x.tick, 'down');
  return want > x.currentStop ? want : undefined;
}

export const sideToTrend = (side?: string): Trend3 => (side === 'BUYERS' ? 'UP' : side === 'SELLERS' ? 'DOWN' : 'CONSOLIDATION');

export function setupLabel(sig?: AISignal): string {
  if (!sig) return 'manual';
  const v = sig.rationale.find((r) => /V:/.test(r));
  return `${v?.startsWith('LOPSIDED') ? 'Lopsided V' : v?.startsWith('NORMAL') ? 'Normal V' : 'V'} + build-up (${sig.entryMode === 'pullback_limit' ? 'pullback' : 'break'})`;
}

/** Machine-written pre-trade reasons, from the signal's own numbers. */
export function autoPreTrade(sig: AISignal, sides: { index?: string; sector?: string }): Omit<JournalEntry, 'id' | 'environment' | 'ts'> {
  return {
    kind: 'PRE_TRADE', auto: true, symbol: sig.symbol, signalId: sig.id, setup: setupLabel(sig), timeframe: sig.timeframe, sector: sig.sector,
    sectorWhy: `Sector ${sig.sector ?? '-'} territory: ${sides.sector ?? 'not read'}; index: ${sides.index ?? 'not read'}.`,
    stockWhy: sig.rationale.slice(0, 4).join(' '),
    positionWhy: `Entry ${sig.entry}, stop ${sig.stop}, target ${sig.target} (price-action level); qty ${sig.qty}; planned risk ₹${sig.plannedRiskPaise / 100} incl. costs; net R:R ${sig.rrNetOfCosts.toFixed(2)}.`,
    againstMePlan: `${sig.invalidation.join(' ')} The protective stop is placed with the entry; no averaging down, no re-entry today after a stop.`,
    profileScenario: { nifty: sideToTrend(sides.index), sector: sideToTrend(sides.sector), stock: 'UP' },
  };
}

function rPerUnit(entry: TradeOrder) {
  const stop = entry.initialStopPrice ?? entry.stopPrice ?? 0;
  return (entry.avgFillPrice ?? entry.limitPrice ?? 0) - stop;
}

export function autoLiveTrade(entry: TradeOrder, fills: TradeFill[], note?: string): Omit<JournalEntry, 'id' | 'environment' | 'ts'> {
  const qty = fills.reduce((a, f) => a + f.qty, 0);
  const avg = qty ? fills.reduce((a, f) => a + f.qty * f.price, 0) / qty : entry.avgFillPrice ?? 0;
  const slip = entry.limitPrice ? notionalPaise(qty, avg - entry.limitPrice) : 0;
  return {
    kind: 'LIVE_TRADE', auto: true, symbol: entry.symbol, signalId: entry.signalId, orderId: entry.id, timeframe: entry.timeframe, sector: entry.sector, slippagePaise: slip,
    whatHappened: note ?? `Filled ${qty} @ ${avg.toFixed(2)} (limit ${entry.limitPrice ?? '-'}, slippage ₹${slip / 100}). Stop ${entry.stopPrice}, target ${entry.targetPrice ?? '-'}; 1R = ₹${(rPerUnit({ ...entry, avgFillPrice: avg }) * qty).toFixed(2)}.`,
  };
}

/** Machine-written post-trade review once an entry is fully closed. */
export function autoPostTrade(x: {
  entry: TradeOrder; exits: TradeOrder[]; fills: TradeFill[]; candles: Candle[]; signal?: AISignal; maxSlipShareOfRisk?: number;
}): Omit<JournalEntry, 'id' | 'environment' | 'ts'> {
  const { entry, exits, fills } = x;
  const entryFills = fills.filter((f) => f.orderId === entry.id);
  const exitFills = fills.filter((f) => exits.some((e) => e.id === f.orderId));
  const net: Paise = exitFills.reduce((a, f) => a + (f.realizedPnlPaise ?? 0) - f.feesPaise, 0) - entryFills.reduce((a, f) => a + f.feesPaise, 0);
  const planned = Math.max(1, entry.plannedRiskPaise ?? 1);
  const rMultiple = Math.round((net / planned) * 100) / 100;
  const avg = entry.avgFillPrice ?? entryFills[0]?.price ?? 0;
  const ru = rPerUnit(entry);
  const t0 = Math.min(...entryFills.map((f) => f.ts)), t1 = Math.max(...exitFills.map((f) => f.ts));
  const during = x.candles.filter((c) => c.ts >= t0 - 1 && c.ts <= t1);
  const lo = Math.min(avg, ...during.map((c) => c.low), ...exitFills.map((f) => f.price));
  const hi = Math.max(avg, ...during.map((c) => c.high), ...exitFills.map((f) => f.price));
  const maeR = ru > 0 ? Math.round(((lo - avg) / ru) * 100) / 100 : 0;
  const mfeR = ru > 0 ? Math.round(((hi - avg) / ru) * 100) / 100 : 0;
  const slip = (entry.limitPrice ? notionalPaise(entry.filledQty, avg - entry.limitPrice) : 0)
    + exits.reduce((a, o) => a + (o.limitPrice && o.avgFillPrice ? notionalPaise(o.filledQty, o.limitPrice - o.avgFillPrice) : 0), 0);
  const last = [...exits].sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const exitReason = last?.exitReason ?? 'MANUAL';
  const followed = ['Protective stop defined before entry', 'Entry passed the deterministic risk engine'];
  const broken: string[] = [];
  if (entry.ownerConfirmedAt || x.signal?.autoApprovedAt || x.signal?.ownerApprovedAt) followed.push(x.signal?.autoApprovedAt ? 'Armed under the written autonomy consent' : 'Owner approved the plan');
  if (['STOP', 'TARGET'].includes(exitReason)) followed.push(`Exited at the planned ${exitReason === 'STOP' ? 'stop' : 'target'}`);
  else broken.push(`Exit outside the plan (${exitReason})`);
  if (slip > (x.maxSlipShareOfRisk ?? 0.2) * planned) broken.push(`Slippage ₹${slip / 100} above ${((x.maxSlipShareOfRisk ?? 0.2) * 100).toFixed(0)}% of planned risk`);
  if (rMultiple < -1.2) broken.push(`Loss ${rMultiple}R exceeded planned risk (gap or slippage)`);
  const raised = entry.initialStopPrice !== undefined && (entry.stopPrice ?? 0) > entry.initialStopPrice;
  if (exitReason === 'STOP' && mfeR >= 1 && !raised) broken.push('Trade reached 1R in favour before stopping out — consider breakeven/trailing exit mode');
  if (exitReason === 'STOP' && raised && rMultiple < 0) broken.push(`Exit filled below the raised stop ${entry.stopPrice} (fast move / gap)`);
  return {
    kind: 'POST_TRADE', auto: true, symbol: entry.symbol, signalId: entry.signalId, orderId: entry.id, setup: setupLabel(x.signal), timeframe: entry.timeframe,
    sector: entry.sector, exitReason, rMultiple, maeR, mfeR, slippagePaise: slip, outcome: Math.abs(rMultiple) < 0.1 ? 'SCRATCH' : rMultiple > 0 ? 'WIN' : 'LOSS',
    rulesFollowed: followed, rulesBroken: broken,
    whatHappened: `${entry.symbol}: bought ${entry.filledQty} @ ${avg.toFixed(2)}, exit ${exitReason}; net ₹${net / 100} after costs = ${rMultiple}R (worst ${maeR}R, best ${mfeR}R).`,
  };
}

export interface SkillGroup { key: string; n: number; wins: number; winRatePct: number; avgR: number; totalR: number }
export interface SkillReport { n: number; winRatePct: number; avgR: number; totalR: number; avgMaeR: number; avgMfeR: number; groups: Record<'setup' | 'timeframe' | 'sector' | 'exitReason', SkillGroup[]>; suggestions: string[] }

const r2 = (x: number) => Math.round(x * 100) / 100;

/** Statistics over closed trades and suggestions for the owner. Never changes settings. */
export function skillReview(posts: JournalEntry[]): SkillReport {
  const t = posts.filter((p) => p.kind === 'POST_TRADE' && p.rMultiple !== undefined);
  const n = t.length;
  const wins = t.filter((p) => (p.rMultiple ?? 0) > 0).length;
  const totalR = t.reduce((a, p) => a + (p.rMultiple ?? 0), 0);
  const group = (k: 'setup' | 'timeframe' | 'sector' | 'exitReason'): SkillGroup[] => {
    const m = new Map<string, JournalEntry[]>();
    for (const p of t) { const key = String(p[k] ?? '-'); m.set(key, [...(m.get(key) ?? []), p]); }
    return [...m.entries()].map(([key, xs]) => {
      const w = xs.filter((p) => (p.rMultiple ?? 0) > 0).length, tr = xs.reduce((a, p) => a + (p.rMultiple ?? 0), 0);
      return { key, n: xs.length, wins: w, winRatePct: r2((w / xs.length) * 100), avgR: r2(tr / xs.length), totalR: r2(tr) };
    }).sort((a, b) => b.n - a.n);
  };
  const groups = { setup: group('setup'), timeframe: group('timeframe'), sector: group('sector'), exitReason: group('exitReason') };
  const sug: string[] = [];
  if (n < 30) sug.push(`Only ${n} closed trade${n === 1 ? '' : 's'} so far — too few to judge the strategy. Keep the rules unchanged until at least 30 (prop-desk rule).`);
  for (const [label, gs] of [['Sector', groups.sector], ['Timeframe', groups.timeframe], ['Setup', groups.setup]] as const) {
    for (const g of gs) if (g.n >= 10 && g.avgR < 0) sug.push(`${label} ${g.key}: average ${g.avgR}R over ${g.n} trades — consider ${label === 'Sector' ? 'removing it from allowed sectors' : label === 'Timeframe' ? 'trading a different timeframe' : 'switching entry mode'}.`);
  }
  const losers = t.filter((p) => (p.rMultiple ?? 0) < 0);
  if (losers.length >= 10 && losers.filter((p) => (p.mfeR ?? 0) < 0.3).length / losers.length >= 0.5) sug.push('Most losing trades never moved 0.3R in your favour — entries may be early. Consider break-confirm entries or more build-up touches.');
  const bigRunners = t.filter((p) => (p.mfeR ?? 0) >= 2);
  if (bigRunners.length >= 5 && bigRunners.reduce((a, p) => a + (p.rMultiple ?? 0), 0) / bigRunners.length < 1) sug.push('Trades that reached 2R+ ended below 1R on average — consider the trail_1r exit mode.');
  const slipHeavy = t.filter((p) => (p.rulesBroken ?? []).some((x) => x.startsWith('Slippage')));
  if (n >= 10 && slipHeavy.length / n >= 0.2) sug.push('Slippage is above 20% of risk on many trades — raise the minimum average volume or narrow the universe.');
  sug.push('Suggestions are never applied automatically. Change Strategy settings yourself if you agree (loosening changes start the next trading day).');
  return {
    n, winRatePct: n ? r2((wins / n) * 100) : 0, avgR: n ? r2(totalR / n) : 0, totalR: r2(totalR),
    avgMaeR: n ? r2(t.reduce((a, p) => a + (p.maeR ?? 0), 0) / n) : 0, avgMfeR: n ? r2(t.reduce((a, p) => a + (p.mfeR ?? 0), 0) / n) : 0, groups, suggestions: sug,
  };
}

export function costPerUnit(assetClass: TradeOrder['assetClass'], qty: number, price: number) {
  return qty > 0 ? roundTripCost(assetClass, qty, price, price) / 100 / qty : 0;
}

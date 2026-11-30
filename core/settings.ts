// Strategy settings, hard safety ceilings and change governance.
// - Only the owner can change settings; AI/system/worker actors are refused.
// - Any change to a risk field requires an explicit typed confirmation.
// - Loosening a risk limit never takes effect intraday: it is scheduled for the
//   next IST trading day, so a losing day cannot be "fixed" by raising limits.
// - Hard ceilings cannot be exceeded even by the owner.

import { toPaise } from './money.ts';
import type { Actor, Environment, StrategyProfile, StrategySettings, Timeframe } from './types.ts';
import { TIMEFRAME_MINUTES } from './types.ts';

export const RISK_CONFIRMATION_PHRASE = 'I CONFIRM THIS RISK CHANGE';
/** Typed once to let the engine arm and place real-money orders without a per-trade click. */
export const AUTONOMY_PHRASE = 'I AUTHORIZE AUTONOMOUS REAL-MONEY TRADING';
/** Typed to skip Phase 3 (paper) or Phase 4 (controlled order tests). Not recommended. */
export const PHASE_WAIVER_PHRASE = 'I ACCEPT REAL-MONEY RISK WITHOUT PAPER TESTING';
/** Prop-desk Final Check items the owner answers once per day in autonomous mode. */
export const CHECKIN_ITEMS = [1, 2, 53, 92] as const;

export const ALL_TIMEFRAMES: Timeframe[] = ['5m', '10m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];
/** Timeframes the signal engine can trade on (needs a higher timeframe above it and enough history). */
export const TRADABLE_TIMEFRAMES: Timeframe[] = ['5m', '10m', '15m', '30m', '1h', '4h', '1d'];

export function defaultStrategy(): StrategyProfile {
  return {
    entryMode: 'break_confirm', stopBufferAtr: 0.1, maxChaseAtr: 0.5, triggerExpiryBars: 8, minBuildUpTouches: 4,
    sustainCloses: 2, minDominancePct: 70, requireSectorAlignment: true, exitMode: 'target',
    tradingWindow: { start: '09:30', end: '15:00' }, maxTradesPerDay: 3, maxOpenPositions: 3, allowedSectors: [],
    universe: { mode: 'watchlist', symbols: [], maxSymbols: 200, minAvgDailyVolume: 100_000 },
    scanStocks: true, scanCrypto: true,
  };
}

/** Fills fields added after a settings record was first saved (older records lack `strategy`). */
export function mergeSettings(s: StrategySettings): StrategySettings {
  const d = defaultStrategy();
  const st = (s.strategy ?? {}) as Partial<StrategyProfile>;
  return { ...s, strategy: { ...d, ...st, tradingWindow: { ...d.tradingWindow, ...(st.tradingWindow ?? {}) }, universe: { ...d.universe, ...(st.universe ?? {}) }, allowedSectors: st.allowedSectors ?? d.allowedSectors } };
}

const hhmm = (x: string) => { const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(x); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };
export { hhmm as parseHhmm };

/** Strategy fields whose change makes the engine trade more often or with looser filters. */
export function strategyLoosenings(o: StrategyProfile, n: StrategyProfile): string[] {
  const out: string[] = [];
  const up = (k: keyof StrategyProfile) => { if ((n[k] as number) > (o[k] as number)) out.push(`strategy.${k}`); };
  const down = (k: keyof StrategyProfile) => { if ((n[k] as number) < (o[k] as number)) out.push(`strategy.${k}`); };
  up('maxChaseAtr'); up('triggerExpiryBars'); up('maxTradesPerDay'); up('maxOpenPositions');
  down('minBuildUpTouches'); down('sustainCloses'); down('minDominancePct'); down('stopBufferAtr');
  if (o.requireSectorAlignment && !n.requireSectorAlignment) out.push('strategy.requireSectorAlignment');
  if (o.entryMode === 'break_confirm' && n.entryMode === 'pullback_limit') out.push('strategy.entryMode');
  if (hhmm(n.tradingWindow.start) < hhmm(o.tradingWindow.start) || hhmm(n.tradingWindow.end) > hhmm(o.tradingWindow.end)) out.push('strategy.tradingWindow');
  if (o.allowedSectors.length > 0 && (n.allowedSectors.length === 0 || n.allowedSectors.some((x) => !o.allowedSectors.includes(x)))) out.push('strategy.allowedSectors');
  if (n.universe.mode !== o.universe.mode || n.universe.maxSymbols > o.universe.maxSymbols || n.universe.minAvgDailyVolume < o.universe.minAvgDailyVolume || n.universe.symbols.some((x) => !o.universe.symbols.includes(x))) out.push('strategy.universe');
  if ((!o.scanStocks && n.scanStocks) || (!o.scanCrypto && n.scanCrypto)) out.push('strategy.scan');
  if (n.htfOverride !== o.htfOverride) out.push('strategy.htfOverride');
  return out;
}

export const HARD_LIMITS = {
  maxRiskPerTradePct: 1,        // never risk more than 1% of equity on one trade
  dailyLossStopPct: 2,
  weeklyLossStopPct: 5,
  maxOpenExposurePct: 100,      // 100% = fully invested cash, never leverage
  dailyRiskBudgetPct: 1,        // prop desk: daily risk never > 1%
  maxTradesPerSector: 3,
  maxRangeTradePct: 20,
  reinvestPctMax: 100,
} as const;

/** Fields where a larger value means more risk. */
const LOOSEN_IF_HIGHER: (keyof StrategySettings)[] = [
  'maxRiskPerTradePct', 'dailyLossStopPct', 'weeklyLossStopPct', 'maxOpenExposurePct',
  'dailyRiskBudgetPct', 'maxFeeToRiskPct', 'maxQuoteAgeMs', 'maxCandleLagMultiple',
  'maxReconciliationAgeMs', 'maxTradesPerSector', 'maxRangeTradePct', 'consecutiveLossCooldown',
];
/** Fields where a smaller value means more risk. */
const LOOSEN_IF_LOWER: (keyof StrategySettings)[] = ['minRewardRisk'];

export const RISK_FIELDS: (keyof StrategySettings)[] = [
  ...LOOSEN_IF_HIGHER, ...LOOSEN_IF_LOWER, 'executionMode', 'liveTradingEnabled', 'allocation', 'phase', 'strategy',
  'stockTimeframe', 'cryptoTimeframe', 'equityPriceMin', 'equityPriceMax',
];

export function defaultSettings(environment: Environment, now = Date.now()): StrategySettings {
  return {
    id: `settings_${environment}`,
    version: 1,
    environment,
    initialCapitalPaise: toPaise(10_000),
    allocation: { stocksPaise: toPaise(5_000), cryptoPaise: toPaise(2_000), reservePaise: toPaise(3_000) },
    maxRiskPerTradePct: 0.5,
    dailyLossStopPct: 1,
    weeklyLossStopPct: 3,
    maxOpenExposurePct: 50,
    dailyRiskBudgetPct: 0.5,
    minRewardRisk: 2,
    maxFeeToRiskPct: 25,
    maxQuoteAgeMs: 15_000,
    maxCandleLagMultiple: 2,
    maxReconciliationAgeMs: 6 * 60 * 60 * 1000,
    reinvestPct: 50,
    dailyTargetPct: 10,
    maxTradesPerSector: 2,
    maxRangeTradePct: 20,
    equityPriceMin: 100,
    equityPriceMax: 4000,
    minTimeframe: '5m',
    stockTimeframe: '15m',
    cryptoTimeframe: '1h',
    executionMode: 'manual_approval',
    liveTradingEnabled: false,
    phase: 1,
    // Indian tax defaults — VERIFY with a tax adviser before relying on them.
    taxRates: { cryptoGainPct: 31.2, equityIntradayPct: 31.2, equityStcgPct: 20.8, cryptoTdsPct: 1 },
    consecutiveLossCooldown: 2,
    updatedAt: now,
    updatedBy: 'system',
    strategy: defaultStrategy(),
  };
}

export function validateSettings(s: StrategySettings): string[] {
  const e: string[] = [];
  const within = (v: number, lo: number, hi: number, name: string) => {
    if (!(Number.isFinite(v) && v >= lo && v <= hi)) e.push(`${name} must be between ${lo} and ${hi} (got ${v})`);
  };
  within(s.maxRiskPerTradePct, 0.01, HARD_LIMITS.maxRiskPerTradePct, 'maxRiskPerTradePct');
  within(s.dailyLossStopPct, 0.1, HARD_LIMITS.dailyLossStopPct, 'dailyLossStopPct');
  within(s.weeklyLossStopPct, s.dailyLossStopPct, HARD_LIMITS.weeklyLossStopPct, 'weeklyLossStopPct');
  within(s.maxOpenExposurePct, 1, HARD_LIMITS.maxOpenExposurePct, 'maxOpenExposurePct');
  within(s.dailyRiskBudgetPct, 0.05, HARD_LIMITS.dailyRiskBudgetPct, 'dailyRiskBudgetPct');
  within(s.minRewardRisk, 1, 20, 'minRewardRisk');
  within(s.maxFeeToRiskPct, 1, 100, 'maxFeeToRiskPct');
  within(s.reinvestPct, 0, HARD_LIMITS.reinvestPctMax, 'reinvestPct');
  within(s.maxTradesPerSector, 1, HARD_LIMITS.maxTradesPerSector, 'maxTradesPerSector');
  within(s.maxRangeTradePct, 0, HARD_LIMITS.maxRangeTradePct, 'maxRangeTradePct');
  within(s.equityPriceMin, 1, s.equityPriceMax, 'equityPriceMin');
  if (s.maxRiskPerTradePct > s.dailyLossStopPct) e.push('maxRiskPerTradePct cannot exceed dailyLossStopPct');
  const a = s.allocation;
  for (const [k, v] of Object.entries(a)) if (!Number.isInteger(v) || v < 0) e.push(`allocation.${k} must be non-negative paise`);
  if (a.stocksPaise + a.cryptoPaise + a.reservePaise > s.initialCapitalPaise * 100) e.push('allocation is implausibly large');
  if (!ALL_TIMEFRAMES.includes(s.minTimeframe)) e.push('minTimeframe invalid');
  for (const k of ['stockTimeframe', 'cryptoTimeframe'] as const) {
    if (!TRADABLE_TIMEFRAMES.includes(s[k])) e.push(`${k} must be one of ${TRADABLE_TIMEFRAMES.join(', ')}`);
    else if (TIMEFRAME_MINUTES[s[k]] < TIMEFRAME_MINUTES[s.minTimeframe]) e.push(`${k} ${s[k]} is below the minimum timeframe ${s.minTimeframe} (prop desk: never below 5m)`);
  }
  const st = s.strategy;
  if (!st) { e.push('strategy missing'); return e; }
  if (!['break_confirm', 'pullback_limit'].includes(st.entryMode)) e.push('strategy.entryMode invalid');
  if (!['target', 'breakeven_after_1r', 'trail_1r'].includes(st.exitMode)) e.push('strategy.exitMode invalid');
  within(st.stopBufferAtr, 0, 2, 'strategy.stopBufferAtr');
  within(st.maxChaseAtr, 0, 2, 'strategy.maxChaseAtr');
  within(st.triggerExpiryBars, 1, 50, 'strategy.triggerExpiryBars');
  within(st.minBuildUpTouches, 4, 8, 'strategy.minBuildUpTouches');   // rulebook: never fewer than 4
  within(st.sustainCloses, 1, 3, 'strategy.sustainCloses');
  within(st.minDominancePct, 50, 95, 'strategy.minDominancePct');
  within(st.maxTradesPerDay, 1, 10, 'strategy.maxTradesPerDay');
  within(st.maxOpenPositions, 1, 10, 'strategy.maxOpenPositions');
  const ws = hhmm(st.tradingWindow.start), we = hhmm(st.tradingWindow.end);
  if (!(ws >= 9 * 60 + 15 && we <= 15 * 60 + 30 && ws < we)) e.push('strategy.tradingWindow must be HH:MM inside 09:15–15:30 IST with start before end');
  if (st.htfOverride && (!ALL_TIMEFRAMES.includes(st.htfOverride) || TIMEFRAME_MINUTES[st.htfOverride] <= Math.max(TIMEFRAME_MINUTES[s.stockTimeframe], TIMEFRAME_MINUTES[s.cryptoTimeframe]))) e.push('strategy.htfOverride must be a timeframe above both trading timeframes');
  if (!['watchlist', 'all_nse_in_band'].includes(st.universe.mode)) e.push('strategy.universe.mode invalid');
  within(st.universe.maxSymbols, 1, 1000, 'strategy.universe.maxSymbols');
  within(st.universe.minAvgDailyVolume, 0, 1e10, 'strategy.universe.minAvgDailyVolume');
  if (st.universe.symbols.some((x) => !/^[A-Z0-9&_.-]{1,30}$/.test(x))) e.push('strategy.universe.symbols must be NSE trading symbols (A–Z, 0–9, & _ . -)');
  if (!st.scanStocks && !st.scanCrypto) e.push('Scan at least one market (stocks or crypto)');
  return e;
}

export interface SettingsChangeRequest {
  patch: Partial<StrategySettings>;
  actor: Actor;
  confirmationPhrase?: string;
  now: number;
}

export interface SettingsChangeResult {
  ok: boolean;
  errors: string[];
  next?: StrategySettings;
  riskFieldsChanged: string[];
  loosenedFields: string[];
  effectiveFrom: 'now' | 'next_trading_day';
}

/** Pure decision function used by the backend `updateSettings` function. */
export function applySettingsChange(current: StrategySettings, req: SettingsChangeRequest): SettingsChangeResult {
  current = mergeSettings(current);
  if (req.patch.strategy) {
    const cs = current.strategy, ps = req.patch.strategy as Partial<StrategyProfile>;
    req = { ...req, patch: { ...req.patch, strategy: { ...cs, ...ps, tradingWindow: { ...cs.tradingWindow, ...(ps.tradingWindow ?? {}) }, universe: { ...cs.universe, ...(ps.universe ?? {}) } } } };
  }
  const base = { riskFieldsChanged: [] as string[], loosenedFields: [] as string[], effectiveFrom: 'now' as const };
  if (req.actor !== 'owner') {
    return { ...base, ok: false, errors: [`Actor '${req.actor}' may not change settings. Only the authenticated owner can.`] };
  }
  const forbidden = ['id', 'environment', 'version', 'updatedAt', 'updatedBy', 'confirmedByOwnerAt', 'firstLiveOrderConfirmedAt', 'autonomousConsentAt', 'phaseWaivers'];
  for (const k of Object.keys(req.patch)) if (forbidden.includes(k)) return { ...base, ok: false, errors: [`Field '${k}' cannot be patched directly`] };

  const riskFieldsChanged = Object.keys(req.patch).filter(
    (k) => RISK_FIELDS.includes(k as keyof StrategySettings) && JSON.stringify((req.patch as Record<string, unknown>)[k]) !== JSON.stringify((current as unknown as Record<string, unknown>)[k]),
  );
  const loosenedFields: string[] = [];
  for (const k of riskFieldsChanged) {
    const nv = (req.patch as Record<string, unknown>)[k];
    const ov = (current as unknown as Record<string, unknown>)[k];
    if (LOOSEN_IF_HIGHER.includes(k as keyof StrategySettings) && (nv as number) > (ov as number)) loosenedFields.push(k);
    if (LOOSEN_IF_LOWER.includes(k as keyof StrategySettings) && (nv as number) < (ov as number)) loosenedFields.push(k);
    if (k === 'executionMode' && nv === 'auto') loosenedFields.push(k);
    if (k === 'liveTradingEnabled' && nv === true) loosenedFields.push(k);
    if (k === 'phase' && (nv as number) > (ov as number)) loosenedFields.push(k);
    if (k === 'strategy') loosenedFields.push(...strategyLoosenings(current.strategy, nv as StrategyProfile));
    if ((k === 'stockTimeframe' || k === 'cryptoTimeframe') && TIMEFRAME_MINUTES[nv as Timeframe] < TIMEFRAME_MINUTES[ov as Timeframe]) loosenedFields.push(k);
    if (k === 'equityPriceMin' && (nv as number) < (ov as number)) loosenedFields.push(k);
    if (k === 'equityPriceMax' && (nv as number) > (ov as number)) loosenedFields.push(k);
    if (k === 'allocation') {
      const n = nv as StrategySettings['allocation'], o = ov as StrategySettings['allocation'];
      if (n.stocksPaise > o.stocksPaise || n.cryptoPaise > o.cryptoPaise) loosenedFields.push(k);
    }
  }
  if (riskFieldsChanged.length && req.confirmationPhrase !== RISK_CONFIRMATION_PHRASE) {
    return { ok: false, errors: [`Risk settings changed (${riskFieldsChanged.join(', ')}). Type "${RISK_CONFIRMATION_PHRASE}" to confirm.`], riskFieldsChanged, loosenedFields, effectiveFrom: 'now' };
  }
  const next: StrategySettings = {
    ...current, ...req.patch,
    version: current.version + 1, updatedAt: req.now, updatedBy: 'owner',
    confirmedByOwnerAt: riskFieldsChanged.length ? req.now : current.confirmedByOwnerAt,
  };
  const errors = validateSettings(next);
  if (errors.length) return { ok: false, errors, riskFieldsChanged, loosenedFields, effectiveFrom: 'now' };
  return { ok: true, errors: [], next, riskFieldsChanged, loosenedFields, effectiveFrom: loosenedFields.length ? 'next_trading_day' : 'now' };
}

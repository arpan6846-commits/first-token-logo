// Strategy customisation, autonomous mode, automatic journals and skill review.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { managedStop, skillReview } from '../core/autonomy.ts';
import { phaseStatus } from '../core/phases.ts';
import { resample } from '../core/priceAction.ts';
import { scriptedLongSetup } from '../core/scenarios.ts';
import { applySettingsChange, AUTONOMY_PHRASE, defaultSettings, PHASE_WAIVER_PHRASE, RISK_CONFIRMATION_PHRASE, validateSettings } from '../core/settings.ts';
import { HTF_OF, htfFor } from '../core/signals.ts';
import type { Candle, JournalEntry, StrategyProfile } from '../core/types.ts';
import { TIMEFRAME_MINUTES } from '../core/types.ts';
import { selectUniverse } from '../core/universe.ts';
import { buyProposal, harness, makeProductionReady, type Harness } from './helpers.ts';

const M15 = 900_000;
const DAY = 86_400_000;
const CHECKIN = { 1: true, 2: true, 53: true, 92: true };

async function setStrategy(h: Harness, patch: Partial<StrategyProfile>, extra: Record<string, unknown> = {}) {
  const s = await h.engine.settings();
  await h.repo.settings.update(s.id, { strategy: { ...s.strategy, ...patch }, ...extra });
}

/** A ₹1,00,000 test account: at ₹10,000 round-trip costs exceed the per-trade risk on most stock trades. */
async function bigAccount(h: Harness) {
  await h.engine.recordDeposit('KITE', 90_000, 'owner', 'big-account');
  const s = await h.engine.settings();
  await h.repo.settings.update(s.id, { allocation: { ...s.allocation, stocksPaise: 5_000_000 }, maxOpenExposurePct: 100, maxFeeToRiskPct: 100 });
}

function scenario(h: Harness, symbol = 'TATASTEEL') {
  const end = Math.floor(h.clock.now() / M15) * M15;
  const c15: Candle[] = scriptedLongSetup(end, M15, 150);
  const put = (cs: Candle[]) => {
    h.market.upsertCandles('KITE', symbol, '15m', cs);
    h.market.upsertCandles('KITE', symbol, '1h', resample(h.market.closedCandles('KITE', symbol, '15m', Infinity), 3_600_000));
    h.market.upsertCandles('KITE', symbol, '5m', cs.map((c) => ({ ...c })));
    h.quote(symbol, cs[cs.length - 1].close, 'KITE', 0.05);
  };
  put(c15);
  return { end, c15, put };
}

describe('strategy settings (owner customisation)', () => {
  it('has rulebook defaults and validates every field', () => {
    const s = defaultSettings('simulation', 0);
    assert.deepEqual(validateSettings(s), []);
    assert.equal(s.strategy.minBuildUpTouches, 4);
    assert.equal(s.strategy.entryMode, 'break_confirm');
    const bad = (p: Partial<StrategyProfile>, rx: RegExp) => assert.match(validateSettings({ ...s, strategy: { ...s.strategy, ...p } }).join(' '), rx);
    bad({ minBuildUpTouches: 3 }, /minBuildUpTouches/);
    bad({ tradingWindow: { start: '09:00', end: '15:00' } }, /tradingWindow/);
    bad({ tradingWindow: { start: '14:00', end: '10:00' } }, /tradingWindow/);
    bad({ maxTradesPerDay: 0 }, /maxTradesPerDay/);
    bad({ universe: { ...s.strategy.universe, symbols: ['infy; drop'] } }, /universe.symbols/);
    bad({ scanStocks: false, scanCrypto: false }, /at least one market/);
    assert.match(validateSettings({ ...s, stockTimeframe: '1w' }).join(' '), /stockTimeframe/);
    assert.deepEqual(validateSettings({ ...s, stockTimeframe: '10m', cryptoTimeframe: '30m' }), []);
  });

  it('loosening strategy changes wait for the next trading day; tightening applies now; partial patches merge', () => {
    const cur = defaultSettings('simulation', 0);
    const loose = applySettingsChange(cur, { patch: { strategy: { maxTradesPerDay: 5 } as StrategyProfile }, actor: 'owner', confirmationPhrase: RISK_CONFIRMATION_PHRASE, now: 1 });
    assert.ok(loose.ok, loose.errors.join());
    assert.equal(loose.effectiveFrom, 'next_trading_day');
    assert.ok(loose.loosenedFields.includes('strategy.maxTradesPerDay'));
    assert.equal(loose.next!.strategy.minBuildUpTouches, 4, 'untouched fields kept');
    const tight = applySettingsChange(cur, { patch: { strategy: { minBuildUpTouches: 5, maxTradesPerDay: 2 } as StrategyProfile }, actor: 'owner', confirmationPhrase: RISK_CONFIRMATION_PHRASE, now: 1 });
    assert.equal(tight.effectiveFrom, 'now');
    const noPhrase = applySettingsChange(cur, { patch: { strategy: { exitMode: 'trail_1r' } as StrategyProfile }, actor: 'owner', now: 1 });
    assert.equal(noPhrase.ok, false);
    assert.equal(applySettingsChange(cur, { patch: { strategy: { maxTradesPerDay: 1 } as StrategyProfile }, actor: 'ai', confirmationPhrase: RISK_CONFIRMATION_PHRASE, now: 1 }).ok, false);
    assert.equal(applySettingsChange(cur, { patch: { autonomousConsentAt: 1 }, actor: 'owner', confirmationPhrase: RISK_CONFIRMATION_PHRASE, now: 1 }).ok, false, 'consent only via grantAutonomy');
    const lowerTf = applySettingsChange(cur, { patch: { stockTimeframe: '5m' }, actor: 'owner', confirmationPhrase: RISK_CONFIRMATION_PHRASE, now: 1 });
    assert.equal(lowerTf.effectiveFrom, 'next_trading_day');
  });

  it('supports 10m and 30m timeframes and an owner HTF override', () => {
    assert.equal(TIMEFRAME_MINUTES['10m'], 10);
    assert.equal(TIMEFRAME_MINUTES['30m'], 30);
    assert.equal(HTF_OF['10m'], '30m');
    assert.equal(HTF_OF['30m'], '1h');
    assert.equal(htfFor('15m'), '1h');
    assert.equal(htfFor('15m', { htfOverride: '4h' }), '4h');
  });

  it('two loosening changes on the same day both apply the next day', async () => {
    const h = await harness('simulation');
    await h.engine.changeSettings({ maxFeeToRiskPct: 100 }, 'owner', RISK_CONFIRMATION_PHRASE);
    await h.engine.grantAutonomy('owner', AUTONOMY_PHRASE);
    h.clock.advance(DAY);
    const s = await h.engine.settings();
    assert.equal(s.maxFeeToRiskPct, 100);
    assert.equal(s.executionMode, 'auto');
    assert.ok(s.autonomousConsentAt);
  });

  it('a tightening made after a scheduled loosening survives when the loosening applies', async () => {
    const h = await harness('simulation');
    await h.engine.changeSettings({ strategy: { maxTradesPerDay: 5 } as StrategyProfile }, 'owner', RISK_CONFIRMATION_PHRASE);
    await h.engine.changeSettings({ maxRiskPerTradePct: 0.25 }, 'owner', RISK_CONFIRMATION_PHRASE);
    h.clock.advance(DAY);
    const s = await h.engine.settings();
    assert.equal(s.strategy.maxTradesPerDay, 5);
    assert.equal(s.maxRiskPerTradePct, 0.25);
  });
});

describe('risk engine enforces the strategy profile', () => {
  it('trading window, trades per day, open positions and allowed sectors', async () => {
    const h = await harness('simulation');
    h.quote('INFY', 1500);
    h.quote('TATASTEEL', 150);
    await setStrategy(h, { maxTradesPerDay: 1 }, { maxFeeToRiskPct: 100, minRewardRisk: 1 });
    const first = await h.engine.submitOrder(buyProposal('simulation'), { actor: 'owner' });
    assert.notEqual(first.order.status, 'RISK_REJECTED', first.order.rejectionReason);
    const second = await h.engine.submitOrder(buyProposal('simulation', { symbol: 'TATASTEEL', limitPrice: 150.05, stopPrice: 148, targetPrice: 156, sector: 'METAL' }), { actor: 'owner' });
    assert.equal(second.order.status, 'RISK_REJECTED');
    assert.match(second.order.rejectionReason!, /MAX_TRADES_PER_DAY/);

    await setStrategy(h, { maxTradesPerDay: 5, maxOpenPositions: 1 });
    const third = await h.engine.submitOrder(buyProposal('simulation', { symbol: 'TATASTEEL', limitPrice: 150.05, stopPrice: 148, targetPrice: 156 }), { actor: 'owner' });
    assert.match(third.order.rejectionReason!, /MAX_OPEN_POSITIONS/);

    await setStrategy(h, { maxOpenPositions: 5, allowedSectors: ['IT'] });
    const metal = await h.engine.submitOrder(buyProposal('simulation', { symbol: 'TATASTEEL', limitPrice: 150.05, stopPrice: 148, targetPrice: 156, sector: 'METAL' }), { actor: 'owner' });
    assert.match(metal.order.rejectionReason!, /ALLOWED_SECTOR/);

    await setStrategy(h, { allowedSectors: [], tradingWindow: { start: '09:30', end: '10:30' } }); // T0 is 11:00 IST
    h.quote('INFY', 1500);
    const late = await h.engine.submitOrder(buyProposal('simulation'), { actor: 'owner' });
    assert.match(late.order.rejectionReason!, /TRADING_WINDOW/);
  });
});

describe('stock universe', () => {
  const s = defaultSettings('simulation', 0);
  it('all-NSE mode keeps the price band and liquidity floor, most liquid first, capped', () => {
    const st = { ...s, strategy: { ...s.strategy, universe: { mode: 'all_nse_in_band' as const, symbols: [], maxSymbols: 2, minAvgDailyVolume: 1000 } } };
    const r = selectUniverse([
      { symbol: 'A', ltp: 50, avgDailyVolume: 1e6 }, { symbol: 'B', ltp: 500, avgDailyVolume: 5e5 }, { symbol: 'C', ltp: 600, avgDailyVolume: 9e5 },
      { symbol: 'D', ltp: 700, avgDailyVolume: 10 }, { symbol: 'E', ltp: 800, avgDailyVolume: 1e5 }, { symbol: 'NIFTY 50', ltp: 900, avgDailyVolume: 1e9 }, { symbol: 'F' },
    ], st);
    assert.deepEqual(r.symbols, ['C', 'B']);
    const why = Object.fromEntries(r.excluded.map((x) => [x.symbol, x.reason]));
    assert.match(why.A, /price/); assert.match(why.D, /volume/); assert.match(why.E, /most liquid/); assert.match(why['NIFTY 50'], /index/); assert.match(why.F, /no last price/);
  });
  it('watchlist mode uses the owner list (or every loaded instrument when empty)', () => {
    const wl = { ...s, strategy: { ...s.strategy, universe: { ...s.strategy.universe, symbols: ['INFY', 'NOPE'] } } };
    const r = selectUniverse([{ symbol: 'INFY' }, { symbol: 'TCS' }], wl);
    assert.deepEqual(r.symbols, ['INFY']);
    assert.deepEqual(selectUniverse([{ symbol: 'INFY' }, { symbol: 'TCS' }], s).symbols, ['INFY', 'TCS']);
  });
});

describe('autonomous mode', () => {
  it('needs typed consent from the owner; auto mode starts the next trading day; system cannot arm before', async () => {
    const h = await harness('simulation');
    await assert.rejects(() => h.engine.grantAutonomy('owner', 'yes'), /Type exactly/);
    await assert.rejects(() => h.engine.grantAutonomy('system', AUTONOMY_PHRASE), /Only the owner/);
    await assert.rejects(() => h.engine.grantAutonomy('ai', AUTONOMY_PHRASE), /Only the owner/);
    const r = await h.engine.grantAutonomy('owner', AUTONOMY_PHRASE);
    assert.equal(r.effectiveFrom, 'next_trading_day');
    const st = await h.engine.autonomyStatus();
    assert.equal(st.ready, false);
    assert.match(st.blockers.join(), /manual approval/);
    const cyc = await h.engine.autoCycle();
    assert.equal(cyc.armed.length, 0);
    h.clock.advance(DAY);
    assert.equal((await h.engine.autonomyStatus()).ready, true);
  });

  it('runs end to end: auto-arms, trades the confirmed break, journals pre/live/post trade and reviews the day', async () => {
    const h = await harness('simulation');
    await h.engine.grantAutonomy('owner', AUTONOMY_PHRASE);
    h.clock.advance(DAY); // Wed 11:00 IST
    const s0 = await h.engine.settings();
    await h.repo.settings.update(s0.id, { maxFeeToRiskPct: 100 });
    const { end, c15, put } = scenario(h);
    const [sig] = await h.engine.generateSignals([{ venue: 'KITE', symbol: 'TATASTEEL' }]);
    assert.equal(sig.status, 'VALIDATED', sig.rejectionReasons.join(' | '));
    const cyc = await h.engine.autoCycle();
    assert.deepEqual(cyc.armed, [sig.id], JSON.stringify(cyc.skipped));
    const armed = (await h.repo.signals.get(sig.id))!;
    assert.equal(armed.status, 'APPROVED');
    assert.ok(armed.autoApprovedAt && !armed.ownerApprovedAt);
    const pre = (await h.repo.journal.list()).find((j) => j.kind === 'PRE_TRADE' && j.signalId === sig.id)!;
    assert.ok(pre.auto && pre.sectorWhy && pre.stockWhy && pre.positionWhy && pre.againstMePlan && pre.profileScenario);
    assert.equal((await h.engine.orders()).length, 0, 'no order before a confirmed break');

    h.clock.t = end + M15;
    const prev = c15[c15.length - 1];
    put([{ ts: end, open: prev.close, high: sig.entry + 0.2, low: prev.close - 0.05, close: sig.entry + 0.1, volume: 2000 }]);
    await h.engine.onMarketUpdate();
    const entry = (await h.engine.orders()).find((o) => o.side === 'BUY')!;
    assert.equal(entry.status, 'FILLED');
    assert.equal(entry.initialStopPrice, sig.stop);
    assert.ok((await h.repo.journal.list()).some((j) => j.kind === 'LIVE_TRADE' && j.orderId === entry.id && j.auto));

    h.clock.advance(4 * M15);
    put([{ ts: end + 3 * M15, open: sig.entry, high: sig.target + 0.5, low: sig.entry, close: sig.target + 0.3, volume: 3000 }]);
    await h.engine.onMarketUpdate();
    const post = (await h.repo.journal.list()).find((j) => j.kind === 'POST_TRADE' && j.orderId === entry.id)!;
    assert.ok(post, 'post-trade review written');
    assert.equal(post.outcome, 'WIN');
    assert.equal(post.exitReason, 'TARGET');
    assert.ok(post.rMultiple! > 0 && post.mfeR! >= post.rMultiple!);
    assert.ok(post.rulesFollowed!.some((r) => /autonomy consent/.test(r)));
    await h.engine.onMarketUpdate();
    assert.equal((await h.repo.journal.list()).filter((j) => j.kind === 'POST_TRADE').length, 1, 'idempotent');

    const day = new Date(h.clock.now() + 330 * 60_000).toISOString().slice(0, 10);
    const review = await h.engine.dailyReview(day);
    assert.equal(review.stats!.trades, 1);
    assert.match(review.suggestions!.join(' '), /too few to judge/);
    assert.match(review.suggestions!.join(' '), /never applied automatically/);
    const rep = await h.engine.skillReport();
    assert.equal(rep.n, 1);
    assert.equal(rep.winRatePct, 100);
    assert.ok((await h.engine.verifyAudit()).ok);
  });

  it('respects the daily trade cap and never arms two signals on one symbol', async () => {
    const h = await harness('simulation');
    await h.engine.grantAutonomy('owner', AUTONOMY_PHRASE);
    h.clock.advance(DAY);
    await setStrategy(h, { maxTradesPerDay: 1 }, { maxFeeToRiskPct: 100 });
    scenario(h);
    const [a] = await h.engine.generateSignals([{ venue: 'KITE', symbol: 'TATASTEEL' }]);
    const [b] = await h.engine.generateSignals([{ venue: 'KITE', symbol: 'TATASTEEL' }]);
    assert.equal(a.status, 'VALIDATED'); assert.equal(b.status, 'VALIDATED');
    const cyc = await h.engine.autoCycle();
    assert.equal(cyc.armed.length, 1);
    assert.equal(cyc.skipped.length, 1);
  });

  it('production autonomy needs Phase 5, live trading, first-order confirmation and today\'s owner check-in', async () => {
    const h = await harness('production');
    await makeProductionReady(h);
    await h.engine.grantAutonomy('owner', AUTONOMY_PHRASE);
    h.clock.advance(DAY);
    let st = await h.engine.autonomyStatus();
    assert.deepEqual(st.blockers.length, 1, st.blockers.join());
    assert.match(st.blockers[0], /check-in/);
    await assert.rejects(() => h.engine.dailyCheckIn('owner', { 1: true, 2: true, 53: true }), /92/);
    await assert.rejects(() => h.engine.dailyCheckIn('system', CHECKIN), /Only the owner/);
    await h.engine.dailyCheckIn('owner', CHECKIN, 'RBI policy at 10:00 — checked');
    st = await h.engine.autonomyStatus();
    assert.equal(st.ready, true, st.blockers.join());
    h.clock.advance(DAY);
    assert.match((await h.engine.autonomyStatus()).blockers.join(), /check-in/, 'check-in is daily');
    await h.engine.setKillSwitch(true, 'test', 'owner');
    assert.match((await h.engine.autonomyStatus()).blockers.join(), /Kill switch/);
  });

  it('revoking is immediate, cancels auto-armed signals and also clears a scheduled switch to auto', async () => {
    const h = await harness('simulation');
    await h.engine.grantAutonomy('owner', AUTONOMY_PHRASE);
    await h.engine.revokeAutonomy('owner', 'changed my mind');
    h.clock.advance(DAY);
    const s = await h.engine.settings();
    assert.equal(s.executionMode, 'manual_approval');
    assert.equal(s.autonomousConsentAt, undefined);
    await assert.rejects(() => h.engine.revokeAutonomy('ai', 'x'), /AI cannot/);

    await h.engine.grantAutonomy('owner', AUTONOMY_PHRASE);
    h.clock.advance(DAY);
    await setStrategy(h, {}, { maxFeeToRiskPct: 100 });
    scenario(h);
    await h.engine.generateSignals([{ venue: 'KITE', symbol: 'TATASTEEL' }]);
    const { armed } = await h.engine.autoCycle();
    assert.equal(armed.length, 1);
    await h.engine.revokeAutonomy('system', 'loss streak');
    assert.equal((await h.repo.signals.get(armed[0]))!.status, 'EXPIRED');
    assert.equal((await h.engine.settings()).executionMode, 'manual_approval');
  });
});

describe('exit modes', () => {
  const base = { avgFill: 100, initialStop: 98, currentStop: 98, tick: 0.05, costPerUnit: 0.2 };
  it('target mode never moves the stop', () => assert.equal(managedStop({ ...base, mode: 'target', highSinceFill: 110 }), undefined));
  it('breakeven after 1R moves the stop to entry + costs, only once 1R is reached', () => {
    assert.equal(managedStop({ ...base, mode: 'breakeven_after_1r', highSinceFill: 101.9 }), undefined);
    assert.equal(managedStop({ ...base, mode: 'breakeven_after_1r', highSinceFill: 102 }), 100.2);
    assert.equal(managedStop({ ...base, currentStop: 100.2, mode: 'breakeven_after_1r', highSinceFill: 105 }), undefined, 'never re-sets the same stop');
  });
  it('trailing 1R follows the high and never lowers the stop', () => {
    assert.equal(managedStop({ ...base, mode: 'trail_1r', highSinceFill: 104 }), 102);
    assert.equal(managedStop({ ...base, currentStop: 103, mode: 'trail_1r', highSinceFill: 104 }), undefined);
  });
  it('the engine raises the stop of an open position and journals it', async () => {
    const h = await harness('simulation');
    await bigAccount(h);
    await setStrategy(h, { exitMode: 'breakeven_after_1r' });
    h.quote('INFY', 1500);
    const r = await h.engine.submitOrder(buyProposal('simulation', { qty: 5, stopPrice: 1490, targetPrice: 1560 }), { actor: 'owner' });
    assert.equal(r.order.status, 'FILLED', r.order.rejectionReason);
    h.clock.advance(60_000);
    h.quote('INFY', 1520);
    await h.engine.onMarketUpdate();
    const o = (await h.repo.orders.get(r.order.id))!;
    assert.ok(o.stopPrice! > r.order.avgFillPrice!, `stop ${o.stopPrice} vs fill ${r.order.avgFillPrice}`);
    assert.equal(o.initialStopPrice, 1490);
    assert.ok((await h.repo.journal.list()).some((j) => j.kind === 'LIVE_TRADE' && /Stop raised/.test(j.whatHappened ?? '')));
  });
});

describe('pullback entry mode', () => {
  it('plans the entry inside the build-up and places a resting limit there once armed', async () => {
    const h = await harness('simulation');
    await bigAccount(h);
    await setStrategy(h, { entryMode: 'pullback_limit', stopBufferAtr: 1 }); // a wider stop keeps slippage under 20% of risk
    scenario(h);
    const [sig] = await h.engine.generateSignals([{ venue: 'KITE', symbol: 'TATASTEEL' }]);
    assert.equal(sig.entryMode, 'pullback_limit');
    assert.equal(sig.status, 'VALIDATED', `${sig.rejectionReasons.join(' | ')} entry ${sig.entry} stop ${sig.stop} target ${sig.target}`);
    await h.engine.approveSignal(sig.id, { actor: 'owner' });
    const o = (await h.engine.orders()).find((x) => x.side === 'BUY')!;
    assert.ok(o, 'order placed without waiting for a break');
    assert.equal(o.limitPrice, sig.entry);
  });
});

describe('phase waivers', () => {
  it('need the typed risk acceptance and only cover phases 3 and 4', async () => {
    const h = await harness('simulation');
    await assert.rejects(() => h.engine.waivePhase('owner', 3, 'ok'), /Type exactly/);
    await assert.rejects(() => h.engine.waivePhase('owner', 5 as 3, PHASE_WAIVER_PHRASE), /3 or 4/);
    await assert.rejects(() => h.engine.waivePhase('system', 3, PHASE_WAIVER_PHRASE), /Only the owner/);
    await h.engine.waivePhase('owner', 3, PHASE_WAIVER_PHRASE);
    const s = await h.engine.settings();
    const ph = phaseStatus({ settings: s, connections: [{ id: 'k', venue: 'KITE', environment: 'production', status: 'TESTED_READ_ONLY', permissions: { read: true, trade: false, withdraw: false } }, { id: 'c', venue: 'COINDCX', environment: 'production', status: 'TESTED_READ_ONLY', permissions: { read: true, trade: false, withdraw: false } }], paperFills: [], paperOrders: [], backtestTrades: 0, reconciliations: [], logs: [], complianceTicks: {}, sandboxOrderTests: {} });
    assert.ok(ph[2].waived && ph[2].unlocked, 'phase 3 unlocked by waiver');
    assert.equal(ph[3].unlocked, false, 'phase 4 still needs its tests or its own waiver');
    assert.ok((await h.repo.riskEvents.list()).some((r) => r.code === 'PHASE_WAIVED'));
  });
});

describe('skill review', () => {
  it('suggests changes from enough evidence but never changes settings', async () => {
    const h = await harness('simulation');
    const before = await h.engine.settings();
    const mk = (i: number, sector: string, r: number): JournalEntry => ({ id: `j${i}`, environment: 'simulation', ts: i, kind: 'POST_TRADE', auto: true, sector, setup: 'V', timeframe: '15m', rMultiple: r, mfeR: r > 0 ? r : 0.1, maeR: -0.5, exitReason: r > 0 ? 'TARGET' : 'STOP' });
    for (let i = 0; i < 12; i++) await h.repo.journal.insert(mk(i, 'METAL', i % 6 === 0 ? 1 : -1));
    for (let i = 12; i < 20; i++) await h.repo.journal.insert(mk(i, 'IT', 2));
    const rep = await h.engine.skillReport();
    assert.equal(rep.n, 20);
    assert.match(rep.suggestions.join(' '), /Sector METAL/);
    assert.ok(!rep.suggestions.join(' ').includes('Sector IT'));
    assert.match(rep.suggestions.join(' '), /early/);
    assert.deepEqual(await h.engine.settings(), before);
    assert.equal(skillReview([]).n, 0);
  });
});

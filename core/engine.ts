// TradingEngine: one instance per environment (simulation | paper | production).
// The browser simulation, Base44 backend functions and the external worker all
// drive the same engine; only the Repo and adapters differ.

import type { VenueAdapter } from './adapters/types.ts';
import { eligibleProfit, decideCompounding, postCompounding, postTaxProvision } from './compounding.ts';
import { canonicalJson, newId, sha256Hex } from './hash.ts';
import { Accounts, Ledger } from './ledger.ts';
import { isNseOpen, istDate, istWeekStart, NSE_CALENDAR, type MarketCalendar } from './marketHours.ts';
import type { MarketDataCache } from './marketData.ts';
import { toPaise, type Paise } from './money.ts';
import { OrderManager, type SubmitOptions, type SubmitResult } from './oms.ts';
import { buildPositions, equityView, posKey, type EquityView } from './portfolio.ts';
import { dailyRiskBudgetPct, evaluateFinalCheck, FINAL_CHECK, psychologyAlerts } from './propDesk.ts';
import { reconcileVenue } from './reconciliation.ts';
import type { AuditRecord, Repo, SystemState } from './repo.ts';
import { sizePosition, type OrderProposal, type RiskContext } from './risk.ts';
import { applySettingsChange, AUTONOMY_PHRASE, CHECKIN_ITEMS, defaultSettings, mergeSettings, PHASE_WAIVER_PHRASE, RISK_CONFIRMATION_PHRASE, type SettingsChangeResult } from './settings.ts';
import { buildSignal, htfFor, type SignalContext } from './signals.ts';
import { autoLiveTrade, autonomyBlockers, autoPostTrade, autoPreTrade, checkinComplete, costPerUnit, managedStop, skillReview, type AutonomyStatus, type SkillReport } from './autonomy.ts';
import { isIndexSymbol, selectUniverse } from './universe.ts';
import { SECTOR_INDEX } from './instruments.ts';
import { lastAtr, territory } from './priceAction.ts';
import { roundToTick } from './money.ts';
import type {
  Actor, AISignal, APIConnection, AutomationLog, DailySnapshot, DataSource, Environment, Instrument, JournalEntry, KillSwitchState,
  StrategySettings, TradeFill, TradeOrder, Venue,
} from './types.ts';
import { TERMINAL_STATUSES, TIMEFRAME_MINUTES } from './types.ts';

export interface EngineDeps {
  repo: Repo;
  environment: Environment;
  adapters: Partial<Record<Venue, VenueAdapter>>;
  market: MarketDataCache;
  instruments: Instrument[];
  clock?: () => number;
  calendar?: MarketCalendar;
}

const GENESIS = '0'.repeat(64);

export class TradingEngine {
  readonly env: Environment;
  readonly ledger: Ledger;
  readonly oms: OrderManager;
  readonly repo: Repo;
  readonly market: MarketDataCache;
  readonly clock: () => number;
  readonly calendar: MarketCalendar;
  private instruments: Map<string, Instrument>;
  private adapters: Partial<Record<Venue, VenueAdapter>>;

  constructor(d: EngineDeps) {
    this.env = d.environment;
    this.repo = d.repo;
    this.market = d.market;
    this.clock = d.clock ?? Date.now;
    this.calendar = d.calendar ?? NSE_CALENDAR;
    this.adapters = d.adapters;
    this.instruments = new Map(d.instruments.map((i) => [`${i.venue}:${i.symbol}`, i]));
    this.ledger = new Ledger(d.repo.ledger, this.clock);
    this.oms = new OrderManager(this.env, d.repo, this.ledger, d.adapters, this.clock, this.calendar);
  }

  get source(): DataSource { return this.env === 'production' ? 'BROKER' : this.env === 'paper' ? 'PAPER_FEED' : 'SIMULATED'; }
  setAdapter(v: Venue, a: VenueAdapter | undefined) { this.oms.setAdapter(v, a); if (a) this.adapters[v] = a; else delete this.adapters[v]; }
  hasAdapter(v: Venue) { return !!this.adapters[v]; }
  instrument(venue: Venue, symbol: string) { return this.instruments.get(`${venue}:${symbol}`); }
  listInstruments() { return [...this.instruments.values()]; }
  setInstruments(list: Instrument[]) { for (const i of list) this.instruments.set(`${i.venue}:${i.symbol}`, i); }

  // ---------------- bootstrap ----------------
  async init(opts: { seedCapital?: boolean } = {}): Promise<void> {
    if (!(await this.repo.settings.get(`settings_${this.env}`))) await this.repo.settings.insert(defaultSettings(this.env, this.clock()));
    if (!(await this.repo.system.get('system'))) await this.repo.system.insert({ id: 'system', killSwitch: { active: false } });
    for (const v of ['KITE', 'COINDCX'] as Venue[]) {
      const id = `conn_${this.env}_${v}`;
      if (!(await this.repo.connections.get(id))) {
        const a = this.adapters[v];
        await this.repo.connections.insert({
          id, venue: v, environment: this.env, permissions: { read: !!a, trade: !!a && this.env !== 'production', withdraw: false },
          status: this.env === 'production' ? 'NOT_CONFIGURED' : a ? 'AUTHENTICATED' : 'NOT_CONFIGURED',
          capabilityNotes: this.env === 'production' ? 'Awaiting credentials and capability verification' : `${this.env} adapter (no real money)`,
        });
      }
    }
    if (opts.seedCapital && this.env !== 'production') {
      const s = await this.settings();
      const src = this.source;
      await this.ledger.post({ environment: this.env, type: 'DEPOSIT', idempotencyKey: 'seed:deposit', source: src, memo: `Initial capital ₹${s.initialCapitalPaise / 100} (${this.env})`, lines: [{ account: Accounts.cash('BANK'), amountPaise: s.initialCapitalPaise }, { account: Accounts.contributed, amountPaise: -s.initialCapitalPaise }] });
      await this.ledger.post({ environment: this.env, type: 'TRANSFER', idempotencyKey: 'seed:to-kite', source: src, memo: 'Allocate to stock broker', lines: [{ account: Accounts.cash('KITE'), amountPaise: s.allocation.stocksPaise }, { account: Accounts.cash('BANK'), amountPaise: -s.allocation.stocksPaise }] });
      await this.ledger.post({ environment: this.env, type: 'TRANSFER', idempotencyKey: 'seed:to-coindcx', source: src, memo: 'Allocate to crypto exchange', lines: [{ account: Accounts.cash('COINDCX'), amountPaise: s.allocation.cryptoPaise }, { account: Accounts.cash('BANK'), amountPaise: -s.allocation.cryptoPaise }] });
      await this.audit('system', 'SEED_CAPITAL', { capital: s.initialCapitalPaise / 100, allocation: s.allocation });
    }
  }

  async settings(): Promise<StrategySettings> {
    const s = await this.repo.settings.get(`settings_${this.env}`);
    if (!s) throw new Error('Settings not initialised');
    // apply pending (loosened) settings whose effective date has arrived
    const sys = await this.system();
    const pend = sys.pendingSettings?.[this.env];
    if (pend && pend.effectiveDate <= istDate(this.clock())) {
      await this.repo.settings.update(s.id, pend.settings);
      const { [this.env]: _done, ...rest } = sys.pendingSettings ?? {};
      await this.repo.system.update('system', { pendingSettings: rest });
      await this.audit('system', 'PENDING_SETTINGS_APPLIED', { version: pend.settings.version });
      return mergeSettings(pend.settings);
    }
    return mergeSettings(s);
  }

  async system(): Promise<SystemState> {
    return (await this.repo.system.get('system')) ?? (await this.repo.system.insert({ id: 'system', killSwitch: { active: false } }));
  }

  // ---------------- audit (hash-chained, append-only) ----------------
  async audit(actor: Actor | string, action: string, details: Record<string, unknown>): Promise<AuditRecord> {
    const all = (await this.repo.audit.list()).sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    const prev = all[all.length - 1]?.hash ?? GENESIS;
    const ts = Math.max(this.clock(), all[all.length - 1]?.ts ?? 0);
    const body = { ts, actor: String(actor), action, environment: this.env, details, prevHash: prev };
    return this.repo.audit.insert({ id: newId('aud', ts), ...body, hash: sha256Hex(canonicalJson(body)) });
  }

  async verifyAudit(): Promise<{ ok: boolean; records: number; brokenAt?: string }> {
    const all = (await this.repo.audit.list()).sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    let prev = GENESIS;
    for (const r of all) {
      const { id: _i, hash, ...body } = r;
      if (r.prevHash !== prev || sha256Hex(canonicalJson(body)) !== hash) return { ok: false, records: all.length, brokenAt: r.id };
      prev = hash;
    }
    return { ok: true, records: all.length };
  }

  // ---------------- settings & safety controls ----------------
  async changeSettings(patch: Partial<StrategySettings>, actor: Actor, confirmationPhrase?: string): Promise<SettingsChangeResult> {
    const cur = await this.settings();
    const r = applySettingsChange(cur, { patch, actor, confirmationPhrase, now: this.clock() });
    await this.audit(actor, r.ok ? 'SETTINGS_CHANGE' : 'SETTINGS_CHANGE_REFUSED', { patch, errors: r.errors, loosened: r.loosenedFields, effectiveFrom: r.effectiveFrom });
    if (!r.ok || !r.next) return r;
    if (r.effectiveFrom === 'next_trading_day') {
      const sys = await this.system();
      const tomorrow = istDate(this.clock() + 86_400_000);
      // an earlier scheduled change for tomorrow is kept: this patch is layered on top of it
      const prev = sys.pendingSettings?.[this.env]?.settings;
      const next = prev ? { ...prev, ...patch, version: r.next.version, updatedAt: r.next.updatedAt, updatedBy: r.next.updatedBy, confirmedByOwnerAt: r.next.confirmedByOwnerAt } : r.next;
      await this.repo.system.update('system', { pendingSettings: { ...(sys.pendingSettings ?? {}), [this.env]: { effectiveDate: tomorrow, settings: next } } });
      // tightening parts of the same patch still apply immediately? No: keep it simple and explicit — whole patch waits.
    } else {
      await this.repo.settings.update(cur.id, r.next);
      // a tightening made after a scheduled loosening must survive when the loosening applies tomorrow
      const sys = await this.system();
      const pend = sys.pendingSettings?.[this.env];
      if (pend) await this.repo.system.update('system', { pendingSettings: { ...(sys.pendingSettings ?? {}), [this.env]: { ...pend, settings: { ...pend.settings, ...patch } } } });
    }
    return r;
  }

  /** Immediate update that also carries into settings already scheduled for tomorrow (so it is not lost). */
  private async updateSettingsNow(fields: Partial<StrategySettings>) {
    const s = await this.settings();
    await this.repo.settings.update(s.id, fields);
    const sys = await this.system();
    const pend = sys.pendingSettings?.[this.env];
    if (pend) await this.repo.system.update('system', { pendingSettings: { ...(sys.pendingSettings ?? {}), [this.env]: { ...pend, settings: { ...pend.settings, ...fields } } } });
  }

  // ---------------- autonomy (owner consent, daily check-in, phase waivers) ----------------
  async todayCheckIn(): Promise<JournalEntry | undefined> {
    const today = istDate(this.clock());
    return (await this.repo.journal.list({ environment: this.env, kind: 'DAILY_CHECKIN' } as Partial<JournalEntry>)).find((j) => j.date === today);
  }

  /** The owner's 1-minute daily check-in: the four Final Check items only a human can answer. */
  async dailyCheckIn(actor: Actor, ticks: Record<number, boolean>, notes?: string): Promise<JournalEntry> {
    if (actor !== 'owner') throw new Error('Only the owner can do the daily check-in');
    const missing = CHECKIN_ITEMS.filter((id) => ticks[id] !== true);
    if (missing.length) throw new Error(`Tick every check-in item (${missing.join(', ')} not ticked). If one is not true today, do not trade today.`);
    const today = istDate(this.clock());
    const prev = await this.todayCheckIn();
    const body = { checkinTicks: Object.fromEntries(CHECKIN_ITEMS.map((id) => [id, true])), notes, date: today };
    const j = prev ? await this.repo.journal.update(prev.id, { ...body, ts: this.clock() })
      : await this.repo.journal.insert({ id: newId('jrn'), environment: this.env, ts: this.clock(), kind: 'DAILY_CHECKIN', ...body });
    await this.audit(actor, 'DAILY_CHECKIN', { date: today });
    return j;
  }

  async autonomyStatus(): Promise<AutonomyStatus> {
    const [s, sys, checkin] = await Promise.all([this.settings(), this.system(), this.todayCheckIn()]);
    const blockers = autonomyBlockers({ env: this.env, settings: s, killSwitch: sys.killSwitch, haltedUntil: sys.haltedUntil?.[this.env], today: istDate(this.clock()), checkin });
    return { ready: blockers.length === 0, blockers, checkedInToday: checkinComplete(checkin), mode: s.executionMode };
  }

  /** Written consent (typed phrase) + switch to auto mode. Loosening: auto mode starts the next trading day. */
  async grantAutonomy(actor: Actor, phrase: string): Promise<SettingsChangeResult> {
    if (actor !== 'owner') throw new Error('Only the owner can authorise autonomous trading');
    if (phrase !== AUTONOMY_PHRASE) throw new Error(`Type exactly: ${AUTONOMY_PHRASE}`);
    const s = await this.settings();
    await this.updateSettingsNow({ autonomousConsentAt: this.clock() });
    await this.audit(actor, 'AUTONOMY_GRANTED', { env: this.env });
    if (s.executionMode === 'auto') return { ok: true, errors: [], riskFieldsChanged: [], loosenedFields: [], effectiveFrom: 'now' };
    return this.changeSettings({ executionMode: 'auto' }, 'owner', RISK_CONFIRMATION_PHRASE);
  }

  /** Immediate: back to manual approval, consent withdrawn, also in any scheduled settings. */
  async revokeAutonomy(actor: Actor, reason: string): Promise<void> {
    if (actor === 'ai') throw new Error('AI cannot change autonomy');
    await this.updateSettingsNow({ executionMode: 'manual_approval', autonomousConsentAt: undefined });
    for (const sig of await this.repo.signals.list({ environment: this.env, status: 'APPROVED' } as Partial<AISignal>)) {
      if (sig.autoApprovedAt && !sig.ownerApprovedAt) await this.repo.signals.update(sig.id, { status: 'EXPIRED', expiryReason: 'Autonomy revoked' });
    }
    await this.riskEvent('AUTONOMY_REVOKED', 'WARN', `Autonomous trading revoked by ${actor}: ${reason}`);
    await this.audit(actor, 'AUTONOMY_REVOKED', { reason });
  }

  /** Owner skips Phase 3 (paper) or 4 (controlled order tests) with a typed risk acceptance. Not recommended. */
  async waivePhase(actor: Actor, phase: 3 | 4, phrase: string): Promise<void> {
    if (actor !== 'owner') throw new Error('Only the owner can waive a phase');
    if (phase !== 3 && phase !== 4) throw new Error('Only Phase 3 or 4 can be waived');
    if (phrase !== PHASE_WAIVER_PHRASE) throw new Error(`Type exactly: ${PHASE_WAIVER_PHRASE}`);
    const s = await this.settings();
    if ((s.phaseWaivers ?? []).some((w) => w.phase === phase)) return;
    await this.updateSettingsNow({ phaseWaivers: [...(s.phaseWaivers ?? []), { phase, at: this.clock() }] });
    await this.riskEvent('PHASE_WAIVED', 'WARN', `Owner waived Phase ${phase} with a written risk acceptance`);
    await this.audit(actor, 'PHASE_WAIVED', { phase });
  }

  /** Symbols to scan this cycle, per the owner's universe settings. */
  scanList(s: StrategySettings): { venue: Venue; symbol: string }[] {
    const now = this.clock();
    const inst = this.listInstruments();
    const out: { venue: Venue; symbol: string }[] = [];
    if (s.strategy.scanStocks) {
      const eqs = inst.filter((i) => i.assetClass === 'EQUITY' && !isIndexSymbol(i.symbol));
      const cands = eqs.map((i) => {
        const daily = this.market.closedCandles(i.venue, i.symbol, '1d', now).slice(-20);
        return { symbol: i.symbol, ltp: this.market.quote(i.venue, i.symbol)?.ltp, avgDailyVolume: daily.length ? daily.reduce((a, c) => a + c.volume, 0) / daily.length : undefined };
      });
      for (const sym of selectUniverse(cands, s).symbols) out.push({ venue: 'KITE', symbol: sym });
    }
    if (s.strategy.scanCrypto) for (const i of inst) if (i.assetClass === 'CRYPTO') out.push({ venue: i.venue, symbol: i.symbol });
    return out;
  }

  /**
   * One autonomous cycle: arms the freshest VALIDATED signals (best first) up to the daily trade cap,
   * writing a machine pre-trade journal for each. Every order still passes the risk engine at trigger time.
   */
  async autoCycle(): Promise<{ armed: string[]; skipped: { signalId: string; reason: string }[]; blockers: string[] }> {
    const now = this.clock();
    const st = await this.autonomyStatus();
    if (!st.ready) { await this.log('auto-cycle', `auto:${now}`, 'SKIPPED', st.blockers.join('; '), 'system'); return { armed: [], skipped: [], blockers: st.blockers }; }
    const s = await this.settings();
    const today = istDate(now);
    const orders = await this.orders();
    const entriesToday = orders.filter((o) => o.side === 'BUY' && istDate(o.createdAt) === today && !['RISK_REJECTED', 'REJECTED'].includes(o.status) && !(o.status === 'CANCELLED' && o.filledQty === 0)).length;
    const armedNow = await this.repo.signals.list({ environment: this.env, status: 'APPROVED' } as Partial<AISignal>);
    let room = s.strategy.maxTradesPerDay - entriesToday - armedNow.length;
    const busy = new Set([...armedNow.map((x) => x.symbol), ...[...(await this.equity()).positions.values()].filter((p) => p.qty > 0).map((p) => p.symbol)]);
    const fresh = (await this.repo.signals.list({ environment: this.env, status: 'VALIDATED' } as Partial<AISignal>))
      .filter((x) => now - x.createdAt <= 2 * TIMEFRAME_MINUTES[x.timeframe] * 60_000)
      .sort((a, b) => b.confidence - a.confidence || b.rrNetOfCosts - a.rrNetOfCosts);
    const armed: string[] = [], skipped: { signalId: string; reason: string }[] = [];
    const checkin = await this.todayCheckIn();
    for (const sig of fresh) {
      if (room <= 0) { skipped.push({ signalId: sig.id, reason: `Daily trade cap ${s.strategy.maxTradesPerDay} reached` }); continue; }
      if (busy.has(sig.symbol)) { skipped.push({ signalId: sig.id, reason: 'Already armed or holding this symbol' }); continue; }
      try {
        if (!(await this.journalFor(sig.id))) {
          const inst = this.instrument(sig.venue, sig.symbol);
          const ctx = inst ? await this.signalContext(inst, sig.timeframe) : undefined;
          await this.repo.journal.insert({ ...autoPreTrade(sig, { index: ctx?.indexSide, sector: ctx?.sectorSide }), id: newId('jrn'), environment: this.env, ts: now } as JournalEntry);
        }
        const r = await this.approveSignal(sig.id, { actor: 'system', manualTicks: checkin?.checkinTicks });
        armed.push(sig.id); busy.add(sig.symbol); room--;
        if (r.result?.order.status === 'RISK_REJECTED') skipped.push({ signalId: sig.id, reason: `Risk engine: ${r.result.order.rejectionReason}` });
      } catch (e) { skipped.push({ signalId: sig.id, reason: (e as Error).message }); }
    }
    await this.log('auto-cycle', `auto:${now}`, 'SUCCESS', `${armed.length} armed, ${skipped.length} skipped of ${fresh.length} fresh validated`, 'system');
    return { armed, skipped, blockers: [] };
  }

  async skillReport(): Promise<SkillReport> {
    return skillReview(await this.repo.journal.list({ environment: this.env, kind: 'POST_TRADE' } as Partial<JournalEntry>));
  }

  /** Writes the automatic live-trade (on fill) and post-trade (on close) journal entries. Idempotent. */
  async writeTradeJournals(): Promise<number> {
    const [orders, fills, journals] = await Promise.all([this.orders(), this.fills(), this.repo.journal.list({ environment: this.env } as Partial<JournalEntry>)]);
    const has = (kind: JournalEntry['kind'], orderId: string) => journals.some((j) => j.kind === kind && j.orderId === orderId);
    let n = 0;
    for (const entry of orders.filter((o) => o.side === 'BUY' && o.filledQty > 0)) {
      const ef = fills.filter((f) => f.orderId === entry.id);
      if (!has('LIVE_TRADE', entry.id)) { await this.repo.journal.insert({ ...autoLiveTrade(entry, ef), id: newId('jrn'), environment: this.env, ts: this.clock() } as JournalEntry); n++; }
      const exits = orders.filter((o) => o.parentOrderId === entry.id && o.filledQty > 0);
      const exited = Math.round(exits.reduce((a, o) => a + o.filledQty, 0) * 1e8) / 1e8;
      const allDone = orders.filter((o) => o.parentOrderId === entry.id).every((o) => TERMINAL_STATUSES.includes(o.status));
      if (exited >= entry.filledQty && allDone && !has('POST_TRADE', entry.id)) {
        const sig = entry.signalId ? await this.repo.signals.get(entry.signalId) : undefined;
        const candles = this.market.closedCandles(entry.venue, entry.symbol, '5m', this.clock());
        await this.repo.journal.insert({ ...autoPostTrade({ entry, exits, fills, candles, signal: sig }), id: newId('jrn'), environment: this.env, ts: this.clock() } as JournalEntry);
        n++;
      }
    }
    return n;
  }

  async setKillSwitch(active: boolean, reason: string, actor: Actor, opts: { confirm?: boolean; cancelOpenOrders?: boolean } = {}): Promise<KillSwitchState> {
    if (!active && (actor !== 'owner' || !opts.confirm)) throw new Error('Only the owner can deactivate the kill switch, with explicit confirmation');
    if (actor === 'ai') throw new Error('AI cannot operate the kill switch');
    const ks: KillSwitchState = active ? { active: true, reason, activatedAt: this.clock(), activatedBy: actor } : { active: false };
    await this.repo.system.update('system', { killSwitch: ks });
    await this.riskEvent(active ? 'KILL_SWITCH_ON' : 'KILL_SWITCH_OFF', active ? 'HALT' : 'INFO', reason);
    await this.audit(actor, active ? 'KILL_SWITCH_ON' : 'KILL_SWITCH_OFF', { reason });
    if (active && opts.cancelOpenOrders !== false) {
      const n = await this.oms.cancelAllOpen(actor);
      await this.audit(actor, 'CANCEL_ALL_OPEN', { cancelled: n });
    }
    return ks;
  }

  async confirmFirstLiveOrder(actor: Actor) {
    if (actor !== 'owner') throw new Error('Only the owner');
    await this.updateSettingsNow({ firstLiveOrderConfirmedAt: this.clock() });
    await this.audit(actor, 'FIRST_LIVE_ORDER_CONFIRMED', {});
  }

  // ---------------- accounting views ----------------
  async fills(): Promise<TradeFill[]> { return this.repo.fills.list({ environment: this.env } as Partial<TradeFill>); }
  async orders(): Promise<TradeOrder[]> { return this.repo.orders.list({ environment: this.env } as Partial<TradeOrder>); }

  async equity(asOf?: number): Promise<EquityView & { positions: ReturnType<typeof buildPositions> }> {
    const balances = await this.ledger.balances(this.env, asOf);
    const positions = buildPositions((await this.fills()).filter((f) => asOf === undefined || f.ts <= asOf));
    const ev = equityView(balances, positions, this.market.allQuotes());
    return { ...ev, positions };
  }

  async recordDeposit(venue: Venue | 'BANK', rupees: number, actor: Actor, ref: string) {
    if (actor !== 'owner') throw new Error('Only the owner records deposits/withdrawals');
    const p = toPaise(rupees);
    if (p === 0) throw new Error('Amount must be non-zero');
    const e = await this.ledger.post({
      environment: this.env, type: p > 0 ? 'DEPOSIT' : 'WITHDRAWAL', idempotencyKey: `cash:${ref}`, source: this.env === 'production' ? 'MANUAL' : this.source,
      memo: `${p > 0 ? 'Deposit to' : 'Withdrawal from'} ${venue} (owner-declared; confirmed by next reconciliation)`,
      lines: p > 0 ? [{ account: Accounts.cash(venue), amountPaise: p }, { account: Accounts.contributed, amountPaise: -p }] : [{ account: Accounts.withdrawn, amountPaise: -p }, { account: Accounts.cash(venue), amountPaise: p }],
    });
    await this.audit(actor, p > 0 ? 'DEPOSIT' : 'WITHDRAWAL', { venue, rupees, ledgerEntryId: e.id });
    return e;
  }

  private async contributionsSince(ts: number): Promise<Paise> {
    return (await this.ledger.entries(this.env)).filter((e) => e.ts >= ts && (e.type === 'DEPOSIT' || e.type === 'WITHDRAWAL'))
      .reduce((s, e) => s + e.lines.filter((l) => l.account.startsWith('ASSET:CASH:')).reduce((a, l) => a + l.amountPaise, 0), 0);
  }

  async anchors(): Promise<{ startOfDay: Paise; startOfWeek: Paise; contribDay: Paise; contribWeek: Paise; today: string }> {
    const now = this.clock();
    const today = istDate(now), week = istWeekStart(now);
    const snaps = (await this.repo.snapshots.list({ environment: this.env } as Partial<DailySnapshot>)).sort((a, b) => a.date.localeCompare(b.date));
    const before = (d: string) => [...snaps].reverse().find((s) => s.date < d);
    const startOfDayTs = Date.parse(`${today}T00:00:00+05:30`), startOfWeekTs = Date.parse(`${week}T00:00:00+05:30`);
    const eqAt = async (ts: number) => (await this.equity(ts - 1)).netEquityPaise;
    const sod = before(today)?.netEquityPaise ?? (await eqAt(startOfDayTs));
    const sow = before(week)?.netEquityPaise ?? (await eqAt(startOfWeekTs));
    const fallback = (await this.settings()).initialCapitalPaise;
    return { startOfDay: sod || fallback, startOfWeek: sow || fallback, contribDay: sod ? await this.contributionsSince(startOfDayTs) : 0, contribWeek: sow ? await this.contributionsSince(startOfWeekTs) : 0, today };
  }

  async stopOutsToday(): Promise<{ symbol: string; ts: number }[]> {
    const today = istDate(this.clock());
    return (await this.orders()).filter((o) => o.side === 'SELL' && o.exitReason === 'STOP' && o.filledQty > 0 && istDate(o.updatedAt) === today).map((o) => ({ symbol: o.symbol, ts: o.updatedAt }));
  }

  async consecutiveLossesToday(): Promise<number> {
    const today = istDate(this.clock());
    const sells = (await this.fills()).filter((f) => f.side === 'SELL' && istDate(f.ts) === today).sort((a, b) => b.ts - a.ts);
    let n = 0;
    for (const f of sells) { if ((f.realizedPnlPaise ?? 0) - f.feesPaise < 0) n++; else break; }
    return n;
  }

  async riskContext(p: Pick<OrderProposal, 'venue' | 'symbol' | 'assetClass'> & { signal?: AISignal }): Promise<RiskContext> {
    const now = this.clock();
    const [settings, sys, eq, anchors, orders, stopOuts, losses] = await Promise.all([
      this.settings(), this.system(), this.equity(), this.anchors(), this.orders(), this.stopOutsToday(), this.consecutiveLossesToday(),
    ]);
    const conn = await this.repo.connections.get(`conn_${this.env}_${p.venue}`);
    const adapter = this.adapters[p.venue];
    let venueAvailable = false;
    if (adapter) { try { venueAvailable = (await adapter.health()).ok; } catch { venueAvailable = false; } }
    const tf = p.signal?.timeframe;
    const candles = tf ? this.market.closedCandles(p.venue, p.symbol, tf, now) : [];
    return {
      now, settings, killSwitch: sys.killSwitch, haltedUntilDate: sys.haltedUntil?.[this.env], todayIst: anchors.today, equity: eq,
      startOfDayEquityPaise: anchors.startOfDay, startOfWeekEquityPaise: anchors.startOfWeek, contributionsTodayPaise: anchors.contribDay,
      contributionsWeekPaise: anchors.contribWeek, instrument: this.instrument(p.venue, p.symbol), quote: this.market.quote(p.venue, p.symbol),
      lastCandleTs: candles[candles.length - 1]?.ts, connection: conn, venueAvailable, reconciliation: sys.lastReconciliation?.[`${this.env}:${p.venue}`],
      marketOpen: p.assetClass === 'CRYPTO' ? true : isNseOpen(now, this.calendar), positions: eq.positions, orders, stopOutsToday: stopOuts,
      consecutiveLossesToday: losses, finalCheck: p.signal?.finalCheck, requireFinalCheck: !!p.signal && this.env !== 'simulation',
    };
  }

  // ---------------- signals ----------------
  async journalFor(signalId: string): Promise<JournalEntry | undefined> {
    return (await this.repo.journal.list({ environment: this.env, signalId, kind: 'PRE_TRADE' } as Partial<JournalEntry>))[0];
  }

  async signalContext(inst: Instrument, ttf: StrategySettings['stockTimeframe']): Promise<SignalContext> {
    const now = this.clock();
    const today = istDate(now);
    const orders = await this.orders();
    const todaysBuys = orders.filter((o) => o.side === 'BUY' && istDate(o.createdAt) === today && !['RISK_REJECTED', 'REJECTED'].includes(o.status));
    const entries = orders.filter((o) => o.side === 'BUY' && o.filledQty > 0);
    const s = await this.settings();
    const htf = htfFor(ttf, s.strategy);
    const idxSym = inst.assetClass === 'CRYPTO' ? 'BTCINR' : 'NIFTY 50';
    const secSym = inst.assetClass === 'CRYPTO' ? 'BTCINR' : SECTOR_INDEX[inst.sector ?? ''];
    const side = (sym?: string) => {
      if (!sym) return undefined;
      const c = this.market.closedCandles(inst.venue, sym, htf, now);
      return c.length >= 40 ? territory(c).side : undefined;
    };
    const closed = await this.closedTradeStats();
    const journals = await this.repo.journal.list({ environment: this.env, kind: 'POST_TRADE' } as Partial<JournalEntry>);
    const reviewed = new Set(journals.map((j) => j.orderId));
    const tier = dailyRiskBudgetPct(closed.accuracyPct, closed.count, { smallCapital: s.initialCapitalPaise < toPaise(100_000) });
    return {
      indexSide: side(idxSym), sectorSide: side(secSym), tradesToday: todaysBuys.length,
      sectorTradesToday: todaysBuys.filter((o) => o.sector === inst.sector).length,
      rangeShareOk: entries.length < 5 || (entries.filter((o) => o.isRangeTrade).length / entries.length) * 100 <= s.maxRangeTradePct,
      stopOutSymbols: (await this.stopOutsToday()).map((x) => x.symbol),
      postTradeUpToDate: closed.closedEntryIds.every((id) => reviewed.has(id)) || this.env === 'simulation',
      plannedRiskTodayPaise: todaysBuys.reduce((a, o) => a + (o.plannedRiskPaise ?? 0), 0),
      accuracyTierPct: this.env === 'simulation' ? 1 : tier.pct,
    };
  }

  async closedTradeStats(): Promise<{ count: number; wins: number; accuracyPct?: number; closedEntryIds: string[] }> {
    const orders = await this.orders();
    const exits = orders.filter((o) => o.side === 'SELL' && o.parentOrderId && o.filledQty > 0);
    const fills = await this.fills();
    let wins = 0;
    for (const x of exits) { const pnl = fills.filter((f) => f.orderId === x.id).reduce((s, f) => s + (f.realizedPnlPaise ?? 0) - f.feesPaise, 0); if (pnl > 0) wins++; }
    return { count: exits.length, wins, accuracyPct: exits.length ? (wins / exits.length) * 100 : undefined, closedEntryIds: [...new Set(exits.map((x) => x.parentOrderId!))] };
  }

  async generateSignals(symbols?: { venue: Venue; symbol: string }[], manualTicks?: Record<number, boolean>): Promise<AISignal[]> {
    const now = this.clock();
    const s = await this.settings();
    const eq = await this.equity();
    const list = symbols ?? this.scanList(s);
    const out: AISignal[] = [];
    for (const { venue, symbol } of list) {
      const inst = this.instrument(venue, symbol);
      if (!inst) continue;
      if (inst.assetClass === 'EQUITY' && !isNseOpen(now, this.calendar) && this.env !== 'simulation') continue; // market-hours aware
      const ttf = inst.assetClass === 'EQUITY' ? s.stockTimeframe : s.cryptoTimeframe;
      const ctx = await this.signalContext(inst, ttf);
      const sig = buildSignal({
        environment: this.env, instrument: inst, ttf, ttfCandles: this.market.closedCandles(venue, symbol, ttf, now),
        htfCandles: this.market.closedCandles(venue, symbol, htfFor(ttf, s.strategy), now), quote: this.market.quote(venue, symbol), now, settings: s,
        equityPaise: eq.netEquityPaise, dataSource: this.market.quote(venue, symbol)?.source ?? 'ESTIMATE', ctx: { ...ctx, manualTicks },
      });
      await this.repo.signals.insert(sig);
      out.push(sig);
    }
    await this.log('signal-generation', `sig:${now}`, 'SUCCESS', `${out.length} analysed, ${out.filter((x) => x.status === 'VALIDATED').length} validated, ${out.filter((x) => x.status === 'REJECTED').length} rejected`, 'system');
    return out;
  }

  /**
   * Owner approves a VALIDATED signal (or auto mode does, after the phase gate).
   * The signal is ARMED: the order is sent only when a closed candle confirms the
   * build-up break, never on the breaking candle and never chasing. Risk is
   * re-checked at trigger time.
   */
  async approveSignal(signalId: string, opts: SubmitOptions & { manualTicks?: Record<number, boolean> }): Promise<{ signal: AISignal; result?: SubmitResult }> {
    const sig = await this.repo.signals.get(signalId);
    if (!sig) throw new Error('Signal not found');
    if (sig.environment !== this.env) throw new Error('Signal belongs to another environment');
    if (sig.status !== 'VALIDATED') throw new Error(`Signal is ${sig.status}; only VALIDATED signals can be approved`);
    if (opts.actor === 'ai') throw new Error('AI cannot approve signals');
    const s = await this.settings();
    const auto = opts.actor !== 'owner';
    if (auto) {
      const st = await this.autonomyStatus();
      if (!st.ready) throw new Error(`Automatic approval blocked: ${st.blockers.join('; ')}`);
    }
    if (this.env === 'production' && !s.firstLiveOrderConfirmedAt) throw new Error('Confirm the first live order in Settings before arming production signals');
    let fc = sig.finalCheck;
    if (fc) {
      const facts: Record<string, boolean> = {};
      for (const it of fc.items) { const def = FINAL_CHECK.find((d) => d[0] === it.id); if (def?.[3] && it.pass !== null) facts[def[3]] = (facts[def[3]] ?? true) && it.pass; }
      const j = await this.journalFor(signalId);
      if (j) { facts.writtenReasons = !!(j.sectorWhy && j.stockWhy && j.positionWhy); facts.againstMePlan = !!j.againstMePlan; facts.profileScenario = !!j.profileScenario; }
      const ticks = { ...Object.fromEntries(fc.items.filter((i) => i.mode === 'manual' && i.pass !== null).map((i) => [i.id, i.pass as boolean])), ...(opts.manualTicks ?? {}) };
      fc = evaluateFinalCheck({ ...facts, processComplete: true }, ticks);
    }
    if (this.env !== 'simulation' && !fc?.passed) {
      await this.repo.signals.update(sig.id, { finalCheck: fc });
      throw new Error(`Final Check not passed (failed: ${fc?.failed.join(', ') || '-'}; pending owner: ${fc?.pendingManual.join(', ') || '-'})`);
    }
    const now = this.clock();
    const tfMs = TIMEFRAME_MINUTES[sig.timeframe] * 60_000;
    const armed = await this.repo.signals.update(sig.id, {
      status: 'APPROVED', finalCheck: fc, ownerApprovedAt: opts.actor === 'owner' ? now : undefined, autoApprovedAt: auto ? now : undefined,
      armedAt: now, triggerExpiresAt: now + s.strategy.triggerExpiryBars * tfMs,
    });
    await this.audit(opts.actor, auto ? 'AUTO_ARM_SIGNAL' : 'ARM_SIGNAL', { signalId, symbol: sig.symbol, entry: sig.entry, stop: sig.stop, target: sig.target, qty: sig.qty });
    const triggered = await this.checkArmedSignals([armed.id]);
    return { signal: (await this.repo.signals.get(sig.id))!, result: triggered[0] };
  }

  /** Fires armed signals whose break is confirmed by a closed candle; expires invalidated ones. */
  async checkArmedSignals(ids?: string[]): Promise<SubmitResult[]> {
    const now = this.clock();
    const all = (await this.repo.signals.list({ environment: this.env, status: 'APPROVED' } as Partial<AISignal>)).filter((x) => !ids || ids.includes(x.id));
    const out: SubmitResult[] = [];
    const s = await this.settings();
    for (const sig of all) {
      const inst = this.instrument(sig.venue, sig.symbol);
      const candles = this.market.closedCandles(sig.venue, sig.symbol, sig.timeframe, now);
      const last = candles[candles.length - 1];
      const q = this.market.quote(sig.venue, sig.symbol);
      const expire = async (reason: string) => { await this.repo.signals.update(sig.id, { status: 'EXPIRED', expiryReason: reason }); await this.audit('system', 'SIGNAL_EXPIRED', { signalId: sig.id, reason }); };
      if (!last || !q || !inst) continue;                         // no data → never trade on missing data
      if (last.close < sig.stop) { await expire(`Invalidated: ${sig.timeframe} close ${last.close} below stop ${sig.stop}`); continue; }
      if (sig.triggerExpiresAt && now > sig.triggerExpiresAt) { await expire(`No ${sig.entryMode === 'pullback_limit' ? 'pullback order placed' : 'confirmed break'} within ${s.strategy.triggerExpiryBars} bars`); continue; }
      const atr = lastAtr(candles);
      const pullback = sig.entryMode === 'pullback_limit';
      if (pullback) {
        if (q.ltp <= sig.stop) { await expire(`Price ${q.ltp} at or below stop ${sig.stop} before entry`); continue; }
      } else {
        if (last.ts + TIMEFRAME_MINUTES[sig.timeframe] * 60_000 <= (sig.armedAt ?? 0) && last.close < sig.entry) continue; // wait for a new close
        if (last.close < sig.entry - inst.tickSize) continue;      // break not confirmed yet
        if (q.ltp > sig.entry + s.strategy.maxChaseAtr * atr) { await expire(`Price ${q.ltp} ran > ${s.strategy.maxChaseAtr} ATR above ${sig.entry} — not chasing`); continue; }
      }
      // pullback: resting limit at the planned price inside the build-up; break: never above break + ¼ ATR
      const limit = pullback ? sig.entry : roundToTick(Math.min(q.ask ?? q.ltp, sig.entry + 0.25 * atr), inst.tickSize, 'up');
      // re-size at the actual limit so planned risk (incl. costs) never exceeds what the owner approved
      const eqNow = (await this.equity()).netEquityPaise;
      const rs = sizePosition({ equityPaise: eqNow, riskPct: (sig.plannedRiskPaise / Math.max(1, eqNow)) * 100, entry: limit, stop: sig.stop, assetClass: sig.assetClass, qtyDecimals: inst.qtyDecimals, lotSize: inst.lotSize, maxNotionalPaise: Math.ceil(sig.qty * limit * 100) });
      const qty = Math.min(sig.qty, rs.qty);
      if (qty <= 0) { await expire(`Risk no longer fits at ${limit}: ${rs.reason}`); continue; }
      const p: OrderProposal = {
        environment: this.env, venue: sig.venue, symbol: sig.symbol, assetClass: sig.assetClass, side: 'BUY', qty,
        orderType: 'LIMIT', product: sig.assetClass === 'EQUITY' ? 'CNC' : 'SPOT', limitPrice: limit, stopPrice: sig.stop,
        targetPrice: sig.target, timeframe: sig.timeframe, sector: sig.sector, isRangeTrade: sig.isRangeTrade,
        idempotencyKey: `signal:${sig.id}`, signalId: sig.id,
      };
      const ctx = await this.riskContext({ venue: sig.venue, symbol: sig.symbol, assetClass: sig.assetClass, signal: sig });
      const res = await this.oms.submit(p, ctx, { actor: sig.ownerApprovedAt ? 'owner' : 'system', ownerPreApprovedAt: sig.ownerApprovedAt ?? (sig.autoApprovedAt ? s.autonomousConsentAt : undefined) });
      if (!res.duplicate && res.order.status !== 'RISK_REJECTED') await this.repo.orders.update(res.order.id, { initialStopPrice: sig.stop });
      if (!res.duplicate) {
        const rejected = res.order.status === 'RISK_REJECTED';
        await this.repo.signals.update(sig.id, { status: rejected ? 'REJECTED' : 'EXECUTED', orderId: res.order.id, rejectionReasons: rejected ? [...sig.rejectionReasons, `RISK: ${res.order.rejectionReason}`] : sig.rejectionReasons });
        await this.audit('system', 'SIGNAL_TRIGGERED', { signalId: sig.id, orderId: res.order.id, status: res.order.status, limit });
      }
      out.push(res);
    }
    return out;
  }

  async submitOrder(p: OrderProposal, opts: SubmitOptions): Promise<SubmitResult> {
    const ctx = await this.riskContext(p);
    const res = await this.oms.submit(p, ctx, opts);
    if (!res.duplicate) await this.audit(opts.actor, 'SUBMIT_ORDER', { orderId: res.order.id, status: res.order.status, symbol: p.symbol, side: p.side, qty: p.qty });
    return res;
  }

  async confirmOrder(orderId: string, opts: SubmitOptions): Promise<SubmitResult> {
    const o = await this.repo.orders.get(orderId);
    if (!o) throw new Error('Order not found');
    const sig = o.signalId ? await this.repo.signals.get(o.signalId) : undefined;
    const ctx = await this.riskContext({ venue: o.venue, symbol: o.symbol, assetClass: o.assetClass, signal: sig });
    const r = await this.oms.confirmAwaiting(orderId, ctx, opts);
    await this.audit(opts.actor, 'CONFIRM_ORDER', { orderId, status: r.order.status });
    return r;
  }

  // ---------------- market events & exits ----------------
  async onMarketUpdate(): Promise<void> {
    for (const a of Object.values(this.adapters)) (a as { processQuotes?: () => void } | undefined)?.processQuotes?.();
    await this.oms.syncAllOpen();
    await this.checkArmedSignals();
    await this.runExitManager();
    await this.checkLossLimits();
    await this.writeTradeJournals();
  }

  /** Watches stop/target of filled entries and sends reduce-only exits. */
  async runExitManager(): Promise<TradeOrder[]> {
    await this.manageStops();
    const orders = await this.orders();
    const placed: TradeOrder[] = [];
    for (const entry of orders.filter((o) => o.side === 'BUY' && o.filledQty > 0 && (o.stopPrice || o.targetPrice))) {
      const exits = orders.filter((o) => o.parentOrderId === entry.id && !['RISK_REJECTED', 'REJECTED'].includes(o.status) && !(o.status === 'CANCELLED' && o.filledQty === 0));
      const committed = exits.reduce((s, o) => s + (TERMINAL_STATUSES.includes(o.status) ? o.filledQty : o.qty), 0);
      const remaining = Math.round((entry.filledQty - committed) * 1e8) / 1e8;
      if (remaining <= 0) continue;
      const q = this.market.quote(entry.venue, entry.symbol);
      if (!q) continue;
      const reason = entry.stopPrice && q.ltp <= entry.stopPrice ? 'STOP' : entry.targetPrice && q.ltp >= entry.targetPrice ? 'TARGET' : undefined;
      if (!reason) continue;
      const inst = this.instrument(entry.venue, entry.symbol);
      const px = q.bid ?? q.ltp;
      const limit = inst ? Math.floor((reason === 'STOP' ? px * 0.995 : px) / inst.tickSize) * inst.tickSize : px;
      const res = await this.submitOrder({
        environment: this.env, venue: entry.venue, symbol: entry.symbol, assetClass: entry.assetClass, side: 'SELL', qty: remaining,
        orderType: 'LIMIT', product: entry.product, limitPrice: Number(limit.toFixed(6)), idempotencyKey: `exit:${entry.id}:${reason}:${exits.length}`,
        protectiveExit: reason === 'STOP',
      }, { actor: 'system', parentOrderId: entry.id, exitReason: reason });
      placed.push(res.order);
    }
    return placed;
  }

  /** Breakeven / trailing exit modes: raise (never lower) the protective stop of open entries. */
  async manageStops(): Promise<number> {
    const s = await this.settings();
    if (s.strategy.exitMode === 'target') return 0;
    const orders = await this.orders();
    const fills = await this.fills();
    let moved = 0;
    for (const entry of orders.filter((o) => o.side === 'BUY' && o.filledQty > 0 && o.stopPrice && o.avgFillPrice)) {
      const exits = orders.filter((o) => o.parentOrderId === entry.id && o.filledQty > 0).reduce((a, o) => a + o.filledQty, 0);
      if (exits >= entry.filledQty) continue;
      const inst = this.instrument(entry.venue, entry.symbol);
      const q = this.market.quote(entry.venue, entry.symbol);
      if (!inst || !q) continue;
      const t0 = Math.min(...fills.filter((f) => f.orderId === entry.id).map((f) => f.ts));
      const highs = this.market.closedCandles(entry.venue, entry.symbol, '5m', this.clock()).filter((c) => c.ts >= t0 - 5 * 60_000).map((c) => c.high);
      const initialStop = entry.initialStopPrice ?? entry.stopPrice!;
      const next = managedStop({ mode: s.strategy.exitMode, avgFill: entry.avgFillPrice!, initialStop, currentStop: entry.stopPrice!, highSinceFill: Math.max(q.ltp, ...highs), tick: inst.tickSize, costPerUnit: costPerUnit(entry.assetClass, entry.filledQty, entry.avgFillPrice!) });
      if (next === undefined) continue;
      await this.repo.orders.update(entry.id, { stopPrice: next, initialStopPrice: initialStop });
      await this.repo.journal.insert({ ...autoLiveTrade(entry, fills.filter((f) => f.orderId === entry.id), `Stop raised ${entry.stopPrice} → ${next} (${s.strategy.exitMode}); price high since entry ${Math.max(q.ltp, ...highs)}.`), id: newId('jrn'), environment: this.env, ts: this.clock() } as JournalEntry);
      await this.audit('system', 'STOP_RAISED', { orderId: entry.id, from: entry.stopPrice, to: next, mode: s.strategy.exitMode });
      moved++;
    }
    return moved;
  }

  /** Latches a halt when daily/weekly loss stops are breached (no new entries until next day / week). */
  async checkLossLimits(): Promise<void> {
    const s = await this.settings();
    const eq = await this.equity();
    const a = await this.anchors();
    const day = eq.netEquityPaise - a.startOfDay - a.contribDay;
    const week = eq.netEquityPaise - a.startOfWeek - a.contribWeek;
    const sys = await this.system();
    const already = sys.haltedUntil?.[this.env];
    if (day <= -Math.round((a.startOfDay * s.dailyLossStopPct) / 100) && (!already || already < a.today)) {
      await this.repo.system.update('system', { haltedUntil: { ...(sys.haltedUntil ?? {}), [this.env]: a.today } });
      await this.riskEvent('DAILY_LOSS_STOP_BREACHED', 'HALT', `Day P&L ₹${day / 100} breached ${s.dailyLossStopPct}% — new entries halted for today`);
      await this.audit('system', 'HALT_DAILY', { dayPnl: day / 100 });
    }
    if (week <= -Math.round((a.startOfWeek * s.weeklyLossStopPct) / 100)) {
      const sunday = istDate(Date.parse(`${istWeekStart(this.clock())}T00:00:00+05:30`) + 6 * 86_400_000);
      if (!already || already < sunday) {
        await this.repo.system.update('system', { haltedUntil: { ...(sys.haltedUntil ?? {}), [this.env]: sunday } });
        await this.riskEvent('WEEKLY_LOSS_STOP_BREACHED', 'HALT', `Week P&L ₹${week / 100} breached ${s.weeklyLossStopPct}% — new entries halted until ${sunday}`);
      }
    }
  }

  // ---------------- reconciliation, daily close, snapshots ----------------
  async reconcile(venue: Venue) {
    const a = this.adapters[venue];
    if (!a) throw new Error(`No adapter for ${venue}`);
    const rec = await reconcileVenue({ env: this.env, venue, adapter: a, repo: this.repo, ledger: this.ledger, oms: this.oms, now: this.clock() });
    await this.audit('system', 'RECONCILE', { venue, status: rec.status, diffs: rec.diffs.length });
    if (rec.status !== 'MATCHED') await this.riskEvent('RECONCILIATION_' + rec.status, 'BLOCK', rec.message);
    return rec;
  }

  async dailyClose(date = istDate(this.clock())) {
    return this.runJob('daily-close', `close:${date}`, async () => {
      const s = await this.settings();
      const fills = await this.fills();
      const eligible = eligibleProfit(fills, date, s.taxRates);
      const bal = await this.ledger.balances(this.env);
      const reserve = -(bal.get(Accounts.taxReserve) ?? 0);
      const src: DataSource = this.env === 'production' ? 'ESTIMATE' : this.source;
      await postTaxProvision(this.ledger, this.env, date, eligible.taxProvisionPaise, reserve, src);
      const sys = await this.system();
      const hw = sys.compoundingHighWater?.[this.env] ?? 0;
      const dec = decideCompounding(this.env, date, eligible, hw, s.reinvestPct, this.clock());
      const entry = await postCompounding(this.ledger, dec.event, this.env === 'production' ? 'MANUAL' : this.source);
      const exists = (await this.repo.compounding.list({ environment: this.env, date } as Partial<typeof dec.event>))[0];
      if (!exists) await this.repo.compounding.insert({ ...dec.event, ledgerEntryId: entry?.id });
      await this.repo.system.update('system', { compoundingHighWater: { ...(sys.compoundingHighWater ?? {}), [this.env]: dec.newHighWaterPaise }, lastCompoundingDate: { ...(sys.lastCompoundingDate ?? {}), [this.env]: date } });
      const snap = await this.snapshot(date);
      await this.dailyReview(date);
      return `Eligible net ₹${eligible.netPaise / 100} (${eligible.excluded.unreconciled} unreconciled, ${eligible.excluded.unsettled} unsettled excluded); ${dec.event.note}; equity ₹${snap.netEquityPaise / 100}`;
    });
  }

  /** The day's automatic review: what was traded, rule adherence and the running skill statistics. */
  async dailyReview(date = istDate(this.clock())): Promise<JournalEntry> {
    const all = await this.repo.journal.list({ environment: this.env } as Partial<JournalEntry>);
    const existing = all.find((j) => j.kind === 'DAILY_REVIEW' && j.date === date);
    const day = all.filter((j) => j.kind === 'POST_TRADE' && istDate(j.ts) === date);
    const rep = skillReview(all.filter((j) => j.kind === 'POST_TRADE'));
    const dayR = Math.round(day.reduce((a, j) => a + (j.rMultiple ?? 0), 0) * 100) / 100;
    const broken = day.flatMap((j) => j.rulesBroken ?? []);
    const body: Omit<JournalEntry, 'id' | 'environment' | 'ts'> = {
      kind: 'DAILY_REVIEW', auto: true, date,
      stats: { trades: day.length, wins: day.filter((j) => (j.rMultiple ?? 0) > 0).length, losses: day.filter((j) => (j.rMultiple ?? 0) < 0).length, dayR, rulesBroken: broken.length, lifetimeTrades: rep.n, lifetimeWinRatePct: rep.winRatePct, lifetimeAvgR: rep.avgR },
      rulesBroken: broken, suggestions: rep.suggestions,
      whatHappened: day.length ? `${day.length} trade(s) closed, ${dayR}R in total. ${broken.length ? `${broken.length} rule issue(s): ${broken.join('; ')}` : 'All rules followed.'}` : 'No trades closed today.',
    };
    return existing ? this.repo.journal.update(existing.id, { ...body, ts: this.clock() }) : this.repo.journal.insert({ ...body, id: newId('jrn'), environment: this.env, ts: this.clock() } as JournalEntry);
  }

  async snapshot(date = istDate(this.clock())): Promise<DailySnapshot> {
    const existing = (await this.repo.snapshots.list({ environment: this.env, date } as Partial<DailySnapshot>))[0];
    const s = await this.settings();
    const eq = await this.equity();
    const snaps = (await this.repo.snapshots.list({ environment: this.env } as Partial<DailySnapshot>)).filter((x) => x.date < date).sort((a, b) => a.date.localeCompare(b.date));
    const prev = snaps[snaps.length - 1];
    const fills = await this.fills();
    const dayFills = fills.filter((f) => istDate(f.ts) === date);
    const startTs = Date.parse(`${date}T00:00:00+05:30`);
    const contribDay = await this.contributionsSince(startTs);
    const prevEq = prev?.netEquityPaise ?? eq.netContributionsPaise - contribDay;
    const peak = Math.max(prev?.peakEquityPaise ?? 0, eq.netEquityPaise);
    const dayRet = prevEq > 0 ? ((eq.netEquityPaise - prevEq - (prev ? contribDay : 0)) / prevEq) * 100 : 0;
    const snap: DailySnapshot = {
      id: existing?.id ?? newId('snp'), environment: this.env, date, cashPaise: eq.cashPaise, investedCostPaise: eq.holdingsCostPaise,
      marketValuePaise: eq.marketValuePaise, unrealizedPnlPaise: eq.unrealizedPaise,
      realizedPnlDayPaise: dayFills.reduce((a, f) => a + (f.realizedPnlPaise ?? 0), 0), realizedPnlCumPaise: eq.realizedPaise,
      feesDayPaise: dayFills.reduce((a, f) => a + f.feesPaise, 0), feesCumPaise: eq.feesPaise, taxReservePaise: eq.taxReservePaise,
      tdsReceivablePaise: eq.tdsReceivablePaise, netEquityPaise: eq.netEquityPaise, netContributionsPaise: eq.netContributionsPaise,
      dayReturnPct: round2(dayRet), cumReturnPct: eq.netContributionsPaise > 0 ? round2(((eq.netEquityPaise - eq.netContributionsPaise) / eq.netContributionsPaise) * 100) : 0,
      drawdownPct: peak > 0 ? round2(((eq.netEquityPaise - peak) / peak) * 100) : 0, peakEquityPaise: peak,
      targetProgressPct: round2((dayRet / s.dailyTargetPct) * 100), pricesSource: eq.markSources[0] ?? this.source, createdAt: this.clock(),
    };
    return existing ? this.repo.snapshots.update(existing.id, snap) : this.repo.snapshots.insert(snap);
  }

  // ---------------- automation ----------------
  /** Idempotent job runner: a runKey that already succeeded is skipped. */
  async runJob(job: string, runKey: string, fn: () => Promise<string>, actor: Actor = 'worker'): Promise<AutomationLog> {
    const prior = (await this.repo.logs.list({ environment: this.env, runKey } as Partial<AutomationLog>)).find((l) => l.status === 'SUCCESS');
    if (prior) return this.log(job, runKey, 'SKIPPED', `Already completed at ${new Date(prior.ts).toISOString()}`, actor);
    await this.log(job, runKey, 'STARTED', 'started', actor);
    try {
      const msg = await fn();
      return await this.log(job, runKey, 'SUCCESS', msg, actor);
    } catch (e) {
      await this.riskEvent('JOB_FAILED', 'WARN', `${job} (${runKey}) failed: ${(e as Error).message}`);
      return this.log(job, runKey, 'FAILED', (e as Error).message, actor);
    }
  }

  async log(job: string, runKey: string, status: AutomationLog['status'], message: string, actor: Actor): Promise<AutomationLog> {
    return this.repo.logs.insert({ id: newId('log'), environment: this.env, ts: this.clock(), job, runKey, status, message, actor });
  }

  async riskEvent(code: string, severity: 'INFO' | 'WARN' | 'BLOCK' | 'HALT', message: string) {
    return this.repo.riskEvents.insert({ id: newId('rsk'), environment: this.env, ts: this.clock(), code, severity, message });
  }

  async healthCheck(): Promise<APIConnection[]> {
    const out: APIConnection[] = [];
    const s = await this.settings();
    for (const v of ['KITE', 'COINDCX'] as Venue[]) {
      const id = `conn_${this.env}_${v}`;
      const c = await this.repo.connections.get(id);
      if (!c) continue;
      const a = this.adapters[v];
      let ok = false, err: string | undefined;
      if (a) { try { const h = await a.health(); ok = h.ok; if (!h.ok) err = h.message; } catch (e) { err = (e as Error).message; } }
      const feed = this.market.feedHealth(v, this.clock(), s.maxQuoteAgeMs * 4);
      out.push(await this.repo.connections.update(id, { lastHealthCheckAt: this.clock(), lastHealthOk: ok, lastError: err, feedHealthy: feed.healthy, lastFeedTickAt: Number.isFinite(feed.lastTickAgeMs) ? this.clock() - feed.lastTickAgeMs : undefined }));
    }
    return out;
  }

  async psychology() {
    const orders = await this.orders();
    const today = istDate(this.clock());
    const stats = await this.closedTradeStats();
    const reviewed = new Set((await this.repo.journal.list({ environment: this.env, kind: 'POST_TRADE' } as Partial<JournalEntry>)).map((j) => j.orderId));
    return psychologyAlerts({
      stopOutsToday: await this.stopOutsToday(), consecutiveLosses: await this.consecutiveLossesToday(),
      tradesToday: orders.filter((o) => o.side === 'BUY' && istDate(o.createdAt) === today && o.filledQty > 0).length,
      missingPostTrade: stats.closedEntryIds.filter((id) => !reviewed.has(id)).length,
    });
  }

  posKey = posKey;
}

function round2(x: number) { return Math.round(x * 100) / 100; }

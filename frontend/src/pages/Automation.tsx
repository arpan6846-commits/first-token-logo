import { useState } from 'react';
import { useApp } from '../runtime/AppContext.tsx';
import { ConfirmButton, Empty, NotConnected, PageHeader, Section, StatusPill, istTime } from '../components/ui.tsx';
import { AUTONOMY_PHRASE, CHECKIN_ITEMS } from '@core/settings.ts';
import { FINAL_CHECK } from '@core/propDesk.ts';

const JOBS = [
  ['Market-data health check', 'every 60 s (worker) + watchdog every 5 min (Base44)', 'Feed staleness blocks signals and entries'],
  ['Stock universe selection', 'each morning after Kite login (watchlist, or all NSE equities in your price band by volume)', 'once per IST date'],
  ['Stock monitoring & signals', 'each closed bar of your stock timeframe while NSE is open', 'runKey sig:{env}:{tf}:{bar}'],
  ['Crypto monitoring & signals', 'each closed bar of your crypto timeframe, only when the CoinDCX feed is healthy', 'runKey sig:{env}:{tf}:{bar}'],
  ['Autonomous cycle', 'right after each signal run — arms the best validated setups (only when autonomy is ready)', 'runKey auto:{ts}'],
  ['Exit management', 'every 5 s: stop/target exits, breakeven/trailing stop moves', 'stops are only ever raised'],
  ['Trade journal', 'automatic: pre-trade on arming, live-trade on fill and stop moves, post-trade on close', 'one record per event'],
  ['Risk approval', 'before every order (and again at trigger time)', 'deterministic, cannot be bypassed'],
  ['Order-status reconciliation', 'every 5 s order sync + Kite postbacks', 'UNKNOWN orders resolved by client order id'],
  ['Balance / holdings / trade reconciliation', 'every 30 min per venue', 'runKey rec:{env}:{venue}:{half-hour}'],
  ['Daily P&L close, tax reserve, compounding, snapshot, daily review', '23:50 IST', 'runKey close:{date}'],
  ['Daily report e-mail', '18:15 IST (Base44 scheduled function)', 'runKey report:{date}'],
  ['Connection recovery', 'WebSocket auto-reconnect with backoff; Kite session refresh check every 60 s', 'alerts after 3 min of silence'],
  ['Failed-job alerts', 'watchdog every 5 min', 'one alert per 30-min bucket'],
];

export function Automation() {
  const { state, actions } = useApp();
  if (!state.connected) return <><PageHeader title="Automation controls" /><NotConnected env={state.environment} /></>;
  return (
    <>
      <PageHeader title="Autonomy & automation" subtitle="Every scheduled action is idempotent: a run key that already succeeded is skipped, so retries and overlapping schedulers cannot double-execute." />
      <Autonomy />
      <Section title="Run now">
        <div className="flex flex-wrap gap-2">
          <button className="btn-ghost" disabled={state.busy} onClick={() => actions.generateSignals()}>Generate signals</button>
          <button className="btn-ghost" disabled={state.busy} onClick={() => actions.autoCycle()}>Run autonomous cycle</button>
          <button className="btn-ghost" disabled={state.busy} onClick={() => actions.reconcile('KITE')}>Reconcile Kite</button>
          <button className="btn-ghost" disabled={state.busy} onClick={() => actions.reconcile('COINDCX')}>Reconcile CoinDCX</button>
          <button className="btn-ghost" disabled={state.busy} onClick={() => actions.dailyClose()}>Daily close</button>
          {state.environment === 'simulation' && <ConfirmButton label="Reset simulation" confirmLabel="Erase simulation & restart at ₹10,000" disabled={state.busy} onConfirm={() => actions.reset()} />}
        </div>
        <p className="mt-2 text-xs text-slate-500">Execution mode: <strong>{state.settings?.executionMode === 'auto' ? 'autonomous' : 'manual approval'}</strong>. In manual-approval mode every entry needs you to arm the signal; protective stop/target exits of approved trades always run automatically.</p>
      </Section>
      <Section title="Schedule" className="mt-4">
        <table className="data text-sm"><thead><tr><th>Job</th><th>When</th><th>Idempotency / note</th></tr></thead><tbody>{JOBS.map(([a, b, c]) => <tr key={a}><td>{a}</td><td className="text-xs text-slate-300">{b}</td><td className="font-mono text-[11px] text-slate-400">{c}</td></tr>)}</tbody></table>
      </Section>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Section title="Job log">
          {state.logs.length === 0 ? <Empty>No runs yet.</Empty> : (
            <div className="max-h-[50vh] overflow-auto"><table className="data"><thead><tr><th>Time</th><th>Job</th><th>Status</th><th>Message</th></tr></thead>
              <tbody>{state.logs.slice(0, 200).map((l) => <tr key={l.id}><td className="whitespace-nowrap text-xs text-slate-400">{istTime(l.ts)}</td><td className="text-xs">{l.job}</td><td><StatusPill status={l.status} /></td><td className="text-xs text-slate-400">{l.message}</td></tr>)}</tbody></table></div>
          )}
        </Section>
        <Section title="Reconciliations">
          {state.reconciliations.length === 0 ? <Empty>No reconciliations yet.</Empty> : (
            <div className="max-h-[50vh] overflow-auto"><table className="data"><thead><tr><th>Time</th><th>Venue</th><th>Status</th><th>Message</th></tr></thead>
              <tbody>{state.reconciliations.slice(0, 100).map((r) => <tr key={r.id}><td className="whitespace-nowrap text-xs text-slate-400">{istTime(r.ts)}</td><td>{r.venue}</td><td><StatusPill status={r.status} /></td><td className="text-xs text-slate-400">{r.message}{r.diffs.length > 0 && <ul>{r.diffs.map((d) => <li key={d.field}>{d.field}: ours {String(d.internal)} vs venue {String(d.venue)}</li>)}</ul>}</td></tr>)}</tbody></table></div>
          )}
        </Section>
      </div>
    </>
  );
}

function Autonomy() {
  const { state, actions } = useApp();
  const a = state.autonomy;
  const s = state.settings;
  const [phrase, setPhrase] = useState('');
  const [ticks, setTicks] = useState<Record<number, boolean>>({});
  const [note, setNote] = useState('');
  if (!a || !s) return null;
  const pending = state.system?.pendingSettings?.[state.environment]?.settings.executionMode === 'auto' && s.executionMode !== 'auto';
  const real = state.environment === 'production';
  return (
    <div className="mb-4 grid gap-4 xl:grid-cols-2">
      <Section title="Autonomous trading" right={<StatusPill status={a.ready ? 'ACTIVE' : s.executionMode === 'auto' ? 'BLOCKED' : 'OFF'} />}>
        <p className="text-sm text-slate-300">{a.ready
          ? 'The engine finds setups, arms them, places orders on the confirmed entry, manages stops and exits, and writes the journal — without asking you per trade. Every order still passes the risk engine.'
          : 'Off. Signals wait for you to arm them.'}</p>
        {a.blockers.length > 0 && <ul className="mt-2 space-y-0.5 text-xs text-amber-200">{a.blockers.map((b) => <li key={b}>• {b}</li>)}</ul>}
        {pending && <p className="mt-2 text-xs text-sky-300">Consent recorded — autonomous mode starts on {state.system?.pendingSettings?.[state.environment]?.effectiveDate}.</p>}
        {!s.autonomousConsentAt ? (
          <div className="mt-3 rounded-lg border border-rose-900 bg-rose-950/30 p-3">
            <p className="text-xs text-rose-200">{real ? 'REAL MONEY. ' : ''}You are allowing the engine to place {real ? 'real-money ' : ''}orders by itself. Losses are possible on any day; no software can promise daily profit, and the 10% figure is only an aspiration. You can revoke this at any time, instantly. Type exactly: <span className="font-mono text-rose-100">{AUTONOMY_PHRASE}</span></p>
            <input className="input mt-2" value={phrase} onChange={(e) => setPhrase(e.target.value)} />
            <button className="btn-danger mt-2" disabled={phrase !== AUTONOMY_PHRASE || state.busy} onClick={() => { actions.grantAutonomy(phrase); setPhrase(''); }}>Authorise autonomous trading</button>
          </div>
        ) : (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-400">
            Consent given {istTime(s.autonomousConsentAt)}.
            <ConfirmButton label="Revoke autonomy now" confirmLabel="Yes — back to manual approval" className="btn-danger" disabled={state.busy} onConfirm={() => actions.revokeAutonomy('Owner revoked from the dashboard')} />
          </div>
        )}
      </Section>
      <Section title="Daily 1-minute check-in" right={<StatusPill status={a.checkedInToday ? 'DONE' : 'PENDING'} />}>
        <p className="text-xs text-slate-400">Four prop-desk checks only a person can answer. {real ? 'Real-money autonomy runs only on days you complete this; ' : ''}if one is not true today, do not trade today.</p>
        <div className="mt-2 space-y-1">{CHECKIN_ITEMS.map((id) => {
          const text = FINAL_CHECK.find((x) => x[0] === id)?.[2] ?? `Item ${id}`;
          return <label key={id} className="flex items-center gap-2 text-sm text-slate-200"><input type="checkbox" checked={!!ticks[id]} onChange={(e) => setTicks({ ...ticks, [id]: e.target.checked })} />{text}</label>;
        })}</div>
        <input className="input mt-2" placeholder="Note (optional): today's events, e.g. RBI policy 10:00" value={note} onChange={(e) => setNote(e.target.value)} />
        <button className="btn-primary mt-2" disabled={state.busy || !CHECKIN_ITEMS.every((id) => ticks[id])} onClick={() => actions.dailyCheckIn(ticks, note || undefined)}>Save today's check-in</button>
      </Section>
    </div>
  );
}

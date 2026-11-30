import { useEffect, useMemo, useState } from 'react';
import { useApp } from '../runtime/AppContext.tsx';
import { NotConnected, PageHeader, Section } from '../components/ui.tsx';
import { defaultStrategy, RISK_CONFIRMATION_PHRASE, strategyLoosenings, TRADABLE_TIMEFRAMES, validateSettings } from '@core/settings.ts';
import { SECTOR_INDEX } from '@core/instruments.ts';
import { HTF_OF } from '@core/signals.ts';
import type { StrategyProfile, StrategySettings, Timeframe } from '@core/types.ts';

type Draft = Pick<StrategySettings, 'stockTimeframe' | 'cryptoTimeframe' | 'equityPriceMin' | 'equityPriceMax'> & { strategy: StrategyProfile };

const PRESETS: { name: string; note: string; apply: (d: Draft) => Draft }[] = [
  { name: 'Rulebook default', note: 'The prop-desk rules as written: break-confirm entries, 4-touch build-ups, target exits, 3 trades a day.', apply: (d) => ({ ...d, stockTimeframe: '15m', cryptoTimeframe: '1h', strategy: { ...defaultStrategy(), universe: d.strategy.universe } }) },
  { name: 'Fewer, stronger setups', note: 'Stricter filters: 5 touches, 75% dominance, 3 sustained closes, 2 trades a day, breakeven after 1R.', apply: (d) => ({ ...d, strategy: { ...d.strategy, minBuildUpTouches: 5, minDominancePct: 75, sustainCloses: 3, maxTradesPerDay: 2, maxOpenPositions: 2, exitMode: 'breakeven_after_1r' } }) },
  { name: 'More active', note: 'Pullback entries, trailing exits, up to 5 trades and 4 positions. More trades also means more costs and more losing trades — not more profit by itself.', apply: (d) => ({ ...d, strategy: { ...d.strategy, entryMode: 'pullback_limit', exitMode: 'trail_1r', maxTradesPerDay: 5, maxOpenPositions: 4, tradingWindow: { start: '09:20', end: '15:10' } } }) },
];

const SECTORS = Object.keys(SECTOR_INDEX).filter((k) => k !== 'CRYPTO');

function fromSettings(s: StrategySettings): Draft {
  return { stockTimeframe: s.stockTimeframe, cryptoTimeframe: s.cryptoTimeframe, equityPriceMin: s.equityPriceMin, equityPriceMax: s.equityPriceMax, strategy: structuredClone(s.strategy) };
}

export function StrategyPage() {
  const { state, actions } = useApp();
  const s = state.settings;
  const [d, setD] = useState<Draft | undefined>(s ? fromSettings(s) : undefined);
  const [phrase, setPhrase] = useState('');
  const [symbolsText, setSymbolsText] = useState('');
  useEffect(() => { if (s && !d) { setD(fromSettings(s)); } }, [s, d]);
  useEffect(() => { if (d) setSymbolsText(d.strategy.universe.symbols.join(', ')); }, [d?.strategy.universe.symbols.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const errors = useMemo(() => (s && d ? validateSettings({ ...s, ...d }) : []), [s, d]);
  if (!state.connected || !s || !d) return <><PageHeader title="Strategy" /><NotConnected env={state.environment} /></>;

  const st = d.strategy;
  const set = (p: Partial<StrategyProfile>) => setD({ ...d, strategy: { ...st, ...p } });
  const num = (k: keyof StrategyProfile, label: string, step = 1, hint?: string) => (
    <label className="text-xs text-slate-400">{label}{hint && <span className="text-slate-600"> ({hint})</span>}
      <input className="input mt-0.5" type="number" step={step} value={String(st[k])} onChange={(e) => set({ [k]: Number(e.target.value) } as Partial<StrategyProfile>)} />
    </label>
  );
  const patch: Partial<StrategySettings> = {};
  if (JSON.stringify(st) !== JSON.stringify(s.strategy)) patch.strategy = st;
  for (const k of ['stockTimeframe', 'cryptoTimeframe', 'equityPriceMin', 'equityPriceMax'] as const) if (d[k] !== s[k]) (patch as Record<string, unknown>)[k] = d[k];
  const loosen = [...strategyLoosenings(s.strategy, st), ...(d.equityPriceMax > s.equityPriceMax || d.equityPriceMin < s.equityPriceMin ? ['price band'] : [])];
  const changed = Object.keys(patch).length > 0;
  const htf = (tf: Timeframe) => st.htfOverride ?? HTF_OF[tf];

  return (
    <>
      <PageHeader title="Strategy" subtitle="How the engine finds and trades setups — every option is yours. The prop-desk rules that protect capital (stop on every entry, no averaging down, no revenge trades, risk limits) cannot be switched off. Changes that make trading looser start on the next trading day." />
      <div className="mb-4 grid gap-2 md:grid-cols-3">
        {PRESETS.map((p) => (
          <button key={p.name} className="rounded-lg border border-ink-700 bg-ink-850 p-3 text-left hover:border-ink-500" onClick={() => setD(p.apply(d))}>
            <div className="text-sm font-medium text-slate-100">{p.name}</div>
            <div className="mt-1 text-xs text-slate-400">{p.note}</div>
          </button>
        ))}
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <Section title="Timeframes">
          <div className="grid gap-2 sm:grid-cols-3">
            <label className="text-xs text-slate-400">Stocks trade on
              <select className="input mt-0.5" value={d.stockTimeframe} onChange={(e) => setD({ ...d, stockTimeframe: e.target.value as Timeframe })}>{TRADABLE_TIMEFRAMES.map((t) => <option key={t}>{t}</option>)}</select>
            </label>
            <label className="text-xs text-slate-400">Crypto trades on
              <select className="input mt-0.5" value={d.cryptoTimeframe} onChange={(e) => setD({ ...d, cryptoTimeframe: e.target.value as Timeframe })}>{TRADABLE_TIMEFRAMES.map((t) => <option key={t}>{t}</option>)}</select>
            </label>
            <label className="text-xs text-slate-400">Territory (higher) timeframe
              <select className="input mt-0.5" value={st.htfOverride ?? ''} onChange={(e) => set({ htfOverride: (e.target.value || undefined) as Timeframe | undefined })}>
                <option value="">Rulebook: one above ({HTF_OF[d.stockTimeframe]} / {HTF_OF[d.cryptoTimeframe]})</option>
                {(['30m', '1h', '4h', '1d', '1w'] as Timeframe[]).map((t) => <option key={t}>{t}</option>)}
              </select>
            </label>
          </div>
          <p className="mt-2 text-xs text-slate-500">Stocks: signals on every closed {d.stockTimeframe} bar, territory read on {htf(d.stockTimeframe)}. Crypto: {d.cryptoTimeframe} with territory on {htf(d.cryptoTimeframe)}. Never below 5 minutes (prop-desk rule).</p>
        </Section>

        <Section title="How to enter">
          <div className="flex flex-wrap gap-3 text-sm">
            {([['break_confirm', 'Break confirmation', 'Buy only after a candle closes above the build-up (safer, fewer fills)'], ['pullback_limit', 'Pullback limit', 'Resting limit in the lower quarter of the build-up (better price, more failed setups)']] as const).map(([v, l, n]) => (
              <label key={v} className={`flex-1 cursor-pointer rounded-lg border p-2 ${st.entryMode === v ? 'border-sky-600 bg-sky-950/40' : 'border-ink-700'}`}>
                <input type="radio" className="mr-2" checked={st.entryMode === v} onChange={() => set({ entryMode: v })} />{l}<div className="mt-1 text-xs text-slate-400">{n}</div>
              </label>
            ))}
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-3">
            {num('minBuildUpTouches', 'Build-up touches', 1, 'min 4')}
            {num('sustainCloses', 'HTF closes beyond breach', 1, '1–3')}
            {num('minDominancePct', "Buyers' dominance %", 1, '50–95')}
            {num('stopBufferAtr', 'Stop buffer (× ATR)', 0.05)}
            {num('maxChaseAtr', 'Never chase above (× ATR)', 0.05)}
            {num('triggerExpiryBars', 'Armed signal expires after (bars)')}
          </div>
          <label className="mt-3 flex items-center gap-2 text-xs text-slate-300"><input type="checkbox" checked={st.requireSectorAlignment} onChange={(e) => set({ requireSectorAlignment: e.target.checked })} />Stock must not be against its sector index (rulebook — keep on unless you have no sector data)</label>
        </Section>

        <Section title="How to exit">
          <div className="grid gap-2 sm:grid-cols-3">
            {([['target', 'Price-action target', 'Stop and target stay where planned'], ['breakeven_after_1r', 'Breakeven after 1R', 'Once price moves 1R in favour, stop goes to entry + costs'], ['trail_1r', 'Trail by 1R', 'After 1R, stop follows the high, 1R below it']] as const).map(([v, l, n]) => (
              <label key={v} className={`cursor-pointer rounded-lg border p-2 text-sm ${st.exitMode === v ? 'border-sky-600 bg-sky-950/40' : 'border-ink-700'}`}>
                <input type="radio" className="mr-2" checked={st.exitMode === v} onChange={() => set({ exitMode: v })} />{l}<div className="mt-1 text-xs text-slate-400">{n}</div>
              </label>
            ))}
          </div>
          <p className="mt-2 text-xs text-slate-500">Stops are only ever raised, never lowered. The price-action target always stays as the take-profit.</p>
        </Section>

        <Section title="When and how much">
          <div className="grid gap-2 sm:grid-cols-4">
            <label className="text-xs text-slate-400">Entries from (IST)<input className="input mt-0.5" type="time" value={st.tradingWindow.start} onChange={(e) => set({ tradingWindow: { ...st.tradingWindow, start: e.target.value } })} /></label>
            <label className="text-xs text-slate-400">Entries until (IST)<input className="input mt-0.5" type="time" value={st.tradingWindow.end} onChange={(e) => set({ tradingWindow: { ...st.tradingWindow, end: e.target.value } })} /></label>
            {num('maxTradesPerDay', 'Max trades / day')}
            {num('maxOpenPositions', 'Max open positions')}
          </div>
          <p className="mt-2 text-xs text-slate-500">Exits are never blocked by the window. Per-trade risk, daily/weekly loss stops and exposure are in Settings → Risk.</p>
        </Section>

        <Section title="What to trade" className="xl:col-span-2">
          <div className="flex flex-wrap gap-4 text-xs text-slate-300">
            <label className="flex items-center gap-2"><input type="checkbox" checked={st.scanStocks} onChange={(e) => set({ scanStocks: e.target.checked })} />Indian stocks (NSE, cash delivery)</label>
            <label className="flex items-center gap-2"><input type="checkbox" checked={st.scanCrypto} onChange={(e) => set({ scanCrypto: e.target.checked })} />Crypto spot (INR)</label>
          </div>
          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            <div>
              <div className="label">Stock universe</div>
              <div className="mt-1 flex flex-wrap gap-2 text-sm">
                {([['watchlist', 'My watchlist'], ['all_nse_in_band', 'All NSE stocks in my price band']] as const).map(([v, l]) => (
                  <label key={v} className={`cursor-pointer rounded-lg border px-2 py-1 ${st.universe.mode === v ? 'border-sky-600 bg-sky-950/40' : 'border-ink-700'}`}><input type="radio" className="mr-2" checked={st.universe.mode === v} onChange={() => set({ universe: { ...st.universe, mode: v } })} />{l}</label>
                ))}
              </div>
              {st.universe.mode === 'watchlist' ? (
                <label className="mt-2 block text-xs text-slate-400">Symbols (comma-separated NSE trading symbols; empty = all loaded instruments)
                  <textarea className="input mt-0.5 h-20 font-mono" value={symbolsText} onChange={(e) => setSymbolsText(e.target.value)} onBlur={() => set({ universe: { ...st.universe, symbols: [...new Set(symbolsText.toUpperCase().split(/[\s,]+/).filter(Boolean))] } })} />
                </label>
              ) : (
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  <label className="text-xs text-slate-400">Max stocks to scan<input className="input mt-0.5" type="number" value={st.universe.maxSymbols} onChange={(e) => set({ universe: { ...st.universe, maxSymbols: Number(e.target.value) } })} /></label>
                  <label className="text-xs text-slate-400">Min avg daily volume (shares)<input className="input mt-0.5" type="number" value={st.universe.minAvgDailyVolume} onChange={(e) => set({ universe: { ...st.universe, minAvgDailyVolume: Number(e.target.value) } })} /></label>
                  <p className="text-xs text-slate-500 sm:col-span-2">The worker loads every NSE equity from the Kite instrument list, keeps those inside the price band with enough volume, most liquid first. Kite's historical-data rate limit means the first selection takes several minutes each morning.</p>
                </div>
              )}
              <div className="mt-2 grid grid-cols-2 gap-2">
                <label className="text-xs text-slate-400">Price band from ₹<input className="input mt-0.5" type="number" value={d.equityPriceMin} onChange={(e) => setD({ ...d, equityPriceMin: Number(e.target.value) })} /></label>
                <label className="text-xs text-slate-400">to ₹<input className="input mt-0.5" type="number" value={d.equityPriceMax} onChange={(e) => setD({ ...d, equityPriceMax: Number(e.target.value) })} /></label>
              </div>
            </div>
            <div>
              <div className="label">Allowed sectors (none ticked = all)</div>
              <div className="mt-1 grid grid-cols-2 gap-1 sm:grid-cols-3">
                {SECTORS.map((x) => (
                  <label key={x} className="flex items-center gap-2 text-xs text-slate-300"><input type="checkbox" checked={st.allowedSectors.includes(x)} onChange={(e) => set({ allowedSectors: e.target.checked ? [...st.allowedSectors, x] : st.allowedSectors.filter((y) => y !== x) })} />{x.replace('_', ' ')}</label>
                ))}
              </div>
              <p className="mt-2 text-xs text-slate-500">Stocks outside the seed list need a sector map on the worker (SECTOR_MAP_FILE) for sector checks; see the deployment checklist.</p>
            </div>
          </div>
        </Section>
      </div>

      <div className="sticky bottom-0 mt-4 rounded-lg border border-ink-600 bg-ink-900/95 p-3 backdrop-blur">
        {errors.length > 0 && <ul className="mb-2 text-xs text-rose-300">{errors.map((e) => <li key={e}>• {e}</li>)}</ul>}
        {changed && loosen.length > 0 && <p className="mb-2 text-xs text-amber-300">Looser: {loosen.join(', ')} — saved now, effective from the next trading day.</p>}
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-[16rem] flex-1 text-xs text-slate-400">Type exactly: <span className="font-mono text-slate-200">{RISK_CONFIRMATION_PHRASE}</span>
            <input className="input mt-0.5" value={phrase} onChange={(e) => setPhrase(e.target.value)} />
          </label>
          <button className="btn-ghost" disabled={!changed || state.busy} onClick={() => { setD(fromSettings(s)); setPhrase(''); }}>Discard</button>
          <button className="btn-primary" disabled={!changed || errors.length > 0 || phrase !== RISK_CONFIRMATION_PHRASE || state.busy} onClick={async () => { const r = await actions.changeSettings(patch, phrase); if (r?.ok) { setPhrase(''); setD(undefined); } }}>Save strategy</button>
        </div>
      </div>
    </>
  );
}

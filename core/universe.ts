// Which symbols the signal engine scans. Two modes, both owner-chosen in Strategy settings:
// - watchlist: the owner's list (or, if empty, every loaded instrument);
// - all_nse_in_band: every NSE cash equity whose price is inside the prop-desk band and whose
//   average daily volume clears the liquidity floor, most liquid first, capped at maxSymbols.
// Pure and deterministic; the worker feeds it the instrument dump, last prices and volumes.

import type { StrategySettings } from './types.ts';

export interface UniverseCandidate { symbol: string; ltp?: number; avgDailyVolume?: number }
export interface UniverseResult { symbols: string[]; excluded: { symbol: string; reason: string }[] }

export function isIndexSymbol(symbol: string) { return /^NIFTY( |$)/.test(symbol) || symbol === 'SENSEX'; }

export function selectUniverse(cands: UniverseCandidate[], s: Pick<StrategySettings, 'equityPriceMin' | 'equityPriceMax' | 'strategy'>): UniverseResult {
  const u = s.strategy.universe;
  const excluded: UniverseResult['excluded'] = [];
  const pool = cands.filter((c) => {
    if (isIndexSymbol(c.symbol)) { excluded.push({ symbol: c.symbol, reason: 'index (used for territory, not traded)' }); return false; }
    return true;
  });
  if (u.mode === 'watchlist') {
    if (u.symbols.length === 0) return { symbols: pool.map((c) => c.symbol), excluded };
    const have = new Set(pool.map((c) => c.symbol));
    for (const sym of u.symbols) if (!have.has(sym)) excluded.push({ symbol: sym, reason: 'not in the loaded instrument list' });
    return { symbols: u.symbols.filter((x) => have.has(x)), excluded };
  }
  const ok: UniverseCandidate[] = [];
  for (const c of pool) {
    if (c.ltp === undefined) { excluded.push({ symbol: c.symbol, reason: 'no last price yet' }); continue; }
    if (c.ltp < s.equityPriceMin || c.ltp > s.equityPriceMax) { excluded.push({ symbol: c.symbol, reason: `price ₹${c.ltp} outside ₹${s.equityPriceMin}–₹${s.equityPriceMax}` }); continue; }
    if ((c.avgDailyVolume ?? 0) < u.minAvgDailyVolume) { excluded.push({ symbol: c.symbol, reason: `avg daily volume ${c.avgDailyVolume ?? 0} < ${u.minAvgDailyVolume}` }); continue; }
    ok.push(c);
  }
  ok.sort((a, b) => (b.avgDailyVolume ?? 0) - (a.avgDailyVolume ?? 0) || a.symbol.localeCompare(b.symbol));
  for (const c of ok.slice(u.maxSymbols)) excluded.push({ symbol: c.symbol, reason: `beyond the ${u.maxSymbols} most liquid` });
  return { symbols: ok.slice(0, u.maxSymbols).map((c) => c.symbol), excluded };
}

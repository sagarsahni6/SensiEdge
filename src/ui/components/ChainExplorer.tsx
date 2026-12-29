import { useMemo, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import type { ActionSide, OptionContract, OptionType } from '../../types/market';
import type { StrategyLeg } from '../../types/strategy';
import { fmtCompactIn } from '../utils/format';

type StrikeFilterMode = 'all' | 'liquid' | 'unblocked';
type SortKey = 'strike' | 'ceOi' | 'peOi' | 'iv';

export function ChainExplorer() {
  const hub = useAppStore((s) => s.hub);
  const builderLegs = useAppStore((s) => s.builderLegs);
  const setBuilderLegs = useAppStore((s) => s.setBuilderLegs);
  const setToast = useAppStore((s) => s.setToast);
  const setActiveTab = useAppStore((s) => s.setActiveTab);

  const market = getActiveMarket(hub);
  const expiries = market ? Object.keys(market.chains).sort() : [];
  const [selectedExp, setSelectedExp] = useState('');
  const [windowSize, setWindowSize] = useState<number>(12);
  const [filterMode, setFilterMode] = useState<StrikeFilterMode>('all');
  const [sortBy, setSortBy] = useState<SortKey>('strike');

  const activeExp = selectedExp && market?.chains[selectedExp] ? selectedExp : market?.selectedExpiry ?? expiries[0] ?? '';
  const chain = activeExp && market ? market.chains[activeExp] : undefined;
  const spot = market?.spotPrice?.value ?? chain?.futurePrice ?? 0;

  const { rows, maxOi } = useMemo(() => {
    if (!chain) return { rows: [], maxOi: 1 };
    const strikes = Array.from(
      new Set([...Object.keys(chain.calls).map(Number), ...Object.keys(chain.puts).map(Number)]),
    ).sort((a, b) => a - b);

    let list = strikes.map((strike) => ({
      strike,
      ce: chain.calls[strike],
      pe: chain.puts[strike],
      isAtm: strike === chain.atmStrike,
    }));

    if (windowSize > 0 && list.length > windowSize * 2 + 1) {
      const foundIdx = list.findIndex((r) => r.strike >= (chain.atmStrike || spot));
      const atmIdx = foundIdx >= 0 ? foundIdx : list.length - 1;
      list = list.slice(Math.max(0, atmIdx - windowSize), Math.min(list.length, atmIdx + windowSize + 1));
    }

    if (filterMode === 'liquid') {
      list = list.filter((r) => (r.ce?.isLiquid ?? false) || (r.pe?.isLiquid ?? false));
    } else if (filterMode === 'unblocked') {
      list = list.filter((r) => !r.ce?.isBlocked && !r.pe?.isBlocked);
    }

    const peakOi = Math.max(1, ...list.flatMap((r) => [r.ce?.oi ?? 0, r.pe?.oi ?? 0]));

    if (sortBy === 'ceOi') list.sort((a, b) => (b.ce?.oi ?? 0) - (a.ce?.oi ?? 0));
    else if (sortBy === 'peOi') list.sort((a, b) => (b.pe?.oi ?? 0) - (a.pe?.oi ?? 0));
    else if (sortBy === 'iv') {
      list.sort((a, b) => (b.ce?.iv ?? b.pe?.iv ?? 0) - (a.ce?.iv ?? a.pe?.iv ?? 0));
    }

    return { rows: list, maxOi: peakOi };
  }, [chain, windowSize, filterMode, sortBy, spot]);

  if (!market || !chain) {
    return <div className="card empty-state">Load a Sensibull Option Chain tab to explore strikes.</div>;
  }

  const addLeg = (contract: OptionContract | undefined, side: OptionType, action: ActionSide) => {
    if (!contract) return;
    if (!(contract.lotSize > 0) || (contract.iv ?? chain.atmIv) == null) {
      setToast('Contract unavailable (missing lot size or IV; not guessed).');
      return;
    }
    const leg: StrategyLeg = {
      id: `${contract.expiry}-${contract.strike}-${side}-${action}-${Date.now()}`,
      underlying: contract.underlying,
      expiry: contract.expiry,
      expiryLabel: contract.expiryLabel,
      strike: contract.strike,
      optionType: side,
      action,
      lots: 1,
      lotSize: contract.lotSize,
      entryPrice: contract.ltp,
      currentLtp: contract.ltp,
      iv: (contract.iv ?? chain.atmIv) as number,
      ivSource: contract.iv != null ? 'MARKET' : 'ASSUMED',
      forwardPrice: chain.futurePrice || spot,
      tradingsymbol: contract.tradingsymbol,
      oi: contract.oi,
      volume: contract.volume,
      isLiquid: contract.isLiquid,
      warnings: contract.liquidityWarnings,
    };
    setBuilderLegs([...builderLegs, leg]);
    setToast(`Added ${action} ${contract.strike}${side} @ ₹${contract.ltp.toFixed(1)} to Builder.`);
  };

  const refreshBlocked = () => {
    try {
      chrome.runtime?.sendMessage?.({ type: 'FETCH_BLOCKED_STRIKES' }, (resp) => {
        if (chrome.runtime?.lastError) {
          setToast(chrome.runtime.lastError.message ?? 'Could not reach extension worker.');
          return;
        }
        if (resp?.ok) setToast('Synced broker blocked strikes.');
        else setToast(resp?.error ?? 'Could not fetch blocked strikes.');
      });
    } catch { /* outside extension */ }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div className="card">
        <div className="card-title">
          <span>Option Chain Explorer ({market.underlying})</span>
          <div style={{ display: 'flex', gap: 4 }}>
            <button className="btn btn-xs" onClick={refreshBlocked} title="Fetch broker blocked/OI-restricted strikes">
              <ShieldAlert size={11} /> Blocked
            </button>
            <button className="btn btn-xs btn-primary" onClick={() => setActiveTab('builder')}>
              Builder ({builderLegs.length})
            </button>
          </div>
        </div>

        <div className="grid-3" style={{ gap: 5 }}>
          <select aria-label="Option chain expiry" value={activeExp} onChange={(e) => setSelectedExp(e.target.value)}>
            {expiries.map((e) => (
              <option key={e} value={e}>{market.chains[e].expiryLabel ?? e}</option>
            ))}
          </select>
          <select aria-label="Strike window around ATM" value={windowSize} onChange={(e) => setWindowSize(Number(e.target.value))}>
            <option value={8}>ATM ± 8</option>
            <option value={12}>ATM ± 12</option>
            <option value={20}>ATM ± 20</option>
            <option value={0}>All</option>
          </select>
          <select aria-label="Sort option chain rows" value={sortBy} onChange={(e) => setSortBy(e.target.value as SortKey)}>
            <option value="strike">Sort: Strike</option>
            <option value="ceOi">Sort: Call OI</option>
            <option value="peOi">Sort: Put OI</option>
            <option value="iv">Sort: IV</option>
          </select>
        </div>

        <div className="chip-grid" style={{ marginTop: 6 }}>
          {(['all', 'liquid', 'unblocked'] as StrikeFilterMode[]).map((m) => (
            <button key={m} className={`chip ${filterMode === m ? 'active' : ''}`} onClick={() => setFilterMode(m)}>
              {m === 'all' ? 'All' : m === 'liquid' ? 'Liquid Only' : 'Unblocked'}
            </button>
          ))}
        </div>
      </div>

      <div className="card" style={{ padding: 4, overflowX: 'auto' }}>
        <table className="table mono" style={{ fontSize: 10 }}>
          <thead>
            <tr>
              <th>CE OI</th>
              <th>CE LTP</th>
              <th style={{ textAlign: 'center' }}>Strike</th>
              <th style={{ textAlign: 'center' }}>IV%</th>
              <th>PE LTP</th>
              <th style={{ textAlign: 'right' }}>PE OI</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ strike, ce, pe, isAtm }) => {
              const ceBarW = Math.min(100, ((ce?.oi ?? 0) / maxOi) * 100);
              const peBarW = Math.min(100, ((pe?.oi ?? 0) / maxOi) * 100);
              return (
                <tr key={strike} style={isAtm ? { background: 'var(--accent-dim)' } : undefined}>
                  <td style={{ position: 'relative', minWidth: 52 }}>
                    <div
                      style={{
                        position: 'absolute',
                        right: 0,
                        top: 2,
                        bottom: 2,
                        width: `${ceBarW}%`,
                        background: 'rgba(248,113,113,0.18)',
                        pointerEvents: 'none',
                      }}
                    />
                    <span style={{ position: 'relative' }}>{fmtCompactIn(ce?.oi)}</span>
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {ce ? (
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <span>{ce.ltp.toFixed(1)}</span>
                        <button className="btn btn-xs" style={{ padding: '0 3px', fontSize: 9, color: 'var(--bull)' }} aria-label={`Add buy call ${ce.strike} to builder`} onClick={() => addLeg(ce, 'CE', 'BUY')}>B</button>
                        <button className="btn btn-xs" style={{ padding: '0 3px', fontSize: 9, color: 'var(--bear)' }} aria-label={`Add sell call ${ce.strike} to builder`} onClick={() => addLeg(ce, 'CE', 'SELL')}>S</button>
                      </div>
                    ) : '—'}
                  </td>
                  <td style={{ textAlign: 'center', fontWeight: 700, whiteSpace: 'nowrap' }}>
                    {strike}
                    {(ce?.isBlocked || pe?.isBlocked) && (
                      <span className="tag bear" style={{ marginLeft: 3, fontSize: 8 }}>BLK</span>
                    )}
                  </td>
                  <td style={{ textAlign: 'center' }} className="muted">
                    {ce?.iv ? (ce.iv * 100).toFixed(1) : pe?.iv ? (pe.iv * 100).toFixed(1) : '—'}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {pe ? (
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <button className="btn btn-xs" style={{ padding: '0 3px', fontSize: 9, color: 'var(--bull)' }} aria-label={`Add buy put ${pe.strike} to builder`} onClick={() => addLeg(pe, 'PE', 'BUY')}>B</button>
                        <button className="btn btn-xs" style={{ padding: '0 3px', fontSize: 9, color: 'var(--bear)' }} aria-label={`Add sell put ${pe.strike} to builder`} onClick={() => addLeg(pe, 'PE', 'SELL')}>S</button>
                        <span>{pe.ltp.toFixed(1)}</span>
                      </div>
                    ) : '—'}
                  </td>
                  <td style={{ position: 'relative', textAlign: 'right', minWidth: 52 }}>
                    <div
                      style={{
                        position: 'absolute',
                        left: 0,
                        top: 2,
                        bottom: 2,
                        width: `${peBarW}%`,
                        background: 'rgba(16,217,138,0.18)',
                        pointerEvents: 'none',
                      }}
                    />
                    <span style={{ position: 'relative' }}>{fmtCompactIn(pe?.oi)}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

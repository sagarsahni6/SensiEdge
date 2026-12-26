import { useEffect, useMemo, useRef, useState } from 'react';
import { Radar, Square } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { scoreUnderlyingOpportunity } from '../../engine/opportunity-ranker';
import { predictGammaBlast } from '../../engine/gamma-blast';
import { rankGlobalTopStrategies } from '../../engine/global-ranking';
import { fmtInr } from '../utils/format';
import { autoOpenSummary, ensurePages } from '../auto-open-client';

type Scope = 'indices' | 'all';

export function ScannerView() {
  const hub = useAppStore((s) => s.hub);
  const settings = useAppStore((s) => s.settings);
  const watchlist = useAppStore((s) => s.watchlist);
  const filters = useAppStore((s) => s.filters);
  const sizingConfig = useAppStore((s) => s.sizingConfig);
  const setActiveUnderlying = useAppStore((s) => s.setActiveUnderlying);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setToast = useAppStore((s) => s.setToast);
  const autoOpenStatus = useAppStore((s) => s.autoOpenStatus);
  const [ensureNote, setEnsureNote] = useState('');

  const [scope, setScope] = useState<Scope>('indices');
  const [autoOpenTargets, setAutoOpenTargets] = useState(true);
  const [keepSeparateTabs, setKeepSeparateTabs] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0, current: '' });
  const cancelRef = useRef(false);
  const [failures, setFailures] = useState<Array<{ symbol: string; reason: string }>>([]);
  const [cacheHits, setCacheHits] = useState(0);
  const [rolling, setRolling] = useState(false);
  const rollingRef = useRef(false);
  // Rolling near-real-time cycle: rescan (cache-respecting, polite pacing)
  // every 60s while enabled; ranking updates live as symbols arrive via hub.
  useEffect(() => {
    rollingRef.current = rolling;
    if (!rolling) return;
    let alive = true;
    const cycle = async () => {
      while (alive && rollingRef.current) {
        await startScanRef.current();
        for (let i = 0; i < 60 && alive && rollingRef.current; i++) {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    };
    void cycle();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rolling]);

  const rows = useMemo(() => {
    if (!hub) return [];
    return Object.values(hub.underlyings)
      .map((m) => {
        const opp = scoreUnderlyingOpportunity(m, settings.pricing, watchlist.eventFlags);
        if (!opp) return null;
        const gb = predictGammaBlast(m, [], settings.pricing, settings.charges, settings.margin);
        return { opp, blastScore: gb?.blastScore ?? 0, blastPhase: gb?.phase ?? 'DORMANT' };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.opp.score - a.opp.score);
  }, [hub, settings, watchlist.eventFlags]);

  const globalTop = useMemo(() => {
    if (!hub) return null;
    return rankGlobalTopStrategies({
      underlyings: hub.underlyings,
      baseFilters: {
        ...filters,
        freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec,
        maxSpreadPct: settings.profit.maxSpreadPct,
        maxQuoteAgeSec: settings.profit.maxQuoteAgeSec,
      },
      pricing: settings.pricing,
      charges: settings.charges,
      margin: settings.margin,
      capital: sizingConfig.accountCapital,
      eventFlags: watchlist.eventFlags,
      topN: 5,
    });
  }, [hub, filters, settings, sizingConfig.accountCapital, watchlist.eventFlags]);

  const scanSymbols =
    scope === 'indices' ? watchlist.indices : Array.from(new Set([...watchlist.indices, ...watchlist.stocks]));
  const enabledCorePages =
    Number(settings.profit.autoOpen.optionChain) +
    Number(settings.profit.autoOpen.liveCharts) +
    Number(settings.profit.autoOpen.openInterest);
  const autoOpenActive = autoOpenTargets && settings.profit.autoOpen.mode !== 'off' && enabledCorePages > 0;
  const estSeconds = autoOpenActive
    ? keepSeparateTabs
      ? Math.round(scanSymbols.length * 1.4)
      : Math.round(scanSymbols.length * 7.5)
    : Math.round(scanSymbols.length * 0.5 + scanSymbols.length * 0.7);

  const startScanRef = useRef<() => Promise<void>>(async () => {});
  const startScan = async () => {
    const symbols =
      scope === 'indices'
        ? watchlist.indices
        : Array.from(new Set([...watchlist.indices, ...watchlist.stocks]));

    if (autoOpenActive && keepSeparateTabs && symbols.length * enabledCorePages > 12) {
      const totalTabs = symbols.length * enabledCorePages;
      const confirmed = window.confirm(
        `Keep separate tabs will open up to ${totalTabs} background Sensibull tabs (${symbols.length} symbols × ${enabledCorePages} pages), which can use heavy RAM or slow Chrome.\n\nPress OK to continue, or Cancel to switch to Rotate managed tabs.`,
      );
      if (!confirmed) return;
    }

    cancelRef.current = false;
    // Auto-open important pages first (mode/cooldown in SW); wait bounded
    // time for LIVE capture only when nothing is loaded yet.
    const loadedCount = Object.keys(useAppStore.getState().hub?.underlyings ?? {}).length;
    setEnsureNote(loadedCount === 0 ? 'Opening important pages… waiting for LIVE…' : 'Checking important pages…');
    const ensured = await ensurePages({
      trigger: 'scan',
      waitForLiveMs: loadedCount === 0 ? 18_000 : 0,
    });
    setEnsureNote(ensured?.message ?? '');
    if (cancelRef.current) { setEnsureNote('Scan cancelled.'); return; }
    const scanStartedAt = Date.now();
    setFailures([]);
    setCacheHits(0);
    setIsScanning(true);
    setProgress({ done: 0, total: symbols.length, current: symbols[0] ?? '' });
    useAppStore.getState().setScanProgress({ scanning: true, done: 0, total: symbols.length });
    try { void chrome.storage?.local?.set?.({ 'sensiedge-scan-progress': { scanning: true, done: 0, total: symbols.length, updatedAt: Date.now() }, 'sensiedge-scan-cancel': 0 }); } catch { /* ignore */ }
    let okCount = 0;

    for (let i = 0; i < symbols.length; i++) {
      if (cancelRef.current) break;
      const sym = symbols[i];
      setProgress({ done: i, total: symbols.length, current: sym });
      useAppStore.getState().setScanProgress({ scanning: true, done: i, total: symbols.length });
      try {
        void chrome.storage?.local?.set?.({ 'sensiedge-scan-progress': { scanning: true, done: i, total: symbols.length, updatedAt: Date.now() } });
        const cancelRes = await chrome.storage?.local?.get?.('sensiedge-scan-cancel');
        if (Number(cancelRes?.['sensiedge-scan-cancel'] ?? 0) > scanStartedAt) cancelRef.current = true;
      } catch { /* ignore */ }
      if (cancelRef.current) break;

      // Skip symbols refreshed within the last 5 minutes only if they already hold API/WS chains
      // (and fresh chart metrics when auto-opening target pages in rotate mode).
      const existing = useAppStore.getState().hub?.underlyings[sym];
      const hasApiChain = existing ? Object.values(existing.chains).some((c) => c.source !== 'DOM') : false;
      const hasMetrics = Boolean(
        existing &&
          (existing.metrics.ivp || existing.metrics.pcr || existing.metrics.maxPain),
      );
      const fresh =
        existing &&
        Date.now() - existing.lastUpdatedAt < 5 * 60_000 &&
        hasApiChain &&
        (!autoOpenActive || keepSeparateTabs || hasMetrics);

      if (fresh && scope === 'all' && !(autoOpenActive && keepSeparateTabs)) {
        okCount += 1;
        setCacheHits((c) => c + 1);
        continue;
      }

      if (autoOpenActive) {
        setEnsureNote(
          keepSeparateTabs
            ? `Opening background tab(s) for ${sym} (${i + 1}/${symbols.length})…`
            : `Cycling managed tab(s) to ${sym} for OC/LC/OI (${i + 1}/${symbols.length})…`,
        );
        const symEnsured = await ensurePages({
          trigger: 'scan',
          underlying: sym,
          keepSeparate: keepSeparateTabs,
          waitForLiveMs: keepSeparateTabs ? 0 : 7_000,
          waitForMetrics: !keepSeparateTabs,
        });
        if (symEnsured?.message) setEnsureNote(symEnsured.message);
        if (cancelRef.current) break;
      }

      if (fresh && scope === 'all') {
        okCount += 1;
        setCacheHits((c) => c + 1);
        continue;
      }

      const resp = await new Promise<{ ok?: boolean; error?: string } | undefined>((resolve) => {
        chrome.runtime.sendMessage({ type: 'SCAN_SYMBOL', underlying: sym }, (r) => resolve(r));
      });
      if (resp?.ok) okCount += 1;
      else setFailures((f) => [...f, { symbol: sym, reason: resp?.error ?? 'scan failed / no live Sensibull tab response' }]);

      // Polite sequential pacing (slightly longer when opening separate tabs)
      if (i < symbols.length - 1 && !cancelRef.current) {
        await new Promise((r) => setTimeout(r, autoOpenActive && keepSeparateTabs ? 700 : 500));
      }
    }

    setIsScanning(false);
    setProgress({ done: symbols.length, total: symbols.length, current: '' });
    useAppStore.getState().setScanProgress({ scanning: false, done: symbols.length, total: symbols.length });
    try { void chrome.storage?.local?.set?.({ 'sensiedge-scan-progress': { scanning: false, done: symbols.length, total: symbols.length, updatedAt: Date.now() } }); } catch { /* ignore */ }
    setToast(cancelRef.current ? 'Scan cancelled.' : `Scanned ${okCount}/${symbols.length} symbols.`);
  };

  startScanRef.current = startScan;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div className="card-title">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Radar size={13} /> Universe Scanner
          </span>
          <span className="dim mono" style={{ fontSize: 10 }}>{rows.length} loaded</span>
        </div>

        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 }}>
          <button className={`chip ${scope === 'indices' ? 'active' : ''}`} onClick={() => setScope('indices')}>
            Indices ({watchlist.indices.length})
          </button>
          <button className={`chip ${scope === 'all' ? 'active' : ''}`} onClick={() => setScope('all')}>
            Indices + Stocks ({watchlist.indices.length + watchlist.stocks.length})
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 6 }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 10.5, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={autoOpenTargets}
              onChange={(e) => setAutoOpenTargets(e.target.checked)}
            />
            <span>Auto-open target pages during scan (captures IVP, PCR, Max Pain &amp; OI)</span>
          </label>
          {autoOpenTargets && settings.profit.autoOpen.mode === 'off' && (
            <div className="dim" style={{ fontSize: 9.5 }}>
              Auto-open is OFF in Settings — enable it there to open target pages during scan.
            </div>
          )}
          {autoOpenTargets && settings.profit.autoOpen.mode !== 'off' && (
            <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
              <button
                className={`chip ${!keepSeparateTabs ? 'active' : ''}`}
                onClick={() => setKeepSeparateTabs(false)}
                title="Reuses 1 SensiEdge-managed background tab per enabled page (OC/LC/OI) across all targets — RAM-safe"
              >
                Rotate managed tabs (safe RAM)
              </button>
              <button
                className={`chip ${keepSeparateTabs ? 'active' : ''}`}
                onClick={() => setKeepSeparateTabs(true)}
                title={`Opens separate background tabs for all ${scanSymbols.length} targets (${scanSymbols.length * enabledCorePages} tabs max)`}
              >
                Keep separate tabs ({scanSymbols.length * enabledCorePages} max)
              </button>
            </div>
          )}
        </div>

        <div className="dim" style={{ fontSize: 10, marginBottom: 6 }} role="status">
          {autoOpenSummary(autoOpenStatus, settings.profit.autoOpen.mode)}
          {ensureNote ? ` • ${ensureNote}` : ''}
          {autoOpenStatus?.lastError ? ` • ${autoOpenStatus.lastError}` : ''}
        </div>
        <div className="dim" style={{ fontSize: 10, marginBottom: 6 }}>
          Polite pacing ~500ms/symbol • est. ~{estSeconds}s for {scanSymbols.length} symbols • 5m cache reused
          {cacheHits > 0 && ` • cache hits ${cacheHits}`}
          {failures.length > 0 && ` • skipped ${failures.length}`}
        </div>
        {failures.length > 0 && (
          <div className="dim" style={{ fontSize: 9.5, marginBottom: 6 }}>
            Skipped: {failures.map((f) => `${f.symbol} (${f.reason})`).join(' • ')}
          </div>
        )}
        {isScanning ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="mono" style={{ fontSize: 10 }}>
              Scanning <strong>{progress.current}</strong> ({progress.done}/{progress.total}) • ~500ms pacing
            </div>
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }}
              />
            </div>
            <button className="btn btn-xs btn-danger" onClick={() => (cancelRef.current = true)}>
              <Square size={10} /> Cancel
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 6 }}>
            <button className="btn btn-primary" style={{ flex: 1 }} onClick={() => void startScan()}>
              <Radar size={12} /> Run Polite Sequential Scan
            </button>
            <button
              className={`btn ${rolling ? 'btn-danger' : ''}`}
              onClick={() => { setRolling((r) => !r); if (rolling) cancelRef.current = true; }}
              title="Continuous rolling refresh: cache-respecting cycle every ~60s, polite pacing, ranking updates live as symbols arrive"
            >
              {rolling ? 'Stop Rolling' : 'Rolling Live'}
            </button>
          </div>
        )}
      </div>

      {globalTop && (
        <div className="card">
          <div className="card-title"><span>🏆 Global Top {globalTop.top.length || 5} Strategies (all indices + stocks)</span></div>
          <div className="dim" style={{ fontSize: 10 }}>{globalTop.note}</div>
          {globalTop.top.map((p, i) => (
            <div
              key={`${p.symbol}-${p.strategy.id}`}
              style={{ fontSize: 10.5, padding: '5px 0', borderTop: '1px solid var(--border)', cursor: 'pointer' }}
              onClick={() => { setActiveUnderlying(p.symbol); setActiveTab('auto'); }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                <strong>#{i + 1} {p.symbol} — {p.strategy.name}</strong>
                <span className="mono">norm {p.normScore} • opp {p.opportunityScore}</span>
              </div>
              <div className="dim mono" style={{ fontSize: 9.5 }}>
                POP {p.popPct.toFixed(0)}% • max loss {p.maxLossPctCapital === null ? '∞' : `−${p.maxLossPctCapital.toFixed(1)}% capital`} •
                target {p.maxProfitPctCapital === null ? '∞' : `+${p.maxProfitPctCapital.toFixed(1)}% capital`}
                {p.maxProfitPctMargin !== null && ` (+${p.maxProfitPctMargin.toFixed(1)}% margin)`} •
                margin {fmtInr(p.margin)} • EV/margin {p.evMarginPct}% • {p.chainAgeSec !== null ? `data ${Math.round(p.chainAgeSec)}s old • ` : ''}{p.executionLabel}
              </div>
            </div>
          ))}
          {globalTop.skipped.length > 0 && (
            <div className="dim" style={{ fontSize: 9.5, marginTop: 6 }}>
              Not ranked: {globalTop.skipped.slice(0, 12).map((s) => `${s.symbol} (${s.reason})`).join(' • ')}
              {globalTop.skipped.length > 12 && ` • +${globalTop.skipped.length - 12} more`}
            </div>
          )}
        </div>
      )}

      <div className="card" style={{ padding: 4, overflowX: 'auto' }}>
        {rows.length === 0 ? (
          <div className="empty-state" style={{ fontSize: 11 }}>
            Click <strong>Run Polite Sequential Scan</strong> (with a live Sensibull tab open) to rank indices &amp; stocks.
          </div>
        ) : (
          <table className="table mono" style={{ fontSize: 10 }}>
            <thead>
              <tr>
                <th>Symbol</th>
                <th>Edge</th>
                <th>IVP</th>
                <th>PCR</th>
                <th>Blast</th>
                <th style={{ textAlign: 'right' }}>Score</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ opp, blastScore, blastPhase }) => (
                <tr
                  key={opp.symbol}
                  style={{ cursor: 'pointer' }}
                  onClick={() => {
                    setActiveUnderlying(opp.symbol);
                    setActiveTab('auto');
                  }}
                >
                  <td>
                    <strong>{opp.symbol}</strong>
                    {opp.hasHighEventRisk && <span className="tag bear" style={{ marginLeft: 3, fontSize: 8 }}>EVT</span>}
                  </td>
                  <td>
                    <span className="tag" style={{ fontSize: 8 }}>
                      {opp.archetype.replace('_SELLING', '').replace('_BREAKOUT', '').replace('_CALENDAR', ' CAL').replace('_', ' ')}
                    </span>
                  </td>
                  <td>{opp.ivp !== null ? opp.ivp.toFixed(0) : '—'}</td>
                  <td>{opp.pcr !== null ? opp.pcr.toFixed(2) : '—'}</td>
                  <td>
                    <span className={blastPhase.startsWith('TRIGGERED') || blastScore >= 68 ? 'neg' : 'muted'}>
                      {blastScore}
                    </span>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <span className={`tag ${opp.score >= 70 ? 'bull' : opp.score >= 55 ? 'warn' : 'bear'}`}>
                      {opp.score}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

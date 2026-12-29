import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark, Download, ExternalLink, Pause, Play, Radar, RefreshCw, Square, Wrench,
} from 'lucide-react';
import { toEngineFilters, useAppStore } from '../../store/useAppStore';
import { generateRankedStrategies } from '../../engine/generator';
import { classifyRegime } from '../../engine/regime';
import { liveStatus } from '../../engine/realtime';
import { fmtInr } from '../utils/format';
import { AiDashboardCard } from './AiDashboardCard';
import { AiPanel } from './AiPanel';
import { strategySnapshot } from '../../ai/snapshot-builder';
import { reviewRecordFromResult } from '../../ai/review-record';
import { aiCalibrationReport, aiOverlayScore } from '../../ai/calibration';
import {
  assignWinnerCategories,
  compactRewardRiskLabel,
  configuredSymbols,
  dedupeOpportunities,
  filterSortOpportunities,
  formatIst,
  rerankOpportunities,
  rewardRiskLabel,
  snapshotOpportunity,
  timestampWithAge,
  toOpportunityRow,
  WEIGHT_KEYS,
  WEIGHT_LABELS,
  type EnrichedStrategy,
  type OpportunityRow,
  type OpportunitySortKey,
} from '../utils/opportunities';
import {
  closeManagedTabs,
  getScannerStatus,
  openSensibullPage,
  pauseScanner,
  refreshSymbol,
  resumeScanner,
  sensibullChainUrl,
  sensibullChartUrl,
  sensibullHomeUrl,
  setScannerPoolSize,
  startScanner,
  stopScanner,
} from '../scanner-client';
import { ensurePages } from '../auto-open-client';
import { exportOpportunitiesCsv, triggerDownload } from '../../exports/csv-export';
import { serializeSavedOpportunityJson } from '../../exports/json-export';
import { copyStrategySummary, openInSensibullBuilder } from '../../exports/builder-bridge';
import { WeightsEditor } from './WeightsEditor';
import { DraftNumberInput } from './DraftNumberInput';

/** Bounded cross-symbol generation from hub data (debounced by caller). */
export function generateOpportunities(): { rows: OpportunityRow[]; generatedAt: number; diagnostics: string[] } {
  const s = useAppStore.getState();
  const hub = s.hub;
  const generatedAt = Date.now();
  const diagnostics: string[] = [];
  if (!hub) return { rows: [], generatedAt, diagnostics: ['Hub not connected yet.'] };
  const universe = new Set(
    s.scannerConfig.scope === 'indices'
      ? configuredSymbols(s.watchlist.indices, [])
      : configuredSymbols(s.watchlist.indices, s.watchlist.stocks),
  );
  const rows: OpportunityRow[] = [];
  for (const market of Object.values(hub.underlyings)) {
    if (!universe.has(market.underlying.toUpperCase())) continue;
    const chains = Object.values(market.chains);
    if (chains.length === 0) continue;
    try {
      const gen = generateRankedStrategies({
        market,
        filters: { ...toEngineFilters(s.filters, s.settings), maxResults: 6, candidateBudget: 360 },
        pricing: s.settings.pricing,
        charges: s.settings.charges,
        margin: s.settings.margin,
        nowMs: generatedAt,
      });
      if (gen.strategies.length === 0) {
        const sampleLot = chains.flatMap((ch) => [...Object.values(ch.calls), ...Object.values(ch.puts)]).find((c) => c.lotSize > 0)?.lotSize ?? 0;
        const src = [...new Set(chains.map((ch) => ch.source))].join('/');
        const reasons = [
          `src=${src}`,
          sampleLot <= 0 ? 'lotSize=0 (awaiting metacache/API)' : `lot=${sampleLot}`,
          s.filters.enforceLiquidity ? 'enforceLiquidity=ON' : null,
          `enum=${gen.enumeratedCount}`,
          gen.invalidCount > 0 ? `invalid=${gen.invalidCount}` : null,
          gen.filteredOutCount > 0 ? `filtered=${gen.filteredOutCount}` : null,
        ].filter(Boolean);
        diagnostics.push(`${market.underlying}: 0 strategies (${reasons.join(', ')})`);
      }
      const symSnaps = s.snapshots.filter((r) => r.underlying.toUpperCase() === market.underlying.toUpperCase());
      const regimeLabel = classifyRegime(market, symSnaps).label;
      for (const strat of gen.strategies.slice(0, 6)) {
        rows.push(
          toOpportunityRow(market.underlying, strat as EnrichedStrategy, s.filters.weights, {
            dataUpdatedAt: strat.dataUpdatedAt ?? market.lastUpdatedAt,
            regimeLabel,
            nowMs: generatedAt,
            freshnessMaxAgeSec: s.settings.profit.freshnessMaxAgeSec,
          }),
        );
      }
    } catch (err) {
      diagnostics.push(`${market.underlying}: generation error (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return {
    rows: assignWinnerCategories(dedupeOpportunities(rows)).sort(
      (a, b) => b.breakdown.total - a.breakdown.total,
    ),
    generatedAt,
    diagnostics,
  };
}

export function DashboardView() {
  const hub = useAppStore((s) => s.hub);
  const settings = useAppStore((s) => s.settings);
  const watchlist = useAppStore((s) => s.watchlist);
  const scannerStatus = useAppStore((s) => s.scannerStatus);
  const scannerConfig = useAppStore((s) => s.scannerConfig);
  const updateScannerConfig = useAppStore((s) => s.updateScannerConfig);
  const opportunities = useAppStore((s) => s.opportunities);
  const opportunitiesGeneratedAt = useAppStore((s) => s.opportunitiesGeneratedAt);
  const setOpportunities = useAppStore((s) => s.setOpportunities);
  const filters = useAppStore((s) => s.opportunityFilters);
  const updateFilters = useAppStore((s) => s.updateOpportunityFilters);
  const weights = useAppStore((s) => s.filters.weights);
  const selectedId = useAppStore((s) => s.selectedOpportunityId);
  const selectOpportunity = useAppStore((s) => s.selectOpportunity);
  const setActiveUnderlying = useAppStore((s) => s.setActiveUnderlying);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setToast = useAppStore((s) => s.setToast);
  const saveOpportunity = useAppStore((s) => s.saveOpportunity);
  const saved = useAppStore((s) => s.savedOpportunities);
  const compareIds = useAppStore((s) => s.compareIds);
  const toggleCompare = useAppStore((s) => s.toggleCompare);
  const loadStrategyIntoBuilder = useAppStore((s) => s.loadStrategyIntoBuilder);
  const storageError = useAppStore((s) => s.storageError);
  const aiReviews = useAppStore((s) => s.aiReviews);
  const snapshots = useAppStore((s) => s.snapshots);
  const [showWeights, setShowWeights] = useState(false);
  const [genDiagnostics, setGenDiagnostics] = useState<string[]>([]);
  const [nowMs, setNowMs] = useState(Date.now());
  const lastGenRef = useRef(0);
  const genTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    void getScannerStatus();
    const id = window.setInterval(() => void getScannerStatus(), 10_000);
    return () => window.clearInterval(id);
  }, []);

  const regenerate = useCallback(() => {
    lastGenRef.current = Date.now();
    const { rows, generatedAt, diagnostics } = generateOpportunities();
    setOpportunities(rows, generatedAt);
    setGenDiagnostics(diagnostics);
  }, [setOpportunities]);

  // Bounded/debounced regeneration: at most every 15s while hub data flows.
  const hubSignature = hub
    ? Object.values(hub.underlyings)
        .map((m) => `${m.underlying}:${Object.keys(m.chains).length}:${m.lastUpdatedAt}`)
        .sort()
        .join(',')
    : '';
  useEffect(() => {
    if (!hubSignature) return;
    const since = Date.now() - lastGenRef.current;
    if (since >= 15_000) {
      regenerate();
      return;
    }
    if (genTimerRef.current) window.clearTimeout(genTimerRef.current);
    genTimerRef.current = window.setTimeout(regenerate, 15_000 - since);
    return () => {
      if (genTimerRef.current) window.clearTimeout(genTimerRef.current);
    };
  }, [hubSignature, regenerate]);

  // Instant re-rank from cached metrics when weights change, and keep stale flags live as data ages.
  const staleBucket = Math.floor(nowMs / 5000);
  const ranked = useMemo(() => {
    const checkNow = staleBucket * 5000;
    const maxAgeMs = settings.profit.freshnessMaxAgeSec * 1000;
    const refreshed = opportunities.map((r) => ({
      ...r,
      stale: maxAgeMs > 0 ? r.dataUpdatedAt === null || checkNow - r.dataUpdatedAt > maxAgeMs : r.dataUpdatedAt === null,
    }));
    return assignWinnerCategories(rerankOpportunities(refreshed, weights));
  }, [opportunities, weights, staleBucket, settings.profit.freshnessMaxAgeSec]);
  const visible = useMemo(
    () => filterSortOpportunities(ranked, filters),
    [ranked, filters],
  );
  const selected = visible.find((r) => r.id === selectedId) ?? ranked.find((r) => r.id === selectedId) ?? null;
  const top = ranked.find((r) => !r.stale) ?? ranked[0] ?? null;

  const configured = configuredSymbols(watchlist.indices, watchlist.stocks);
  const configuredCount =
    scannerStatus && scannerStatus.configuredCount > 0 ? scannerStatus.configuredCount : configured.length;
  const hubSymbols = hub ? Object.values(hub.underlyings) : [];
  const hubWithChains = hubSymbols.filter((m) => Object.keys(m.chains).length > 0);
  const apiChainSymbols = hubWithChains.filter((m) => Object.values(m.chains).some((ch) => ch.source !== 'DOM')).length;
  const domOnlySymbols = hubWithChains.length - apiChainSymbols;
  const staleLocal = hubSymbols.filter(
    (m) => nowMs - m.lastUpdatedAt > settings.profit.freshnessMaxAgeSec * 1000,
  ).length;
  const scannedCount = scannerStatus?.scannedCount ?? hubWithChains.length;
  const staleCount = scannerStatus?.staleCount ?? staleLocal;
  const failedCount = scannerStatus?.failedCount ?? 0;
  const activeMarket = hub?.activeUnderlying ? hub.underlyings[hub.activeUnderlying] : hubSymbols[0];
  const activeSnaps = activeMarket
    ? snapshots.filter((r) => r.underlying.toUpperCase() === activeMarket.underlying.toUpperCase())
    : [];
  const live = liveStatus(activeMarket ?? null, nowMs, settings.profit.freshnessMaxAgeSec);
  const regimeLabel = activeMarket
    ? classifyRegime(activeMarket, activeSnaps).label
    : 'Unclear';
  const scannerState = scannerStatus?.state ?? 'idle';
  const symbolsInRows = [...new Set(ranked.map((r) => r.symbol))].sort();
  const expiriesInRows = [...new Set(ranked.map((r) => r.expiry))].sort();

  const scannerAction = async (label: string, run: () => Promise<{ ok?: boolean; error?: string; message?: string; scanner?: unknown } | undefined>) => {
    const resp = await run();
    if (resp?.error) setToast(`${label}: ${resp.error}`);
    else if (resp?.message) setToast(resp.message);
    else if (!resp?.scanner) setToast(`${label} sent. Scanner status unavailable yet — is the service worker updated?`);
    void getScannerStatus();
  };

  const start = () =>
    scannerAction('Start scanner', () =>
      startScanner({
        symbols: scannerConfig.scope === 'indices' ? watchlist.indices : configured,
        poolSize: scannerConfig.poolSize,
        intervalSec: scannerConfig.intervalSec,
      }),
    );

  const handleBuilder = async (row: OpportunityRow) => {
    const first = await openInSensibullBuilder(
      row.strategy.name,
      row.symbol,
      row.strategy.legs,
      row.strategy.analytics,
      row.strategy.rationale,
      { dataUpdatedAt: row.dataUpdatedAt, freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec },
    );
    if (first.needsStaleAck) {
      if (window.confirm(`${first.warning}\n\nOpen Sensibull Builder anyway (manual hand-off, no order placed)?`)) {
        const second = await openInSensibullBuilder(
          row.strategy.name,
          row.symbol,
          row.strategy.legs,
          row.strategy.analytics,
          row.strategy.rationale,
          {
            dataUpdatedAt: row.dataUpdatedAt,
            freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec,
            acknowledgeStale: true,
          },
        );
        setToast(second.message);
      }
      return;
    }
    setToast(first.message);
  };

  const sortHeader = (label: string, key: OpportunitySortKey) => (
    <th key={key} aria-sort={filters.sortKey === key ? (filters.sortDir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button
        className="btn btn-xs"
        aria-label={`Sort by ${label}`}
        onClick={() =>
          updateFilters({
            sortKey: key,
            sortDir: filters.sortKey === key && filters.sortDir === 'desc' ? 'asc' : 'desc',
          })
        }
      >
        {label}{filters.sortKey === key ? (filters.sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
      </button>
    </th>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {storageError && (
        <div className="card" role="alert" style={{ borderColor: 'var(--danger, #dc2626)' }}>
          {storageError}
        </div>
      )}

      <AiDashboardCard />

      <section className="card" aria-label="Scanner and market status">
        <div className="card-title">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Radar size={13} aria-hidden="true" /> Live Dashboard — Decision Support Only
          </span>
          <span className={`tag ${scannerState === 'running' ? 'bull' : scannerState === 'paused' ? 'warn' : ''}`}>
            Scanner: {scannerState}
          </span>
        </div>
        <div className="scanner-status-grid mono" style={{ fontSize: 10.5 }}>
          <div>Market ({activeMarket?.underlying ?? '—'}): <strong>{live.status}</strong>{live.ageSec !== null ? ` ${live.ageSec}s` : ''}</div>
          <div>Configured: <strong>{configuredCount}</strong> ({watchlist.indices.length} indices + {watchlist.stocks.length} stocks)</div>
          <div>Scanned: <strong>{scannedCount}</strong> • Stale: <strong>{staleCount}</strong> • Failed: <strong>{failedCount}</strong></div>
          <div>Hub chains: <strong>{hubWithChains.length}</strong> ({apiChainSymbols} API/WS, {domOnlySymbols} DOM)</div>
          <div>Managed tabs: <strong>{scannerStatus ? scannerStatus.managedTabs.length : 'unavailable'}</strong> • Pool: <strong>{scannerStatus?.poolSize ?? scannerConfig.poolSize}</strong></div>
          <div>Last refresh: {timestampWithAge(scannerStatus?.lastRefreshAt ?? opportunitiesGeneratedAt, nowMs)}</div>
          <div>Next refresh: {scannerStatus?.nextRefreshAt ? timestampWithAge(scannerStatus.nextRefreshAt, nowMs) : 'unavailable'}</div>
          <div>Regime ({activeMarket?.underlying ?? '—'}): <strong>{regimeLabel}</strong></div>
          <div>Valid strategies: <strong>{ranked.length}</strong> across {symbolsInRows.length} symbols</div>
          <div>
            Top opportunity:{' '}
            {top ? (
              <button
                className="btn btn-xs top-opp-btn"
                title={`${top.symbol} ${top.strategy.name} — Balanced ${top.breakdown.total.toFixed(0)}${top.stale ? ' (STALE)' : ''}`}
                onClick={() => selectOpportunity(top.id)}
              >
                {top.symbol} {top.strategy.name} ({top.breakdown.total.toFixed(0)}){top.stale ? ' STALE' : ''}
              </button>
            ) : (
              'none yet — no fabricated Top 5'
            )}
          </div>
        </div>
        {scannerStatus?.message && <div className="dim" style={{ fontSize: 10, marginTop: 4 }} role="status">{scannerStatus.message}</div>}
        {!scannerStatus && (
          <div className="dim" style={{ fontSize: 10, marginTop: 4 }} role="status">
            Scanner service status unavailable (showing hub-derived counts). Start the scanner or open Sensibull tabs.
          </div>
        )}
        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 8 }}>
          <button className="btn btn-xs btn-primary" onClick={() => void start()}>
            <Play size={11} aria-hidden="true" /> Start scanner ({configuredCount})
          </button>
          <button className="btn btn-xs" onClick={() => void scannerAction('Pause scanner', pauseScanner)} disabled={scannerState !== 'running'}>
            <Pause size={11} aria-hidden="true" /> Pause
          </button>
          <button className="btn btn-xs" onClick={() => void scannerAction('Resume scanner', resumeScanner)} disabled={scannerState !== 'paused'}>
            <Play size={11} aria-hidden="true" /> Resume
          </button>
          <button className="btn btn-xs" onClick={() => void scannerAction('Stop scanner', stopScanner)}>
            <Square size={11} aria-hidden="true" /> Stop
          </button>
          <button className="btn btn-xs" onClick={regenerate}>
            <RefreshCw size={11} aria-hidden="true" /> Regenerate opportunities
          </button>
          <button className="btn btn-xs" onClick={() => openSensibullPage(sensibullHomeUrl())}>
            <ExternalLink size={11} aria-hidden="true" /> Open Sensibull
          </button>
          <button className="btn btn-xs" onClick={() => setShowWeights((v) => !v)} aria-expanded={showWeights}>
            Configure weights
          </button>
          <button
            className="btn btn-xs"
            onClick={() => {
              triggerDownload(`sensiedge-opportunities-${Date.now()}.csv`, exportOpportunitiesCsv(visible), 'text/csv');
              setToast(`Exported ${visible.length} opportunities to CSV.`);
            }}
            disabled={visible.length === 0}
          >
            <Download size={11} aria-hidden="true" /> Export CSV
          </button>
          <DraftNumberInput
            id="scanner-pool-size"
            label="Pool size (8–12)"
            value={scannerConfig.poolSize}
            min={8}
            max={12}
            onCommit={(v) => {
              const clamped = Math.max(8, Math.min(12, Math.round(v)));
              updateScannerConfig({ poolSize: clamped });
              void scannerAction('Set pool size', () => setScannerPoolSize(clamped));
            }}
          />
          <button className="btn btn-xs" onClick={() => void scannerAction('Close managed tabs', closeManagedTabs)}>
            Close managed tabs
          </button>
        </div>
        {scannerStatus && scannerStatus.symbols.length > 0 && (
          <details style={{ marginTop: 6 }}>
            <summary className="muted" style={{ cursor: 'pointer', fontSize: 10 }}>
              Per-symbol scanner state ({scannerStatus.symbols.length})
            </summary>
            <div className="mono" style={{ fontSize: 9.5, marginTop: 4 }}>
              {scannerStatus.symbols.map((s) => (
                <div key={s.symbol}>
                  {s.symbol}: {s.state}
                  {s.updatedAt ? ` • ${timestampWithAge(s.updatedAt, nowMs)}` : ''}
                  {s.reason ? ` • ${s.reason}` : ''}
                </div>
              ))}
            </div>
          </details>
        )}
      </section>

      {showWeights && <WeightsEditor idPrefix="opp-weight" />}

      <section className="card" aria-label="Opportunity filters">
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'end' }}>
          <div className="field">
            <label htmlFor="opp-query">Search</label>
            <input id="opp-query" className="input" value={filters.query} placeholder="Symbol / strategy"
              onChange={(e) => updateFilters({ query: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="opp-symbol">Symbol</label>
            <select id="opp-symbol" value={filters.symbol} onChange={(e) => updateFilters({ symbol: e.target.value })}>
              <option value="">All symbols</option>
              {symbolsInRows.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="opp-expiry">Expiry</label>
            <select id="opp-expiry" value={filters.expiry} onChange={(e) => updateFilters({ expiry: e.target.value })}>
              <option value="">All expiries</option>
              {expiriesInRows.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="opp-category">Category</label>
            <select id="opp-category" value={filters.category} onChange={(e) => updateFilters({ category: e.target.value })}>
              <option value="">All categories</option>
              {['NEUTRAL', 'BULLISH', 'BEARISH', 'VOLATILITY', 'MULTI_EXPIRY'].map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="opp-risk">Risk</label>
            <select id="opp-risk" value={filters.risk}
              onChange={(e) => updateFilters({ risk: e.target.value as typeof filters.risk })}>
              <option value="all">Defined + undefined (labelled)</option>
              <option value="defined">Defined only</option>
              <option value="undefined">Undefined only</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="opp-min-pop">Min POP %</label>
            <input id="opp-min-pop" className="input mono" type="number" min={0} max={100} value={filters.minPopPct}
              onChange={(e) => updateFilters({ minPopPct: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })} />
          </div>
          <div className="field">
            <label htmlFor="opp-min-score">Min balanced</label>
            <input id="opp-min-score" className="input mono" type="number" min={0} max={100} value={filters.minBalanced}
              onChange={(e) => updateFilters({ minBalanced: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })} />
          </div>
          <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center', fontSize: 10.5 }}>
            <input type="checkbox" checked={filters.freshOnly}
              onChange={(e) => updateFilters({ freshOnly: e.target.checked })} /> Fresh only
          </label>
          <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center', fontSize: 10.5 }}>
            <input type="checkbox" checked={filters.winnersOnly}
              onChange={(e) => updateFilters({ winnersOnly: e.target.checked })} /> Winners only
          </label>
        </div>
        <div className="dim" style={{ fontSize: 10, marginTop: 4 }}>
          Showing {visible.length} of {ranked.length} evaluated opportunities
          {opportunitiesGeneratedAt ? ` • generated ${timestampWithAge(opportunitiesGeneratedAt, nowMs)}` : ''}.
          Undefined-risk strategies are included and labelled, never silently excluded. Dashboard evaluation is bounded (≤360 candidates/symbol, top 6/symbol shown) so the full configured universe stays responsive; single-symbol Scan evaluates up to the full candidate budget.
        </div>
      </section>

      <section className="card" style={{ padding: 4 }} aria-label="Opportunities">
        {visible.length === 0 ? (
          <div className="empty-state" style={{ fontSize: 11 }}>
            No opportunities yet. Start the scanner (configured universe: {configuredCount} symbols)
            with a live Sensibull session, or open Option Chain tabs so hub data arrives.
            Nothing is fabricated — an empty table means no evaluated strategies.
            {genDiagnostics.length > 0 && (
              <div className="mono dim" style={{ fontSize: 9.5, marginTop: 6, textAlign: 'left', maxWidth: 520, marginInline: 'auto' }}>
                {genDiagnostics.slice(0, 5).map((d) => (
                  <div key={d}>{d}</div>
                ))}
              </div>
            )}
            {hub?.lastIngestError && (
              <div className="neg mono" style={{ fontSize: 9.5, marginTop: 4 }} role="alert">
                Last ingest error ({hub.invalidIngestCount ?? 0}): {hub.lastIngestError}
              </div>
            )}
            <div style={{ display: 'flex', gap: 6, justifyContent: 'center', marginTop: 8, flexWrap: 'wrap' }}>
              <button className="btn btn-primary btn-xs" onClick={() => void start()}>Start scanner</button>
              <button className="btn btn-xs" onClick={() => void ensurePages({ trigger: 'manual', manual: true, toast: true })}>
                Open missing Sensibull pages
              </button>
            </div>
          </div>
        ) : (
          <>
          <div className="table-scroll-hint" aria-hidden="true">Scroll table sideways for POP / R:R / EV / ROI / actions →</div>
          <div className="opp-table-wrap">
          <table className="table mono opp-table" style={{ fontSize: 10 }}>
            <thead>
              <tr>
                <th>Rank</th>
                {sortHeader('Symbol', 'symbol')}
                <th>Strategy</th>
                <th>Expiry</th>
                {sortHeader('POP', 'pop')}
                {sortHeader('R:R', 'rewardRisk')}
                {sortHeader('EV', 'expectedValue')}
                {sortHeader('ROI', 'roi')}
                {sortHeader('Balanced', 'balanced')}
                {sortHeader('Max Profit', 'maxProfit')}
                {sortHeader('Max Loss', 'maxLoss')}
                <th>Regime</th>
                {sortHeader('Liquidity', 'liquidity')}
                <th>Data Confidence</th>
                {sortHeader('Updated', 'updated')}
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row, i) => {
                const a = row.strategy.analytics;
                const roi = a.roiPct ?? a.romPct;
                const isSaved = saved.some((s) => s.id.startsWith(`${row.id}@`));
                return (
                  <tr key={row.id} aria-selected={selectedId === row.id}>
                    <td className="num">{i + 1}</td>
                    <td className="nowrap"><strong>{row.symbol}</strong></td>
                    <td className="col-strategy">
                      <button className="btn btn-xs" onClick={() => selectOpportunity(row.id)}
                        aria-label={`View detail for ${row.symbol} ${row.strategy.name}`}>
                        {row.strategy.name}
                      </button>
                      {row.winnerCategories.map((w) => (
                        <span key={w} className="tag bull" style={{ marginLeft: 3, fontSize: 8 }}>{w}</span>
                      ))}
                      {row.stale && <span className="tag warn" style={{ marginLeft: 3, fontSize: 8 }}>STALE</span>}
                      {a.isUnlimitedLoss && (
                        <span className="tag bear" style={{ marginLeft: 3, fontSize: 8 }}>UNDEFINED RISK</span>
                      )}
                    </td>
                    <td className="nowrap">{row.expiry}</td>
                    <td className="num">{a.popPct.toFixed(0)}%</td>
                    <td className="num" title={rewardRiskLabel(row)}>{compactRewardRiskLabel(row)}</td>
                    <td className={`num ${a.expectedValue >= 0 ? 'pos' : 'neg'}`}>{fmtInr(a.expectedValue, true)}</td>
                    <td className="num" title={a.roiDenominatorLabel ?? 'margin estimate (ROM)'}>
                      {roi === null || roi === undefined ? '—' : `${roi.toFixed(1)}%`}
                    </td>
                    <td className="nowrap"><strong>{row.breakdown.total.toFixed(0)}</strong>{(() => {
                        const review = aiReviews.find((r) => r.opportunityId === row.id);
                        if (!review) return null;
                        const overlay = aiOverlayScore({
                          balancedScore: row.breakdown.total,
                          aiReviewScore: review.aiReviewScore,
                          enabled: settings.ai.overlayEnabled,
                          weightPct: settings.ai.overlayWeightPct,
                          calibration: aiCalibrationReport(aiReviews),
                        });
                        return (
                          <span className="tag" style={{ marginLeft: 3, fontSize: 8 }}
                            title={`AI Review separate from Balanced Score${overlay !== null ? `; calibrated overlay display ${overlay}` : ''}`}>
                            AI {review.aiReviewScore}{overlay !== null ? ` • overlay ${overlay}` : ''}
                          </span>
                        );
                      })()}</td>
                    <td className="num pos">{a.isUnlimitedProfit ? 'Unlimited' : fmtInr(a.maxProfit)}</td>
                    <td className="num neg">{a.isUnlimitedLoss ? 'Undefined' : fmtInr(a.maxLoss)}</td>
                    <td className="col-regime">{row.regimeLabel}</td>
                    <td className="num">{row.factors.liquidity === null ? '—' : row.factors.liquidity.toFixed(0)}</td>
                    <td className="col-confidence">{a.dataQuality === undefined || a.dataQuality === null ? (row.stale ? 'stale' : 'fresh') : String(a.dataQuality)}</td>
                    <td className="nowrap" title={row.dataUpdatedAt ? formatIst(row.dataUpdatedAt) : 'unavailable'}>
                      {timestampWithAge(row.dataUpdatedAt, nowMs)}
                    </td>
                    <td className="col-actions">
                      <div style={{ display: 'flex', gap: 3, flexWrap: 'wrap' }}>
                        <button className="btn btn-xs" aria-label={`Detail ${row.symbol} ${row.strategy.name}`}
                          onClick={() => selectOpportunity(row.id)}>Detail</button>
                        <button className="btn btn-xs" aria-label={`Open Sensibull option chain for ${row.symbol}`}
                          onClick={() => openSensibullPage(sensibullChainUrl(row.symbol))}>Chain</button>
                        <button className="btn btn-xs" aria-label={`Open Sensibull live chart for ${row.symbol}`}
                          onClick={() => openSensibullPage(sensibullChartUrl(row.symbol))}>Chart</button>
                        <button className="btn btn-xs" aria-label={`Refresh ${row.symbol}`}
                          onClick={() => void scannerAction(`Refresh ${row.symbol}`, () => refreshSymbol(row.symbol))}>
                          Refresh
                        </button>
                        <button className="btn btn-xs" aria-label={`Save ${row.symbol} ${row.strategy.name}`}
                          onClick={() => {
                            saveOpportunity(snapshotOpportunity(row));
                            setToast(`Saved ${row.symbol} ${row.strategy.name} snapshot.`);
                          }}>
                          <Bookmark size={10} aria-hidden="true" /> {isSaved ? 'Saved' : 'Save'}
                        </button>
                        <button className="btn btn-xs" aria-label={`Compare ${row.symbol} ${row.strategy.name}`}
                          onClick={() => {
                            if (compareIds.length >= 4) {
                              setToast('Compare holds at most 4 snapshots. Remove one before adding another.');
                              return;
                            }
                            const snap = snapshotOpportunity(row);
                            saveOpportunity(snap);
                            toggleCompare(snap.id);
                            setToast('Added snapshot to compare (max 4). Open Compare to view.');
                          }}>
                          Compare
                        </button>
                        <button className="btn btn-xs" aria-label={`Export ${row.symbol} ${row.strategy.name} JSON`}
                          onClick={() => {
                            const snap = snapshotOpportunity(row);
                            triggerDownload(
                              `${row.symbol}-${row.strategy.family}.json`,
                              serializeSavedOpportunityJson(snap),
                              'application/json',
                            );
                          }}>
                          Export
                        </button>
                        <button className="btn btn-xs" aria-label={`Open ${row.symbol} ${row.strategy.name} in Sensibull Builder`}
                          onClick={() => void handleBuilder(row)}>
                          <Wrench size={10} aria-hidden="true" /> Builder
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          </>
        )}
      </section>

      {selected && (
        <OpportunityDetail
          key={selected.id}
          row={selected}
          nowMs={nowMs}
          compareSelected={compareIds.length}
          onClose={() => selectOpportunity(null)}
          onBuilder={() => void handleBuilder(selected)}
          onSave={() => {
            saveOpportunity(snapshotOpportunity(selected));
            setToast(`Saved ${selected.symbol} ${selected.strategy.name} snapshot.`);
          }}
          onCompare={() => {
            if (compareIds.length >= 4) {
              setToast('Compare holds at most 4 snapshots. Remove one before adding another.');
              setActiveTab('compare');
              return;
            }
            const snap = snapshotOpportunity(selected);
            saveOpportunity(snap);
            toggleCompare(snap.id);
            setActiveTab('compare');
          }}
          onOpenSymbol={() => {
            setActiveUnderlying(selected.symbol);
            setActiveTab('scan');
          }}
          onEditInBuilder={() => loadStrategyIntoBuilder(selected.strategy.name, selected.strategy.legs)}
        />
      )}
      <div className="dim" style={{ fontSize: 10 }}>
        Decision-support only — no orders are placed. Max loss is display-only;
        undefined risk is labelled, not excluded. Every recommendation is
        timestamped; verify live prices before any manual action.
      </div>
    </div>
  );
}

function OpportunityDetail({
  row,
  nowMs,
  compareSelected,
  onClose,
  onBuilder,
  onSave,
  onCompare,
  onOpenSymbol,
  onEditInBuilder,
}: {
  row: OpportunityRow;
  nowMs: number;
  compareSelected: number;
  onClose: () => void;
  onBuilder: () => void;
  onSave: () => void;
  onCompare: () => void;
  onOpenSymbol: () => void;
  onEditInBuilder: () => void;
}) {
  const setToast = useAppStore((s) => s.setToast);
  const addAiReview = useAppStore((s) => s.addAiReview);
  const a = row.strategy.analytics;
  const roi = a.roiPct ?? a.romPct;
  return (
    <section className="card" aria-label={`Detail ${row.symbol} ${row.strategy.name}`}>
      <div className="card-title">
        <span>
          {row.symbol} — {row.strategy.name} ({row.expiry})
          {row.winnerCategories.map((w) => (
            <span key={w} className="tag bull" style={{ marginLeft: 4, fontSize: 8 }}>{w}</span>
          ))}
          {row.stale && <span className="tag warn" style={{ marginLeft: 4, fontSize: 8 }}>STALE</span>}
          {a.isUnlimitedLoss && <span className="tag bear" style={{ marginLeft: 4, fontSize: 8 }}>UNDEFINED RISK</span>}
        </span>
        <button className="btn btn-xs" onClick={onClose} aria-label="Close detail">Close</button>
      </div>
      <div className="scanner-status-grid mono" style={{ fontSize: 10.5 }}>
        <div>POP ({a.popModelLabel ?? a.popModel}): <strong>{a.popPct.toFixed(1)}%</strong>
          {a.popConfidence !== undefined && a.popConfidence !== null ? ` • confidence ${a.popConfidence}` : ''}</div>
        <div>R:R: <strong>{rewardRiskLabel(row)}</strong></div>
        <div>EV: <strong>{fmtInr(a.expectedValue, true)}</strong></div>
        <div>ROI: <strong>{roi === null || roi === undefined ? 'unavailable' : `${roi.toFixed(1)}%`}</strong>
          {' '}({a.roiDenominatorLabel ?? 'margin estimate (ROM)'})</div>
        <div>Balanced: <strong>{row.breakdown.total.toFixed(1)}</strong></div>
        <div>Max profit: <span className="pos">{a.isUnlimitedProfit ? 'Unlimited' : fmtInr(a.maxProfit)}</span>
          {' / '}Max loss: <span className="neg">{a.isUnlimitedLoss ? 'Undefined (unlimited)' : fmtInr(a.maxLoss)}</span> (display only)</div>
        <div>Regime: {row.regimeLabel}</div>
        <div>Liquidity: {row.factors.liquidity === null ? 'unavailable' : row.factors.liquidity.toFixed(0)}
          {a.quoteQuality !== undefined && a.quoteQuality !== null ? ` • quote quality ${a.quoteQuality}` : ''}
          {a.ivSource ? ` • IV source ${a.ivSource}` : ''}</div>
        <div>Data quality: {a.dataQuality === undefined || a.dataQuality === null ? 'unavailable' : String(a.dataQuality)}</div>
        <div>Generated: {timestampWithAge(row.generatedAt, nowMs)}</div>
        <div>Data updated: {timestampWithAge(row.dataUpdatedAt, nowMs)}</div>
        <div>Net premium: {fmtInr(a.netPremium, true)} • Margin ({a.margin.source}): {fmtInr(a.margin.estimated)}</div>
      </div>

      <div style={{ marginTop: 8 }}>
        <div style={{ fontWeight: 700, fontSize: 11 }}>Score breakdown</div>
        <div className="detail-table-wrap">
        <table className="table mono" style={{ fontSize: 10 }}>
          <thead><tr><th>Factor</th><th>Score</th><th>Weight used</th></tr></thead>
          <tbody>
            {WEIGHT_KEYS.map((k) => (
              <tr key={k}>
                <td>{WEIGHT_LABELS[k]}</td>
                <td>{row.factors[k] === null ? 'unavailable' : row.factors[k]!.toFixed(0)}</td>
                <td>{row.breakdown.weightsUsed ? `${row.breakdown.weightsUsed[k].toFixed(1)}%` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
        {row.breakdown.notes.map((n) => (
          <div key={n} className="dim" style={{ fontSize: 10 }}>{n}</div>
        ))}
      </div>

      <div style={{ marginTop: 8 }}>
        <div style={{ fontWeight: 700, fontSize: 11 }}>Legs (1 lot)</div>
        <div className="detail-table-wrap">
        <table className="table mono" style={{ fontSize: 10 }}>
          <thead><tr><th>Side</th><th>Expiry</th><th>Strike</th><th>Lots</th><th>Entry</th><th>LTP</th><th>IV%</th></tr></thead>
          <tbody>
            {row.strategy.legs.map((l) => (
              <tr key={l.id}>
                <td><span className={`tag ${l.action === 'BUY' ? 'bull' : 'bear'}`}>{l.action}</span></td>
                <td>{l.expiry}</td>
                <td>{l.strike}{l.optionType}</td>
                <td>{l.lots}x</td>
                <td>₹{l.entryPrice.toFixed(2)}</td>
                <td>₹{l.currentLtp.toFixed(2)}</td>
                <td>{(l.iv * 100).toFixed(1)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      </div>

      {(a.popAssumptions?.length || a.popLimitations?.length) ? (
        <div style={{ marginTop: 8, fontSize: 10.5 }}>
          {a.popAssumptions?.length ? <div><strong>POP assumptions:</strong> {a.popAssumptions.join('; ')}</div> : null}
          {a.popLimitations?.length ? <div><strong>POP limitations:</strong> {a.popLimitations.join('; ')}</div> : null}
        </div>
      ) : (
        <div className="dim" style={{ fontSize: 10, marginTop: 8 }}>
          POP model assumptions/limitations unavailable from the engine for this row — treat POP as a
          risk-neutral model estimate, not a realised win rate.
        </div>
      )}
      {row.strategy.rationale && <div style={{ fontSize: 10.5, marginTop: 6 }}>{row.strategy.rationale}</div>}

      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 8 }}>
        <button className="btn btn-xs btn-primary" onClick={onBuilder}>
          <Wrench size={10} aria-hidden="true" /> Open in Sensibull Builder (manual)
        </button>
        <button className="btn btn-xs" onClick={onSave}>Save snapshot</button>
        <button className="btn btn-xs" onClick={onCompare}>Compare ({compareSelected}/4)</button>
        <button className="btn btn-xs" onClick={onOpenSymbol}>Open symbol scan</button>
        <button className="btn btn-xs" onClick={onEditInBuilder}>Edit legs</button>
        <button
          className="btn btn-xs"
          onClick={async () => {
            const res = await copyStrategySummary(
              row.strategy.name, row.symbol, row.strategy.legs, a, row.strategy.rationale,
              {
                generatedAt: row.generatedAt,
                dataUpdatedAt: row.dataUpdatedAt,
                balancedScore: row.breakdown.total,
                weights: row.breakdown.weightsUsed,
                regimeLabel: row.regimeLabel,
              },
            );
            setToast(res.message);
          }}
        >
          Copy summary (explicit)
        </button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
        <AiPanel
          title="AI Explainer"
          buttonLabel="Explain with AI"
          resultKey={`ai-explain:${row.id}`}
          snapshot={() => strategySnapshot(row, 'strategy-explainer')}
          onResult={(result) => {
            const record = reviewRecordFromResult(row, result);
            if (record) addAiReview(record);
          }}
        />
        <AiPanel
          title="AI Critic"
          buttonLabel="Critique with AI"
          resultKey={`ai-critic:${row.id}`}
          snapshot={() => strategySnapshot(row, 'strategy-critic')}
          onResult={(result) => {
            const record = reviewRecordFromResult(row, result);
            if (record) addAiReview(record);
          }}
        />
        <AiPanel
          title="AI Review — Analyst → Critic → Judge"
          buttonLabel="Run multi-agent review"
          resultKey={`ai-review:${row.id}`}
          snapshot={() => strategySnapshot(row, 'multi-agent-review')}
          onResult={(result) => {
            const record = reviewRecordFromResult(row, result);
            if (record) addAiReview(record);
          }}
        />
      </div>
    </section>
  );
}

import { useEffect, useState } from 'react';
import { DownloadCloud, ExternalLink, LayoutGrid, RefreshCw } from 'lucide-react';
import { liveStatus } from '../../engine/realtime';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { fmtAge, fmtPrice } from '../utils/format';
import { timestampWithAge } from '../utils/opportunities';
import { autoOpenSummary, ensurePages } from '../auto-open-client';

interface MarketBarProps {
  isDashboard: boolean;
}

export function MarketBar({ isDashboard }: MarketBarProps) {
  const hub = useAppStore((s) => s.hub);
  const settings = useAppStore((s) => s.settings);
  const setActiveUnderlying = useAppStore((s) => s.setActiveUnderlying);
  const setToast = useAppStore((s) => s.setToast);
  const autoOpenStatus = useAppStore((s) => s.autoOpenStatus);
  const market = getActiveMarket(hub);
  const [nowMs, setNowMs] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const live = liveStatus(market, nowMs, settings.profit.freshnessMaxAgeSec);

  const symbols = hub ? Object.keys(hub.underlyings).sort() : [];
  const primaryExp = market?.selectedExpiry ?? (market ? Object.keys(market.chains).sort()[0] : null);
  const chain = primaryExp && market ? market.chains[primaryExp] : undefined;

  const pillForPage = (label: string, page: string) => {
    const src = market?.sources.find((s) => s.page === page);
    if (!src) {
      return (
        <span key={label} className="source-pill" aria-label={`${label} disconnected`}>
          {label}
        </span>
      );
    }
    const isDom = src.lastSource === 'DOM';
    const maxAgeMs = settings.profit.freshnessMaxAgeSec > 0 ? settings.profit.freshnessMaxAgeSec * 1000 : 30_000;
    const stale = nowMs - src.lastUpdatedAt > maxAgeMs;
    return (
      <span
        key={label}
        className={`source-pill ${isDom || stale ? 'dom' : 'online'}`}
        title={`${src.page} (${src.lastSource}) • updated ${fmtAge(src.lastUpdatedAt)} ago${stale ? ' • STALE' : ''}`}
        aria-label={`${label} ${stale ? 'stale' : 'connected'} via ${src.lastSource}`}
      >
        {label} {src.lastSource}{stale ? ' stale' : ''}
      </span>
    );
  };

  const handleLoadExpiries = () => {
    if (!market) return;
    chrome.runtime.sendMessage(
      { type: 'REQUEST_ACTIVE_FETCH', underlying: market.underlying, action: 'fetch_chain' },
      (resp) => {
        if (resp?.ok) setToast(`Requested full multi-expiry chain for ${market.underlying}.`);
        else setToast(resp?.error ?? 'Open a live Sensibull tab first.');
      },
    );
  };

  const handleResync = async () => {
    const ensured = await ensurePages({ trigger: 'refresh', underlying: market?.underlying });
    chrome.runtime.sendMessage({ type: 'GET_STATE' }, (resp) => {
      if (resp?.ok && resp.state) useAppStore.getState().setHub(resp.state);
      setToast(ensured?.message ?? 'Refreshed snapshots from open Sensibull tabs.');
    });
  };

  const handleOpenMissing = () => {
    void ensurePages({
      trigger: 'manual', manual: true, underlying: market?.underlying ?? 'NIFTY', toast: true,
    });
  };

  const handlePopout = () => {
    chrome.runtime.sendMessage({ type: 'OPEN_DASHBOARD' });
  };

  const handleOpenSuite = () => {
    chrome.runtime.sendMessage(
      { type: 'OPEN_SENSIBULL_SUITE', underlying: market?.underlying ?? 'NIFTY' },
      (resp) => {
        if (resp?.ok) setToast(resp.message ?? 'Opened Sensibull tabs.');
        else setToast(resp?.error ?? 'Could not open Sensibull tabs.');
      },
    );
  };

  return (
    <header className="market-bar">
      <div className="market-bar-top">
        <div className="brand-mark">
          <span className={`brand-dot ${market ? 'live' : 'idle'}`} aria-hidden="true" />
          <span className="brand-title">SensiEdge</span>
          <span
            className={`tag ${live.status === 'LIVE' ? 'bull' : 'bear'}`}
            title={live.label}
            aria-label={live.label}
            style={{ fontSize: 8 }}
          >
            {live.status}{live.ageSec !== null ? ` ${live.ageSec}s` : ''}
          </span>
          {symbols.length > 0 && (
            <select
              className="symbol-select mono"
              aria-label="Active underlying symbol"
              value={market?.underlying ?? ''}
              onChange={(e) => setActiveUnderlying(e.target.value)}
            >
              {symbols.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            className="btn btn-xs btn-primary"
            onClick={handleOpenSuite}
            aria-label="Open Option Chain, Live Options Charts, and OI Charts"
            title="Open Option Chain, Live Options Charts & OI Charts (skips already-open tabs)"
          >
            <LayoutGrid size={12} aria-hidden="true" />
            <span>3 Tabs</span>
          </button>
          <button
            className="btn btn-icon"
            onClick={handleLoadExpiries}
            disabled={!market}
            aria-label="Fetch full multi-expiry chain via open Sensibull tab"
            title="Fetch full multi-expiry chain via open Sensibull tab"
          >
            <DownloadCloud size={12} aria-hidden="true" />
          </button>
          <button
            className="btn btn-icon"
            onClick={handleResync}
            aria-label="Refresh data from open Sensibull tabs"
            title="Refresh data from open Sensibull tabs"
          >
            <RefreshCw size={12} aria-hidden="true" />
          </button>
          {!isDashboard && (
            <button
              className="btn btn-icon"
              onClick={handlePopout}
              aria-label="Pop out full dashboard tab"
              title="Pop out full dashboard tab"
            >
              <ExternalLink size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {market ? (
        <>
          <div className="kpi-strip mono">
            <span className="kpi-pill">
              <span className="kpi-label">Spot</span>
              <strong>{fmtPrice(market.spotPrice?.value)}</strong>
              {market.spotChangePct && (
                <span className={market.spotChangePct.value >= 0 ? 'pos' : 'neg'}>
                  {market.spotChangePct.value >= 0 ? '+' : ''}
                  {market.spotChangePct.value.toFixed(2)}%
                </span>
              )}
            </span>
            {chain?.futurePrice ? (
              <span className="kpi-pill">
                <span className="kpi-label">Fut</span>
                <strong>{fmtPrice(chain.futurePrice)}</strong>
              </span>
            ) : null}
            {market.metrics.indiaVix && (
              <span className="kpi-pill">
                <span className="kpi-label">VIX</span>
                <strong>{market.metrics.indiaVix.value.toFixed(1)}</strong>
              </span>
            )}
            {market.metrics.ivp && (
              <span className="kpi-pill">
                <span className="kpi-label">IVP</span>
                <strong>{market.metrics.ivp.value.toFixed(1)}</strong>
              </span>
            )}
            {market.metrics.pcr && (
              <span className="kpi-pill">
                <span className="kpi-label">PCR</span>
                <strong>{market.metrics.pcr.value.toFixed(2)}</strong>
              </span>
            )}
            {market.metrics.maxPain && (
              <span className="kpi-pill">
                <span className="kpi-label">MP</span>
                <strong>{market.metrics.maxPain.value}</strong>
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              {pillForPage('OC', 'option-chain')}
              {pillForPage('LC', 'live-options-charts')}
              {pillForPage('OI', 'open-interest')}
              {pillForPage('BLD', 'option-strategy-builder')}
            </div>
            <span className="dim mono" style={{ fontSize: 10, whiteSpace: 'nowrap' }}>
              {Object.keys(market.chains).length} exp • Lot {market.lotSize} • updated {timestampWithAge(market.lastUpdatedAt, nowMs)}
            </span>
          </div>
        </>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <span className="muted" style={{ fontSize: 11 }}>
            Open all 3 core Sensibull tabs to stream full live data.
          </span>
          <button className="btn btn-xs btn-primary" onClick={handleOpenSuite}>
            <LayoutGrid size={11} aria-hidden="true" /> Open All 3 Tabs
          </button>
        </div>
      )}
      {hub?.lastIngestError ? (
        <div className="neg" style={{ fontSize: 10, marginTop: 4 }} role="alert">
          Last ingest error ({hub.invalidIngestCount ?? 0}): {hub.lastIngestError}
        </div>
      ) : null}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
        <span
          className="dim"
          style={{ fontSize: 10 }}
          role="status"
          title={autoOpenStatus?.lastMessage ?? 'Auto-open important Sensibull pages when needed'}
        >
          {autoOpenSummary(autoOpenStatus, settings.profit.autoOpen.mode)}
          {autoOpenStatus?.lastError ? ` • ${autoOpenStatus.lastError}` : ''}
        </span>
        <button
          className="btn btn-xs"
          onClick={handleOpenMissing}
          aria-label="Open missing important Sensibull pages now"
          title="Open missing Option Chain / Live Charts / OI pages now (background, deduped)"
        >
          Open missing now
        </button>
      </div>
    </header>
  );
}

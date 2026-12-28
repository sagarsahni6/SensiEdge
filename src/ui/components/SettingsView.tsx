import { useEffect, useState } from 'react';
import { useAppStore, type NotificationPrefs } from '../../store/useAppStore';
import { BROKER_PRESETS } from '../../engine/charges';
import type { AutoOpenMode, BrokerPresetId, DayCountBasis, VolModel } from '../../types/strategy';
import { ensurePages } from '../auto-open-client';
import { setScannerPoolSize } from '../scanner-client';
import { configuredSymbols, parseSymbolList, timestampWithAge } from '../utils/opportunities';
import { DraftNumberInput } from './DraftNumberInput';
import { WeightsEditor } from './WeightsEditor';
import { AiSettingsCard } from './AiSettingsCard';

const NOTIFICATION_LABELS: Record<keyof NotificationPrefs, string> = {
  staleFeed: 'Stale feed',
  wallBreak: 'Wall break',
  ivSpike: 'IV spike',
  scanner: 'Scanner state',
  opportunity: 'New top opportunity',
};

/**
 * Settings: pricing/charges/margin model, configurable universe, scanner
 * pool, balanced weights, auto-open, freshness, notifications.
 * Decision-support only — no capital/sizing/risk-limit settings exist.
 * Light theme only; there is no theme toggle.
 */
export function SettingsView() {
  const settings = useAppStore((s) => s.settings);
  const watchlist = useAppStore((s) => s.watchlist);
  const scannerConfig = useAppStore((s) => s.scannerConfig);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const updateWatchlist = useAppStore((s) => s.updateWatchlist);
  const updateScannerConfig = useAppStore((s) => s.updateScannerConfig);
  const autoOpenStatus = useAppStore((s) => s.autoOpenStatus);
  const notificationLog = useAppStore((s) => s.notificationLog);
  const storageError = useAppStore((s) => s.storageError);
  const setToast = useAppStore((s) => s.setToast);
  const ao = settings.profit.autoOpen;
  const setAo = (patch: Partial<typeof ao>) =>
    updateSettings({ profit: { ...settings.profit, autoOpen: { ...ao, ...patch } } });

  const [indicesDraft, setIndicesDraft] = useState(watchlist.indices.join(', '));
  const [stocksDraft, setStocksDraft] = useState(watchlist.stocks.join(', '));
  useEffect(() => setIndicesDraft(watchlist.indices.join(', ')), [watchlist.indices]);
  useEffect(() => setStocksDraft(watchlist.stocks.join(', ')), [watchlist.stocks]);
  const configuredCount = configuredSymbols(watchlist.indices, watchlist.stocks).length;

  const commitSymbols = (kind: 'indices' | 'stocks', raw: string) => {
    const parsed = parseSymbolList(raw);
    if (parsed.length === 0) {
      setToast(`${kind === 'indices' ? 'Indices' : 'Stocks'} list cannot be empty — keeping previous list.`);
      if (kind === 'indices') setIndicesDraft(watchlist.indices.join(', '));
      else setStocksDraft(watchlist.stocks.join(', '));
      return;
    }
    updateWatchlist({ [kind]: parsed });
    setToast(`Universe updated: ${configuredSymbols(
      kind === 'indices' ? parsed : watchlist.indices,
      kind === 'stocks' ? parsed : watchlist.stocks,
    ).length} configured symbols.`);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {storageError && (
        <div className="card" role="alert" style={{ borderColor: 'var(--danger, #dc2626)' }}>{storageError}</div>
      )}

      <AiSettingsCard />

      <WeightsEditor />

      <div className="card">
        <div className="card-title"><span>Scanner Universe ({configuredCount} configured)</span></div>
        <div className="field">
          <label htmlFor="universe-indices">Indices (comma-separated)</label>
          <textarea
            id="universe-indices"
            rows={2}
            style={{ width: '100%', fontSize: 10 }}
            value={indicesDraft}
            onChange={(e) => setIndicesDraft(e.target.value)}
            onBlur={(e) => commitSymbols('indices', e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="universe-stocks">F&amp;O stocks (comma-separated)</label>
          <textarea
            id="universe-stocks"
            rows={3}
            style={{ width: '100%', fontSize: 10 }}
            value={stocksDraft}
            onChange={(e) => setStocksDraft(e.target.value)}
            onBlur={(e) => commitSymbols('stocks', e.target.value)}
          />
        </div>
        <div className="grid-3" style={{ marginTop: 6 }}>
          <DraftNumberInput
            id="scanner-pool"
            label="Managed tab pool (8–12)"
            value={scannerConfig.poolSize}
            min={8}
            max={12}
            onCommit={(v) => {
              updateScannerConfig({ poolSize: v });
              void setScannerPoolSize(v);
            }}
          />
          <DraftNumberInput
            id="scanner-interval"
            label="Refresh interval (sec)"
            value={scannerConfig.intervalSec}
            min={15}
            max={600}
            step={5}
            onCommit={(v) => updateScannerConfig({ intervalSec: v })}
          />
          <div className="field">
            <label htmlFor="scanner-scope">Scanner scope</label>
            <select
              id="scanner-scope"
              value={scannerConfig.scope}
              onChange={(e) => updateScannerConfig({ scope: e.target.value as 'all' | 'indices' })}
            >
              <option value="all">Indices + stocks ({configuredCount})</option>
              <option value="indices">Indices only ({watchlist.indices.length})</option>
            </select>
          </div>
        </div>
        <div className="dim" style={{ fontSize: 10 }}>
          The scanner rotates the configured universe through the managed tab pool.
          Unrelated tabs are never closed or navigated.
        </div>
      </div>

      <div className="card">
        <div className="card-title"><span>Pricing (Black-76) — light theme only</span></div>
        <div className="grid-2">
          <div className="field">
            <label htmlFor="pricing-day-count">Day Count Basis</label>
            <select
              id="pricing-day-count"
              value={settings.pricing.dayCountBasis}
              onChange={(e) => updateSettings({ pricing: { ...settings.pricing, dayCountBasis: e.target.value as DayCountBasis } })}
            >
              <option value="calendar365">Calendar (365 days)</option>
              <option value="trading252">Trading (252 days)</option>
            </select>
          </div>
          <DraftNumberInput
            id="pricing-rfr"
            label="Risk-Free Rate (%)"
            value={Number((settings.pricing.riskFreeRate * 100).toFixed(2))}
            min={0}
            max={25}
            step={0.25}
            onCommit={(v) => updateSettings({ pricing: { ...settings.pricing, riskFreeRate: v / 100 } })}
          />
          <div className="field">
            <label htmlFor="pricing-vol-model">Vol Smile Model</label>
            <select
              id="pricing-vol-model"
              value={settings.pricing.volModel}
              onChange={(e) => updateSettings({ pricing: { ...settings.pricing, volModel: e.target.value as VolModel } })}
            >
              <option value="sticky_delta">Sticky-Delta Smile</option>
              <option value="sticky_strike">Sticky-Strike Smile</option>
              <option value="flat">Flat ATM IV</option>
            </select>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-title"><span>Broker &amp; Statutory Charges (cost model)</span></div>
        <div className="grid-2" style={{ marginBottom: 6 }}>
          <div className="field">
            <label htmlFor="charges-preset">Broker Preset</label>
            <select
              id="charges-preset"
              value={settings.charges.preset}
              onChange={(e) => {
                const preset = e.target.value as BrokerPresetId;
                updateSettings({
                  charges: { ...settings.charges, preset, brokeragePerOrder: BROKER_PRESETS[preset].brokeragePerOrder },
                });
              }}
            >
              {Object.entries(BROKER_PRESETS).map(([id, info]) => (
                <option key={id} value={id}>{info.label}</option>
              ))}
            </select>
          </div>
          <DraftNumberInput id="charges-brokerage" label="Brokerage / Order (₹)"
            value={settings.charges.brokeragePerOrder} min={0} max={1000}
            onCommit={(v) => updateSettings({ charges: { ...settings.charges, preset: 'custom', brokeragePerOrder: v } })} />
          <DraftNumberInput id="charges-stt" label="STT Sell (%)"
            value={Number((settings.charges.sttSellPct * 100).toFixed(3))} min={0} max={5} step={0.01}
            onCommit={(v) => updateSettings({ charges: { ...settings.charges, sttSellPct: v / 100 } })} />
          <DraftNumberInput id="charges-txn" label="Exchange Txn (%)"
            value={Number((settings.charges.exchangeTxnPct * 100).toFixed(5))} min={0} max={5} step={0.001}
            onCommit={(v) => updateSettings({ charges: { ...settings.charges, exchangeTxnPct: v / 100 } })} />
          <DraftNumberInput id="charges-stamp" label="Stamp Buy (%)"
            value={Number((settings.charges.stampDutyBuyPct * 100).toFixed(4))} min={0} max={5} step={0.001}
            onCommit={(v) => updateSettings({ charges: { ...settings.charges, stampDutyBuyPct: v / 100 } })} />
          <DraftNumberInput id="charges-gst" label="GST (%)"
            value={Number((settings.charges.gstPct * 100).toFixed(0))} min={0} max={50}
            onCommit={(v) => updateSettings({ charges: { ...settings.charges, gstPct: v / 100 } })} />
        </div>
        <div style={{ display: 'flex', gap: 12, fontSize: 11, flexWrap: 'wrap' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <input type="checkbox" checked={settings.charges.includeRoundTrip}
              onChange={(e) => updateSettings({ charges: { ...settings.charges, includeRoundTrip: e.target.checked } })} />
            Include round-trip costs in EV
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <input type="checkbox" checked={settings.charges.includeExerciseStt}
              onChange={(e) => updateSettings({ charges: { ...settings.charges, includeExerciseStt: e.target.checked } })} />
            Exercise STT
          </label>
        </div>
      </div>

      <div className="card">
        <div className="card-title"><span>Margin Estimate Parameters (display / ROI denominator)</span></div>
        <div className="grid-2">
          <DraftNumberInput id="margin-index-span" label="Index SPAN %"
            value={Number((settings.margin.indexSpanPct * 100).toFixed(1))} min={0} max={100} step={0.5}
            onCommit={(v) => updateSettings({ margin: { ...settings.margin, indexSpanPct: v / 100 } })} />
          <DraftNumberInput id="margin-index-elm" label="Index ELM %"
            value={Number((settings.margin.indexElmPct * 100).toFixed(1))} min={0} max={100} step={0.5}
            onCommit={(v) => updateSettings({ margin: { ...settings.margin, indexElmPct: v / 100 } })} />
          <DraftNumberInput id="margin-stock-span" label="Stock SPAN %"
            value={Number((settings.margin.stockSpanPct * 100).toFixed(1))} min={0} max={100} step={0.5}
            onCommit={(v) => updateSettings({ margin: { ...settings.margin, stockSpanPct: v / 100 } })} />
          <DraftNumberInput id="margin-stock-elm" label="Stock ELM %"
            value={Number((settings.margin.stockElmPct * 100).toFixed(1))} min={0} max={100} step={0.5}
            onCommit={(v) => updateSettings({ margin: { ...settings.margin, stockElmPct: v / 100 } })} />
        </div>
        <div className="dim" style={{ fontSize: 10 }}>
          Margin is an estimate for ROI labelling only; it never filters or sizes a recommendation.
        </div>
      </div>

      <div className="card">
        <div className="card-title"><span>Auto-Open Important Pages</span></div>
        <div className="grid-2">
          <div className="field">
            <label htmlFor="auto-open-mode">Mode</label>
            <select id="auto-open-mode" value={ao.mode} onChange={(e) => setAo({ mode: e.target.value as AutoOpenMode })}>
              <option value="off">Off</option>
              <option value="when-needed">When needed (recommended)</option>
              <option value="startup-and-needed">On Chrome startup + when needed</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="auto-open-pin">Pin auto-opened tabs</label>
            <select id="auto-open-pin" value={ao.pinTabs ? 'on' : 'off'}
              onChange={(e) => setAo({ pinTabs: e.target.value === 'on' })}>
              <option value="off">Off</option><option value="on">On</option>
            </select>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11, marginTop: 6 }}>
          {([
            ['optionChain', 'Option Chain'],
            ['liveCharts', 'Live Options Charts'],
            ['openInterest', 'Open Interest'],
          ] as const).map(([key, label]) => (
            <label key={key} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input type="checkbox" checked={ao[key]} onChange={(e) => setAo({ [key]: e.target.checked })} />
              {label}
            </label>
          ))}
        </div>
        <div className="dim" style={{ fontSize: 10, marginTop: 6 }}>
          Missing pages open in background tabs (no focus steal), symbol-aware with no duplicates.
          <strong> Builder is never auto-opened</strong> — it is a manual hand-off with a freshness warning.
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
          <button className="btn btn-xs btn-primary" onClick={() => void ensurePages({ trigger: 'manual', manual: true, toast: true })}>
            Open missing now
          </button>
          <span className="dim" style={{ fontSize: 10 }} role="status">
            {ao.mode === 'off' ? 'Auto-open OFF.' : autoOpenStatus?.lastMessage ?? 'Auto-open ready.'}
            {autoOpenStatus?.missingLabels.length ? ` Missing: ${autoOpenStatus.missingLabels.join(', ')}.` : ''}
            {autoOpenStatus?.lastError ? ` Last issue: ${autoOpenStatus.lastError}` : ''}
          </span>
        </div>
      </div>

      <div className="card">
        <div className="card-title"><span>Freshness &amp; Quote Quality</span></div>
        <div className="grid-3">
          <DraftNumberInput id="freshness-gate" label="Freshness label (sec)"
            value={settings.profit.freshnessMaxAgeSec} min={0} max={3600}
            onCommit={(v) => updateSettings({ profit: { ...settings.profit, freshnessMaxAgeSec: v } })} />
          <DraftNumberInput id="max-spread" label="Max spread % (bid/ask)"
            value={settings.profit.maxSpreadPct} min={0} max={100}
            onCommit={(v) => updateSettings({ profit: { ...settings.profit, maxSpreadPct: v } })} />
          <DraftNumberInput id="max-quote-age" label="Max quote age (sec)"
            value={settings.profit.maxQuoteAgeSec} min={0} max={3600}
            onCommit={(v) => updateSettings({ profit: { ...settings.profit, maxQuoteAgeSec: v } })} />
        </div>
        <div className="dim" style={{ fontSize: 10 }}>
          Data older than the freshness label is shown as STALE (and Builder warns);
          it is not hidden. Bid/ask is used when Sensibull provides it; otherwise legs are labelled LTP-priced.
        </div>
      </div>

      <div className="card">
        <div className="card-title"><span>Notifications (never gate recommendations)</span></div>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}>
          <input type="checkbox" checked={settings.profit.alertsEnabled}
            onChange={(e) => updateSettings({ profit: { ...settings.profit, alertsEnabled: e.target.checked } })} />
          Notifications enabled
        </label>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11, marginTop: 6 }}>
          {(Object.keys(NOTIFICATION_LABELS) as Array<keyof NotificationPrefs>).map((key) => (
            <label key={key} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input
                type="checkbox"
                checked={settings.profit.notifications[key]}
                disabled={!settings.profit.alertsEnabled}
                onChange={(e) =>
                  updateSettings({
                    profit: {
                      ...settings.profit,
                      notifications: { ...settings.profit.notifications, [key]: e.target.checked },
                    },
                  })
                }
              />
              {NOTIFICATION_LABELS[key]}
            </label>
          ))}
        </div>
        {notificationLog.length > 0 && (
          <details style={{ marginTop: 8 }}>
            <summary className="muted" style={{ cursor: 'pointer', fontSize: 10 }}>
              Notification log ({notificationLog.length})
            </summary>
            <div style={{ fontSize: 10, marginTop: 4 }}>
              {notificationLog.slice(0, 20).map((n) => (
                <div key={n.id}>
                  {timestampWithAge(n.ts)} • [{n.type}] {n.title} — {n.message}
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}

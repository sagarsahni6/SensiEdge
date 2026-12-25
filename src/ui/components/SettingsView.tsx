import { useAppStore } from '../../store/useAppStore';
import { BROKER_PRESETS } from '../../engine/charges';
import type { BrokerPresetId, DayCountBasis, VolModel } from '../../types/strategy';

export function SettingsView() {
  const settings = useAppStore((s) => s.settings);
  const sizingConfig = useAppStore((s) => s.sizingConfig);
  const watchlist = useAppStore((s) => s.watchlist);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const updateSizingConfig = useAppStore((s) => s.updateSizingConfig);
  const updateWatchlist = useAppStore((s) => s.updateWatchlist);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div className="card-title"><span>Appearance & Pricing (Black-76)</span></div>
        <div className="grid-2">
          <div className="field">
            <label>Theme</label>
            <select
              value={settings.theme}
              onChange={(e) => updateSettings({ theme: e.target.value as 'dark' | 'light' })}
            >
              <option value="dark">Dark Terminal</option>
              <option value="light">Light Clean</option>
            </select>
          </div>
          <div className="field">
            <label>Day Count Basis</label>
            <select
              value={settings.pricing.dayCountBasis}
              onChange={(e) => updateSettings({ pricing: { ...settings.pricing, dayCountBasis: e.target.value as DayCountBasis } })}
            >
              <option value="calendar365">Calendar (365 days)</option>
              <option value="trading252">Trading (252 days)</option>
            </select>
          </div>
          <div className="field">
            <label>Risk-Free Rate (%)</label>
            <input
              type="number"
              step="0.25"
              value={(settings.pricing.riskFreeRate * 100).toFixed(2)}
              onChange={(e) =>
                updateSettings({ pricing: { ...settings.pricing, riskFreeRate: Math.max(0, Number(e.target.value) / 100) } })
              }
            />
          </div>
          <div className="field">
            <label>Vol Smile Model</label>
            <select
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
        <div className="card-title"><span>Broker & 2026 NSE Statutory Charges</span></div>
        <div className="grid-2" style={{ marginBottom: 6 }}>
          <div className="field">
            <label>Broker Preset</label>
            <select
              value={settings.charges.preset}
              onChange={(e) => {
                const preset = e.target.value as BrokerPresetId;
                updateSettings({
                  charges: {
                    ...settings.charges,
                    preset,
                    brokeragePerOrder: BROKER_PRESETS[preset].brokeragePerOrder,
                  },
                });
              }}
            >
              {Object.entries(BROKER_PRESETS).map(([id, info]) => (
                <option key={id} value={id}>{info.label}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Brokerage / Order (₹)</label>
            <input
              type="number"
              value={settings.charges.brokeragePerOrder}
              onChange={(e) =>
                updateSettings({
                  charges: { ...settings.charges, preset: 'custom', brokeragePerOrder: Number(e.target.value) || 0 },
                })
              }
            />
          </div>
          <div className="field">
            <label>STT Sell (%)</label>
            <input
              type="number"
              step="0.01"
              value={(settings.charges.sttSellPct * 100).toFixed(3)}
              onChange={(e) =>
                updateSettings({ charges: { ...settings.charges, sttSellPct: (Number(e.target.value) || 0) / 100 } })
              }
            />
          </div>
          <div className="field">
            <label>NSE Txn (%)</label>
            <input
              type="number"
              step="0.001"
              value={(settings.charges.exchangeTxnPct * 100).toFixed(5)}
              onChange={(e) =>
                updateSettings({ charges: { ...settings.charges, exchangeTxnPct: (Number(e.target.value) || 0) / 100 } })
              }
            />
          </div>
          <div className="field">
            <label>Stamp Buy (%)</label>
            <input
              type="number"
              step="0.001"
              value={(settings.charges.stampDutyBuyPct * 100).toFixed(4)}
              onChange={(e) =>
                updateSettings({ charges: { ...settings.charges, stampDutyBuyPct: (Number(e.target.value) || 0) / 100 } })
              }
            />
          </div>
          <div className="field">
            <label>GST (%)</label>
            <input
              type="number"
              value={(settings.charges.gstPct * 100).toFixed(0)}
              onChange={(e) =>
                updateSettings({ charges: { ...settings.charges, gstPct: (Number(e.target.value) || 0) / 100 } })
              }
            />
          </div>
        </div>
        <div style={{ display: 'flex', gap: 12, fontSize: 11 }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <input
              type="checkbox"
              checked={settings.charges.includeRoundTrip}
              onChange={(e) => updateSettings({ charges: { ...settings.charges, includeRoundTrip: e.target.checked } })}
            />
            Round-trip (Entry + Exit)
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <input
              type="checkbox"
              checked={settings.charges.includeExerciseStt}
              onChange={(e) => updateSettings({ charges: { ...settings.charges, includeExerciseStt: e.target.checked } })}
            />
            Exercise STT
          </label>
        </div>
      </div>

      <div className="card">
        <div className="card-title"><span>Margin Model Parameters (Local Fallback)</span></div>
        <div className="grid-2">
          <div className="field">
            <label>Index SPAN %</label>
            <input
              type="number"
              step="0.5"
              value={(settings.margin.indexSpanPct * 100).toFixed(1)}
              onChange={(e) =>
                updateSettings({ margin: { ...settings.margin, indexSpanPct: (Number(e.target.value) || 0) / 100 } })
              }
            />
          </div>
          <div className="field">
            <label>Index ELM %</label>
            <input
              type="number"
              step="0.5"
              value={(settings.margin.indexElmPct * 100).toFixed(1)}
              onChange={(e) =>
                updateSettings({ margin: { ...settings.margin, indexElmPct: (Number(e.target.value) || 0) / 100 } })
              }
            />
          </div>
          <div className="field">
            <label>Stock SPAN %</label>
            <input
              type="number"
              step="0.5"
              value={(settings.margin.stockSpanPct * 100).toFixed(1)}
              onChange={(e) =>
                updateSettings({ margin: { ...settings.margin, stockSpanPct: (Number(e.target.value) || 0) / 100 } })
              }
            />
          </div>
          <div className="field">
            <label>Manual Margin Override ₹</label>
            <input
              type="number"
              placeholder="Auto"
              value={settings.margin.manualOverride ?? ''}
              onChange={(e) =>
                updateSettings({ margin: { ...settings.margin, manualOverride: e.target.value ? Number(e.target.value) : null } })
              }
            />
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-title"><span>Account Capital &amp; Risk Sizing</span></div>
        <div className="grid-2">
          <div className="field">
            <label>Account Capital (₹)</label>
            <input
              type="number"
              step="25000"
              value={sizingConfig.accountCapital}
              onChange={(e) => updateSizingConfig({ accountCapital: Math.max(10000, Number(e.target.value) || 0) })}
            />
          </div>
          <div className="field">
            <label>Max Risk / Trade (%)</label>
            <input
              type="number"
              step="0.25"
              value={sizingConfig.maxRiskPctPerTrade}
              onChange={(e) => updateSizingConfig({ maxRiskPctPerTrade: Math.max(0.1, Number(e.target.value) || 1) })}
            />
          </div>
          <div className="field">
            <label>Max Margin Util (%)</label>
            <input
              type="number"
              step="5"
              value={sizingConfig.maxMarginUtilPct}
              onChange={(e) => updateSizingConfig({ maxMarginUtilPct: Math.max(5, Math.min(100, Number(e.target.value) || 35)) })}
            />
          </div>
          <div className="field">
            <label>Kelly Fraction</label>
            <input
              type="number"
              step="0.05"
              min="0.05"
              max="1"
              value={sizingConfig.kellyFraction}
              onChange={(e) => updateSizingConfig({ kellyFraction: Math.max(0.05, Math.min(1, Number(e.target.value) || 0.25)) })}
            />
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-title"><span>Scanner Stock Watchlist (comma-separated)</span></div>
        <textarea
          rows={3}
          style={{ width: '100%', fontSize: 10 }}
          value={watchlist.stocks.join(', ')}
          onChange={(e) =>
            updateWatchlist({
              stocks: e.target.value
                .split(',')
                .map((x) => x.trim().toUpperCase())
                .filter(Boolean),
            })
          }
        />
      </div>

      <div className="card">
        <div className="card-title"><span>Exchange Freeze Quantities (Order Slicing)</span></div>
        <div className="grid-3">
          {Object.entries(settings.freezeQtyMap).map(([sym, qty]) => (
            <div key={sym} className="field">
              <label>{sym}</label>
              <input
                type="number"
                value={qty}
                onChange={(e) =>
                  updateSettings({
                    freezeQtyMap: { ...settings.freezeQtyMap, [sym]: Math.max(0, Number(e.target.value) || 0) },
                  })
                }
              />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

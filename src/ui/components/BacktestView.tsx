import { useMemo, useState } from 'react';
import { FlaskConical } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import {
  backtestHistory,
  parseHistoryCsv,
  type BacktestFamily,
} from '../../engine/backtest';
import { fmtInr } from '../utils/format';

const SAMPLE = `date,symbol,spot,atm_iv_pct,straddle
2026-12-01,NIFTY,25200,13.5,210
2026-12-02,NIFTY,25310,13.1,205
2026-12-03,NIFTY,25180,14.0,220
2026-12-04,NIFTY,25450,13.8,215`;

/** Historical CSV import + walk-forward backtest (Tier 3 #15). */
export function BacktestView() {
  const settings = useAppStore((s) => s.settings);
  const [csv, setCsv] = useState('');
  const [family, setFamily] = useState<BacktestFamily>('iron_condor');
  const [lotSize, setLotSize] = useState(65);

  const parsed = useMemo(() => (csv.trim() ? parseHistoryCsv(csv) : null), [csv]);
  const result = useMemo(
    () =>
      parsed && parsed.rows.length >= 2
        ? backtestHistory(parsed.rows, family, lotSize, settings.charges)
        : null,
    [parsed, family, lotSize, settings.charges],
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div className="card-title"><FlaskConical size={13} /> Historical CSV Backtest</div>
        <div className="text-muted" style={{ fontSize: 10, marginBottom: 6 }}>
          Format: <span className="mono">date,symbol,spot,atm_iv_pct,straddle</span> — one row per session.
          Strict validation; duplicates/bad rows rejected with reasons.
        </div>
        <textarea
          className="input mono"
          rows={7}
          style={{ width: '100%', fontSize: 10 }}
          placeholder={SAMPLE}
          value={csv}
          onChange={(e) => setCsv(e.target.value)}
          aria-label="Historical CSV data"
        />
        <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <label className="btn btn-xs" style={{ cursor: 'pointer' }}>
            Import CSV file
            <input
              type="file"
              accept=".csv,text/csv"
              style={{ display: 'none' }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void f.text().then(setCsv);
              }}
            />
          </label>
          <button className="btn btn-xs" onClick={() => setCsv(SAMPLE)}>Load sample</button>
          <select className="input" value={family} onChange={(e) => setFamily(e.target.value as BacktestFamily)} aria-label="Backtest family">
            <option value="iron_condor">Iron Condor (defined risk)</option>
            <option value="short_strangle_wings">Short Strangle + Wings</option>
            <option value="long_straddle">Long Straddle</option>
          </select>
          <label className="field-label">Lot size
            <input className="input mono" type="number" value={lotSize} style={{ width: 70 }}
              onChange={(e) => setLotSize(Math.max(1, Number(e.target.value) || 1))} />
          </label>
        </div>
        {parsed && parsed.errors.length > 0 && (
          <div className="alert-warn" style={{ marginTop: 6, fontSize: 10 }}>
            {parsed.errors.slice(0, 8).join(' ')}
          </div>
        )}
        {parsed && (
          <div className="text-muted" style={{ fontSize: 10, marginTop: 6 }}>
            {parsed.rows.length} valid rows.
          </div>
        )}
      </div>

      {result && (
        <div className="card">
          <div className="card-title">Walk-Forward Report — {result.family}</div>
          <div className="mono" style={{ fontSize: 11 }}>
            Trades {result.trades} • Win {result.winPct}% • Total {fmtInr(result.totalPnl, true)} •
            Expectancy/trade {fmtInr(result.expectancyPerTrade, true)} • Max drawdown {fmtInr(result.maxDrawdown)}
          </div>
          <table className="data-table" style={{ marginTop: 6 }}>
            <thead><tr><th>Month</th><th>Trades</th><th>P&L</th></tr></thead>
            <tbody>
              {result.walkForward.map((w) => (
                <tr key={w.period}>
                  <td>{w.period}</td><td className="mono">{w.trades}</td>
                  <td className="mono">{fmtInr(w.pnl, true)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="text-muted" style={{ fontSize: 10, marginTop: 6, paddingLeft: 14 }}>
            {result.limitations.map((l) => <li key={l}>{l}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

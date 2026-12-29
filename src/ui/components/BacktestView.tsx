import { useMemo, useState } from 'react';
import { FlaskConical } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import {
  backtestHistory,
  parseHistoryCsv,
  type BacktestFamily,
} from '../../engine/backtest';
import { fmtInr } from '../utils/format';
import { AiPanel } from './AiPanel';
import { backtestSnapshot } from '../../ai/snapshot-builder';
import {
  backtestHistoricalChains,
  parseHistoricalChainCsv,
  type HistoricalBacktestResult,
} from '../../engine/calibration';

const SAMPLE = `date,symbol,spot,atm_iv_pct,straddle
2026-12-01,NIFTY,25200,13.5,210
2026-12-02,NIFTY,25310,13.1,205
2026-12-03,NIFTY,25180,14.0,220
2026-12-04,NIFTY,25450,13.8,215`;

/** Spot/ATM-IV approximation + genuine imported-chain walk-forward backtest. */
export function BacktestView() {
  const settings = useAppStore((s) => s.settings);
  const [csv, setCsv] = useState('');
  const [family, setFamily] = useState<BacktestFamily>('iron_condor');
  const [lotSize, setLotSize] = useState(65);
  const [chainCsv, setChainCsv] = useState('');
  const [chainNote, setChainNote] = useState('');
  const [chainResult, setChainResult] = useState<HistoricalBacktestResult | null>(null);
  const [chainRunning, setChainRunning] = useState(false);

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
      <AiPanel
        title="AI Backtest Analyst"
        buttonLabel="Analyse backtest with AI"
        resultKey="backtest-analyst"
        disabledReason={result || chainResult ? null : 'Run a backtest first (approximation or historical chain).'}
        snapshot={() => {
          if (chainResult) {
            return backtestSnapshot(
              {
                summary: chainResult.summary,
                bySegment: chainResult.bySegment,
                popBuckets: chainResult.popBuckets,
                byFamily: chainResult.byFamily.slice(0, 12),
                bySymbol: chainResult.bySymbol.slice(0, 12),
                byRegime: chainResult.byRegime.slice(0, 12),
                skippedCount: chainResult.skipped.length,
                limitations: chainResult.limitations.slice(0, 10),
              },
              'historical-chain walk-forward',
            );
          }
          const source = result as unknown as Record<string, unknown> | null;
          const summary: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(source ?? {})) {
            if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean' || value === null) {
              summary[key] = value;
            } else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
              summary[key] = value.slice(0, 10);
            }
          }
          return backtestSnapshot(summary, 'spot ATM-IV approximation');
        }}
      />
      <div className="card">
        <div className="card-title"><FlaskConical size={13} aria-hidden="true" /> Spot / ATM-IV Approximation (not a genuine options backtest)</div>
        <div className="text-muted" style={{ fontSize: 10, marginBottom: 6 }}>
          Format: <span className="mono">date,symbol,spot,atm_iv_pct,straddle</span> — one row per session.
          This approximates payoff from spot moves and ATM IV/straddle only: no historical option
          chain, no intraday path, no real fills. Treat results as a rough sanity check, not evidence
          of strategy expectancy. Strict validation; duplicates/bad rows rejected with reasons.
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
          <label className="btn btn-xs" style={{ cursor: 'pointer' }} htmlFor="backtest-csv-file">
            Import CSV file
            <input
              id="backtest-csv-file"
              type="file"
              accept=".csv,text/csv"
              style={{ display: 'none' }}
              onChange={(e) => {
                const input = e.target;
                const f = input.files?.[0];
                if (f) {
                  void f.text()
                    .then(setCsv)
                    .catch((err) => setChainNote(`Could not read CSV file: ${String(err)}`))
                    .finally(() => { input.value = ''; });
                }
              }}
            />
          </label>
          <button className="btn btn-xs" onClick={() => setCsv(SAMPLE)}>Load sample</button>
          <select className="input" value={family} onChange={(e) => setFamily(e.target.value as BacktestFamily)} aria-label="Backtest family">
            <option value="iron_condor">Iron Condor (defined risk)</option>
            <option value="short_strangle_wings">Short Strangle + Wings</option>
            <option value="long_straddle">Long Straddle</option>
          </select>
          <label className="field-label" htmlFor="backtest-lot-size">Lot size
            <input id="backtest-lot-size" className="input mono" type="number" value={lotSize} style={{ width: 70 }}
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
          <div className="card-title">Approximation Report — {result.family} (sample n={result.trades})</div>
          {result.trades < 30 && (
            <div className="alert-warn" role="status" style={{ fontSize: 10.5, marginBottom: 6 }}>
              Insufficient data: {result.trades} simulated trades is below the 30-trade minimum for
              drawing expectancy conclusions. Numbers below are illustrative only.
            </div>
          )}
          <div className="mono" style={{ fontSize: 11 }}>
            Trades {result.trades} • Win {result.winPct}% • Total {fmtInr(result.totalPnl, true)} •
            Expectancy/trade {fmtInr(result.expectancyPerTrade, true)} • Worst peak-to-trough (approx.) {fmtInr(result.maxDrawdown)}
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

      <div className="card">
        <div className="card-title"><span>Historical Option-Chain Import</span></div>
        <div className="text-muted" style={{ fontSize: 10, marginBottom: 6 }}>
          Paste or load a historical chain CSV
          (<span className="mono">date,symbol,expiry,strike,option_type,lot_size,ltp,bid,ask,iv_pct,oi,volume,spot,forward</span>;
          optional <span className="mono">regime</span>). Walk-forward: each date sees only that date's
          chain, the top balanced candidate settles intrinsically at the expiry-date spot in the file,
          charges + 1.5% premium slippage deducted. Nothing is uploaded.
        </div>
        <label htmlFor="historical-chain-csv" className="field-label">Historical chain CSV</label>
        <textarea
          id="historical-chain-csv"
          className="input mono"
          rows={5}
          style={{ width: '100%', fontSize: 10 }}
          placeholder="date,symbol,expiry,strike,option_type,lot_size,ltp,bid,ask,iv_pct,oi,volume,spot,forward"
          value={chainCsv}
          onChange={(e) => setChainCsv(e.target.value)}
        />
        <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <label className="btn btn-xs" style={{ cursor: 'pointer' }} htmlFor="historical-chain-file">
            Import chain CSV file
            <input
              id="historical-chain-file"
              type="file"
              accept=".csv,text/csv"
              style={{ display: 'none' }}
              onChange={(e) => {
                const input = e.target;
                const f = input.files?.[0];
                if (f) {
                  void f.text()
                    .then(setChainCsv)
                    .catch((err) => setChainNote(`Could not read chain CSV file: ${String(err)}`))
                    .finally(() => { input.value = ''; });
                }
              }}
            />
          </label>
          <button
            className="btn btn-xs btn-primary"
            disabled={chainRunning || !chainCsv.trim()}
            onClick={() => {
              const parsedChain = parseHistoricalChainCsv(chainCsv);
              if (parsedChain.errors.length > 0 || parsedChain.rows.length === 0) {
                setChainResult(null);
                setChainNote(parsedChain.errors.slice(0, 8).join(' ') || 'No valid chain rows.');
                return;
              }
              setChainRunning(true);
              setChainNote(`Running walk-forward on ${parsedChain.rows.length} imported contract rows…`);
              window.setTimeout(() => {
                try {
                  const res = backtestHistoricalChains({
                    rows: parsedChain.rows,
                    pricing: settings.pricing,
                    charges: settings.charges,
                    margin: settings.margin,
                  });
                  setChainResult(res);
                  setChainNote(
                    `${res.summary.trades} settled trades, ${res.skipped.length} skipped date/symbol groups. ` +
                      (res.summary.sufficient ? 'Sample meets the 30-trade minimum.' : 'Insufficient data (<30 trades): descriptive only.'),
                  );
                } catch (err) {
                  setChainResult(null);
                  setChainNote(`Historical backtest failed: ${String(err)}`);
                } finally {
                  setChainRunning(false);
                }
              }, 10);
            }}
          >
            {chainRunning ? 'Running…' : 'Run historical-chain backtest'}
          </button>
        </div>
        {chainNote && <div className="dim" role="status" style={{ fontSize: 10, marginTop: 6 }}>{chainNote}</div>}
        {chainResult && (
          <div style={{ marginTop: 8 }}>
            <div className="mono" style={{ fontSize: 11 }}>
              Trades {chainResult.summary.trades} • Win {chainResult.summary.winPct ?? '—'}% • Total {fmtInr(chainResult.summary.totalPnl, true)} •
              Expectancy/trade {chainResult.summary.expectancyPerTrade === null ? '—' : fmtInr(chainResult.summary.expectancyPerTrade, true)} •
              Brier {chainResult.summary.brierScore ?? '—'} • Calibration error {chainResult.summary.calibrationErrorPts ?? '—'} pts
            </div>
            {!chainResult.summary.sufficient && (
              <div className="alert-warn" role="status" style={{ fontSize: 10.5, marginTop: 6 }}>
                Insufficient data: below 30 settled trades — do not draw expectancy or POP-calibration conclusions.
              </div>
            )}
            <table className="data-table" style={{ marginTop: 6 }}>
              <thead><tr><th>Segment</th><th>Trades</th><th>P&amp;L</th><th>Win %</th></tr></thead>
              <tbody>
                <tr><td>Calibration (first half)</td><td className="mono">{chainResult.bySegment.calibration.trades}</td><td className="mono">{fmtInr(chainResult.bySegment.calibration.totalPnl, true)}</td><td className="mono">{chainResult.bySegment.calibration.winPct ?? '—'}</td></tr>
                <tr><td>Out-of-sample (second half)</td><td className="mono">{chainResult.bySegment['out-of-sample'].trades}</td><td className="mono">{fmtInr(chainResult.bySegment['out-of-sample'].totalPnl, true)}</td><td className="mono">{chainResult.bySegment['out-of-sample'].winPct ?? '—'}</td></tr>
              </tbody>
            </table>
            <table className="data-table" style={{ marginTop: 6 }}>
              <thead><tr><th>POP bucket</th><th>Trades</th><th>Avg predicted POP</th><th>Realised win %</th><th>Error</th></tr></thead>
              <tbody>
                {chainResult.popBuckets.filter((b) => b.trades > 0).map((b) => (
                  <tr key={b.label}><td>{b.label}</td><td className="mono">{b.trades}</td><td className="mono">{b.avgPredictedPopPct ?? '—'}</td><td className="mono">{b.realisedWinPct ?? '—'}</td><td className="mono">{b.calibrationErrorPts ?? '—'}</td></tr>
                ))}
              </tbody>
            </table>
            {(['byFamily','bySymbol','byRegime'] as const).map((key) => chainResult[key].length > 0 && (
              <div key={key} className="mono dim" style={{ fontSize: 10, marginTop: 5 }}>
                {key === 'byFamily' ? 'By strategy' : key === 'bySymbol' ? 'By symbol' : 'By regime'}:{' '}
                {chainResult[key].map((g) => `${'family' in g ? g.family : 'symbol' in g ? g.symbol : g.regime} n=${g.trades} ${fmtInr(g.totalPnl, true)} win ${g.winPct ?? '—'}%`).join(' • ')}
              </div>
            ))}
            {chainResult.skipped.length > 0 && (
              <div className="dim" style={{ fontSize: 10, marginTop: 5 }}>
                Skipped: {chainResult.skipped.slice(0, 8).map((x) => `${x.date} ${x.symbol}: ${x.reason}`).join('; ')}
                {chainResult.skipped.length > 8 ? ` …and ${chainResult.skipped.length - 8} more` : ''}
              </div>
            )}
            <ul className="text-muted" style={{ fontSize: 10, marginTop: 6, paddingLeft: 14 }}>
              {chainResult.limitations.map((l) => <li key={l}>{l}</li>)}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

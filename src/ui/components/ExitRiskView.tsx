import { useEffect, useMemo, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { analyzeStrategy } from '../../engine/payoff';
import { evaluateExitRules, positionLegsFromCaptured, positionMtm } from '../../engine/exit-manager';
import { computeRiskHeat, killSwitchGate, stressLab, type PositionBook } from '../../engine/risk-heat';
import { fmtInr } from '../utils/format';
import { notifyOnce } from '../notify';
import { ensurePages } from '../auto-open-client';

/**
 * Exit & Risk (Bundle B): live exit rules on captured positions,
 * portfolio risk heat, daily kill switch, scenario stress lab.
 * Positions capture gap: entry prices often not captured -> MTM labelled
 * unavailable rather than invented.
 */
export function ExitRiskView() {
  const hub = useAppStore((s) => s.hub);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const market = getActiveMarket(hub);
  const autoOpenStatus = useAppStore((s) => s.autoOpenStatus);
  const positionsEnabled = settings.profit.autoOpen.positions;
  useEffect(() => {
    if (positionsEnabled) {
      void ensurePages({ trigger: 'exit-risk', includePositions: true, underlying: market?.underlying });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [positionsEnabled]);
  const [capital, setCapital] = useState(500000);
  const [dailyPnl, setDailyPnl] = useState(0);
  const [drawdownPct, setDrawdownPct] = useState(0);

  const books: PositionBook[] = useMemo(() => {
    if (!hub) return [];
    const out: PositionBook[] = [];
    for (const m of Object.values(hub.underlyings)) {
      const captured = m.positions ?? [];
      if (captured.length === 0) continue;
      const legs = positionLegsFromCaptured(captured, m);
      if (legs.length === 0) continue;
      const exp = m.selectedExpiry ?? Object.keys(m.chains).sort()[0];
      const chain = exp ? m.chains[exp] : undefined;
      const spot = m.spotPrice?.value ?? chain?.futurePrice ?? legs[0].forwardPrice;
      const analytics = analyzeStrategy(
        legs, spot, chain?.futurePrice || spot, m.isIndex,
        settings.pricing, settings.charges, settings.margin,
      );
      out.push({ symbol: m.underlying, isIndex: m.isIndex, spot, legs, analytics });
    }
    return out;
  }, [hub, settings]);

  const heat = useMemo(() => computeRiskHeat(books), [books]);
  const stress = useMemo(() => stressLab(books, capital), [books, capital]);
  const kill = killSwitchGate(
    {
      capital,
      dailyPnl,
      openPositions: books.length,
      drawdownPct,
      manuallyPaused: settings.profit.alertsPaused,
    },
    settings.profit,
  );

  const activeBook = books.find((b) => b.symbol === market?.underlying) ?? books[0];
  const alerts = useMemo(
    () =>
      activeBook
        ? evaluateExitRules({
            legs: activeBook.legs,
            analytics: activeBook.analytics,
            spot: activeBook.spot,
            nowMs: Date.now(),
          })
        : [],
    [activeBook],
  );

  useEffect(() => {
    const enabled = settings.profit.alertsEnabled && !settings.profit.alertsPaused;
    for (const a of alerts) {
      if (a.level === 'TP' || a.level === 'SL' || a.level === 'STRIKE' || a.level === 'TIME') {
        notifyOnce(`exit-${activeBook?.symbol}-${a.level}`, `SensiEdge exit ${a.level}`, a.message, enabled);
      }
    }
  }, [alerts, activeBook?.symbol, settings.profit.alertsEnabled, settings.profit.alertsPaused]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div className="card-title"><ShieldAlert size={13} /> Daily Kill Switch</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6 }}>
          <label className="field-label">Capital ₹
            <input className="input mono" type="number" value={capital} onChange={(e) => setCapital(Number(e.target.value) || 0)} />
          </label>
          <label className="field-label">Today P&L ₹
            <input className="input mono" type="number" value={dailyPnl} onChange={(e) => setDailyPnl(Number(e.target.value) || 0)} />
          </label>
          <label className="field-label">Drawdown %
            <input className="input mono" type="number" value={drawdownPct} onChange={(e) => setDrawdownPct(Number(e.target.value) || 0)} />
          </label>
        </div>
        <div className="text-muted" style={{ fontSize: 10, marginTop: 6 }}>
          Limits: daily loss {settings.profit.dailyLossLimitPct}% capital • max {settings.profit.maxPositions} positions •
          drawdown stop {settings.profit.drawdownStopPct}% (half size at {settings.profit.drawdownStopPct / 2}%).
          Open books detected: {books.length}.
        </div>
        {kill.reasons.length > 0 ? (
          <div className={kill.blocked ? 'alert-bear' : 'alert-warn'} style={{ marginTop: 6 }}>
            {kill.blocked ? 'NO-TRADE — ' : ''}{kill.reasons.join(' ')}
          </div>
        ) : (
          <div className="text-muted" style={{ fontSize: 10, marginTop: 6 }}>Kill switch clear. Size multiplier ×{kill.sizeMultiplier}.</div>
        )}
        <button
          className="btn btn-xs"
          style={{ marginTop: 6 }}
          onClick={() => updateSettings({ profit: { ...settings.profit, alertsPaused: !settings.profit.alertsPaused } })}
        >
          {settings.profit.alertsPaused ? 'Resume alerts / trading' : 'Pause alerts / trading (kill switch)'}
        </button>
      </div>

      <div className="card">
        <div className="card-title">Live Exit Manager {activeBook ? `— ${activeBook.symbol}` : ''}</div>
        {!activeBook ? (
          <div className="text-muted" style={{ fontSize: 11 }}>
            No captured positions. Open Sensibull Positions/Builder with an open position; legs are read
            passively. Entry prices are often not captured — MTM then shows unavailable, never invented.
            {positionsEnabled
              ? ` Auto-open Positions is ON${autoOpenStatus?.lastMessage ? ` — ${autoOpenStatus.lastMessage}` : ''}`
              : ' Enable Settings → Auto-Open → Positions to auto-open it here.'}
            <div style={{ marginTop: 6 }}>
              <button className="btn btn-xs" onClick={() => void ensurePages({
                trigger: 'manual', manual: true, includePositions: true,
                underlying: market?.underlying, toast: true,
              })}>
                Open missing now (incl. Positions)
              </button>
            </div>
          </div>
        ) : (
          <>
            {(() => {
              const mtm = positionMtm(activeBook.legs);
              return (
                <div className="mono" style={{ fontSize: 11 }}>
                  MTM: {mtm.mtmInr !== null ? fmtInr(mtm.mtmInr, true) : 'unavailable (entry not captured)'} •
                  Margin est {fmtInr(activeBook.analytics.margin.estimated)} • Δ {activeBook.analytics.netGreeks.delta.toFixed(1)} •
                  Θ {fmtInr(activeBook.analytics.netGreeks.theta)}/day • ν {fmtInr(activeBook.analytics.netGreeks.vega)}/pt
                </div>
              );
            })()}
            {alerts.length === 0 && <div className="text-muted" style={{ fontSize: 11, marginTop: 6 }}>No exit rule triggered.</div>}
            {alerts.map((a, i) => (
              <div key={i} className={a.level === 'INFO' ? 'text-muted' : 'alert-warn'} style={{ fontSize: 11, marginTop: 6 }}>
                <strong>{a.level}</strong> {a.message}
              </div>
            ))}
            <div className="text-muted" style={{ fontSize: 10, marginTop: 6 }}>
              Roll vs close vs hold: use Builder leg-roll simulator (now mark-to-market incl. charges).
            </div>
          </>
        )}
      </div>

      <div className="card">
        <div className="card-title">Portfolio Risk Heat & Stress Lab</div>
        {books.length === 0 ? (
          <div className="text-muted" style={{ fontSize: 11 }}>No position books captured yet.</div>
        ) : (
          <>
            <div className="mono" style={{ fontSize: 11 }}>
              Margin {fmtInr(heat.totalMargin)} • Δ {heat.netDelta} • Γ {heat.netGamma} • Θ {fmtInr(heat.netTheta)}/day •
              ν {fmtInr(heat.netVega)}/pt • Index Δ-notional {fmtInr(heat.indexDeltaNotional, true)}
            </div>
            <div className="mono" style={{ fontSize: 11, marginTop: 4 }}>
              Worst shock: {heat.worstShockLabel} → {fmtInr(heat.worstShockPnl, true)}
            </div>
            <table className="data-table" style={{ marginTop: 6 }}>
              <thead><tr><th>Scenario</th><th>P&L</th><th>Margin headroom</th></tr></thead>
              <tbody>
                {stress.map((r) => (
                  <tr key={r.label}>
                    <td>{r.label}</td>
                    <td className="mono">{fmtInr(r.pnl, true)}</td>
                    <td className="mono">{fmtInr(r.marginHeadroom)}{r.marginHeadroom < 0 ? ' MARGIN CALL ZONE' : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  );
}

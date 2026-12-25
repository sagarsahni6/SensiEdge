import { useState } from 'react';
import { Plus, Trash2, Upload, ArrowUpDown, ShieldPlus, CalendarArrowUp } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { analyzeStrategy } from '../../engine/payoff';
import { addProtectiveWing, rollLegNextExpiry, rollLegStrike, simulateRoll, type RollComparison } from '../../engine/roll-simulator';
import { parseStrategyJson } from '../../exports/json-export';
import { PayoffChart } from '../charts/PayoffChart';
import type { ActionSide, OptionType } from '../../types/market';
import type { StrategyLeg } from '../../types/strategy';
import { fmtInr } from '../utils/format';

export function BuilderView() {
  const hub = useAppStore((s) => s.hub);
  const builderLegs = useAppStore((s) => s.builderLegs);
  const builderName = useAppStore((s) => s.builderName);
  const settings = useAppStore((s) => s.settings);
  const setBuilderLegs = useAppStore((s) => s.setBuilderLegs);
  const setToast = useAppStore((s) => s.setToast);

  const market = getActiveMarket(hub);
  const expiries = market ? Object.keys(market.chains).sort() : [];
  const [newExp, setNewExp] = useState(expiries[0] ?? '');
  const [newStrike, setNewStrike] = useState<number>(0);
  const [newType, setNewType] = useState<OptionType>('CE');
  const [newAction, setNewAction] = useState<ActionSide>('SELL');
  const [rollPreview, setRollPreview] = useState<RollComparison | null>(null);

  if (!market || expiries.length === 0) {
    return (
      <div className="card empty-state">
        Load an Option Chain tab first to build or simulate leg rolls.
      </div>
    );
  }

  const activeExp = newExp && market.chains[newExp] ? newExp : expiries[0];
  const chain = market.chains[activeExp];
  const strikes = Array.from(
    new Set([...Object.keys(chain.calls).map(Number), ...Object.keys(chain.puts).map(Number)]),
  ).sort((a, b) => a - b);
  const activeStrike = newStrike && strikes.includes(newStrike) ? newStrike : chain.atmStrike || strikes[Math.floor(strikes.length / 2)];
  const spotRef = market.spotPrice?.value ?? chain.futurePrice;
  const fwdRef = chain.futurePrice || spotRef;

  const analytics =
    builderLegs.length > 0
      ? analyzeStrategy(builderLegs, spotRef, fwdRef, market.isIndex, settings.pricing, settings.charges, settings.margin, {
          builderExactMargin: market.builderState?.exactMargin,
          atmIvOverride: chain.atmIv,
        })
      : null;

  const handleAddLeg = () => {
    const c = newType === 'CE' ? chain.calls[activeStrike] : chain.puts[activeStrike];
    if (!c) {
      setToast('Selected strike not available.');
      return;
    }
    const leg: StrategyLeg = {
      id: `${c.expiry}-${c.strike}-${c.optionType}-${newAction}-${Date.now()}`,
      underlying: c.underlying,
      expiry: c.expiry,
      expiryLabel: c.expiryLabel,
      strike: c.strike,
      optionType: c.optionType,
      action: newAction,
      lots: 1,
      lotSize: c.lotSize,
      entryPrice: c.ltp,
      currentLtp: c.ltp,
      iv: c.iv ?? chain.atmIv ?? 0.14,
      forwardPrice: chain.futurePrice || spotRef,
      tradingsymbol: c.tradingsymbol,
      oi: c.oi,
      volume: c.volume,
      isLiquid: c.isLiquid,
      warnings: c.liquidityWarnings,
    };
    setRollPreview(null);
    setBuilderLegs([...builderLegs, leg]);
  };

  const handleImportJson = () => {
    const raw = window.prompt('Paste sensiedge-v1 JSON:');
    if (!raw) return;
    try {
      const parsed = parseStrategyJson(raw);
      setBuilderLegs(parsed.legs, parsed.name);
      setRollPreview(null);
      setToast(`Imported "${parsed.name}" (${parsed.legs.length} legs).`);
    } catch (err) {
      setToast(String(err));
    }
  };

  const previewAdjustment = (res: { nextLegs: StrategyLeg[]; label: string } | null) => {
    if (!res) {
      setToast('Adjustment not available (missing adjacent strike/expiry).');
      return;
    }
    setRollPreview(
      simulateRoll(builderLegs, res.nextLegs, res.label, market, settings.pricing, settings.charges, settings.margin),
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div className="card-title">
          <span>Custom Builder: {builderName}</span>
          <div style={{ display: 'flex', gap: 4 }}>
            <button className="btn btn-xs" onClick={handleImportJson}>
              <Upload size={11} /> Import JSON
            </button>
            <button
              className="btn btn-xs btn-danger"
              onClick={() => {
                setBuilderLegs([]);
                setRollPreview(null);
              }}
            >
              Clear
            </button>
          </div>
        </div>

        <div className="grid-3" style={{ marginBottom: 6 }}>
          <div className="field">
            <label>Expiry</label>
            <select value={activeExp} onChange={(e) => setNewExp(e.target.value)}>
              {expiries.map((e) => (
                <option key={e} value={e}>{market.chains[e].expiryLabel ?? e}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Strike</label>
            <select value={activeStrike} onChange={(e) => setNewStrike(Number(e.target.value))}>
              {strikes.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Type / Side</label>
            <div style={{ display: 'flex', gap: 3 }}>
              <select value={newType} onChange={(e) => setNewType(e.target.value as OptionType)} style={{ flex: 1 }}>
                <option value="CE">CE</option>
                <option value="PE">PE</option>
              </select>
              <select value={newAction} onChange={(e) => setNewAction(e.target.value as ActionSide)} style={{ flex: 1 }}>
                <option value="SELL">S</option>
                <option value="BUY">B</option>
              </select>
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span className="tag info" style={{ padding: '5px 8px' }}>1 Lot Fixed</span>
          <button className="btn btn-primary" style={{ flex: 1 }} onClick={handleAddLeg}>
            <Plus size={12} /> Add Leg
          </button>
        </div>
      </div>

      {builderLegs.length > 0 && (
        <div className="card">
          <div className="card-title"><span>Legs & Roll Simulator</span></div>
          <table className="table mono">
            <thead>
              <tr>
                <th>Side</th>
                <th>Leg</th>
                <th>Lots</th>
                <th>Entry</th>
                <th>Roll / Adj</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {builderLegs.map((l) => (
                <tr key={l.id}>
                  <td>
                    <button
                      className={`tag ${l.action === 'BUY' ? 'bull' : 'bear'}`}
                      style={{ cursor: 'pointer' }}
                      onClick={() =>
                        setBuilderLegs(
                          builderLegs.map((x) => (x.id === l.id ? { ...x, action: x.action === 'BUY' ? 'SELL' : 'BUY' } : x)),
                        )
                      }
                      title="Toggle BUY / SELL"
                    >
                      {l.action}
                    </button>
                  </td>
                  <td>{l.expiryLabel ?? l.expiry.slice(5)} {l.strike}{l.optionType}</td>
                  <td>{l.lots}x</td>
                  <td>₹{l.entryPrice.toFixed(1)}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 2 }}>
                      <button
                        className="btn btn-xs"
                        title="Roll strike up"
                        onClick={() => previewAdjustment(rollLegStrike(builderLegs, l.id, 1, market))}
                      >
                        <ArrowUpDown size={10} />+1
                      </button>
                      <button
                        className="btn btn-xs"
                        title="Roll strike down"
                        onClick={() => previewAdjustment(rollLegStrike(builderLegs, l.id, -1, market))}
                      >
                        -1
                      </button>
                      {expiries.length > 1 && (
                        <button
                          className="btn btn-xs"
                          title="Roll out to next expiry"
                          onClick={() => previewAdjustment(rollLegNextExpiry(builderLegs, l.id, market))}
                        >
                          <CalendarArrowUp size={10} />
                        </button>
                      )}
                      {l.action === 'SELL' && (
                        <button
                          className="btn btn-xs"
                          title="Add protective wing (+2 strikes OTM)"
                          onClick={() => previewAdjustment(addProtectiveWing(builderLegs, l.id, 2, market))}
                        >
                          <ShieldPlus size={10} />
                        </button>
                      )}
                    </div>
                  </td>
                  <td>
                    <button
                      className="btn btn-xs btn-danger"
                      onClick={() => {
                        setRollPreview(null);
                        setBuilderLegs(builderLegs.filter((x) => x.id !== l.id));
                      }}
                    >
                      <Trash2 size={10} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {rollPreview && (
        <div className="card" style={{ borderColor: '#c084fc' }}>
          <div className="card-title">
            <span style={{ color: '#c084fc' }}>Preview: {rollPreview.actionLabel}</span>
            <div style={{ display: 'flex', gap: 4 }}>
              <button
                className="btn btn-xs btn-primary"
                onClick={() => {
                  setBuilderLegs(rollPreview.adjustedLegs);
                  setRollPreview(null);
                  setToast('Adjustment applied.');
                }}
              >
                Apply
              </button>
              <button className="btn btn-xs" onClick={() => setRollPreview(null)}>Dismiss</button>
            </div>
          </div>
          <div className="grid-3 mono" style={{ fontSize: 10 }}>
            <div>Cashflow: <strong className={rollPreview.rollCashflow >= 0 ? 'pos' : 'neg'}>{fmtInr(rollPreview.rollCashflow, true)}</strong></div>
            <div>Δ Shift: <strong>{rollPreview.deltaShift >= 0 ? '+' : ''}{rollPreview.deltaShift.toFixed(1)}</strong></div>
            <div>Θ Shift: <strong>{rollPreview.thetaShift >= 0 ? '+' : ''}{rollPreview.thetaShift.toFixed(0)}/d</strong></div>
            <div>ν Shift: <strong>{rollPreview.vegaShift >= 0 ? '+' : ''}{rollPreview.vegaShift.toFixed(0)}</strong></div>
            <div>Margin Δ: <strong>{fmtInr(rollPreview.marginShift, true)}</strong></div>
            <div>POP Δ: <strong className={rollPreview.popShift >= 0 ? 'pos' : 'neg'}>{rollPreview.popShift >= 0 ? '+' : ''}{rollPreview.popShift.toFixed(1)}%</strong></div>
          </div>
        </div>
      )}

      {analytics && (
        <div className="card">
          <div className="card-title">
            <span>Live Payoff & Adjustment Overlay</span>
            <span className="mono" style={{ fontSize: 10 }}>
              POP {analytics.popPct.toFixed(1)}% • Margin {fmtInr(analytics.margin.estimated)}
            </span>
          </div>
          <PayoffChart
            curve={analytics.curve}
            compareCurve={rollPreview?.adjusted.curve}
            spot={spotRef}
            breakevens={analytics.breakevens}
            height={230}
            isLight={settings.theme === 'light'}
          />
        </div>
      )}
    </div>
  );
}

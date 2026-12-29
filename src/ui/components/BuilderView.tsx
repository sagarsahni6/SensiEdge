import { useState } from 'react';
import { Plus, Trash2, Upload, ArrowUpDown, ShieldPlus, CalendarArrowUp } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { analyzeStrategy } from '../../engine/payoff';
import { parseStrategyJson } from '../../exports/json-export';
import { PayoffChart } from '../charts/PayoffChart';
import type { ActionSide, OptionType } from '../../types/market';
import type { StrategyAnalytics, StrategyLeg } from '../../types/strategy';
import { fmtInr } from '../utils/format';

interface AdjustmentPreview {
  actionLabel: string;
  adjustedLegs: StrategyLeg[];
  adjusted: StrategyAnalytics;
  premiumShift: number;
  deltaShift: number;
  thetaShift: number;
  vegaShift: number;
  marginShift: number;
  popShift: number;
}

type MarketState = ReturnType<typeof getActiveMarket>;

function legFromContract(market: NonNullable<MarketState>, expiry: string, strike: number, type: OptionType, action: ActionSide, lots: number): StrategyLeg | null {
  const chain = market.chains[expiry];
  const c = type === 'CE' ? chain?.calls[strike] : chain?.puts[strike];
  if (!chain || !c || !(c.lotSize > 0) || (c.iv ?? chain.atmIv) == null) return null;
  return {
    id: `${c.expiry}-${c.strike}-${c.optionType}-${action}-${Date.now()}`,
    underlying: c.underlying, expiry: c.expiry, expiryLabel: c.expiryLabel,
    strike: c.strike, optionType: c.optionType, action, lots, lotSize: c.lotSize,
    entryPrice: c.ltp, currentLtp: c.ltp, iv: (c.iv ?? chain.atmIv) as number, ivSource: c.iv != null ? 'MARKET' : 'ASSUMED',
    forwardPrice: chain.futurePrice || market.spotPrice?.value || c.strike,
    tradingsymbol: c.tradingsymbol, oi: c.oi, volume: c.volume,
    isLiquid: c.isLiquid, warnings: c.liquidityWarnings,
  };
}

function adjustLegStrike(legs: StrategyLeg[], id: string, steps: number, market: NonNullable<MarketState>) {
  const leg = legs.find((l) => l.id === id);
  if (!leg) return null;
  const chain = market.chains[leg.expiry];
  if (!chain) return null;
  const strikes = Array.from(new Set([...Object.keys(chain.calls).map(Number), ...Object.keys(chain.puts).map(Number)])).sort((a,b)=>a-b);
  const idx = strikes.indexOf(leg.strike);
  const nextStrike = strikes[idx + steps];
  if (nextStrike === undefined) return null;
  const next = legFromContract(market, leg.expiry, nextStrike, leg.optionType, leg.action, leg.lots);
  if (!next) return null;
  return { nextLegs: legs.map((l) => l.id === id ? { ...next, id: l.id } : l), label: `Move ${leg.strike}${leg.optionType} to ${nextStrike}${leg.optionType} (manual what-if)` };
}

function adjustLegNextExpiry(legs: StrategyLeg[], id: string, market: NonNullable<MarketState>) {
  const leg = legs.find((l) => l.id === id);
  if (!leg) return null;
  const expiries = Object.keys(market.chains).sort();
  const nextExpiry = expiries[expiries.indexOf(leg.expiry) + 1];
  if (!nextExpiry) return null;
  const chain = market.chains[nextExpiry];
  const strikes = Array.from(new Set([...Object.keys(chain.calls).map(Number), ...Object.keys(chain.puts).map(Number)])).sort((a,b)=>a-b);
  const nearest = strikes.reduce((best, k) => Math.abs(k-leg.strike) < Math.abs(best-leg.strike) ? k : best, strikes[0]);
  const next = legFromContract(market, nextExpiry, nearest, leg.optionType, leg.action, leg.lots);
  if (!next) return null;
  return { nextLegs: legs.map((l) => l.id === id ? { ...next, id: l.id } : l), label: `Move ${leg.strike}${leg.optionType} to ${nextExpiry} ${nearest}${leg.optionType} (manual what-if)` };
}

function addWing(legs: StrategyLeg[], id: string, steps: number, market: NonNullable<MarketState>) {
  const leg = legs.find((l) => l.id === id);
  if (!leg || leg.action !== 'SELL') return null;
  const chain = market.chains[leg.expiry];
  if (!chain) return null;
  const strikes = Array.from(new Set([...Object.keys(chain.calls).map(Number), ...Object.keys(chain.puts).map(Number)])).sort((a,b)=>a-b);
  const idx = strikes.indexOf(leg.strike);
  const wingStrike = strikes[idx + (leg.optionType === 'CE' ? steps : -steps)];
  if (wingStrike === undefined) return null;
  const wing = legFromContract(market, leg.expiry, wingStrike, leg.optionType, 'BUY', leg.lots);
  if (!wing) return null;
  return { nextLegs: [...legs, wing], label: `Add bought ${wingStrike}${leg.optionType} wing (manual what-if)` };
}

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
  const [rollPreview, setRollPreview] = useState<AdjustmentPreview | null>(null);

  if (!market || expiries.length === 0) {
    return (
      <div className="card empty-state">
        Load an Option Chain tab first to build a strategy or preview a manual leg adjustment.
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

  const activeLegs = builderLegs.filter((l) => l.underlying.toUpperCase() === market.underlying.toUpperCase());
  const analytics =
    activeLegs.length > 0 && activeLegs.length === builderLegs.length
      ? analyzeStrategy(activeLegs, spotRef, fwdRef, market.isIndex, settings.pricing, settings.charges, settings.margin, {
          builderExactMargin: market.builderState?.exactMargin,
          atmIvOverride: chain.atmIv,
          chainsByExpiry: market.chains,
        })
      : null;

  const handleAddLeg = () => {
    const c = newType === 'CE' ? chain.calls[activeStrike] : chain.puts[activeStrike];
    if (!c || (c.iv ?? chain.atmIv) == null || !(c.lotSize > 0)) {
      setToast('Selected strike unavailable (missing IV or lot size; not guessed).');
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
      iv: (c.iv ?? chain.atmIv) as number, ivSource: c.iv != null ? 'MARKET' : 'ASSUMED',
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
    if (!res || !analytics) {
      setToast('Adjustment not available (missing adjacent strike/expiry or current analytics).');
      return;
    }
    const adjusted = analyzeStrategy(res.nextLegs, spotRef, fwdRef, market.isIndex, settings.pricing, settings.charges, settings.margin, {
      atmIvOverride: chain.atmIv,
      chainsByExpiry: market.chains,
    });
    const baseEstMargin =
      analytics.margin.source === 'BUILDER' || analytics.margin.source === 'EXACT_V4'
        ? analyzeStrategy(activeLegs, spotRef, fwdRef, market.isIndex, settings.pricing, settings.charges, settings.margin, {
            atmIvOverride: chain.atmIv,
            chainsByExpiry: market.chains,
            skipGreekCurve: true,
          }).margin.estimated
        : analytics.margin.estimated;
    setRollPreview({
      actionLabel: res.label,
      adjustedLegs: res.nextLegs,
      adjusted,
      premiumShift: adjusted.netPremium - analytics.netPremium,
      deltaShift: adjusted.netGreeks.delta - analytics.netGreeks.delta,
      thetaShift: adjusted.netGreeks.theta - analytics.netGreeks.theta,
      vegaShift: adjusted.netGreeks.vega - analytics.netGreeks.vega,
      marginShift: (adjusted.margin.estimated ?? 0) - (baseEstMargin ?? 0),
      popShift: adjusted.popPct - analytics.popPct,
    });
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
            <label htmlFor="builder-expiry">Expiry</label>
            <select id="builder-expiry" value={activeExp} onChange={(e) => setNewExp(e.target.value)}>
              {expiries.map((e) => (
                <option key={e} value={e}>{market.chains[e].expiryLabel ?? e}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="builder-strike">Strike</label>
            <select id="builder-strike" value={activeStrike} onChange={(e) => setNewStrike(Number(e.target.value))}>
              {strikes.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="builder-type">Type / Side</label>
            <div style={{ display: 'flex', gap: 3 }}>
              <select id="builder-type" aria-label="Option type" value={newType} onChange={(e) => setNewType(e.target.value as OptionType)} style={{ flex: 1 }}>
                <option value="CE">CE</option>
                <option value="PE">PE</option>
              </select>
              <select id="builder-side" aria-label="Order side" value={newAction} onChange={(e) => setNewAction(e.target.value as ActionSide)} style={{ flex: 1 }}>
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
          <div className="card-title"><span>Legs & Manual Adjustment Preview</span></div>
          <table className="table mono">
            <thead>
              <tr>
                <th>Side</th>
                <th>Leg</th>
                <th>Lots</th>
                <th>Entry</th>
                <th>Adjust</th>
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
                      onClick={() => {
                        setRollPreview(null);
                        setBuilderLegs(
                          builderLegs.map((x) => (x.id === l.id ? { ...x, action: x.action === 'BUY' ? 'SELL' : 'BUY' } : x)),
                        );
                      }}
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
                        title="Preview strike one step up"
                        onClick={() => previewAdjustment(adjustLegStrike(builderLegs, l.id, 1, market))}
                      >
                        <ArrowUpDown size={10} />+1
                      </button>
                      <button
                        className="btn btn-xs"
                        title="Preview strike one step down"
                        onClick={() => previewAdjustment(adjustLegStrike(builderLegs, l.id, -1, market))}
                      >
                        -1
                      </button>
                      {expiries.length > 1 && (
                        <button
                          className="btn btn-xs"
                          title="Preview next expiry"
                          onClick={() => previewAdjustment(adjustLegNextExpiry(builderLegs, l.id, market))}
                        >
                          <CalendarArrowUp size={10} />
                        </button>
                      )}
                      {l.action === 'SELL' && (
                        <button
                          className="btn btn-xs"
                          title="Add protective wing (+2 strikes OTM)"
                          onClick={() => previewAdjustment(addWing(builderLegs, l.id, 2, market))}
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
            <div>Premium Δ: <strong>{fmtInr(rollPreview.premiumShift, true)}</strong></div>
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
              POP {analytics.popPct.toFixed(1)}% • Margin {analytics.margin.estimated === null ? 'unavailable' : fmtInr(analytics.margin.estimated)}
            </span>
          </div>
          <PayoffChart
            curve={analytics.curve}
            compareCurve={rollPreview?.adjusted.curve}
            spot={spotRef}
            breakevens={analytics.breakevens}
            height={230}
          />
        </div>
      )}
    </div>
  );
}

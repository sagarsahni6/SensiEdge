import { Play, SlidersHorizontal } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { STRATEGY_FAMILIES } from '../../engine/templates';
import type { BiasDirection, StrategyFamilyId } from '../../types/strategy';

export function FilterBar() {
  const hub = useAppStore((s) => s.hub);
  const filters = useAppStore((s) => s.filters);
  const isGenerating = useAppStore((s) => s.isGenerating);
  const updateFilters = useAppStore((s) => s.updateFilters);
  const runGeneration = useAppStore((s) => s.runGeneration);
  const market = getActiveMarket(hub);

  const expiries = market ? Object.keys(market.chains).sort() : [];
  const selectedPrimary = filters.primaryExpiry ?? market?.selectedExpiry ?? expiries[0] ?? '';

  const toggleFamily = (id: StrategyFamilyId) => {
    const exists = filters.enabledFamilies.includes(id);
    const next = exists
      ? filters.enabledFamilies.filter((f) => f !== id)
      : [...filters.enabledFamilies, id];
    updateFilters({ enabledFamilies: next });
  };

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div className="card-title" style={{ marginBottom: 0 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <SlidersHorizontal size={12} /> Generator Controls
        </span>
        <div style={{ display: 'flex', gap: 4 }}>
          <button
            className={`chip ${filters.mode === 'auto' ? 'active' : ''}`}
            onClick={() => updateFilters({ mode: 'auto' })}
          >
            Auto-Bias
          </button>
          <button
            className={`chip ${filters.mode === 'manual' ? 'active' : ''}`}
            onClick={() => updateFilters({ mode: 'manual' })}
          >
            Manual View
          </button>
        </div>
      </div>

      <div className="grid-2">
        <div className="field">
          <label htmlFor="filter-primary-expiry-1">Primary Expiry</label>
          <select id="filter-primary-expiry-1"
            value={selectedPrimary}
            onChange={(e) => updateFilters({ primaryExpiry: e.target.value || null })}
          >
            {expiries.map((e) => (
              <option key={e} value={e}>{market?.chains[e]?.expiryLabel ?? e}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="filter-2nd-expiry-cal-diag-2">2nd Expiry (Cal/Diag)</label>
          <select id="filter-2nd-expiry-cal-diag-2"
            value={filters.secondaryExpiry ?? ''}
            onChange={(e) => updateFilters({ secondaryExpiry: e.target.value || null })}
          >
            <option value="">Auto Next</option>
            {expiries.filter((e) => e > selectedPrimary).map((e) => (
              <option key={e} value={e}>{market?.chains[e]?.expiryLabel ?? e}</option>
            ))}
          </select>
        </div>
      </div>

      {filters.mode === 'manual' && (
        <div className="grid-2">
          <div className="field">
            <label htmlFor="filter-direction-bias-3">Direction Bias</label>
          <select id="filter-direction-bias-3"
              value={filters.manualDirection}
              onChange={(e) => updateFilters({ manualDirection: e.target.value as BiasDirection })}
            >
              <option value="NEUTRAL">Neutral / Range</option>
              <option value="BULLISH">Bullish</option>
              <option value="BEARISH">Bearish</option>
              <option value="VOLATILE">Volatile / Breakout</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="filter-iv-shift-pts-4">IV Shift (pts)</label>
          <input id="filter-iv-shift-pts-4"
              type="number"
              step="0.5"
              value={filters.targetIvShiftPts}
              onChange={(e) => updateFilters({ targetIvShiftPts: Number(e.target.value) || 0 })}
            />
          </div>
          <div className="field">
            <label htmlFor="filter-target-range-low-5">Target Range Low</label>
          <input id="filter-target-range-low-5"
              type="number"
              placeholder="Optional"
              value={filters.targetPriceLow ?? ''}
              onChange={(e) => updateFilters({ targetPriceLow: e.target.value ? Number(e.target.value) : null })}
            />
          </div>
          <div className="field">
            <label htmlFor="filter-target-range-high-6">Target Range High</label>
          <input id="filter-target-range-high-6"
              type="number"
              placeholder="Optional"
              value={filters.targetPriceHigh ?? ''}
              onChange={(e) => updateFilters({ targetPriceHigh: e.target.value ? Number(e.target.value) : null })}
            />
          </div>
          <div className="field">
            <label htmlFor="filter-target-date-7">Target Date</label>
          <input id="filter-target-date-7"
              type="date"
              value={filters.targetDateIso ?? ''}
              onChange={(e) => updateFilters({ targetDateIso: e.target.value || null })}
            />
          </div>
        </div>
      )}

      <div className="grid-3">
        <div className="field">
          <label htmlFor="filter-lots-8">Lots</label>
          <input id="filter-lots-8"
            type="text"
            value="1 Lot (Fixed)"
            readOnly
            disabled
            aria-label="Lots locked to 1 lot"
            title="Strategies are always generated for 1 lot only"
          />
        </div>
        <div className="field">
          <label htmlFor="filter-min-pop-9">Min POP %</label>
          <input id="filter-min-pop-9"
            type="number"
            min={0}
            max={99}
            value={filters.minPopPct}
            onChange={(e) => updateFilters({ minPopPct: Number(e.target.value) || 0 })}
          />
        </div>
        <div className="field">
          <label htmlFor="filter-min-r-r-10">Min R:R</label>
          <input id="filter-min-r-r-10"
            type="number"
            step="0.1"
            min={0}
            value={filters.minRiskReward}
            onChange={(e) => updateFilters({ minRiskReward: Number(e.target.value) || 0 })}
          />
        </div>
        <div className="field">
          <label htmlFor="filter-max-legs-11">Max Legs</label>
          <select id="filter-max-legs-11"
            value={filters.maxLegs}
            onChange={(e) => updateFilters({ maxLegs: Number(e.target.value) || 4 })}
          >
            <option value={1}>1 Leg</option>
            <option value={2}>2 Legs</option>
            <option value={3}>3 Legs</option>
            <option value={4}>4 Legs</option>
            <option value={6}>6 Legs</option>
          </select>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, gap: 6, flexWrap: 'wrap' }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={filters.enforceLiquidity}
            onChange={(e) => updateFilters({ enforceLiquidity: e.target.checked })}
          />
          Skip illiquid / &lt; ₹{filters.minLtp}
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={filters.skipBlockedStrikes}
            onChange={(e) => updateFilters({ skipBlockedStrikes: e.target.checked })}
          />
          Skip blocked strikes
        </label>
        <div style={{ display: 'flex', gap: 4 }}>
          <input
            type="number"
            style={{ width: 62 }}
            placeholder="Min OI" aria-label="Minimum open interest"
            value={filters.minOi || ''}
            onChange={(e) => updateFilters({ minOi: Number(e.target.value) || 0 })}
            title="Minimum Open Interest (units)"
          />
        </div>
      </div>

      <details>
        <summary className="muted" style={{ cursor: 'pointer', fontSize: 10, textTransform: 'uppercase', fontWeight: 700 }}>
          Strategy Families ({filters.enabledFamilies.length}/{STRATEGY_FAMILIES.length})
        </summary>
        <div className="chip-grid" style={{ marginTop: 6 }}>
          {STRATEGY_FAMILIES.map((f) => {
            const active = filters.enabledFamilies.includes(f.id);
            return (
              <button
                key={f.id}
                className={`chip ${active ? 'active' : ''}`}
                onClick={() => toggleFamily(f.id)}
              >
                {f.label}
              </button>
            );
          })}
        </div>
      </details>

      <button className="btn btn-primary" onClick={runGeneration} disabled={isGenerating || !market}>
        <Play size={13} />
        {isGenerating ? 'Evaluating Strategies...' : 'Generate & Rank Strategies'}
      </button>
    </div>
  );
}

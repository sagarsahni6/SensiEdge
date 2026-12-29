import { useEffect, useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import {
  DEFAULT_SCORE_WEIGHTS,
  WEIGHT_KEYS,
  WEIGHT_LABELS,
  WEIGHT_PRESETS,
  normalizeWeights,
  validateWeightInput,
  weightsSum,
  type ScoreWeights,
  type WeightKey,
} from '../utils/opportunities';

/**
 * Balanced-score weights editor: 7 sliders + numeric inputs, normalized
 * sum display, presets/reset. Changes persist and instantly re-rank
 * cached opportunities (see DashboardView rerank effect).
 */
export function WeightsEditor({ compact = false, idPrefix = 'weight' }: { compact?: boolean; idPrefix?: string }) {
  const weights = useAppStore((s) => s.filters.weights);
  const updateWeights = useAppStore((s) => s.updateWeights);
  const [drafts, setDrafts] = useState<Record<WeightKey, string>>(() =>
    Object.fromEntries(WEIGHT_KEYS.map((k) => [k, String(weights[k])])) as Record<WeightKey, string>,
  );
  const [errors, setErrors] = useState<Partial<Record<WeightKey, string>>>({});

  useEffect(() => {
    setDrafts(
      Object.fromEntries(WEIGHT_KEYS.map((k) => [k, String(weights[k])])) as Record<WeightKey, string>,
    );
    setErrors({});
  }, [weights]);

  const normalized = normalizeWeights(weights);
  const sum = weightsSum(weights);

  const commit = (key: WeightKey, raw: string) => {
    const { ok, value, error } = validateWeightInput(raw);
    if (!ok) {
      setErrors((e) => ({ ...e, [key]: error }));
      return;
    }
    setErrors((e) => ({ ...e, [key]: undefined }));
    updateWeights({ ...weights, [key]: value });
  };

  return (
    <div className="card" aria-label="Balanced score weights">
      <div className="card-title">
        <span>Balanced Score Weights</span>
        <span className="dim mono" style={{ fontSize: 10 }}>
          raw sum {sum.toFixed(0)} → normalized to 100
        </span>
      </div>
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 6 }}>
        {WEIGHT_PRESETS.map((p) => (
          <button key={p.id} className="chip" onClick={() => updateWeights({ ...p.weights })}>
            {p.label}
          </button>
        ))}
        <button className="chip" onClick={() => updateWeights({ ...DEFAULT_SCORE_WEIGHTS })}>
          Reset 25/20/20/10/10/10/5
        </button>
      </div>
      <div className="weights-grid" style={compact ? { gridTemplateColumns: '1fr' } : undefined}>
        {WEIGHT_KEYS.map((key) => {
          const inputId = `${idPrefix}-${key}`;
          return (
            <div key={key} className="weight-row">
              <div className="weight-row-head">
                <label htmlFor={inputId}>{WEIGHT_LABELS[key]}</label>
                <span className="weight-normalized mono">→ {normalized[key].toFixed(1)}%</span>
              </div>
              <div className="weight-controls">
                <input
                  type="range"
                  min={0}
                  max={60}
                  step={1}
                  value={Math.min(60, weights[key])}
                  aria-label={`${WEIGHT_LABELS[key]} weight slider`}
                  onChange={(e) => updateWeights({ ...weights, [key]: Number(e.target.value) })}
                />
                <span className="weight-number">
                  <input
                    id={inputId}
                    className="input mono"
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    value={drafts[key]}
                    aria-invalid={Boolean(errors[key])}
                    aria-describedby={errors[key] ? `${inputId}-error` : undefined}
                    onChange={(e) => setDrafts((d) => ({ ...d, [key]: e.target.value }))}
                    onBlur={(e) => commit(key, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commit(key, (e.target as HTMLInputElement).value);
                    }}
                  />
                  <span className="pct" aria-hidden="true">%</span>
                </span>
              </div>
              {errors[key] && (
                <span id={`${inputId}-error`} role="alert" className="neg" style={{ fontSize: 10 }}>
                  {errors[key]}
                </span>
              )}
            </div>
          );
        })}
      </div>
      <div className="dim" style={{ fontSize: 10, marginTop: 6 }}>
        Unavailable factors (e.g. no regime/history data) are excluded and the
        remaining weights renormalised — never replaced with a guessed score.
        Changes re-rank cached opportunities instantly and persist.
      </div>
    </div>
  );
}

export function weightsLabel(w: ScoreWeights): string {
  const n = normalizeWeights(w);
  return WEIGHT_KEYS.map((k) => `${WEIGHT_LABELS[k]} ${n[k].toFixed(0)}`).join(' / ');
}

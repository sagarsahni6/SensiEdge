import { useEffect, useState } from 'react';

/**
 * Draft-commit numeric input: typing never writes through; the value is
 * validated and committed on blur/Enter, invalid drafts show an error
 * and keep the last committed value.
 */
export function DraftNumberInput({
  id,
  label,
  value,
  min,
  max,
  step,
  suffix,
  onCommit,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
  onCommit: (v: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(String(value));
    setError(null);
  }, [value]);

  const commit = () => {
    const v = Number(draft);
    if (draft.trim() === '' || !Number.isFinite(v)) {
      setError(`Enter a number ${min}–${max}.`);
      return;
    }
    if (v < min || v > max) {
      setError(`Must be ${min}–${max}.`);
      return;
    }
    setError(null);
    onCommit(v);
  };

  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input mono"
        type="number"
        min={min}
        max={max}
        step={step ?? 1}
        value={draft}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          if (e.key === 'Escape') {
            setDraft(String(value));
            setError(null);
          }
        }}
      />
      {suffix && <span className="dim" style={{ fontSize: 10 }}>{suffix}</span>}
      {error && (
        <span id={`${id}-error`} role="alert" className="neg" style={{ fontSize: 10 }}>
          {error}
        </span>
      )}
    </div>
  );
}

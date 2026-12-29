import { useEffect, useState } from 'react';
import { AI_MODEL_PRESETS, type AiSettings } from '../../ai/types';
import { useAppStore } from '../../store/useAppStore';
import {
  aiStatus,
  clearAiCache,
  removeAiKey,
  requestAiPermission,
  saveAiKey,
  testAiConnection,
} from '../ai-client';
import { DraftNumberInput } from './DraftNumberInput';

/** Short select label; full preset label + model ID stay in title/helper. */
export function shortModelLabel(label: string): string {
  return label.replace(/\s*\([^)]*\)\s*$/, '').replace(/\s+A\d+B$/, '');
}

const FEATURE_LABELS: Array<[keyof AiSettings['features'], string]> = [
  ['marketBrief', 'Market Brief'],
  ['strategyReview', 'Strategy review / critic / compare'],
  ['ask', 'Ask SensiEdge'],
  ['journalCoach', 'Journal Coach'],
  ['backtestAnalyst', 'Backtest Analyst'],
  ['eventNotes', 'Event notes'],
];

export function AiSettingsCard() {
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const status = useAppStore((s) => s.aiStatus);
  const setAiStatus = useAppStore((s) => s.setAiStatus);
  const clearAiReviews = useAppStore((s) => s.clearAiReviews);
  const setToast = useAppStore((s) => s.setToast);
  const ai = settings.ai;
  const [keyDraft, setKeyDraft] = useState('');
  const [customModelDraft, setCustomModelDraft] = useState(ai.customModel);
  const [customModelError, setCustomModelError] = useState('');
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    setCustomModelDraft(ai.customModel);
    setCustomModelError('');
  }, [ai.customModel]);

  const commitCustomModel = (raw: string) => {
    const clean = raw.trim();
    if (!clean) {
      setCustomModelError('');
      patch({ customModel: '' });
      return;
    }
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(clean)) {
      setCustomModelError('Use vendor/model-name format (letters, numbers, ., _, -).');
      return;
    }
    setCustomModelError('');
    patch({ customModel: clean });
  };

  const patch = (next: Partial<AiSettings>) =>
    updateSettings({ ai: { ...ai, ...next, features: { ...ai.features, ...(next.features ?? {}) } } });

  useEffect(() => {
    void aiStatus(ai).then(setAiStatus);
    // Refresh when enable/storage mode changes; settings object identity is enough here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ai.enabled, ai.keyStorageMode]);

  const refresh = async (nextAi = ai) => setAiStatus(await aiStatus(nextAi));

  const enable = async (enabled: boolean) => {
    if (!enabled) {
      patch({ enabled: false });
      setMessage('AI off. Deterministic SensiEdge is unchanged.');
      return;
    }
    setBusy('permission');
    const granted = await requestAiPermission();
    setBusy('');
    if (!granted) {
      setMessage('NVIDIA host permission was not granted, so AI stays off.');
      return;
    }
    const next = { ...ai, enabled: true };
    patch({ enabled: true });
    setMessage('AI enabled. Enter a fresh dedicated NVIDIA key below; minimized snapshots go to NVIDIA only when you run an AI action.');
    await refresh(next);
  };

  const saveKey = async () => {
    if (!keyDraft.trim()) return;
    setBusy('save');
    const resp = await saveAiKey(ai, keyDraft);
    setBusy('');
    setKeyDraft('');
    setMessage(resp.ok ? 'Key saved. It is masked and never exported or logged.' : resp.error);
    if (resp.aiStatus) setAiStatus(resp.aiStatus);
    else await refresh();
  };

  return (
    <div className="card" aria-label="NVIDIA NIM AI settings">
      <div className="card-title"><span>NVIDIA NIM AI (optional, no backend)</span></div>
      <div className="dim" style={{ fontSize: 10, marginBottom: 8 }}>
        AI is off by default. When enabled, the service worker calls NVIDIA directly with your key.
        Deterministic POP/EV/ROI/ranking remain in charge; AI explains and critiques only.
        Use a <strong>fresh dedicated key</strong> — never reuse an exposed key.
      </div>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
        <input
          type="checkbox"
          checked={ai.enabled}
          disabled={busy === 'permission'}
          onChange={(e) => void enable(e.target.checked)}
        />
        Enable NVIDIA NIM AI
      </label>
      <div className="dim" style={{ fontSize: 10, marginTop: 6 }} role="status">
        Permission: {status?.permissionGranted ? 'granted for integrate.api.nvidia.com' : 'not granted'} •
        Key: {status?.keySaved ? `saved (${status.keyStorageMode})` : 'not saved'} •
        Today: {status?.callsToday ?? 0}/{ai.dailyCallBudget} calls, {status?.tokensToday ?? 0}/{ai.dailyTokenBudget} tokens •
        Cache: {status?.cacheEntries ?? 0}
        {status?.lastModel ? ` • Last model: ${status.lastModel}` : ''}
        {status?.lastError ? ` • Last error: ${status.lastError}` : ''}
      </div>

      <div className="ai-settings-grid" style={{ marginTop: 8 }}>
        <div className="field">
          <label htmlFor="ai-key">NVIDIA API key</label>
          <input
            id="ai-key"
            type="password"
            autoComplete="off"
            placeholder={status?.keySaved ? 'Saved — paste to replace' : 'Paste fresh key'}
            title={status?.keySaved ? 'Key saved — enter a new key to replace it' : 'Paste a fresh dedicated NVIDIA API key'}
            value={keyDraft}
            onChange={(e) => setKeyDraft(e.target.value)}
          />
          <span className="field-help">
            {status?.keySaved ? 'Key saved (masked). Paste a new key to replace it.' : 'Fresh dedicated key only — never reuse an exposed key.'}
          </span>
        </div>
        <div className="field">
          <label htmlFor="ai-key-storage">Key storage</label>
          <select
            id="ai-key-storage"
            value={ai.keyStorageMode}
            onChange={(e) => patch({ keyStorageMode: e.target.value as AiSettings['keyStorageMode'] })}
          >
            <option value="session">Session only</option>
            <option value="local">Remember on device</option>
          </select>
          <span className="field-help">
            {ai.keyStorageMode === 'session'
              ? 'Safest (default): key clears when Chrome closes.'
              : 'Stored in this Chrome profile only; never synced.'}
          </span>
        </div>
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
        <button className="btn btn-xs btn-primary" disabled={!keyDraft.trim() || busy !== ''} onClick={() => void saveKey()}>
          Save key
        </button>
        <button
          className="btn btn-xs"
          disabled={busy !== ''}
          onClick={async () => {
            setBusy('test');
            const resp = await testAiConnection(ai);
            setBusy('');
            setMessage(resp.ok ? resp.message ?? 'Connected.' : resp.error);
            if (resp.aiStatus) setAiStatus(resp.aiStatus);
          }}
        >
          Test connection
        </button>
        <button
          className="btn btn-xs"
          disabled={busy !== ''}
          onClick={async () => {
            const resp = await removeAiKey(ai);
            setMessage(resp.ok ? 'Key removed.' : resp.error);
            if (resp.aiStatus) setAiStatus(resp.aiStatus);
          }}
        >
          Remove key
        </button>
        <button
          className="btn btn-xs"
          onClick={async () => {
            const resp = await clearAiCache(ai);
            clearAiReviews();
            setMessage(resp.ok ? 'AI cache, usage and local AI review history cleared.' : resp.error);
            if (resp.aiStatus) setAiStatus(resp.aiStatus);
          }}
        >
          Clear AI cache/history
        </button>
      </div>
      {message && <div className="dim" style={{ fontSize: 10, marginTop: 6 }} role="status">{message}</div>}

      <div className="ai-settings-grid" style={{ marginTop: 10 }}>
        <div className="field">
          <label htmlFor="ai-fast-model">Fast model</label>
          <select id="ai-fast-model" value={ai.fastModel} title={ai.fastModel} onChange={(e) => patch({ fastModel: e.target.value })}>
            {AI_MODEL_PRESETS.map((m) => <option key={m.id} value={m.id} title={`${m.label} — ${m.id}`}>{shortModelLabel(m.label)}</option>)}
          </select>
          <span className="field-help mono">{ai.fastModel}</span>
        </div>
        <div className="field">
          <label htmlFor="ai-reasoning-model">Reasoning model</label>
          <select id="ai-reasoning-model" value={ai.reasoningModel} title={ai.reasoningModel} onChange={(e) => patch({ reasoningModel: e.target.value })}>
            {AI_MODEL_PRESETS.map((m) => <option key={m.id} value={m.id} title={`${m.label} — ${m.id}`}>{shortModelLabel(m.label)}</option>)}
          </select>
          <span className="field-help mono">{ai.reasoningModel}</span>
        </div>
        <div className="field">
          <label htmlFor="ai-custom-model">Custom model ID</label>
          <input
            id="ai-custom-model"
            placeholder="vendor/model-name"
            value={customModelDraft}
            aria-invalid={Boolean(customModelError)}
            title="Optional override — when set, this model ID is used instead of the presets"
            onChange={(e) => {
              setCustomModelDraft(e.target.value);
              if (customModelError) setCustomModelError('');
            }}
            onBlur={(e) => commitCustomModel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitCustomModel((e.target as HTMLInputElement).value);
            }}
          />
          <span className="field-help">
            {customModelError
              ? <span className="neg" role="alert">{customModelError}</span>
              : 'Optional override for the presets above (press Enter or leave field to apply).'}
          </span>
        </div>
        <div className="field">
          <label htmlFor="ai-fallback-model">Fallback model</label>
          <select id="ai-fallback-model" value={ai.fallbackModel} title={ai.fallbackModel} onChange={(e) => patch({ fallbackModel: e.target.value })}>
            {AI_MODEL_PRESETS.map((m) => <option key={m.id} value={m.id} title={`${m.label} — ${m.id}`}>{shortModelLabel(m.label)}</option>)}
          </select>
          <span className="field-help">Used only if the primary model is unavailable. <span className="mono">{ai.fallbackModel}</span></span>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11, marginTop: 8 }}>
        {FEATURE_LABELS.map(([key, label]) => (
          <label key={key} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <input
              type="checkbox"
              checked={ai.features[key]}
              onChange={(e) => patch({ features: { ...ai.features, [key]: e.target.checked } })}
            />
            {label}
          </label>
        ))}
      </div>

      <div className="grid-3" style={{ marginTop: 8 }}>
        <DraftNumberInput id="ai-call-budget" label="Daily call budget" value={ai.dailyCallBudget} min={1} max={1000}
          onCommit={(v) => patch({ dailyCallBudget: v })} />
        <DraftNumberInput id="ai-token-budget" label="Daily token budget" value={ai.dailyTokenBudget} min={1000} max={5000000} step={10000}
          onCommit={(v) => patch({ dailyTokenBudget: v })} />
        <DraftNumberInput id="ai-timeout" label="Timeout (sec)" value={ai.timeoutSec} min={10} max={180}
          onCommit={(v) => patch({ timeoutSec: v })} />
      </div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11, marginTop: 8 }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input type="checkbox" checked={ai.autoBriefEnabled}
            onChange={(e) => patch({ autoBriefEnabled: e.target.checked })} />
          Auto market brief
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input type="checkbox" checked={ai.autoReviewTop5}
            onChange={(e) => patch({ autoReviewTop5: e.target.checked })} />
          Auto-review top 5 after scan
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input type="checkbox" checked={ai.overlayEnabled}
            onChange={(e) => patch({ overlayEnabled: e.target.checked })} />
          AI overlay score (calibration-gated)
        </label>
      </div>
      <div className="grid-3" style={{ marginTop: 8 }}>
        <DraftNumberInput id="ai-brief-interval" label="Auto-brief interval (min)" value={ai.autoBriefIntervalMin} min={15} max={240} step={5}
          onCommit={(v) => patch({ autoBriefIntervalMin: v })} />
        <DraftNumberInput id="ai-overlay-weight" label="AI overlay weight %" value={ai.overlayWeightPct} min={0} max={30}
          onCommit={(v) => patch({ overlayWeightPct: v })} />
        <DraftNumberInput id="ai-concurrency" label="Concurrency (1–2)" value={ai.concurrency} min={1} max={2}
          onCommit={(v) => patch({ concurrency: v })} />
      </div>
      <div className="dim" style={{ fontSize: 10, marginTop: 6 }}>
        Sent only on AI actions: minimized symbol/regime/candidate metrics. Never cookies, tokens,
        device ID, account identity, positions or full raw chains. Use payload preview in AI panels.
        <button className="btn btn-xs" style={{ marginLeft: 6 }} onClick={() => setToast('AI privacy: minimized snapshots go to NVIDIA only when you run an AI action.')}>
          Privacy note
        </button>
      </div>
    </div>
  );
}

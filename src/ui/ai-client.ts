import type { AiPortEvent, RuntimeResponse } from '../types/messages';
import {
  NVIDIA_NIM_ORIGIN,
  type AiResult,
  type AiSettings,
  type AiSnapshot,
  type AiStatus,
} from '../ai/types';

function send(message: unknown): Promise<RuntimeResponse> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (resp: RuntimeResponse | undefined) => {
        const err = chrome.runtime.lastError;
        if (err) resolve({ ok: false, error: err.message ?? 'Extension message failed.' });
        else resolve(resp ?? { ok: false, error: 'Empty response from service worker.' });
      });
    } catch (err) {
      resolve({ ok: false, error: String(err) });
    }
  });
}

export async function requestAiPermission(): Promise<boolean> {
  try {
    const already = await chrome.permissions.contains({ origins: [NVIDIA_NIM_ORIGIN] });
    if (already) return true;
    return await chrome.permissions.request({ origins: [NVIDIA_NIM_ORIGIN] });
  } catch {
    return false;
  }
}

export async function aiStatus(settings: AiSettings): Promise<AiStatus | null> {
  const resp = await send({ type: 'AI_GET_STATUS', settings });
  return resp.aiStatus ?? null;
}

export async function saveAiKey(settings: AiSettings, apiKey: string): Promise<RuntimeResponse> {
  return send({ type: 'AI_SAVE_KEY', settings, apiKey });
}
export async function removeAiKey(settings: AiSettings): Promise<RuntimeResponse> {
  return send({ type: 'AI_REMOVE_KEY', settings });
}
export async function testAiConnection(settings: AiSettings): Promise<RuntimeResponse> {
  return send({ type: 'AI_TEST_CONNECTION', settings });
}
export async function clearAiCache(settings: AiSettings): Promise<RuntimeResponse> {
  return send({ type: 'AI_CLEAR_CACHE', settings });
}
export async function cancelAi(requestId: string): Promise<void> {
  await send({ type: 'AI_CANCEL', requestId });
}

export async function runAi(args: {
  settings: AiSettings;
  snapshot: AiSnapshot;
  requestId?: string;
  onToken?: (text: string) => void;
}): Promise<{ result?: AiResult; error?: string; status?: AiStatus; requestId: string }> {
  const requestId = args.requestId ?? `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const streaming = args.snapshot.feature === 'market-brief' || args.snapshot.feature === 'ask';
  if (!streaming || !args.onToken) {
    const resp = await send({
      type: 'AI_RUN',
      requestId,
      settings: args.settings,
      snapshot: args.snapshot,
    });
    return {
      requestId,
      result: resp.ok ? resp.aiResult : undefined,
      error: resp.ok ? undefined : resp.error,
      status: resp.aiStatus,
    };
  }
  return new Promise((resolve) => {
    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connect({ name: 'sensiedge-ai' });
    } catch (err) {
      resolve({ requestId, error: String(err) });
      return;
    }
    let settled = false;
    const finish = (value: { result?: AiResult; error?: string; status?: AiStatus }) => {
      if (settled) return;
      settled = true;
      try { port.disconnect(); } catch { /* ignore */ }
      resolve({ requestId, ...value });
    };
    port.onMessage.addListener((msg: AiPortEvent) => {
      if (!msg || msg.requestId !== requestId) return;
      if (msg.type === 'AI_TOKEN') args.onToken?.(msg.text);
      else if (msg.type === 'AI_DONE') finish({ result: msg.result, status: msg.status });
      else if (msg.type === 'AI_ERROR') finish({ error: msg.error, status: msg.status });
    });
    port.onDisconnect.addListener(() => {
      const msg = chrome.runtime.lastError?.message;
      finish({ error: msg || 'AI stream disconnected.' });
    });
    try {
      port.postMessage({
        type: 'AI_RUN_STREAM',
        requestId,
        settings: args.settings,
        snapshot: args.snapshot,
      });
    } catch (err) {
      finish({ error: String(err instanceof Error ? err.message : err) });
    }
  });
}

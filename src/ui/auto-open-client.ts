import { useAppStore } from '../store/useAppStore';
import type { AutoOpenStatus, AutoOpenTrigger } from '../engine/auto-open';

interface EnsureResponse {
  ok?: boolean;
  message?: string;
  error?: string;
  autoOpen?: AutoOpenStatus;
}

/** Ask the service worker to ensure important Sensibull pages are open. */
export function ensurePages(opts: {
  trigger: AutoOpenTrigger;
  underlying?: string;
  manual?: boolean;
  manualScope?: 'configured' | 'core-suite';
  includePositions?: boolean;
  waitForLiveMs?: number;
  keepSeparate?: boolean;
  waitForMetrics?: boolean;
  toast?: boolean;
}): Promise<EnsureResponse | undefined> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(
        {
          type: 'ENSURE_SENSIBULL_PAGES',
          trigger: opts.trigger,
          underlying: opts.underlying,
          manual: opts.manual,
          manualScope: opts.manualScope,
          includePositions: opts.includePositions,
          waitForLiveMs: opts.waitForLiveMs,
          keepSeparate: opts.keepSeparate,
          waitForMetrics: opts.waitForMetrics,
        },
        (resp: EnsureResponse | undefined) => {
          void chrome.runtime.lastError;
          if (resp?.autoOpen) useAppStore.getState().setAutoOpenStatus(resp.autoOpen);
          if (opts.toast) {
            useAppStore.getState().setToast(resp?.message ?? resp?.error ?? 'Auto-open check done.');
          }
          resolve(resp);
        },
      );
    } catch {
      resolve(undefined);
    }
  });
}

export function autoOpenSummary(status: AutoOpenStatus | null, mode: string): string {
  if (mode === 'off') return 'Auto-open OFF';
  if (!status) return 'Auto-open ON';
  if (status.waitingForLive) return 'Auto-open: waiting for LIVE…';
  if (status.missingLabels.length > 0) return `Auto-open ON • missing ${status.missingLabels.join(', ')}`;
  return 'Auto-open ON • pages ready';
}

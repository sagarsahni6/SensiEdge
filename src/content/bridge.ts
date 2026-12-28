import type { MainTapPostMessage, RuntimeResponse } from '../types/messages';
import { createMetacacheIndex, normalizeTapMessage } from './parsers/api-normalizer';
import { detectPageKind, extractSymbolFromUrl } from './parsers/utils';
import { parseCurrentPageDom } from './page-router';

/**
 * ISOLATED-world content script bridge.
 * - Receives passive JSON/WS payloads from `main-tap.js`. The page-world nonce is observable and is not authentication; SW validates ingest.
 * - Runs semantic DOM fallback parsing immediately + on throttled DOM mutations / route changes.
 * - Relays normalized INGEST events to the background MV3 service worker.
 * - Handles explicit user-triggered read-only fetches (e.g. Load Missing Expiries).
 */
(function initSensiEdgeBridge() {
  const FLAG = '__sensiedge_bridge_installed__';
  const win = window as unknown as Record<string, unknown>;
  if (win[FLAG]) return;
  win[FLAG] = true;

  let tapNonce: string | null = null;
  let lastUrl = window.location.href;
  let domTimer: number | null = null;
  const metaIndex = createMetacacheIndex();
  const pendingActiveFetches = new Map<
    string,
    (resp: { ok: boolean; error?: string; url?: string; margin?: { total: number; span: number; exposure: number; hedgeBenefit: number } }) => void
  >();

  function getActiveSymbol(): string {
    return extractSymbolFromUrl(window.location.href) ?? '';
  }
  const commandTimes: number[] = [];
  function commandRateOk(): boolean {
    const now = Date.now();
    while (commandTimes.length && now - commandTimes[0] > 60_000) commandTimes.shift();
    if (commandTimes.length >= 120) return false;
    commandTimes.push(now);
    return true;
  }

  function safeSend(msg: unknown): void {
    try {
      chrome.runtime.sendMessage(msg, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Extension context may be invalidated during dev reload
    }
  }

  // Handshake with MAIN-world tap
  window.addEventListener('sensiedge:tap-ready', (ev: Event) => {
    const custom = ev as CustomEvent<{ nonce?: string }>;
    if (custom.detail?.nonce) {
      tapNonce = custom.detail.nonce;
    }
  });
  window.postMessage({ source: 'sensiedge-bridge', command: 'handshake-request' }, window.location.origin);

  // Receive passive API/WS payloads & active-fetch replies
  window.addEventListener('message', (ev: MessageEvent) => {
    if (ev.source !== window || ev.origin !== window.location.origin) return;
    const data = ev.data as
      | (Omit<MainTapPostMessage, 'source'> & {
          source?: string;
          requestId?: string;
          ok?: boolean;
          error?: string;
          url?: string;
          margin?: { total: number; span: number; exposure: number; hedgeBenefit: number };
        })
      | null;
    if (!data || typeof data !== 'object') return;

    if (data.source === 'sensiedge-tap-reply' && tapNonce && data.nonce === tapNonce && data.requestId) {
      const cb = pendingActiveFetches.get(data.requestId);
      if (cb) {
        pendingActiveFetches.delete(data.requestId);
        cb({ ok: Boolean(data.ok), error: data.error, url: data.url, margin: data.margin });
      }
      return;
    }

    if (data.source !== 'sensiedge-tap') return;
    if (tapNonce && data.nonce !== tapNonce) return;
    if (!tapNonce && data.nonce) tapNonce = data.nonce;

    const page = detectPageKind(window.location.href, document);
    const normalized = normalizeTapMessage(
      data.kind,
      data.url,
      data.payload,
      page,
      window.location.href,
      document.title,
      metaIndex,
      data.ts || Date.now(),
      getActiveSymbol(),
    );
    if (normalized) {
      if (data.brokerId) normalized.brokerId = data.brokerId;
      safeSend(normalized);
    }
  });

  function runDomSnapshot(): void {
    const { event } = parseCurrentPageDom(document, window.location.href, Date.now());
    if (event) {
      safeSend(event);
    }
  }

  function scheduleDomSnapshot(delayMs = 800): void {
    if (domTimer !== null) return;
    domTimer = window.setTimeout(() => {
      domTimer = null;
      runDomSnapshot();
    }, delayMs);
  }

  // Initial immediate snapshot + delayed pass once React hydrates
  runDomSnapshot();
  window.setTimeout(runDomSnapshot, 1800);
  window.setInterval(() => {
    if (document.hidden) return; // pool/background tabs rely on API/WS; avoid DOM poll flood
    if (window.location.href !== lastUrl) {
      lastUrl = window.location.href;
      scheduleDomSnapshot(500);
    } else {
      runDomSnapshot();
    }
  }, 4000);

  // Throttled MutationObserver for live DOM updates
  const obs = new MutationObserver(() => {
    if (window.location.href !== lastUrl) {
      lastUrl = window.location.href;
      scheduleDomSnapshot(400);
    } else {
      scheduleDomSnapshot(1500);
    }
  });
  if (document.body) {
    obs.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  // Handle commands from background/UI
  chrome.runtime.onMessage.addListener(
    (
      msg: { type?: string; url?: string; underlying?: string; action?: string; legs?: unknown[] },
      sender,
      sendResponse,
    ) => {
      if (sender.id !== chrome.runtime.id) return false;
      if (!commandRateOk()) { sendResponse({ ok: false, error: 'Extension command rate limit reached; backing off.' } satisfies RuntimeResponse); return false; }
      if (msg?.type === 'FORCE_DOM_SNAPSHOT') {
        runDomSnapshot();
        sendResponse({ ok: true } satisfies RuntimeResponse);
        return false;
      }

      if (msg?.type === 'BUILD_IN_SENSIBULL' && msg.underlying && Array.isArray(msg.legs)) {
        if (!tapNonce) {
          sendResponse({ ok: false, error: 'MAIN-world tap not ready on this Sensibull tab. Reload the tab once.' } satisfies RuntimeResponse);
          return false;
        }
        const requestId = `bld-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const timeout = window.setTimeout(() => {
          pendingActiveFetches.delete(requestId);
          sendResponse({ ok: false, error: 'Timed out waiting for Sensibull Builder API.' } satisfies RuntimeResponse);
        }, 18000);

        pendingActiveFetches.set(requestId, (resp) => {
          window.clearTimeout(timeout);
          if (resp.ok && resp.url) {
            sendResponse({ ok: true, url: resp.url, message: 'Loaded strategy in Sensibull Builder!' } satisfies RuntimeResponse);
          } else {
            sendResponse({ ok: false, error: resp.error ?? 'Failed to build strategy in Sensibull.' } satisfies RuntimeResponse);
          }
        });

        window.postMessage(
          {
            source: 'sensiedge-bridge',
            nonce: tapNonce,
            command: 'build-in-sensibull',
            requestId,
            underlying: msg.underlying,
            legs: msg.legs,
          },
          window.location.origin,
        );
        return true;
      }

      if (msg?.type === 'FETCH_EXACT_MARGIN' && msg.underlying && Array.isArray(msg.legs)) {
        if (!tapNonce) {
          sendResponse({ ok: false, error: 'Sensibull tab tap not ready.' } satisfies RuntimeResponse);
          return false;
        }
        const requestId = `mar-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const timeout = window.setTimeout(() => {
          pendingActiveFetches.delete(requestId);
          sendResponse({ ok: false, error: 'Margin API timed out.' } satisfies RuntimeResponse);
        }, 14000);
        pendingActiveFetches.set(requestId, (resp) => {
          window.clearTimeout(timeout);
          if (resp.ok && resp.margin) sendResponse({ ok: true, margin: resp.margin } satisfies RuntimeResponse);
          else sendResponse({ ok: false, error: resp.error ?? 'Exact margin failed' } satisfies RuntimeResponse);
        });
        window.postMessage(
          { source: 'sensiedge-bridge', nonce: tapNonce, command: 'fetch-exact-margin', requestId, underlying: msg.underlying, legs: msg.legs },
          window.location.origin,
        );
        return true;
      }

      if (msg?.type === 'FETCH_BLOCKED_STRIKES') {
        if (!tapNonce) {
          sendResponse({ ok: false, error: 'Sensibull tab tap not ready.' } satisfies RuntimeResponse);
          return false;
        }
        const requestId = `blk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const timeout = window.setTimeout(() => {
          pendingActiveFetches.delete(requestId);
          sendResponse({ ok: false, error: 'Blocked strikes fetch timed out.' } satisfies RuntimeResponse);
        }, 10000);
        pendingActiveFetches.set(requestId, (resp) => {
          window.clearTimeout(timeout);
          if (resp.ok) sendResponse({ ok: true, fetched: true } satisfies RuntimeResponse);
          else sendResponse({ ok: false, error: resp.error ?? 'Blocked strikes failed' } satisfies RuntimeResponse);
        });
        window.postMessage(
          { source: 'sensiedge-bridge', nonce: tapNonce, command: 'fetch-blocked-strikes', requestId },
          window.location.origin,
        );
        return true;
      }

      if (msg?.type === 'SCAN_SYMBOL' && msg.underlying) {
        if (!tapNonce) {
          sendResponse({ ok: false, error: 'Sensibull tab tap not ready.' } satisfies RuntimeResponse);
          return false;
        }
        const requestId = `scn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const timeout = window.setTimeout(() => {
          pendingActiveFetches.delete(requestId);
          sendResponse({ ok: false, error: `Scan timed out for ${msg.underlying}.` } satisfies RuntimeResponse);
        }, 12000);
        pendingActiveFetches.set(requestId, (resp) => {
          window.clearTimeout(timeout);
          if (resp.ok) sendResponse({ ok: true, fetched: true } satisfies RuntimeResponse);
          else sendResponse({ ok: false, error: resp.error ?? 'Scan failed' } satisfies RuntimeResponse);
        });
        window.postMessage(
          { source: 'sensiedge-bridge', nonce: tapNonce, command: 'scan-symbol', requestId, underlying: msg.underlying },
          window.location.origin,
        );
        return true;
      }

      if (msg?.type === 'EXECUTE_ACTIVE_FETCH' && msg.url) {
        if (!tapNonce) {
          sendResponse({ ok: false, error: 'MAIN-world tap not ready on this tab.' } satisfies RuntimeResponse);
          return false;
        }
        const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const timeout = window.setTimeout(() => {
          pendingActiveFetches.delete(requestId);
          sendResponse({ ok: false, error: 'Active fetch timed out.' } satisfies RuntimeResponse);
        }, 12000);

        pendingActiveFetches.set(requestId, (resp) => {
          window.clearTimeout(timeout);
          if (resp.ok) sendResponse({ ok: true, fetched: true, url: msg.url } satisfies RuntimeResponse);
          else sendResponse({ ok: false, error: resp.error ?? 'Fetch failed' } satisfies RuntimeResponse);
        });

        window.postMessage(
          {
            source: 'sensiedge-bridge',
            nonce: tapNonce,
            command: 'active-fetch',
            requestId,
            url: msg.url,
          },
          window.location.origin,
        );
        return true; // async response
      }

      return false;
    },
  );
})();

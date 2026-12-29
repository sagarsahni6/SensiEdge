import type { MainTapPostMessage, RuntimeResponse } from '../types/messages';
import { createMetacacheIndex, normalizeTapMessageDetailed } from './parsers/api-normalizer';
import { detectPageKind, extractSymbolFromUrl, parseSpotHeader } from './parsers/utils';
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
  let lastHandshakeReqAt = 0;
  let lastUrl = window.location.href;
  let domTimer: number | null = null;
  const metaIndex = createMetacacheIndex();
  const pendingActiveFetches = new Map<
    string,
    (resp: { ok: boolean; error?: string; url?: string; margin?: { total: number; span: number; exposure: number; hedgeBenefit: number } }) => void
  >();
  const pendingScanIngests = new Map<
    string,
    (res: { ok: boolean; error?: string; chainCount?: number; contractCount?: number }) => void
  >();
  const scanPayloadSeen = new Set<string>();
  const scanGraceTimers = new Map<string, number>();

  function getActiveSymbol(): string {
    return extractSymbolFromUrl(window.location.href) || parseSpotHeader(document).underlying || '';
  }
  const commandTimes: number[] = [];
  function commandRateOk(): boolean {
    const now = Date.now();
    while (commandTimes.length && now - commandTimes[0] > 60_000) commandTimes.shift();
    if (commandTimes.length >= 120) return false;
    commandTimes.push(now);
    return true;
  }

  function safeSend(msg: unknown, onAck?: (ack: { ok: boolean; error?: string }) => void): void {
    try {
      chrome.runtime.sendMessage(msg, (resp: RuntimeResponse | undefined) => {
        const err = chrome.runtime.lastError;
        if (onAck) {
          if (err) onAck({ ok: false, error: err.message ?? 'Extension messaging error.' });
          else if (!resp || !resp.ok) {
            onAck({ ok: false, error: resp && 'error' in resp ? resp.error : 'INGEST rejected by service worker.' });
          } else {
            onAck({ ok: true });
          }
        }
      });
    } catch (err) {
      if (onAck) onAck({ ok: false, error: String(err instanceof Error ? err.message : err) });
    }
  }

  function requestHandshake(): void {
    const now = Date.now();
    if (now - lastHandshakeReqAt < 500) return;
    lastHandshakeReqAt = now;
    window.postMessage({ source: 'sensiedge-bridge', command: 'handshake-request' }, window.location.origin);
  }
  // Handshake with MAIN-world tap
  window.addEventListener('sensiedge:tap-ready', (ev: Event) => {
    const custom = ev as CustomEvent<{ nonce?: string }>;
    if (custom.detail?.nonce) {
      tapNonce = custom.detail.nonce;
    }
  });
  requestHandshake();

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
    if (!tapNonce) {
      requestHandshake();
      return;
    }
    if (data.nonce !== tapNonce) return;

    const page = detectPageKind(window.location.href, document);
    const { event: normalized, reason } = normalizeTapMessageDetailed(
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
    const scanFinish = data.requestId ? pendingScanIngests.get(data.requestId) : undefined;
    if (scanFinish && data.requestId) {
      scanPayloadSeen.add(data.requestId);
      const grace = scanGraceTimers.get(data.requestId);
      if (grace !== undefined) {
        window.clearTimeout(grace);
        scanGraceTimers.delete(data.requestId);
      }
    }
    if (!normalized) {
      if (scanFinish) scanFinish({ ok: false, error: reason ?? `${data.kind} produced no usable chain.` });
      return;
    }
    if (data.brokerId) normalized.brokerId = data.brokerId;
    // Do not ship unused 20k-item metacache arrays over IPC; metaIndex lives in bridge.ts.
    if (normalized.metas) delete normalized.metas;
    if (scanFinish) {
      const chains = normalized.chains ?? (normalized.chain ? { [normalized.chain.expiry]: normalized.chain } : {});
      const chainList = Object.values(chains);
      const contractCount = chainList.reduce(
        (sum, ch) => sum + Object.keys(ch.calls).length + Object.keys(ch.puts).length,
        0,
      );
      if (chainList.length === 0 || contractCount === 0) {
        scanFinish({ ok: false, error: reason ?? `${normalized.underlying}: 0 option contracts normalized.` });
        return;
      }
      safeSend(normalized, (ack) => {
        if (ack.ok) scanFinish({ ok: true, chainCount: chainList.length, contractCount });
        else scanFinish({ ok: false, error: ack.error ?? 'INGEST rejected by service worker.' });
      });
      return;
    }
    safeSend(normalized);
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
  window.setTimeout(() => {
    if (!chrome.runtime?.id) return;
    runDomSnapshot();
  }, 1800);
  const pollTimer = window.setInterval(() => {
    if (!chrome.runtime?.id) {
      window.clearInterval(pollTimer);
      obs.disconnect();
      return;
    }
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
        let settled = false;
        const finishScan = (res: { ok: boolean; error?: string; chainCount?: number; contractCount?: number }) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timeout);
          const grace = scanGraceTimers.get(requestId);
          if (grace !== undefined) {
            window.clearTimeout(grace);
            scanGraceTimers.delete(requestId);
          }
          pendingActiveFetches.delete(requestId);
          pendingScanIngests.delete(requestId);
          scanPayloadSeen.delete(requestId);
          if (res.ok) {
            sendResponse({
              ok: true,
              fetched: true,
              chainCount: res.chainCount,
              contractCount: res.contractCount,
            } satisfies RuntimeResponse);
          } else {
            sendResponse({ ok: false, error: res.error ?? 'Scan failed' } satisfies RuntimeResponse);
          }
        };
        const timeout = window.setTimeout(() => {
          finishScan({ ok: false, error: `Scan timed out awaiting ingested chain for ${msg.underlying}.` });
        }, 16000);
        pendingScanIngests.set(requestId, finishScan);
        pendingActiveFetches.set(requestId, (resp) => {
          if (!resp.ok) {
            finishScan({ ok: false, error: resp.error ?? 'Scan fetch failed' });
            return;
          }
          // Wait briefly for the emitted live_derivative_prices message to be normalized and acked by SW.
          if (!scanPayloadSeen.has(requestId)) {
            const grace = window.setTimeout(() => {
              if (!scanPayloadSeen.has(requestId)) {
                finishScan({ ok: false, error: `${msg.underlying}: fetch returned 200 but tap emitted no live_derivative_prices payload.` });
              }
            }, 2000);
            scanGraceTimers.set(requestId, grace);
          }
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

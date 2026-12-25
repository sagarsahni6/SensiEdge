import type { PortBroadcastMessage, RuntimeRequest, RuntimeResponse } from '../types/messages';
import { MultiTabStateHub } from './state-hub';
import {
  clearSnapshots,
  computeDeltas,
  getBlastSignalStats,
  getSnapshots,
  logBlastSignal,
  recordMarketSnapshot,
  updateBlastOutcomes,
} from './snapshot-db';

const hub = new MultiTabStateHub();
const ports = new Set<chrome.runtime.Port>();
let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
const THROTTLE_MS = 1000;

// Enable clicking toolbar icon to open Side Panel immediately
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

function flushBroadcast(): void {
  broadcastTimer = null;
  if (ports.size === 0) return;
  const msg: PortBroadcastMessage = {
    type: 'STATE_UPDATE',
    state: hub.getSnapshot(),
  };
  for (const port of ports) {
    try {
      port.postMessage(msg);
    } catch {
      ports.delete(port);
    }
  }
}

function scheduleBroadcast(): void {
  if (broadcastTimer !== null) return;
  broadcastTimer = setTimeout(flushBroadcast, THROTTLE_MS);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sensiedge-ui') return;
  ports.add(port);
  // Send immediate snapshot on connect
  try {
    port.postMessage({ type: 'STATE_UPDATE', state: hub.getSnapshot() } satisfies PortBroadcastMessage);
  } catch {
    ports.delete(port);
  }
  port.onDisconnect.addListener(() => {
    ports.delete(port);
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  hub.removeTab(tabId);
  scheduleBroadcast();
});

async function refreshAllSensibullTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({
    url: [
      'https://web.sensibull.com/*',
      'https://sensibull.zerodha.com/*',
      'https://sensibull.angelbroking.com/*',
      'https://sensibull.upstox.com/*',
      'https://sensibull.icicidirect.com/*',
      'file:///*Sensibull*.html',
    ],
  });
  for (const tab of tabs) {
    if (!tab.id) continue;
    chrome.tabs.sendMessage(tab.id, { type: 'FORCE_DOM_SNAPSHOT' }, () => {
      void chrome.runtime.lastError;
    });
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void refreshAllSensibullTabs();
});

chrome.runtime.onMessage.addListener((rawMsg: RuntimeRequest, sender, sendResponse) => {
  if (!rawMsg || typeof rawMsg !== 'object' || !('type' in rawMsg)) return false;

  // Trust boundary: INGEST comes from content scripts in Sensibull tabs;
  // every other command (builder, margin, snapshots, tabs) is privileged
  // and must come from an extension page (side panel / dashboard), never
  // from a web/file page context.
  const fromExtensionPage = (sender.url ?? '').startsWith('chrome-extension://');
  if (rawMsg.type === 'INGEST') {
    if (!sender.tab?.id) return false;
  } else if (!fromExtensionPage) {
    sendResponse({ ok: false, error: 'Command rejected: not from an extension page.' } satisfies RuntimeResponse);
    return false;
  }

  if (rawMsg.type === 'INGEST') {
    const tabId = sender.tab?.id ?? -1;
    const updated = hub.ingest(tabId, rawMsg);
    void recordMarketSnapshot(updated).catch(() => {});
    if (updated.spotPrice?.value && updated.spotPrice.value > 0) {
      void updateBlastOutcomes(updated.underlying, updated.spotPrice.value, updated.lastUpdatedAt || Date.now()).catch(() => {});
    }
    scheduleBroadcast();
    sendResponse({ ok: true } satisfies RuntimeResponse);
    return false;
  }

  if (rawMsg.type === 'GET_STATE') {
    void refreshAllSensibullTabs();
    sendResponse({ ok: true, state: hub.getSnapshot() } satisfies RuntimeResponse);
    return false;
  }

  if (rawMsg.type === 'SET_ACTIVE_UNDERLYING') {
    hub.setActiveUnderlying(rawMsg.underlying);
    scheduleBroadcast();
    sendResponse({ ok: true, state: hub.getSnapshot() } satisfies RuntimeResponse);
    return false;
  }

  if (rawMsg.type === 'GET_SNAPSHOTS') {
    getSnapshots(rawMsg.underlying, rawMsg.limit ?? 500)
      .then((snapshots) => sendResponse({ ok: true, snapshots } satisfies RuntimeResponse))
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'GET_DELTAS') {
    computeDeltas(rawMsg.underlying)
      .then((deltas) => sendResponse({ ok: true, deltas } satisfies RuntimeResponse))
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'CLEAR_SNAPSHOTS') {
    clearSnapshots(rawMsg.underlying)
      .then(() => sendResponse({ ok: true } satisfies RuntimeResponse))
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'OPEN_DASHBOARD') {
    const url = chrome.runtime.getURL('dashboard.html');
    chrome.tabs.create({ url }, () => {
      sendResponse({ ok: true, url } satisfies RuntimeResponse);
    });
    return true;
  }

  if (rawMsg.type === 'OPEN_SENSIBULL_SUITE') {
    const sym = encodeURIComponent((rawMsg.underlying || 'NIFTY').toUpperCase());
    const targets = [
      { match: '/option-chain', url: `https://web.sensibull.com/option-chain?tradingsymbol=${sym}` },
      { match: '/live-options-charts', url: `https://web.sensibull.com/live-options-charts?tradingsymbol=${sym}` },
      { match: '/open-interest', url: `https://web.sensibull.com/open-interest/oi-change-vs-strike?tradingsymbol=${sym}` },
    ];

    (async () => {
      const existing = await chrome.tabs.query({
        currentWindow: true,
        url: [
          'https://web.sensibull.com/*',
          'https://sensibull.zerodha.com/*',
          'https://sensibull.angelbroking.com/*',
          'https://sensibull.upstox.com/*',
          'https://sensibull.icicidirect.com/*',
        ],
      });

      let opened = 0;
      let alreadyOpen = 0;
      for (const t of targets) {
        const found = existing.some((tab) => (tab.url ?? '').toLowerCase().includes(t.match));
        if (found) {
          alreadyOpen += 1;
          continue;
        }
        await chrome.tabs.create({ url: t.url, active: opened === 0 && existing.length === 0 });
        opened += 1;
      }

      const msg =
        opened === 0
          ? `All 3 Sensibull tabs are already open.`
          : alreadyOpen > 0
            ? `Opened ${opened} missing Sensibull tab${opened > 1 ? 's' : ''} (${alreadyOpen} already open).`
            : `Opened Option Chain, Live Charts & OI Charts for ${decodeURIComponent(sym)}.`;
      sendResponse({ ok: true, message: msg } satisfies RuntimeResponse);
    })().catch((err) => {
      sendResponse({ ok: false, error: String(err instanceof Error ? err.message : err) } satisfies RuntimeResponse);
    });
    return true;
  }

  if (rawMsg.type === 'REQUEST_ACTIVE_FETCH') {
    const targetTab = rawMsg.tabId
      ? { tabId: rawMsg.tabId }
      : hub.findTabForSymbol(rawMsg.underlying);
    if (!targetTab?.tabId || targetTab.tabId < 0) {
      sendResponse({
        ok: false,
        error: `No open Sensibull tab found for ${rawMsg.underlying}. Open web.sensibull.com/option-chain first.`,
      } satisfies RuntimeResponse);
      return false;
    }
    const encSym = encodeURIComponent(rawMsg.underlying);
    const url =
      rawMsg.url ??
      (rawMsg.action === 'load_expiries'
        ? `https://oxide.sensibull.com/v1/compute/1/get_expiries?underlying_symbol=${encSym}&feature=builder_oi`
        : `https://oxide.sensibull.com/v1/compute/cache/live_derivative_prices/${encSym}?get_nse_feed=false`);

    chrome.tabs.sendMessage(
      targetTab.tabId,
      { type: 'EXECUTE_ACTIVE_FETCH', url, underlying: rawMsg.underlying, action: rawMsg.action },
      (resp: RuntimeResponse | undefined) => {
        if (chrome.runtime.lastError) {
          sendResponse({
            ok: false,
            error: chrome.runtime.lastError.message ?? 'Tab communication failed.',
          } satisfies RuntimeResponse);
          return;
        }
        sendResponse(resp ?? { ok: false, error: 'Empty response from tab.' });
      },
    );
    return true;
  }

  if (rawMsg.type === 'LOG_BLAST_SIGNAL') {
    logBlastSignal(rawMsg.row)
      .then((saved) => sendResponse({ ok: true, fetched: saved } satisfies RuntimeResponse))
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'GET_BLAST_SIGNALS') {
    getBlastSignalStats(rawMsg.underlying, rawMsg.limit ?? 60)
      .then((res) =>
        sendResponse({
          ok: true,
          blastRows: res.rows,
          evaluatedCount: res.evaluatedCount,
          hits: res.hits,
          hitRatePct: res.hitRatePct,
        } satisfies RuntimeResponse),
      )
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'SCAN_SYMBOL') {
    const targetTab = hub.findTabForSymbol();
    if (!targetTab?.tabId || targetTab.tabId < 0) {
      sendResponse({ ok: false, error: 'Open a live Sensibull tab first to scan symbols.' } satisfies RuntimeResponse);
      return false;
    }
    chrome.tabs.sendMessage(
      targetTab.tabId,
      { type: 'SCAN_SYMBOL', underlying: rawMsg.underlying },
      (resp: RuntimeResponse | undefined) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message ?? 'Tab unavailable.' } satisfies RuntimeResponse);
          return;
        }
        sendResponse(resp ?? { ok: false, error: 'Empty scan response.' });
      },
    );
    return true;
  }

  if (rawMsg.type === 'FETCH_EXACT_MARGIN') {
    const targetTab = hub.findTabForSymbol(rawMsg.underlying);
    if (!targetTab?.tabId || targetTab.tabId < 0) {
      sendResponse({ ok: false, error: 'Open a live Sensibull tab to fetch exact exchange margin.' } satisfies RuntimeResponse);
      return false;
    }
    chrome.tabs.sendMessage(
      targetTab.tabId,
      { type: 'FETCH_EXACT_MARGIN', underlying: rawMsg.underlying, legs: rawMsg.legs },
      (resp: RuntimeResponse | undefined) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message ?? 'Tab unavailable.' } satisfies RuntimeResponse);
          return;
        }
        sendResponse(resp ?? { ok: false, error: 'Empty response from Sensibull tab.' });
      },
    );
    return true;
  }

  if (rawMsg.type === 'FETCH_BLOCKED_STRIKES') {
    const targetTab = hub.findTabForSymbol();
    if (!targetTab?.tabId || targetTab.tabId < 0) {
      sendResponse({ ok: false, error: 'No live Sensibull tab open.' } satisfies RuntimeResponse);
      return false;
    }
    chrome.tabs.sendMessage(targetTab.tabId, { type: 'FETCH_BLOCKED_STRIKES' }, (resp: RuntimeResponse | undefined) => {
      if (chrome.runtime.lastError) {
        sendResponse({ ok: false, error: chrome.runtime.lastError.message ?? 'Tab unavailable.' } satisfies RuntimeResponse);
        return;
      }
      sendResponse(resp ?? { ok: false, error: 'Empty response.' });
    });
    return true;
  }

  if (rawMsg.type === 'SEND_TO_BUILDER') {
    const fallbackUrl = `https://web.sensibull.com/option-strategy-builder?instrument_symbol=${encodeURIComponent(rawMsg.underlying)}`;
    const liveUrls = [
      'https://web.sensibull.com/*',
      'https://sensibull.zerodha.com/*',
      'https://sensibull.angelbroking.com/*',
      'https://sensibull.upstox.com/*',
      'https://sensibull.icicidirect.com/*',
    ];

    const waitTabComplete = (tabId: number): Promise<void> =>
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }, 12000);
        const listener = (id: number, info: chrome.tabs.TabChangeInfo) => {
          if (id === tabId && info.status === 'complete') {
            clearTimeout(timer);
            chrome.tabs.onUpdated.removeListener(listener);
            setTimeout(resolve, 1400);
          }
        };
        chrome.tabs.onUpdated.addListener(listener);
      });

    (async () => {
      const tabs = await chrome.tabs.query({ url: liveUrls });
      const builderTab = tabs.find((t) => t.id && (t.url ?? '').includes('/option-strategy-builder'));
      let targetTab = builderTab ?? tabs.find((t) => t.id && t.active) ?? tabs.find((t) => t.id);

      if (!targetTab?.id) {
        const created = await chrome.tabs.create({ url: fallbackUrl, active: true });
        if (!created.id) {
          sendResponse({ ok: false, error: 'Could not open Sensibull tab.', fallbackUrl } satisfies RuntimeResponse);
          return;
        }
        await waitTabComplete(created.id);
        targetTab = created;
      }

      const resp = await new Promise<RuntimeResponse>((resolve) => {
        chrome.tabs.sendMessage(
          targetTab!.id!,
          { type: 'BUILD_IN_SENSIBULL', underlying: rawMsg.underlying, legs: rawMsg.legs },
          (r: RuntimeResponse | undefined) => {
            if (chrome.runtime.lastError) {
              resolve({ ok: false, error: chrome.runtime.lastError.message ?? 'Content script unavailable. Reload the Sensibull tab once.' });
              return;
            }
            resolve(r ?? { ok: false, error: 'No response from Sensibull tab.' });
          },
        );
      });

      if (resp.ok && 'url' in resp && resp.url) {
        const redirectUrl = resp.url;
        if (builderTab?.id) {
          await chrome.tabs.update(builderTab.id, { url: redirectUrl, active: true });
        } else {
          await chrome.tabs.create({ url: redirectUrl, active: true });
        }
        sendResponse({
          ok: true,
          url: redirectUrl,
          message: `Built ${rawMsg.legs.length} legs natively in Sensibull Strategy Builder!`,
        } satisfies RuntimeResponse);
        return;
      }

      // Clean fallback if API rejects (e.g. logged out or token missing)
      if (!builderTab?.id) {
        await chrome.tabs.create({ url: fallbackUrl, active: true });
      }
      sendResponse({
        ok: false,
        fallbackUrl,
        error: `${!resp.ok ? resp.error : 'Builder redirect failed'} (Ticket copied to clipboard.)`,
      } satisfies RuntimeResponse);
    })().catch((err) => {
      sendResponse({
        ok: false,
        fallbackUrl,
        error: `${String(err instanceof Error ? err.message : err)} (Ticket copied to clipboard.)`,
      } satisfies RuntimeResponse);
    });
    return true;
  }

  return false;
});

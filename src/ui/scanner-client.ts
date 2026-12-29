import { isSensibullHttpsUrl } from '../engine/security-validation';
import { useAppStore } from '../store/useAppStore';
import type { ScannerStatus } from './utils/opportunities';

/**
 * Client for the service-worker managed scanner (production contract).
 * Every call is best-effort: outside the extension, or before the scanner
 * track lands, the response simply has no `scanner` field and the UI
 * shows the last known / unavailable status honestly.
 */

export interface ScannerResponse {
  ok?: boolean;
  error?: string;
  message?: string;
  scanner?: ScannerStatus;
  state?: unknown;
}

function send(message: Record<string, unknown>): Promise<ScannerResponse | undefined> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (resp: ScannerResponse | undefined) => {
        void chrome.runtime.lastError;
        if (resp?.scanner) useAppStore.getState().setScannerStatus(resp.scanner);
        resolve(resp);
      });
    } catch {
      resolve(undefined);
    }
  });
}

export function getScannerStatus(): Promise<ScannerResponse | undefined> {
  return send({ type: 'GET_SCANNER_STATUS' });
}

export function startScanner(opts: {
  symbols: string[];
  poolSize?: number;
  intervalSec?: number;
}): Promise<ScannerResponse | undefined> {
  return send({
    type: 'START_SCANNER',
    symbols: opts.symbols,
    poolSize: opts.poolSize,
    intervalSec: opts.intervalSec,
  });
}

export function pauseScanner(): Promise<ScannerResponse | undefined> {
  return send({ type: 'PAUSE_SCANNER' });
}

export function resumeScanner(): Promise<ScannerResponse | undefined> {
  return send({ type: 'RESUME_SCANNER' });
}

export function stopScanner(): Promise<ScannerResponse | undefined> {
  return send({ type: 'STOP_SCANNER' });
}

export function refreshSymbol(symbol: string): Promise<ScannerResponse | undefined> {
  return send({ type: 'REFRESH_SYMBOL', symbol });
}

export function setScannerPoolSize(poolSize: number): Promise<ScannerResponse | undefined> {
  return send({ type: 'SET_SCANNER_POOL_SIZE', poolSize });
}

export function closeManagedTabs(): Promise<ScannerResponse | undefined> {
  return send({ type: 'CLOSE_MANAGED_TABS' });
}

const SENSIBULL_ORIGIN = 'https://web.sensibull.com';

export function sensibullChainUrl(symbol: string): string {
  return `${SENSIBULL_ORIGIN}/option-chain?tradingsymbol=${encodeURIComponent(symbol)}`;
}

export function sensibullChartUrl(symbol: string): string {
  return `${SENSIBULL_ORIGIN}/live-options-charts?tradingsymbol=${encodeURIComponent(symbol)}`;
}

export function sensibullHomeUrl(): string {
  return `${SENSIBULL_ORIGIN}/`;
}

/** Open a Sensibull page in a new tab (manual, user-initiated only). */
export function openSensibullPage(url: string): void {
  if (!isSensibullHttpsUrl(url)) return;
  try {
    if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
      void chrome.tabs.create({ url, active: true });
      return;
    }
  } catch {
    /* fall through to window.open */
  }
  window.open(url, '_blank', 'noopener');
}

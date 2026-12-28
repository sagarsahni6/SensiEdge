import { describe, expect, it } from 'vitest';
import {
  assignScannerWork,
  clampScannerPoolSize,
  completeScannerSymbol,
  createScannerState,
  failScannerSymbol,
  pauseScanner,
  recoverScannerState,
  refreshSymbol,
  resumeScanner,
  scannerStatus,
  setManagedTabs,
  startScanner,
  stopScanner,
} from '../engine/scanner-controller';
import { normalizeConfiguredUniverse } from '../engine/watchlist';
import {
  validateActiveFetchUrl,
  validateBuilderRedirectUrl,
  validateIngestEvent,
} from '../engine/security-validation';
import { MultiTabStateHub } from '../background/state-hub';
import type { BridgeIngestEvent } from '../types/messages';
import type { OptionContract } from '../types/market';

const NOW = Date.UTC(2026, 11, 28, 5, 0, 0);

function contract(underlying: string, ltp: number, updatedAt = NOW): OptionContract {
  return {
    underlying,
    expiry: '2026-12-31',
    strike: 25000,
    optionType: 'CE',
    lotSize: 65,
    ltp,
    bid: ltp - 1,
    ask: ltp + 1,
    oi: 1000,
    oiChange: 0,
    volume: 100,
    iv: 0.12,
    greeks: null,
    isLiquid: false,
    liquidityWarnings: [],
    source: 'API',
    updatedAt,
    dataUpdatedAt: updatedAt,
    receivedAt: updatedAt,
  };
}

function chainEvent(underlying: string, ltp: number, source: 'API' | 'DOM' = 'API', ts = NOW): BridgeIngestEvent {
  const c = contract(underlying, ltp, ts);
  c.source = source;
  return {
    type: 'INGEST',
    page: 'option-chain',
    url: `https://web.sensibull.com/option-chain?tradingsymbol=${underlying}`,
    title: 'Option Chain',
    source,
    underlying,
    lotSize: 65,
    selectedExpiry: '2026-12-31',
    availableExpiries: ['2026-12-31'],
    chain: {
      expiry: '2026-12-31',
      atmStrike: 25000,
      atmIv: 0.12,
      futurePrice: 25000,
      calls: { 25000: c },
      puts: {},
      source,
      updatedAt: ts,
      dataUpdatedAt: ts,
      receivedAt: ts,
    },
    ts,
  };
}

describe('managed scanner controller', () => {
  it('clamps pool to 8-12 and derives actual configured count', () => {
    expect(clampScannerPoolSize(1)).toBe(8);
    expect(clampScannerPoolSize(99)).toBe(12);
    const universe = normalizeConfiguredUniverse(['NIFTY', 'nifty', 'BANKNIFTY'], ['RELIANCE', 'NIFTY', 'bad symbol']);
    expect(universe.configuredCount).toBe(3);
    expect(universe.symbols).toEqual(['NIFTY', 'BANKNIFTY', 'RELIANCE']);
  });

  it('rotates due symbols across managed tabs and completes with next refresh', () => {
    let state = startScanner(createScannerState(), ['NIFTY', 'RELIANCE', 'TCS'], { poolSize: 8, now: NOW });
    state = setManagedTabs(state, [
      { tabId: 1, kind: 'option-chain', state: 'idle' },
      { tabId: 2, kind: 'option-chain', state: 'idle' },
    ]);
    const assigned = assignScannerWork(state, NOW);
    expect(assigned.assignments).toHaveLength(2);
    state = completeScannerSymbol(assigned.state, assigned.assignments[0].symbol, NOW + 1000);
    const status = scannerStatus(state, NOW + 1000);
    expect(status.configuredCount).toBe(3);
    expect(status.scannedCount).toBe(1);
    expect(status.symbols.find((s) => s.symbol === assigned.assignments[0].symbol)?.nextRefreshAt).toBeGreaterThan(NOW);
  });

  it('pause/resume/stop/refresh preserve data and requeue work', () => {
    let state = startScanner(createScannerState(), ['NIFTY'], { now: NOW });
    state = setManagedTabs(state, [{ tabId: 1, kind: 'option-chain', state: 'idle' }]);
    state = assignScannerWork(state, NOW).state;
    state = pauseScanner(state, NOW + 1000);
    expect(state.state).toBe('paused');
    expect(state.symbols[0].state).toBe('pending');
    state = resumeScanner(state, NOW + 2000);
    expect(state.state).toBe('running');
    state = stopScanner(state);
    expect(state.state).toBe('idle');
    state = refreshSymbol(state, 'RELIANCE', NOW + 3000);
    expect(state.state).toBe('running');
    expect(state.symbols.map((s) => s.symbol)).toContain('RELIANCE');
  });

  it('failures back off, auth pauses, and stale is counted', () => {
    let state = startScanner(createScannerState(), ['NIFTY', 'TCS'], { now: NOW });
    state = setManagedTabs(state, [{ tabId: 1, kind: 'option-chain', state: 'idle' }]);
    state = assignScannerWork(state, NOW).state;
    const first = state.symbols.find((s) => s.state === 'scanning')!;
    state = failScannerSymbol(state, first.symbol, 'HTTP 429 Retry-After 120', { now: NOW, rateLimited: true, retryAfterMs: 120_000 });
    expect(state.circuitOpenUntil).toBe(NOW + 120_000);
    state = resumeScanner(state, NOW + 121_000);
    state = assignScannerWork(state, NOW + 121_000).state;
    const second = state.symbols.find((s) => s.state === 'scanning')!;
    state = failScannerSymbol(state, second.symbol, 'HTTP 401 login required', { now: NOW + 122_000, authRequired: true });
    expect(state.state).toBe('auth_required');
    expect(scannerStatus(state, NOW + 300_000).failedCount).toBeGreaterThan(0);
  });

  it('recovers after SW restart with partial tab loss', () => {
    let state = startScanner(createScannerState(), ['NIFTY', 'TCS'], { now: NOW });
    state = setManagedTabs(state, [
      { tabId: 1, kind: 'option-chain', state: 'scanning', symbol: 'NIFTY' },
      { tabId: 2, kind: 'option-chain', state: 'idle' },
    ]);
    state = completeScannerSymbol(state, 'NIFTY', NOW);
    const recovered = recoverScannerState(JSON.parse(JSON.stringify(state)), [2], NOW + 10_000);
    expect(recovered.state).toBe('running');
    expect(recovered.managedTabs.map((t) => t.tabId)).toEqual([2]);
    expect(recovered.symbols.every((s) => s.state !== 'scanning')).toBe(true);
  });
});

describe('scanner security and fusion', () => {
  it('rejects active-fetch traversal and arbitrary Builder redirects', () => {
    expect(validateActiveFetchUrl('https://oxide.sensibull.com/v1/compute/cache/live_derivative_prices/123?get_nse_feed=false')).toContain('live_derivative_prices/123');
    expect(validateActiveFetchUrl('https://oxide.sensibull.com/v1/compute/cache/live_derivative_prices/123/../../user_positions_v2')).toBeNull();
    expect(validateActiveFetchUrl('https://evil.example.com/v1/compute/cache/live_derivative_prices/123')).toBeNull();
    expect(validateBuilderRedirectUrl('https://web.sensibull.com/option-strategy-builder?builder_redirect_id=abc123&instrument_symbol=NIFTY')).toContain('builder_redirect_id=abc123');
    expect(validateBuilderRedirectUrl('https://evil.example.com/option-strategy-builder?builder_redirect_id=abc123')).toBeNull();
    expect(validateBuilderRedirectUrl('https://web.sensibull.com/option-strategy-builder?builder_redirect_id=abc123&next=https://evil.example.com')).toBeNull();
  });

  it('validates INGEST identity/schema and rejects positions', () => {
    expect(validateIngestEvent(chainEvent('NIFTY', 100)).ok).toBe(true);
    expect(validateIngestEvent({ ...chainEvent('NIFTY', 100), underlying: '' }).ok).toBe(false);
    expect(validateIngestEvent({ ...chainEvent('NIFTY', 100), url: 'file:///Sensibull.html' }).ok).toBe(false);
    expect(validateIngestEvent({ ...chainEvent('NIFTY', 100), positions: [] }).ok).toBe(false);
    const badExpiry = chainEvent('NIFTY', 100);
    badExpiry.chain!.expiry = '2026-99-99';
    expect(validateIngestEvent(badExpiry).ok).toBe(false);
  });

  it('mixed-symbol partials never contaminate another chain', () => {
    const hub = new MultiTabStateHub();
    hub.ingest(1, chainEvent('NIFTY', 100));
    hub.ingest(1, chainEvent('RELIANCE', 50));
    const partial = contract('RELIANCE', 999, NOW + 1000);
    partial.source = 'WS';
    hub.ingest(1, {
      type: 'INGEST',
      page: 'option-chain',
      url: 'https://web.sensibull.com/option-chain?tradingsymbol=NIFTY',
      title: 'Option Chain',
      source: 'WS',
      underlying: 'NIFTY',
      partialContracts: [partial],
      ts: NOW + 1000,
    });
    const snap = hub.getSnapshot();
    expect(snap.underlyings.NIFTY.chains['2026-12-31'].calls[25000].ltp).toBe(100);
    expect(snap.underlyings.RELIANCE.chains['2026-12-31'].calls[25000].ltp).toBe(999);
  });

  it('identical DOM re-parse does not renew API chain freshness', () => {
    const hub = new MultiTabStateHub();
    hub.ingest(1, chainEvent('NIFTY', 100, 'API', NOW));
    hub.ingest(1, chainEvent('NIFTY', 100, 'DOM', NOW + 120_000));
    const chain = hub.getSnapshot().underlyings.NIFTY.chains['2026-12-31'];
    expect(chain.updatedAt).toBe(NOW);
    expect(chain.receivedAt).toBe(NOW + 120_000);
  });
});

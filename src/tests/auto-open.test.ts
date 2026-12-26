import { describe, expect, it } from 'vitest';
import {
  AUTO_OPEN_COOLDOWN_MS,
  buildAutoOpenUrl,
  cooldownKey,
  dedupeInFlight,
  isAllowedAutoOpenUrl,
  normalizeAutoOpenSettings,
  parseSensibullTabUrl,
  planAutoOpen,
  resyncCooldownKey,
  sanitizeSymbol,
  type AutoOpenTabLike,
} from '../engine/auto-open';
import { DEFAULT_AUTO_OPEN_SETTINGS, DEFAULT_PROFIT_SETTINGS } from '../types/strategy';
import { DEFAULT_SETTINGS } from '../store/useAppStore';

const NOW = 1_800_000_000_000;
const settings = { ...DEFAULT_AUTO_OPEN_SETTINGS };
const tab = (id: number, url: string, extra: Partial<AutoOpenTabLike> = {}): AutoOpenTabLike => ({
  id, windowId: 1, url, ...extra,
});
const plan = (over: Partial<Parameters<typeof planAutoOpen>[0]> = {}) =>
  planAutoOpen({
    settings, symbol: 'NIFTY', tabs: [], managed: [], cooldowns: {},
    nowMs: NOW, trigger: 'scan', ...over,
  });

describe('auto-open settings hydration', () => {
  it('defaults: when-needed, core on, positions + pin off', () => {
    expect(DEFAULT_AUTO_OPEN_SETTINGS).toEqual({
      mode: 'when-needed', optionChain: true, liveCharts: true,
      openInterest: true, positions: false, pinTabs: false,
    });
    expect(DEFAULT_PROFIT_SETTINGS.autoOpen).toEqual(DEFAULT_AUTO_OPEN_SETTINGS);
    expect(DEFAULT_SETTINGS.profit.autoOpen).toEqual(DEFAULT_AUTO_OPEN_SETTINGS);
  });
  it('legacy/malformed stored settings hydrate safely', () => {
    expect(normalizeAutoOpenSettings(undefined)).toEqual(DEFAULT_AUTO_OPEN_SETTINGS);
    expect(normalizeAutoOpenSettings({ mode: 'bogus', positions: 'yes' })).toEqual(DEFAULT_AUTO_OPEN_SETTINGS);
    expect(normalizeAutoOpenSettings({ mode: 'off', positions: true, pinTabs: true })).toMatchObject({
      mode: 'off', positions: true, pinTabs: true, optionChain: true,
    });
  });
});

describe('auto-open planner', () => {
  it('mode off opens nothing; manual bypasses mode but dedupes', () => {
    const off = plan({ settings: { ...settings, mode: 'off' } });
    expect(off.enabled).toBe(false);
    expect(off.actions.every((a) => a.type === 'disabled')).toBe(true);

    const manual = plan({
      settings: { ...settings, mode: 'off' }, trigger: 'manual', manual: true,
      tabs: [tab(1, 'https://web.sensibull.com/option-chain?tradingsymbol=NIFTY')],
    });
    expect(manual.actions.filter((a) => a.type === 'reuse')).toHaveLength(1);
    expect(manual.actions.filter((a) => a.type === 'open')).toHaveLength(2);
  });

  it('startup only in startup-and-needed mode', () => {
    expect(plan({ trigger: 'startup' }).enabled).toBe(false);
    const ok = plan({ trigger: 'startup', settings: { ...settings, mode: 'startup-and-needed' } });
    expect(ok.actions.filter((a) => a.type === 'open')).toHaveLength(3);
  });

  it('missing core pages open in background plan; existing exact tabs reused', () => {
    const p = plan({
      tabs: [
        tab(1, 'https://web.sensibull.com/option-chain?tradingsymbol=NIFTY'),
        tab(2, 'https://sensibull.zerodha.com/live-options-charts?instrument_symbol=NIFTY'),
      ],
    });
    expect(p.missing).toEqual(['open-interest']);
    expect(p.actions.map((a) => a.type)).toEqual(['reuse', 'reuse', 'open']);
    const open = p.actions.find((a) => a.type === 'open');
    expect(open).toMatchObject({
      url: 'https://web.sensibull.com/open-interest/oi-change-vs-strike?tradingsymbol=NIFTY',
    });
  });

  it('keepSeparate opens new tabs instead of rotating managed tabs, while still deduping exact matches', () => {
    const p = plan({
      symbol: 'FINNIFTY',
      keepSeparate: true,
      managed: [{ tabId: 42, kind: 'option-chain', symbol: 'NIFTY', openedAt: NOW - 1000 }],
      tabs: [
        tab(42, 'https://web.sensibull.com/option-chain?tradingsymbol=NIFTY'),
        tab(55, 'https://web.sensibull.com/live-options-charts?tradingsymbol=FINNIFTY'),
      ],
    });
    expect(p.actions.find((a) => a.kind === 'option-chain')?.type).toBe('open');
    expect(p.actions.find((a) => a.kind === 'live-options-charts')?.type).toBe('reuse');
    expect(p.actions.find((a) => a.kind === 'open-interest')?.type).toBe('open');
  });

  it('wrong-symbol user tab is never hijacked; a new tab is planned', () => {
    const p = plan({
      symbol: 'BANKNIFTY',
      tabs: [tab(7, 'https://web.sensibull.com/option-chain?tradingsymbol=NIFTY')],
    });
    const oc = p.actions.find((a) => a.kind === 'option-chain');
    expect(oc?.type).toBe('open');
  });

  it('managed tab navigates to new symbol instead of duplicating', () => {
    const p = plan({
      symbol: 'BANKNIFTY',
      tabs: [tab(7, 'https://web.sensibull.com/option-chain?tradingsymbol=NIFTY')],
      managed: [{ tabId: 7, kind: 'option-chain', symbol: 'NIFTY', openedAt: NOW - 1000 }],
    });
    expect(p.actions.find((a) => a.kind === 'option-chain')).toMatchObject({
      type: 'navigate-managed', tabId: 7,
      url: 'https://web.sensibull.com/option-chain?tradingsymbol=BANKNIFTY',
    });
  });

  it('managed tab the user navigated elsewhere is hands-off', () => {
    const p = plan({
      symbol: 'BANKNIFTY',
      tabs: [tab(7, 'https://web.sensibull.com/option-strategy-builder?instrument_symbol=NIFTY')],
      managed: [{ tabId: 7, kind: 'option-chain', symbol: 'NIFTY', openedAt: NOW - 1000 }],
    });
    expect(p.actions.find((a) => a.kind === 'option-chain')?.type).toBe('open');
  });

  it('cooldown suppresses auto reopen; manual bypasses cooldown', () => {
    const cooldowns = { [cooldownKey('option-chain', 'NIFTY')]: NOW + AUTO_OPEN_COOLDOWN_MS };
    const auto = plan({ cooldowns });
    expect(auto.actions.find((a) => a.kind === 'option-chain')?.type).toBe('suppressed');
    const manual = plan({ cooldowns, trigger: 'manual', manual: true });
    expect(manual.actions.find((a) => a.kind === 'option-chain')?.type).toBe('open');
  });

  it('stale existing tab resyncs once, then cools down (no duplicate)', () => {
    const tabs = [tab(1, 'https://web.sensibull.com/option-chain?tradingsymbol=NIFTY', { discarded: true })];
    const p = plan({ tabs, staleKinds: ['option-chain'] });
    expect(p.actions.find((a) => a.kind === 'option-chain')).toMatchObject({
      type: 'resync', tabId: 1, discarded: true,
    });
    const cooled = plan({
      tabs, staleKinds: ['option-chain'],
      cooldowns: { [resyncCooldownKey('option-chain', 'NIFTY')]: NOW + AUTO_OPEN_COOLDOWN_MS },
    });
    expect(cooled.actions.find((a) => a.kind === 'option-chain')?.type).toBe('suppressed');
  });

  it('Positions is contextual + default-off; Builder is never planned', () => {
    expect(plan({ includePositions: true }).desired).not.toContain('positions');
    const exit = plan({
      trigger: 'exit-risk', includePositions: true,
      settings: { ...settings, positions: true },
    });
    expect(exit.desired).toEqual(['positions']);
    expect(exit.actions[0]).toMatchObject({ type: 'open', url: 'https://web.sensibull.com/positions' });

    const manualWithPositions = plan({
      trigger: 'manual', manual: true, settings: { ...settings, positions: true },
    });
    expect(manualWithPositions.desired).toContain('positions');
    expect(plan({ settings: { ...settings, positions: true } }).desired).not.toContain('positions');
    const suite = plan({ trigger: 'open-suite', manual: true, manualScope: 'core-suite' });
    expect(suite.desired).toEqual(['option-chain', 'live-options-charts', 'open-interest']);
    for (const p of [plan(), suite, exit]) {
      expect(JSON.stringify(p.actions)).not.toContain('option-strategy-builder');
    }
  });

  it('page toggles are honoured', () => {
    const p = plan({ settings: { ...settings, liveCharts: false, openInterest: false } });
    expect(p.desired).toEqual(['option-chain']);
  });
});

describe('auto-open URL allowlist + symbol sanitisation', () => {
  it('encodes symbols and rejects injection / foreign hosts', () => {
    expect(sanitizeSymbol(' m&m ')).toBe('M&M');
    expect(buildAutoOpenUrl('option-chain', 'M&M')).toBe(
      'https://web.sensibull.com/option-chain?tradingsymbol=M%26M',
    );
    expect(sanitizeSymbol('NIFTY/../builder')).toBeNull();
    expect(sanitizeSymbol('NIFTY?x=1')).toBeNull();
    expect(buildAutoOpenUrl('option-chain', 'NIFTY', 'https://evil.example.com')).toBeNull();
    expect(isAllowedAutoOpenUrl('https://web.sensibull.com/option-chain?tradingsymbol=NIFTY')).toBe(true);
    expect(isAllowedAutoOpenUrl('https://web.sensibull.com/option-strategy-builder?instrument_symbol=NIFTY')).toBe(false);
    expect(isAllowedAutoOpenUrl('https://evil.example.com/option-chain?tradingsymbol=NIFTY')).toBe(false);
    expect(isAllowedAutoOpenUrl('https://web.sensibull.com/option-chain')).toBe(false);
  });
  it('parses page kind + symbol symbol-aware', () => {
    expect(parseSensibullTabUrl('https://web.sensibull.com/open-interest/oi-change-vs-strike?tradingsymbol=BANKNIFTY'))
      .toMatchObject({ kind: 'open-interest', symbol: 'BANKNIFTY' });
    expect(parseSensibullTabUrl('https://web.sensibull.com/positions')).toMatchObject({ kind: 'positions' });
    expect(parseSensibullTabUrl('https://example.com/option-chain?tradingsymbol=NIFTY')).toBeNull();
  });
});

describe('auto-open in-flight dedupe', () => {
  it('simultaneous triggers share one run', async () => {
    const registry = new Map<string, Promise<number>>();
    let calls = 0;
    const run = () => new Promise<number>((r) => setTimeout(() => r(++calls), 5));
    const [a, b] = await Promise.all([
      dedupeInFlight(registry, 'NIFTY:auto:core', run),
      dedupeInFlight(registry, 'NIFTY:auto:core', run),
    ]);
    expect(a).toBe(1);
    expect(b).toBe(1);
    expect(calls).toBe(1);
    expect(registry.size).toBe(0);
  });
});

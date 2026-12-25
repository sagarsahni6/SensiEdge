import type {
  DataSourceKind,
  ExpiryChainData,
  HubStateSnapshot,
  IntradayChartMetrics,
  OptionContract,
  SourceHealth,
  SourcedValue,
  UnderlyingMarketState,
} from '../types/market';
import type { BridgeIngestEvent } from '../types/messages';
import { guessLotSize, isIndexSymbol, normalizeSymbol } from '../content/parsers/utils';

const SOURCE_PRIORITY: Record<DataSourceKind, number> = {
  DOM: 1,
  API: 2,
  WS: 3,
};

function preferValue<T>(
  current: SourcedValue<T> | undefined | null,
  incoming: SourcedValue<T> | undefined | null,
): SourcedValue<T> | null {
  if (!incoming) return current ?? null;
  if (!current) return incoming;
  if (incoming.updatedAt < current.updatedAt - 1000) return current; // stale never overwrites fresh
  const ageMs = incoming.updatedAt - current.updatedAt;
  // Higher priority wins unless existing value is stale (>15s older)
  if (SOURCE_PRIORITY[incoming.source] >= SOURCE_PRIORITY[current.source] || ageMs > 15_000) {
    return incoming;
  }
  return current;
}

function mergeContract(existing: OptionContract | undefined, incoming: OptionContract): OptionContract {
  if (!existing) return incoming;
  if (incoming.updatedAt < existing.updatedAt - 1000) return existing; // stale tick guard
  const incPri = SOURCE_PRIORITY[incoming.source];
  const exPri = SOURCE_PRIORITY[existing.source];
  // WS partial tick updates LTP/OI/Volume while preserving API greeks/IV/warnings
  if (incoming.source === 'WS' && existing.source !== 'WS') {
    return {
      ...existing,
      ltp: incoming.ltp > 0 ? incoming.ltp : existing.ltp,
      ltpChange: incoming.ltpChange ?? existing.ltpChange,
      oi: incoming.oi > 0 ? incoming.oi : existing.oi,
      oiChange: incoming.oiChange !== 0 ? incoming.oiChange : existing.oiChange,
      volume: incoming.volume > 0 ? incoming.volume : existing.volume,
      source: 'WS',
      updatedAt: incoming.updatedAt,
    };
  }
  if (incPri >= exPri || incoming.updatedAt - existing.updatedAt > 15_000) {
    return {
      ...existing,
      ...incoming,
      tradingsymbol: incoming.tradingsymbol ?? existing.tradingsymbol,
      token: incoming.token ?? existing.token,
      iv: incoming.iv ?? existing.iv,
      greeks: incoming.greeks ?? existing.greeks,
      intrinsicForward: incoming.intrinsicForward ?? existing.intrinsicForward,
    };
  }
  return existing;
}

function mergeChain(existing: ExpiryChainData | undefined, incoming: ExpiryChainData): ExpiryChainData {
  if (!existing) return incoming;
  const calls: Record<number, OptionContract> = { ...existing.calls };
  const puts: Record<number, OptionContract> = { ...existing.puts };
  for (const [k, c] of Object.entries(incoming.calls)) {
    const strike = Number(k);
    calls[strike] = mergeContract(calls[strike], c);
  }
  for (const [k, p] of Object.entries(incoming.puts)) {
    const strike = Number(k);
    puts[strike] = mergeContract(puts[strike], p);
  }
  const incPri = SOURCE_PRIORITY[incoming.source];
  const exPri = SOURCE_PRIORITY[existing.source];
  const useIncMeta = incPri >= exPri || incoming.updatedAt - existing.updatedAt > 15_000;
  return {
    expiry: incoming.expiry,
    expiryLabel: useIncMeta ? incoming.expiryLabel ?? existing.expiryLabel : existing.expiryLabel,
    atmStrike: useIncMeta && incoming.atmStrike > 0 ? incoming.atmStrike : existing.atmStrike || incoming.atmStrike,
    atmIv: useIncMeta ? incoming.atmIv ?? existing.atmIv : existing.atmIv ?? incoming.atmIv,
    futurePrice:
      useIncMeta && incoming.futurePrice > 0 ? incoming.futurePrice : existing.futurePrice || incoming.futurePrice,
    futureToken: incoming.futureToken ?? existing.futureToken,
    futureSymbol: incoming.futureSymbol ?? existing.futureSymbol,
    futureOi: incoming.futureOi ?? existing.futureOi,
    futureOiChange: incoming.futureOiChange ?? existing.futureOiChange,
    maxOi: Math.max(existing.maxOi ?? 0, incoming.maxOi ?? 0) || undefined,
    calls,
    puts,
    source: incPri >= exPri ? incoming.source : existing.source,
    updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
  };
}

export class MultiTabStateHub {
  private underlyings: Record<string, UnderlyingMarketState> = {};
  private tabs = new Map<number, SourceHealth>();
  private blockedStrikes = new Set<string>();
  private activeUnderlying: string | null = null;

  private ensureSymbol(symbolRaw: string): UnderlyingMarketState {
    const symbol = normalizeSymbol(symbolRaw);
    if (!this.underlyings[symbol]) {
      this.underlyings[symbol] = {
        underlying: symbol,
        isIndex: isIndexSymbol(symbol),
        spotPrice: null,
        spotChangePct: null,
        lotSize: guessLotSize(symbol),
        selectedExpiry: null,
        availableExpiries: [],
        chains: {},
        metrics: {},
        oiProfile: [],
        sources: [],
        tickCount: 0,
        lastUpdatedAt: 0,
      };
    }
    if (!this.activeUnderlying) this.activeUnderlying = symbol;
    return this.underlyings[symbol];
  }

  public ingest(tabId: number, ev: BridgeIngestEvent): UnderlyingMarketState {
    const sym = normalizeSymbol(ev.underlying);
    const state = this.ensureSymbol(sym);

    // Track source tab health
    const health: SourceHealth = {
      tabId,
      page: ev.page,
      url: ev.url,
      title: ev.title,
      lastSource: ev.source,
      lastUpdatedAt: ev.ts,
      underlying: sym,
    };
    this.tabs.set(tabId, health);
    state.sources = Array.from(this.tabs.values()).filter((t) => t.underlying === sym);

    if (typeof ev.spotPrice === 'number' && ev.spotPrice > 0) {
      state.spotPrice = preferValue(state.spotPrice, {
        value: ev.spotPrice,
        source: ev.source,
        updatedAt: ev.ts,
        page: ev.page,
      });
    }
    if (typeof ev.spotChangePct === 'number') {
      state.spotChangePct = preferValue(state.spotChangePct, {
        value: ev.spotChangePct,
        source: ev.source,
        updatedAt: ev.ts,
        page: ev.page,
      });
    }
    if (typeof ev.lotSize === 'number' && ev.lotSize > 1) {
      state.lotSize = ev.lotSize;
    }

    if (ev.availableExpiries && ev.availableExpiries.length > 0) {
      state.availableExpiries = Array.from(new Set([...state.availableExpiries, ...ev.availableExpiries])).sort();
    }
    if (ev.selectedExpiry) {
      state.selectedExpiry = ev.selectedExpiry;
    }

    if (ev.chain) {
      state.chains[ev.chain.expiry] = mergeChain(state.chains[ev.chain.expiry], ev.chain);
      if (!state.selectedExpiry) state.selectedExpiry = ev.chain.expiry;
    }
    if (ev.chains) {
      for (const [exp, ch] of Object.entries(ev.chains)) {
        state.chains[exp] = mergeChain(state.chains[exp], ch);
      }
      if (!state.selectedExpiry) {
        state.selectedExpiry = Object.keys(state.chains).sort()[0] ?? null;
      }
    }

    // Apply partial WebSocket ticks
    if (ev.partialContracts && ev.partialContracts.length > 0) {
      for (const pc of ev.partialContracts) {
        const ch = state.chains[pc.expiry];
        if (!ch) continue;
        if (pc.optionType === 'CE') {
          ch.calls[pc.strike] = mergeContract(ch.calls[pc.strike], pc);
        } else {
          ch.puts[pc.strike] = mergeContract(ch.puts[pc.strike], pc);
        }
        ch.updatedAt = Math.max(ch.updatedAt, pc.updatedAt);
      }
    }

    // Merge intraday metrics
    if (ev.metrics) {
      const m = state.metrics;
      (Object.keys(ev.metrics) as Array<keyof IntradayChartMetrics>).forEach((k) => {
        const incoming = ev.metrics![k];
        if (!incoming) return;
        const merged = preferValue(
          m[k] as SourcedValue<number | string> | undefined,
          incoming as SourcedValue<number | string>,
        );
        if (merged) {
          (m as Record<string, SourcedValue<number | string>>)[k] = merged;
        }
      });
    }

    if (ev.oiProfile && ev.oiProfile.length > 0) {
      state.oiProfile = ev.oiProfile;
    } else {
      // Derive OI profile from primary chain when available and API oiProfile isn't present
      const primaryExp = state.selectedExpiry ?? Object.keys(state.chains).sort()[0];
      const ch = primaryExp ? state.chains[primaryExp] : undefined;
      if (ch && state.oiProfile.length === 0) {
        const strikes = Array.from(
          new Set([...Object.keys(ch.calls).map(Number), ...Object.keys(ch.puts).map(Number)]),
        ).sort((a, b) => a - b);
        state.oiProfile = strikes.map((s) => ({
          strike: s,
          callOi: ch.calls[s]?.oi ?? 0,
          putOi: ch.puts[s]?.oi ?? 0,
          callOiChange: ch.calls[s]?.oiChange ?? 0,
          putOiChange: ch.puts[s]?.oiChange ?? 0,
        }));
      }
    }
    if (ev.oiActiveTab) state.oiActiveTab = ev.oiActiveTab;

    if (ev.builderState) {
      state.builderState = {
        ...state.builderState,
        ...ev.builderState,
        legs: ev.builderState.legs.length > 0 ? ev.builderState.legs : state.builderState?.legs ?? [],
        exactMargin: ev.builderState.exactMargin ?? state.builderState?.exactMargin,
      };
    }
    if (ev.positions && ev.positions.length > 0) {
      state.positions = ev.positions;
    }
    if (ev.fiiDii) {
      state.fiiDii = { ...state.fiiDii, ...ev.fiiDii };
    }

    if (ev.blockedStrikes && ev.blockedStrikes.length > 0) {
      ev.blockedStrikes.forEach((b) => this.blockedStrikes.add(b.toUpperCase()));
      // Mark matching contracts across all underlyings immediately
      for (const uState of Object.values(this.underlyings)) {
        for (const ch of Object.values(uState.chains)) {
          for (const c of [...Object.values(ch.calls), ...Object.values(ch.puts)]) {
            const symHit = c.tradingsymbol ? this.blockedStrikes.has(c.tradingsymbol.toUpperCase()) : false;
            const keyHit =
              this.blockedStrikes.has(`${c.underlying}|${c.expiry}|${c.strike}|${c.optionType}`) ||
              this.blockedStrikes.has(`${c.underlying}|${c.strike}${c.optionType}`);
            c.isBlocked = symHit || keyHit;
          }
        }
      }
    }

    state.tickCount += 1;
    state.lastUpdatedAt = Math.max(state.lastUpdatedAt, ev.ts);
    return state;
  }

  public removeTab(tabId: number): void {
    const info = this.tabs.get(tabId);
    this.tabs.delete(tabId);
    if (info && this.underlyings[info.underlying]) {
      this.underlyings[info.underlying].sources = Array.from(this.tabs.values()).filter(
        (t) => t.underlying === info.underlying,
      );
    }
  }

  public setActiveUnderlying(symbol: string): void {
    const sym = normalizeSymbol(symbol);
    if (this.underlyings[sym]) {
      this.activeUnderlying = sym;
    }
  }

  public findTabForSymbol(symbol?: string): SourceHealth | undefined {
    const all = Array.from(this.tabs.values()).sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);
    if (!symbol) return all[0];
    const norm = normalizeSymbol(symbol);
    return all.find((t) => t.underlying === norm && t.page === 'option-chain') ?? all.find((t) => t.underlying === norm) ?? all[0];
  }

  public getSnapshot(): HubStateSnapshot {
    return {
      activeUnderlying: this.activeUnderlying,
      underlyings: this.underlyings,
      connectedTabs: Array.from(this.tabs.values()).sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt),
      blockedStrikes: Array.from(this.blockedStrikes),
      serverTime: Date.now(),
    };
  }
}

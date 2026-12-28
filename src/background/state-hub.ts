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
import { isIndexSymbol } from '../content/parsers/utils';
import { sanitizeSymbol } from '../engine/auto-open';
import { isValidCalendarExpiry } from '../engine/security-validation';

function strictSymbol(raw: string | null | undefined): string | null {
  return sanitizeSymbol(raw);
}
function chainContentHash(chain: ExpiryChainData): string {
  const parts: string[] = [chain.expiry, String(chain.atmStrike), String(chain.futurePrice)];
  for (const side of [chain.calls, chain.puts]) {
    for (const c of Object.values(side).sort((a,b)=>a.strike-b.strike)) {
      parts.push(`${c.optionType}:${c.strike}:${c.ltp}:${c.oi}:${c.volume}:${c.iv ?? ''}:${c.bid ?? ''}:${c.ask ?? ''}`);
    }
  }
  let h = 2166136261;
  const text = parts.join('|');
  for (let i=0;i<text.length;i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}
function todayIso(): string { return new Date().toISOString().slice(0,10); }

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
  const hasIncomingQuote =
    incoming.bid != null && incoming.ask != null && incoming.bid > 0 && incoming.ask >= incoming.bid;
  const preservedQuote = hasIncomingQuote
    ? {
        bid: incoming.bid,
        ask: incoming.ask,
        bidQty: incoming.bidQty ?? existing.bidQty,
        askQty: incoming.askQty ?? existing.askQty,
        quoteUpdatedAt: incoming.quoteUpdatedAt ?? incoming.updatedAt,
      }
    : {
        bid: existing.bid,
        ask: existing.ask,
        bidQty: existing.bidQty,
        askQty: existing.askQty,
        quoteUpdatedAt: existing.quoteUpdatedAt,
      };
  // Partial WS ticks (and quotes_v2) preserve API greeks/IV/OI/volume/bid-ask when omitted
  if (incoming.source === 'WS' && existing.source !== 'WS') {
    return {
      ...existing,
      ltp: incoming.ltp > 0 ? incoming.ltp : existing.ltp,
      ltpChange: incoming.ltpChange ?? existing.ltpChange,
      oi: incoming.oi > 0 ? incoming.oi : existing.oi,
      oiChange: incoming.oiChange !== 0 ? incoming.oiChange : existing.oiChange,
      oiChangePct: incoming.oiChangePct ?? existing.oiChangePct,
      volume: incoming.volume > 0 ? incoming.volume : existing.volume,
      iv: incoming.iv ?? existing.iv,
      greeks: incoming.greeks ?? existing.greeks,
      ...preservedQuote,
      source: 'WS',
      updatedAt: incoming.updatedAt,
    };
  }
  if (incPri >= exPri || incoming.updatedAt - existing.updatedAt > 15_000) {
    return {
      ...existing,
      ...incoming,
      ltp: incoming.ltp > 0 ? incoming.ltp : existing.ltp,
      oi: incoming.oi > 0 ? incoming.oi : existing.oi,
      oiChange: incoming.oiChange !== 0 ? incoming.oiChange : existing.oiChange,
      oiChangePct: incoming.oiChangePct ?? existing.oiChangePct,
      volume: incoming.volume > 0 ? incoming.volume : existing.volume,
      tradingsymbol: incoming.tradingsymbol ?? existing.tradingsymbol,
      token: incoming.token ?? existing.token,
      iv: incoming.iv ?? existing.iv,
      greeks: incoming.greeks ?? existing.greeks,
      intrinsicForward: incoming.intrinsicForward ?? existing.intrinsicForward,
      ...preservedQuote,
    };
  }
  return existing;
}

function mergeChain(existing: ExpiryChainData | undefined, incoming: ExpiryChainData): ExpiryChainData {
  const incomingHash = incoming.contentHash ?? chainContentHash(incoming);
  if (!existing) {
    return { ...incoming, contentHash: incomingHash, version: 1, dataUpdatedAt: incoming.dataUpdatedAt ?? incoming.updatedAt, receivedAt: incoming.receivedAt ?? incoming.updatedAt };
  }
  const existingHash = existing.contentHash ?? chainContentHash(existing);
  // Re-parsing identical DOM must never renew freshness, especially over API/WS data.
  if (incomingHash === existingHash) {
    return { ...existing, contentHash: existingHash, receivedAt: Math.max(existing.receivedAt ?? existing.updatedAt, incoming.receivedAt ?? incoming.updatedAt) };
  }
  const calls: Record<number, OptionContract> = { ...existing.calls };
  const puts: Record<number, OptionContract> = { ...existing.puts };
  let changed = false;
  for (const [k, c] of Object.entries(incoming.calls)) {
    const strike = Number(k);
    const merged = mergeContract(calls[strike], c);
    if (merged !== calls[strike]) changed = true;
    calls[strike] = merged;
  }
  for (const [k, p] of Object.entries(incoming.puts)) {
    const strike = Number(k);
    const merged = mergeContract(puts[strike], p);
    if (merged !== puts[strike]) changed = true;
    puts[strike] = merged;
  }
  if (!changed) {
    return { ...existing, contentHash: existingHash, receivedAt: Math.max(existing.receivedAt ?? existing.updatedAt, incoming.receivedAt ?? incoming.updatedAt) };
  }
  const incPri = SOURCE_PRIORITY[incoming.source];
  const exPri = SOURCE_PRIORITY[existing.source];
  const useIncMeta = incPri >= exPri || incoming.updatedAt - existing.updatedAt > 15_000;
  const domOverApi = incoming.source === 'DOM' && existing.source !== 'DOM' && incoming.updatedAt - existing.updatedAt <= 15_000;
  const merged: ExpiryChainData = {
    expiry: incoming.expiry,
    expiryLabel: useIncMeta ? incoming.expiryLabel ?? existing.expiryLabel : existing.expiryLabel,
    atmStrike: useIncMeta && incoming.atmStrike > 0 ? incoming.atmStrike : existing.atmStrike || incoming.atmStrike,
    atmIv: useIncMeta ? incoming.atmIv ?? existing.atmIv : existing.atmIv ?? incoming.atmIv,
    futurePrice: useIncMeta && incoming.futurePrice > 0 ? incoming.futurePrice : existing.futurePrice || incoming.futurePrice,
    futureToken: incoming.futureToken ?? existing.futureToken,
    futureSymbol: incoming.futureSymbol ?? existing.futureSymbol,
    futureOi: incoming.futureOi ?? existing.futureOi,
    futureOiChange: incoming.futureOiChange ?? existing.futureOiChange,
    maxOi: Math.max(existing.maxOi ?? 0, incoming.maxOi ?? 0) || undefined,
    calls,
    puts,
    source: incPri >= exPri ? incoming.source : existing.source,
    // DOM display changes do not prove the API/WS feed is fresh.
    updatedAt: domOverApi ? existing.updatedAt : Math.max(existing.updatedAt, incoming.updatedAt),
    dataUpdatedAt: domOverApi ? existing.dataUpdatedAt ?? existing.updatedAt : Math.max(existing.dataUpdatedAt ?? existing.updatedAt, incoming.dataUpdatedAt ?? incoming.updatedAt),
    receivedAt: Math.max(existing.receivedAt ?? existing.updatedAt, incoming.receivedAt ?? incoming.updatedAt),
    contentHash: '',
    version: (existing.version ?? 1) + 1,
  };
  merged.contentHash = chainContentHash(merged);
  return merged;
}

export class MultiTabStateHub {
  private underlyings: Record<string, UnderlyingMarketState> = {};
  private tabs = new Map<number, SourceHealth>();
  private blockedStrikes = new Set<string>();
  private activeUnderlying: string | null = null;
  private invalidIngestCount = 0;
  private lastIngestError: string | undefined;

  private ensureSymbol(symbolRaw: string): UnderlyingMarketState {
    const symbol = strictSymbol(symbolRaw) ?? 'UNAVAILABLE';
    if (!this.underlyings[symbol]) {
      this.underlyings[symbol] = {
        underlying: symbol,
        isIndex: isIndexSymbol(symbol),
        spotPrice: null,
        spotChangePct: null,
        lotSize: 0, // captured lot size only; never guessed for ranking
        selectedExpiry: null,
        observedExpiry: null,
        userSelectedExpiry: null,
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
    const sym = strictSymbol(ev.underlying);
    if (!sym) throw new Error('Invalid underlying identity; ingest dropped.');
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
        underlying: sym,
        dataUpdatedAt: ev.ts,
        receivedAt: ev.ts,
      });
    }
    if (typeof ev.spotChangePct === 'number') {
      state.spotChangePct = preferValue(state.spotChangePct, {
        value: ev.spotChangePct,
        source: ev.source,
        updatedAt: ev.ts,
        page: ev.page,
        underlying: sym,
        dataUpdatedAt: ev.ts,
        receivedAt: ev.ts,
      });
    }
    if (typeof ev.lotSize === 'number' && ev.lotSize > 0) {
      state.lotSize = ev.lotSize;
    }

    if (ev.availableExpiries && ev.availableExpiries.length > 0) {
      state.availableExpiries = Array.from(new Set([...state.availableExpiries, ...ev.availableExpiries.filter(isValidCalendarExpiry)])).sort();
    }
    if (ev.selectedExpiry && isValidCalendarExpiry(ev.selectedExpiry)) {
      state.observedExpiry = ev.selectedExpiry;
      state.selectedExpiry = state.userSelectedExpiry ?? state.observedExpiry;
    }

    const acceptChain = (chain: ExpiryChainData) => {
      if (!isValidCalendarExpiry(chain.expiry)) return;
      const contracts = [...Object.values(chain.calls), ...Object.values(chain.puts)];
      if (contracts.some((c) => c.underlying !== sym || c.expiry !== chain.expiry)) return;
      state.chains[chain.expiry] = mergeChain(state.chains[chain.expiry], chain);
      const capturedLot = contracts.find((c) => c.lotSize > 0)?.lotSize;
      if (capturedLot) state.lotSize = capturedLot;
      if (!state.availableExpiries.includes(chain.expiry)) state.availableExpiries = [...state.availableExpiries, chain.expiry].sort();
      if (!state.observedExpiry) state.observedExpiry = chain.expiry;
      state.selectedExpiry = state.userSelectedExpiry ?? state.observedExpiry;
    };
    if (ev.chain) acceptChain(ev.chain);
    if (ev.chains) {
      for (const [exp, ch] of Object.entries(ev.chains)) {
        if (exp === ch.expiry) acceptChain(ch);
      }
    }

    // Apply partial ticks grouped by each contract's own underlying.
    // A mixed-symbol batch must never contaminate the event symbol's chain.
    if (ev.partialContracts && ev.partialContracts.length > 0) {
      for (const pc of ev.partialContracts) {
        const pcSym = strictSymbol(pc.underlying);
        if (!pcSym || !isValidCalendarExpiry(pc.expiry)) continue;
        const pcState = pcSym === sym ? state : this.ensureSymbol(pcSym);
        const ch = pcState.chains[pc.expiry];
        if (!ch) continue;
        const before = pc.optionType === 'CE' ? ch.calls[pc.strike] : ch.puts[pc.strike];
        const merged = mergeContract(before, pc);
        if (merged === before) continue;
        if (pc.optionType === 'CE') ch.calls[pc.strike] = merged;
        else ch.puts[pc.strike] = merged;
        ch.updatedAt = Math.max(ch.updatedAt, pc.updatedAt);
        ch.dataUpdatedAt = Math.max(ch.dataUpdatedAt ?? ch.updatedAt, pc.dataUpdatedAt ?? pc.updatedAt);
        ch.receivedAt = Math.max(ch.receivedAt ?? ch.updatedAt, pc.receivedAt ?? pc.updatedAt);
        ch.contentHash = chainContentHash(ch);
        ch.version = (ch.version ?? 1) + 1;
        if (pc.lotSize > 0) pcState.lotSize = pc.lotSize;
        pcState.lastUpdatedAt = Math.max(pcState.lastUpdatedAt, pc.updatedAt);
      }
    }

    // Merge intraday metrics
    if (ev.metrics) {
      const m = state.metrics;
      (Object.keys(ev.metrics) as Array<keyof IntradayChartMetrics>).forEach((k) => {
        const incoming = ev.metrics![k];
        if (!incoming) return;
        if (incoming.underlying && incoming.underlying !== sym) return;
        if (incoming.expiry && state.selectedExpiry && incoming.expiry !== state.selectedExpiry) return;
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
      if (ch) {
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
    if (ev.fiiDii) {
      state.fiiDii = { ...state.fiiDii, ...ev.fiiDii };
    }

    if (ev.blockedStrikes && ev.blockedStrikes.length > 0) {
      ev.blockedStrikes.slice(0, 5000).forEach((b) => { if (this.blockedStrikes.size < 10000) this.blockedStrikes.add(b.toUpperCase()); });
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
    const sym = strictSymbol(symbol);
    if (!sym) return;
    this.ensureSymbol(sym);
    this.activeUnderlying = sym;
  }

  public setUserSelectedExpiry(symbol: string, expiry: string | null): void {
    const sym = strictSymbol(symbol);
    if (!sym) return;
    const state = this.ensureSymbol(sym);
    state.userSelectedExpiry = expiry && isValidCalendarExpiry(expiry) ? expiry : null;
    state.selectedExpiry = state.userSelectedExpiry ?? state.observedExpiry ?? null;
  }

  public recordInvalidIngest(reason: string): void {
    this.invalidIngestCount += 1;
    this.lastIngestError = reason.slice(0, 240);
  }

  public prune(now = Date.now()): void {
    const today = todayIso();
    for (const [sym, state] of Object.entries(this.underlyings)) {
      for (const expiry of Object.keys(state.chains)) {
        if (!isValidCalendarExpiry(expiry) || expiry < today) delete state.chains[expiry];
      }
      state.availableExpiries = state.availableExpiries.filter((e) => isValidCalendarExpiry(e) && e >= today && Boolean(state.chains[e]));
      if (state.observedExpiry && !state.chains[state.observedExpiry]) state.observedExpiry = Object.keys(state.chains).sort()[0] ?? null;
      state.selectedExpiry = state.userSelectedExpiry ?? state.observedExpiry ?? null;
      const hasData = Object.keys(state.chains).length > 0 || Boolean(state.spotPrice);
      if (!hasData && now - state.lastUpdatedAt > 24 * 60 * 60_000 && sym !== this.activeUnderlying) {
        delete this.underlyings[sym];
      }
    }
    if (this.blockedStrikes.size > 10000) {
      this.blockedStrikes = new Set(Array.from(this.blockedStrikes).slice(-10000));
    }
  }

  public hydrate(snapshot: HubStateSnapshot | null | undefined): void {
    if (!snapshot || typeof snapshot !== 'object') return;
    if (!this.activeUnderlying && snapshot.activeUnderlying) {
      this.activeUnderlying = strictSymbol(snapshot.activeUnderlying);
    }
    if (snapshot.underlyings && typeof snapshot.underlyings === 'object') {
      for (const [k, incoming] of Object.entries(snapshot.underlyings)) {
        const sym = strictSymbol(k);
        if (sym && !this.underlyings[sym] && incoming) {
          this.underlyings[sym] = incoming;
        }
      }
    }
    // Hydrated tab IDs are not trusted as live; SW prunes/re-registers on wake.
    this.tabs.clear();
    for (const state of Object.values(this.underlyings)) state.sources = [];
    if (Array.isArray(snapshot.blockedStrikes)) {
      for (const b of snapshot.blockedStrikes.slice(0, 10000)) {
        if (typeof b === 'string' && b) this.blockedStrikes.add(b.toUpperCase());
      }
    }
    this.prune();
  }

  public findTabForSymbol(symbol?: string): SourceHealth | undefined {
    const all = Array.from(this.tabs.values()).sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);
    if (!symbol) return all.find((t) => t.page === 'option-chain') ?? all[0];
    const norm = strictSymbol(symbol);
    if (!norm) return undefined;
    return all.find((t) => t.underlying === norm && t.page === 'option-chain') ?? all.find((t) => t.underlying === norm);
  }

  public getSnapshot(): HubStateSnapshot {
    this.prune();
    return {
      activeUnderlying: this.activeUnderlying,
      underlyings: this.underlyings,
      connectedTabs: Array.from(this.tabs.values()).sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt),
      blockedStrikes: Array.from(this.blockedStrikes),
      serverTime: Date.now(),
      invalidIngestCount: this.invalidIngestCount,
      lastIngestError: this.lastIngestError,
    };
  }
}

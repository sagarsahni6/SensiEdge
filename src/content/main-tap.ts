import type { TapMessageKind } from '../types/messages';
import { decodeSensibullWsFrame } from './ws-codec';
import { validateActiveFetchUrl } from '../engine/security-validation';

/**
 * MAIN-world passive interceptor for Sensibull pages.
 * Runs at document_start so fetch / XHR / WebSocket hooks attach before app bootstrap.
 * Never modifies responses, never logs credentials, never blocks page execution.
 */
(function initSensiEdgeMainTap() {
  const FLAG = '__sensiedge_tap_installed__';
  const win = window as unknown as Record<string, unknown>;
  if (win[FLAG]) return;
  win[FLAG] = true;

  const NONCE = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  // Nonce correlates bridge/tap messages only. It is page-observable and
  // must never be treated as authentication; SW validates all ingest.
  window.dispatchEvent(new CustomEvent('sensiedge:tap-ready', { detail: { nonce: NONCE } }));

  const MATCHERS: Array<{ kind: TapMessageKind; re: RegExp }> = [
    { kind: 'live_derivative_prices', re: /\/v1\/compute\/cache\/live_derivative_prices\//i },
    { kind: 'instrument_metacache_addon', re: /\/v1\/compute\/cache\/instrument_metacache_addon\//i },
    { kind: 'instrument_metacache', re: /\/v1\/compute\/cache\/instrument_metacache\//i },
    { kind: 'quotes_v2', re: /\/v1\/compute\/cache\/quotes_v2/i },
    { kind: 'get_expiries', re: /\/v1\/compute\/[^/]+\/get_expiries/i },
    { kind: 'oi_graph', re: /\/v1\/compute\/oi_graphs\//i },
    { kind: 'calculate_margin_v5', re: /\/v1\/compute\/\d+\/broker_data\/calculate_margin_v5/i },
    { kind: 'calculate_margin_v4', re: /\/v1\/compute\/\d+\/broker_data\/calculate_margin_v4/i },
    { kind: 'calculate_margin_v3', re: /\/v1\/calculate_margin_v3/i },
    { kind: 'blocked_strikes', re: /\/v1\/compute\/cache\/blocked_strikes\//i },
  ];

  // Lightweight metacache index so "Open in Sensibull Builder" resolves exact tokens & tradingsymbols
  // even when legs came from the DOM fallback parser.
  interface RawMetaEntry {
    instrument_token: number;
    tradingsymbol: string;
    instrument_type: string;
    exchange: string;
    lot_size: number;
    multiplier: number;
    tick_size: number;
    strike: number;
    expiry: string;
    underlying: string;
  }
  const metaLookup = new Map<string, RawMetaEntry>();
  const underlyerTokenBySymbol = new Map<string, number>();
  const fetchedBrokers = new Set<string>();
  const metacacheNegativeCache = new Map<string, number>();
  const ensureInFlight = new Map<string, Promise<void>>();
  function httpError(label: string, res: Response): Error {
    const retryAfter = res.headers.get('retry-after');
    return new Error(`${label} HTTP ${res.status}${retryAfter ? ` Retry-After ${retryAfter}` : ''}`);
  }
  let lastBrokerId: string | null = null;

  function inferBrokerIdFromHost(): string[] {
    const h = window.location.hostname.toLowerCase();
    if (h.includes('zerodha')) return ['1'];
    if (h.includes('angel')) return ['9'];
    if (h.includes('upstox')) return ['8'];
    if (h.includes('icici')) return ['6'];
    return lastBrokerId ? [lastBrokerId] : ['1']; // no broker-guessing multiplication
  }

  function parseMetacacheDerivatives(derivativesMap: Record<string, unknown>): void {
    // Matches Sensibull's exact SQ() / RRe() schema:
    // derivatives[underlying] = { default_lot_size, default_multiplier, default_ticksize,
    //   derivatives: { [expiry]: { FUT?: {...}, options: { [strikeStr]: { CE?: {...}, PE?: {...} } } } } }
    // Addon endpoint may return JSON-stringified values per underlying.
    for (const [underlyingRaw, rawBlock] of Object.entries(derivativesMap)) {
      const underlying = underlyingRaw.toUpperCase();
      let block: Record<string, unknown> | null = null;
      if (typeof rawBlock === 'string') {
        try {
          block = JSON.parse(rawBlock) as Record<string, unknown>;
        } catch {
          continue;
        }
      } else if (rawBlock && typeof rawBlock === 'object') {
        block = rawBlock as Record<string, unknown>;
      }
      if (!block) continue;

      const defaultLotSize = Number(block.default_lot_size ?? 0) || 0;
      const defaultMultiplier = Number(block.default_multiplier ?? 1) || 1;
      const defaultTickSize = Number(block.default_ticksize ?? block.default_tick_size ?? 0.05) || 0.05;
      const perExpiry =
        block.derivatives && typeof block.derivatives === 'object'
          ? (block.derivatives as Record<string, unknown>)
          : null;
      if (!perExpiry) continue;

      for (const [expiryRaw, expVal] of Object.entries(perExpiry)) {
        const expiry = expiryRaw.slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || !expVal || typeof expVal !== 'object') continue;
        const expObj = expVal as Record<string, unknown>;
        const optionsMap =
          expObj.options && typeof expObj.options === 'object'
            ? (expObj.options as Record<string, unknown>)
            : null;
        if (!optionsMap) continue;

        for (const [strikeStr, pairRaw] of Object.entries(optionsMap)) {
          const strike = Number.parseFloat(strikeStr);
          if (!Number.isFinite(strike) || !pairRaw || typeof pairRaw !== 'object') continue;
          const pair = pairRaw as Record<string, unknown>;

          for (const optType of ['CE', 'PE'] as const) {
            const leafRaw = pair[optType];
            if (!leafRaw || typeof leafRaw !== 'object') continue;
            const leaf = leafRaw as Record<string, unknown>;
            const token = Number(leaf.instrument_token ?? leaf.token ?? -1);
            const tradingsymbol = String(leaf.tradingsymbol ?? '');
            if (!Number.isFinite(token) || token <= 0 || !tradingsymbol) continue;

            const entry: RawMetaEntry = {
              instrument_token: token,
              tradingsymbol,
              instrument_type: optType,
              exchange: String(
                leaf.exchange ?? (underlying === 'SENSEX' || underlying === 'BANKEX' ? 'BFO' : 'NFO'),
              ),
              lot_size: Number(leaf.lot_size || defaultLotSize) || 0,
              multiplier: Number(leaf.multiplier || defaultMultiplier) || 1,
              tick_size: Number(leaf.tick_size || defaultTickSize) || 0.05,
              strike,
              expiry,
              underlying,
            };
            // Store under normalized numeric strike key (e.g. "25200")
            metaLookup.set(`${underlying}|${expiry}|${strike}|${optType}`, entry);
            metaLookup.set(`SYM|${tradingsymbol}`, entry);
          }
        }
      }
    }
  }

  function parseUnderlyerList(underlyerList: Record<string, unknown>): void {
    // Matches Sensibull's exact ARe() schema:
    // underlyer_list[exchange][segment][instrumentType][symbol] = { instrument_token, ... }
    const skipKeys = new Set(['default_lot_size', 'default_multiplier', 'default_tick_size', 'default_ticksize']);
    for (const [exKey, segMapRaw] of Object.entries(underlyerList)) {
      if (skipKeys.has(exKey) || !segMapRaw || typeof segMapRaw !== 'object') continue;
      for (const typeMapRaw of Object.values(segMapRaw as Record<string, unknown>)) {
        if (!typeMapRaw || typeof typeMapRaw !== 'object') continue;
        for (const symMapRaw of Object.values(typeMapRaw as Record<string, unknown>)) {
          if (!symMapRaw || typeof symMapRaw !== 'object') continue;
          for (const [symRaw, leafRaw] of Object.entries(symMapRaw as Record<string, unknown>)) {
            if (!leafRaw || typeof leafRaw !== 'object') continue;
            const tok = Number((leafRaw as Record<string, unknown>).instrument_token ?? -1);
            if (Number.isFinite(tok) && tok > 0) {
              const sym = symRaw.trim().toUpperCase();
              underlyerTokenBySymbol.set(sym, tok);
              if (sym === 'NIFTY 50' || sym === 'NIFTY50') underlyerTokenBySymbol.set('NIFTY', tok);
              if (sym === 'NIFTY BANK') underlyerTokenBySymbol.set('BANKNIFTY', tok);
              if (sym === 'NIFTY FIN SERVICE') underlyerTokenBySymbol.set('FINNIFTY', tok);
              if (sym === 'NIFTY MID SELECT') underlyerTokenBySymbol.set('MIDCPNIFTY', tok);
            }
          }
        }
      }
    }
  }

  function indexMetacachePayload(payload: unknown): void {
    const root = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
    if (!root) return;
    const dataObj = root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : null;
    const payloadObj = root.payload && typeof root.payload === 'object' ? (root.payload as Record<string, unknown>) : null;
    const dataPayload =
      dataObj?.payload && typeof dataObj.payload === 'object'
        ? (dataObj.payload as Record<string, unknown>)
        : null;

    const underlyerList =
      (root.underlyer_list && typeof root.underlyer_list === 'object' ? (root.underlyer_list as Record<string, unknown>) : null) ??
      (dataObj?.underlyer_list && typeof dataObj.underlyer_list === 'object' ? (dataObj.underlyer_list as Record<string, unknown>) : null) ??
      (payloadObj?.underlyer_list && typeof payloadObj.underlyer_list === 'object' ? (payloadObj.underlyer_list as Record<string, unknown>) : null) ??
      (dataPayload?.underlyer_list && typeof dataPayload.underlyer_list === 'object' ? (dataPayload.underlyer_list as Record<string, unknown>) : null);
    if (underlyerList) {
      parseUnderlyerList(underlyerList);
    }

    const derivatives =
      (root.derivatives && typeof root.derivatives === 'object' ? (root.derivatives as Record<string, unknown>) : null) ??
      (dataObj?.derivatives && typeof dataObj.derivatives === 'object' ? (dataObj.derivatives as Record<string, unknown>) : null) ??
      (payloadObj?.derivatives && typeof payloadObj.derivatives === 'object' ? (payloadObj.derivatives as Record<string, unknown>) : null) ??
      (dataPayload?.derivatives && typeof dataPayload.derivatives === 'object' ? (dataPayload.derivatives as Record<string, unknown>) : null);

    if (derivatives) {
      parseMetacacheDerivatives(derivatives);
      return;
    }
    // Single-symbol tradingsymbol_metacache fallback
    if (payloadObj?.underlyer && typeof payloadObj.derivatives === 'string') {
      const und = String((payloadObj.underlyer as Record<string, unknown>).underlying_symbol ?? '').toUpperCase();
      if (und) parseMetacacheDerivatives({ [und]: payloadObj.derivatives });
    }
  }

  function matchUrl(url: string): TapMessageKind | null {
    if (!url) return null;
    for (const m of MATCHERS) {
      if (m.re.test(url)) return m.kind;
    }
    return null;
  }

  const REPLAY_KINDS = new Set<TapMessageKind>([
    'instrument_metacache',
    'instrument_metacache_addon',
    'live_derivative_prices',
    'get_expiries',
    'oi_graph',
    'blocked_strikes',
  ]);
  const replayCache = new Map<string, { kind: TapMessageKind; url: string; payload: unknown; brokerId?: string; ts: number }>();

  function cacheForReplay(kind: TapMessageKind, url: string, payload: unknown, brokerId: string | undefined, ts: number, subKey?: string): void {
    if (!REPLAY_KINDS.has(kind)) return;
    const key =
      kind === 'live_derivative_prices' || kind === 'get_expiries' || kind === 'oi_graph'
        ? `${kind}:${url}`
        : kind === 'instrument_metacache_addon' && subKey
          ? `${kind}:${subKey}`
          : kind;
    if (replayCache.has(key)) replayCache.delete(key);
    replayCache.set(key, { kind, url, payload, brokerId, ts });
    while (replayCache.size > 20) {
      const oldest = replayCache.keys().next().value;
      if (oldest === undefined) break;
      replayCache.delete(oldest);
    }
  }

  function emit(kind: TapMessageKind, url: string, payload: unknown, requestId?: string, replaySubKey?: string): void {
    const brokerMatch =
      url.match(/\/instrument_metacache(?:_addon)?\/(\d+)/i) ??
      url.match(/\/v1\/compute\/(\d+)\/(?:broker_data|get_expiries)/i);
    if (brokerMatch?.[1]) lastBrokerId = brokerMatch[1];
    if (kind === 'instrument_metacache' || kind === 'instrument_metacache_addon') {
      try {
        indexMetacachePayload(payload);
      } catch {
        // ignore indexing failures
      }
    }
    const ts = Date.now();
    const brokerId = lastBrokerId ?? undefined;
    cacheForReplay(kind, url, payload, brokerId, ts, replaySubKey);
    try {
      window.postMessage(
        {
          source: 'sensiedge-tap',
          nonce: NONCE,
          kind,
          url,
          payload,
          brokerId,
          ...(requestId ? { requestId } : {}),
          ts,
        },
        window.location.origin,
      );
    } catch {
      // Ignore postMessage cloning failures
    }
  }

  // 1. Wrap fetch passively
  const origFetch = window.fetch.bind(window);
  window.fetch = function patchedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const kind = matchUrl(urlStr);
    const promise = origFetch(input, init);
    if (kind) {
      promise
        .then((res) => {
          if (!res.ok) return;
          const ct = res.headers.get('content-type') ?? '';
          if (!ct.includes('json')) return;
          res
            .clone()
            .json()
            .then((json) => emit(kind, urlStr, json))
            .catch(() => {});
        })
        .catch(() => {});
    }
    return promise;
  };

  // 2. Wrap XMLHttpRequest passively
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  const xhrMeta = new WeakMap<XMLHttpRequest, { url: string; kind: TapMessageKind | null }>();

  XMLHttpRequest.prototype.open = function patchedOpen(
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ) {
    const urlStr = typeof url === 'string' ? url : url.href;
    xhrMeta.set(this, { url: urlStr, kind: matchUrl(urlStr) });
    return origOpen.call(this, method, url, async ?? true, username ?? null, password ?? null);
  };

  XMLHttpRequest.prototype.send = function patchedSend(body?: Document | XMLHttpRequestBodyInit | null) {
    const meta = xhrMeta.get(this);
    if (meta?.kind) {
      this.addEventListener(
        'load',
        () => {
          try {
            if (this.status >= 200 && this.status < 300) {
              const text = this.responseType === '' || this.responseType === 'text' ? this.responseText : '';
              if (text) {
                emit(meta.kind!, meta.url, JSON.parse(text));
              } else if (this.responseType === 'json' && this.response) {
                emit(meta.kind!, meta.url, this.response);
              }
            }
          } catch {
            // ignore non-JSON
          }
        },
        { once: true },
      );
    }
    return origSend.call(this, (body ?? null) as XMLHttpRequestBodyInit | null);
  };

  // 3. Tap WebSocket frames from wsrelay.sensibull.com (binary ArrayBuffer + JSON fallback)
  const OrigWebSocket = window.WebSocket;
  const handleWsBuffer = (urlStr: string, buf: ArrayBuffer): void => {
    void decodeSensibullWsFrame(buf)
      .then((frame) => {
        if (!frame) return;
        if (frame.kind === 'quote') {
          emit('ws_quote_batch', urlStr, [frame.payload]);
        } else if (frame.kind === 'quote-batch') {
          emit('ws_quote_batch', urlStr, frame.payload);
        } else if (frame.kind === 'option-chain') {
          emit('ws_option_chain', urlStr, frame.payload);
        }
      })
      .catch(() => {
        // ignore malformed or unsupported binary frames
      });
  };
  const PatchedWebSocket = function (this: WebSocket, url: string | URL, protocols?: string | string[]) {
    const ws = protocols !== undefined ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
    const urlStr = typeof url === 'string' ? url : url.href;
    if (/wsrelay\.sensibull/i.test(urlStr)) {
      const bm = urlStr.match(/\/broker\/(\d+)/i);
      if (bm?.[1]) lastBrokerId = bm[1];
      ws.addEventListener('message', (ev: MessageEvent) => {
        try {
          if (ev.data instanceof ArrayBuffer) {
            handleWsBuffer(urlStr, ev.data);
          } else if (typeof Blob !== 'undefined' && ev.data instanceof Blob) {
            void ev.data.arrayBuffer().then((ab) => handleWsBuffer(urlStr, ab)).catch(() => {});
          } else if (typeof ev.data === 'string' && (ev.data.startsWith('{') || ev.data.startsWith('['))) {
            emit('ws_message', urlStr, JSON.parse(ev.data));
          }
        } catch {
          // ignore non-JSON / malformed frames
        }
      });
    }
    return ws;
  } as unknown as typeof WebSocket;

  PatchedWebSocket.prototype = OrigWebSocket.prototype;
  Object.setPrototypeOf(PatchedWebSocket, OrigWebSocket);
  window.WebSocket = PatchedWebSocket;

  // 4. Listen for explicit user-triggered read-only fetches (allowlisted oxide URLs only)
  //    and explicit "Open in Sensibull Builder" requests using Sensibull's own builder_redirect_id flow.

  interface BuilderInputLeg {
    tradingsymbol?: string;
    expiry: string;
    strike: number;
    optionType: 'CE' | 'PE';
    action: 'BUY' | 'SELL';
    lots: number;
    lotSize: number;
    entryPrice: number;
    iv?: number;
  }

  async function ensureMetacacheForSymbolInner(underlying: string): Promise<void> {
    const u = underlying.toUpperCase();
    const negativeUntil = metacacheNegativeCache.get(u) ?? 0;
    if (negativeUntil > Date.now()) return;
    const hasDerivs = Array.from(metaLookup.keys()).some((k) => k.startsWith(`${u}|`));
    const hasToken = underlyerTokenBySymbol.has(u);
    if (hasDerivs && hasToken) return;

    const candidates = inferBrokerIdFromHost();
    const tried = new Set<string>();
    for (const bid of candidates) {
      if (tried.has(bid)) continue;
      tried.add(bid);
      if (!fetchedBrokers.has(bid)) {
        try {
          const metaUrl = `https://oxide.sensibull.com/v1/compute/cache/instrument_metacache/${bid}`;
          const r = await origFetch(metaUrl, {
            method: 'GET',
            credentials: 'include',
          });
          if (r.status === 401 || r.status === 403 || r.status === 429) throw httpError('Metacache', r);
          if (r.ok) {
            const json = await r.json();
            fetchedBrokers.add(bid);
            lastBrokerId = bid;
            emit('instrument_metacache', metaUrl, json);
            if (
              underlyerTokenBySymbol.has(u) &&
              Array.from(metaLookup.keys()).some((k) => k.startsWith(`${u}|`))
            ) {
              return;
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/\bHTTP (401|403|429)\b/i.test(msg)) throw err;
          // try next broker id
        }
      }
      // For F&O stocks not included in base index metacache, fetch addon
      if (!Array.from(metaLookup.keys()).some((k) => k.startsWith(`${u}|`))) {
        try {
          const addonUrl = `https://oxide.sensibull.com/v1/compute/cache/instrument_metacache_addon/${bid}`;
          const addonRes = await origFetch(addonUrl, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ underlyer_list: [u] }),
          });
          if (addonRes.status === 401 || addonRes.status === 403 || addonRes.status === 429) throw httpError('Metacache addon', addonRes);
          if (addonRes.ok) {
            const addonJson = await addonRes.json();
            emit('instrument_metacache_addon', addonUrl, addonJson, undefined, `${bid}:${u}`);
            if (Array.from(metaLookup.keys()).some((k) => k.startsWith(`${u}|`))) return;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/\bHTTP (401|403|429)\b/i.test(msg)) throw err;
          // ignore transient addon failure
        }
      }
    }
  }

  async function ensureMetacacheForSymbol(underlying: string): Promise<void> {
    const u = underlying.toUpperCase();
    const existing = ensureInFlight.get(u);
    if (existing) return existing;
    const promise = ensureMetacacheForSymbolInner(u).then(() => {
      if (!Array.from(metaLookup.keys()).some((k) => k.startsWith(`${u}|`))) metacacheNegativeCache.set(u, Date.now() + 5 * 60_000);
    }).finally(() => ensureInFlight.delete(u));
    ensureInFlight.set(u, promise);
    return promise;
  }

  async function buildStrategyInSensibull(underlying: string, legs: BuilderInputLeg[]): Promise<{ url: string; redirectId: string }> {
    const u = underlying.toUpperCase();
    await ensureMetacacheForSymbol(u);

    const sensibullLegs = legs.map((l) => {
      const meta =
        (l.tradingsymbol ? metaLookup.get(`SYM|${l.tradingsymbol}`) : undefined) ??
        metaLookup.get(`${u}|${l.expiry}|${l.strike}|${l.optionType}`);

      if (!meta) {
        // One more helpful check: show available count / expiries for fast debugging if Sensibull changes schema
        const symKeys = Array.from(metaLookup.keys()).filter((k) => k.startsWith(`${u}|`));
        throw new Error(
          `Could not resolve Sensibull instrument token for ${u} ${l.expiry} ${l.strike}${l.optionType} (indexed ${metaLookup.size} entries, ${symKeys.length} for ${u})`,
        );
      }
      // Leg integrity: resolved instrument must match the displayed leg (incl. underlying).
      if (
        String(meta.underlying).toUpperCase() !== u ||
        Number(meta.strike) !== Number(l.strike) ||
        String(meta.expiry).slice(0, 10) !== String(l.expiry).slice(0, 10) ||
        String(meta.instrument_type).toUpperCase() !== l.optionType
      ) {
        throw new Error(
          `Builder leg mismatch for ${u} ${l.expiry} ${l.strike}${l.optionType}: resolved ${meta.tradingsymbol} (${meta.underlying} ${meta.expiry} ${meta.strike}${meta.instrument_type}). Aborting instead of sending a different leg.`,
        );
      }
      if (!Number.isInteger(l.lots) || l.lots < 1 || l.lots > 4) {
        throw new Error(`Invalid lots (${l.lots}) for ${u} ${l.strike}${l.optionType}: 1-lot lock allows integer 1-4 (ratio legs).`);
      }
      if (!Number.isFinite(l.entryPrice) || l.entryPrice < 0) {
        throw new Error(`Invalid entryPrice for ${u} ${l.strike}${l.optionType}.`);
      }
      const lotSize = meta.lot_size || l.lotSize || 0;
      if (!lotSize) throw new Error(`Lot size unavailable for ${u}; Builder hand-off aborted rather than guessing.`);
      const ivPct = l.iv !== undefined && l.iv > 0 ? (l.iv < 1.5 ? l.iv * 100 : l.iv) : 0;
      return {
        instrumentSymbol: meta.tradingsymbol,
        instrumentToken: meta.instrument_token,
        instrumentType: meta.instrument_type,
        exchange: meta.exchange,
        lotSize,
        multiplier: meta.multiplier || 1,
        tickSize: meta.tick_size || 0.05,
        strike: meta.strike,
        expiry: meta.expiry,
        action: l.action,
        // Sensibull's analyze-builder-data -> xL() multiplies `quantity * lot_size`, so quantity MUST be in LOTS!
        quantity: l.lots,
        entryPrice: Number(l.entryPrice.toFixed(2)),
        iv: Number(ivPct.toFixed(2)),
        isLiquid: false,
        liquidityWarnings: ['Liquidity unavailable from SensiEdge capture'],
        isSelected: true,
        isInitialized: false,
        tag: `leg:${meta.tradingsymbol}`,
      };
    });

    const payload = {
      source: 'optionChain',
      options: { openInNewTab: true, usePortalApi: true },
      builderData: {
        underlying: u,
        legs: sensibullLegs,
      },
    };

    let deviceId = '';
    try {
      deviceId = window.localStorage.getItem('sensibull_device_id') ?? '';
    } catch {
      // ignore storage errors
    }

    const res = await origFetch('https://portal.sensibull.com/user/analyze-builder-data', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'frt-ref': Math.random().toString(36).slice(2, 14),
        ...(deviceId ? { 'x-device-id': deviceId } : {}),
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw httpError('Sensibull Portal API', res);
    }

    const json = (await res.json()) as { data?: string; payload?: { data?: string } } | string;
    const redirectId =
      typeof json === 'string'
        ? json
        : typeof json?.data === 'string'
          ? json.data
          : typeof json?.payload?.data === 'string'
            ? json.payload.data
            : null;

    if (!redirectId) {
      throw new Error('Sensibull Portal API did not return a builder_redirect_id.');
    }

    const builderUrl = `https://web.sensibull.com/option-strategy-builder?builder_redirect_id=${encodeURIComponent(redirectId)}&instrument_symbol=${encodeURIComponent(u)}`;
    return { redirectId, url: builderUrl };
  }

  // 30s exact-margin cache keyed by sorted leg signature to avoid spamming calculate_margin_v4
  const exactMarginCache = new Map<string, { ts: number; data: { total: number; span: number; exposure: number; hedgeBenefit: number } }>();

  async function fetchExactMargin(underlying: string, legs: BuilderInputLeg[]): Promise<{ total: number; span: number; exposure: number; hedgeBenefit: number }> {
    const now = Date.now();
    for (const [k, v] of exactMarginCache.entries()) {
      if (now - v.ts >= 30_000) exactMarginCache.delete(k);
    }
    const u = underlying.toUpperCase();
    const sig = `${u}::${legs
      .map((l) => `${l.expiry}:${l.strike}:${l.optionType}:${l.action}:${l.lots}:${Number.isFinite(l.entryPrice) ? l.entryPrice.toFixed(2) : '0'}`)
      .sort()
      .join('|')}`;
    const cached = exactMarginCache.get(sig);
    if (cached && now - cached.ts < 30_000) {
      return cached.data;
    }

    await ensureMetacacheForSymbol(u);
    const tradesV4 = legs.map((l) => {
      const meta =
        (l.tradingsymbol ? metaLookup.get(`SYM|${l.tradingsymbol}`) : undefined) ??
        metaLookup.get(`${u}|${l.expiry}|${l.strike}|${l.optionType}`);
      const lotSize = meta?.lot_size || l.lotSize || 0;
      if (!lotSize) throw new Error(`Lot size unavailable for ${u}; exact margin unavailable rather than guessed.`);
      const qty = Math.min(4, Math.max(1, Math.round(l.lots))) * lotSize;
      const exchange = meta?.exchange || (u === 'SENSEX' || u === 'BANKEX' ? 'BFO' : 'NFO');
      return {
        exchange,
        underlying: u,
        tradingsymbol: meta?.tradingsymbol ?? l.tradingsymbol ?? `${u}${l.expiry.replace(/-/g, '').slice(2)}${l.strike}${l.optionType}`,
        instrument_type: l.optionType,
        expiry: l.expiry,
        strike_price: l.strike,
        multiplier: meta?.multiplier || 1,
        action: l.action,
        quantity: qty,
        price: l.entryPrice,
      };
    });
    const tradesV5 = legs.map((l) => {
      const meta =
        (l.tradingsymbol ? metaLookup.get(`SYM|${l.tradingsymbol}`) : undefined) ??
        metaLookup.get(`${u}|${l.expiry}|${l.strike}|${l.optionType}`);
      const lotSize = meta?.lot_size || l.lotSize || 0;
      if (!lotSize) throw new Error(`Lot size unavailable for ${u}; exact margin unavailable rather than guessed.`);
      const qty = Math.min(4, Math.max(1, Math.round(l.lots))) * lotSize;
      return {
        trade_type: 'new_trade',
        tradingsymbol: meta?.tradingsymbol ?? l.tradingsymbol ?? `${u}${l.expiry.replace(/-/g, '').slice(2)}${l.strike}${l.optionType}`,
        action: l.action,
        price: l.entryPrice,
        quantity: qty,
      };
    });

    const parseMarginPayload = (json: Record<string, unknown>) => {
      const p =
        (json.payload && typeof json.payload === 'object' ? (json.payload as Record<string, unknown>) : null) ??
        (json.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : null) ??
        json;
      const total = Number(p.margin_required ?? p.total_margin ?? p.final_margin ?? p.total ?? 0);
      const span = Number(p.span ?? p.span_margin ?? 0);
      const exposure = Number(p.exposure ?? p.exposure_margin ?? 0);
      const hedgeBenefit = Number(p.hedge_benefit ?? p.margin_benefit ?? 0);
      if (Number.isFinite(total) && total > 0) {
        return {
          total: Math.round(total),
          span: Math.round(span),
          exposure: Math.round(exposure),
          hedgeBenefit: Math.round(hedgeBenefit),
        };
      }
      return null;
    };

    const brokers = inferBrokerIdFromHost();
    let lastErr = 'Exact margin API unavailable';
    for (const bid of brokers) {
      // Live Sensibull routes ICICI (6) to calculate_margin_v4 and all others to v5.
      const attempts =
        bid === '6'
          ? [{ ver: 'v4', body: { trades: tradesV4 } }]
          : [
              {
                ver: 'v5',
                body: {
                  consider_positions_for_funds: false,
                  consider_positions_for_margin: false,
                  trades: tradesV5,
                },
              },
              { ver: 'v4', body: { trades: tradesV4 } },
            ];
      for (const attempt of attempts) {
        try {
          const res = await origFetch(`https://oxide.sensibull.com/v1/compute/${bid}/broker_data/calculate_margin_${attempt.ver}`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(attempt.body),
          });
          if (!res.ok) {
            lastErr = httpError(`Margin API (${attempt.ver})`, res).message;
            if (res.status === 401 || res.status === 403 || res.status === 429) throw new Error(lastErr);
            continue;
          }
          const parsed = parseMarginPayload((await res.json()) as Record<string, unknown>);
          if (parsed) {
            exactMarginCache.set(sig, { ts: Date.now(), data: parsed });
            return parsed;
          }
          lastErr = `Margin (${attempt.ver}) response did not contain total margin`;
        } catch (err) {
          lastErr = String(err instanceof Error ? err.message : err);
          if (/\bHTTP (401|403|429)\b/i.test(lastErr)) throw new Error(lastErr);
        }
      }
    }
    throw new Error(lastErr);
  }

  async function fetchBlockedStrikes(): Promise<void> {
    const bid = inferBrokerIdFromHost()[0] ?? '1';
    const url = `https://oxide.sensibull.com/v1/compute/cache/blocked_strikes/${bid}`;
    const res = await origFetch(url, {
      method: 'GET',
      credentials: 'include',
    });
    if (!res.ok) throw httpError('Blocked strikes', res);
    const json = await res.json();
    emit('blocked_strikes', url, json);
  }

  async function scanSymbolPrices(underlying: string, requestId?: string): Promise<void> {
    const u = underlying.trim().toUpperCase();
    await ensureMetacacheForSymbol(u);
    const token = underlyerTokenBySymbol.get(u);
    if (!token) {
      throw new Error(`${u}: underlying token not found in instrument_metacache`);
    }
    const url = `https://oxide.sensibull.com/v1/compute/cache/live_derivative_prices/${token}?get_nse_feed=false`;
    const res = await origFetch(url, { method: 'GET', credentials: 'include' });
    if (!res.ok) throw httpError(u, res);
    const json = await res.json();
    emit('live_derivative_prices', url, json, requestId);
  }

  window.addEventListener('message', (ev: MessageEvent) => {
    if (ev.source !== window || ev.origin !== window.location.origin) return;
    const msg = ev.data as {
      source?: string;
      nonce?: string;
      command?: string;
      requestId?: string;
      url?: string;
      underlying?: string;
      legs?: BuilderInputLeg[];
    } | null;
    if (!msg || msg.source !== 'sensiedge-bridge') return;

    if (msg.command === 'handshake-request') {
      // Dispatch synchronously so bridge.ts captures NONCE before replayed messages arrive.
      window.dispatchEvent(new CustomEvent('sensiedge:tap-ready', { detail: { nonce: NONCE } }));
      const cutoff = Date.now() - 5 * 60_000;
      const entries = Array.from(replayCache.values())
        .filter((e) => e.ts >= cutoff)
        .sort((a, b) => {
          const pri = (k: TapMessageKind) =>
            k === 'instrument_metacache' ? 0 : k === 'instrument_metacache_addon' ? 1 : 2;
          return pri(a.kind) - pri(b.kind) || a.ts - b.ts;
        });
      for (const entry of entries) {
        try {
          window.postMessage(
            {
              source: 'sensiedge-tap',
              nonce: NONCE,
              kind: entry.kind,
              url: entry.url,
              payload: entry.payload,
              brokerId: entry.brokerId,
              ts: entry.ts,
            },
            window.location.origin,
          );
        } catch {
          // ignore cloning failure
        }
      }
      return;
    }

    if (msg.nonce !== NONCE) return;

    if (msg.command === 'scan-symbol' && msg.requestId && msg.underlying) {
      scanSymbolPrices(msg.underlying, msg.requestId)
        .then(() => {
          window.postMessage(
            { source: 'sensiedge-tap-reply', nonce: NONCE, requestId: msg.requestId, ok: true },
            window.location.origin,
          );
        })
        .catch((err) => {
          window.postMessage(
            { source: 'sensiedge-tap-reply', nonce: NONCE, requestId: msg.requestId, ok: false, error: String(err instanceof Error ? err.message : err) },
            window.location.origin,
          );
        });
      return;
    }

    if (msg.command === 'fetch-exact-margin' && msg.requestId && msg.underlying && Array.isArray(msg.legs)) {
      fetchExactMargin(msg.underlying, msg.legs)
        .then((margin) => {
          window.postMessage(
            { source: 'sensiedge-tap-reply', nonce: NONCE, requestId: msg.requestId, ok: true, margin },
            window.location.origin,
          );
        })
        .catch((err) => {
          window.postMessage(
            { source: 'sensiedge-tap-reply', nonce: NONCE, requestId: msg.requestId, ok: false, error: String(err instanceof Error ? err.message : err) },
            window.location.origin,
          );
        });
      return;
    }

    if (msg.command === 'fetch-blocked-strikes' && msg.requestId) {
      fetchBlockedStrikes()
        .then(() => {
          window.postMessage(
            { source: 'sensiedge-tap-reply', nonce: NONCE, requestId: msg.requestId, ok: true },
            window.location.origin,
          );
        })
        .catch((err) => {
          window.postMessage(
            { source: 'sensiedge-tap-reply', nonce: NONCE, requestId: msg.requestId, ok: false, error: String(err instanceof Error ? err.message : err) },
            window.location.origin,
          );
        });
      return;
    }

    if (msg.command === 'build-in-sensibull' && msg.requestId && msg.underlying && Array.isArray(msg.legs)) {
      buildStrategyInSensibull(msg.underlying, msg.legs)
        .then((res) => {
          window.postMessage(
            {
              source: 'sensiedge-tap-reply',
              nonce: NONCE,
              requestId: msg.requestId,
              ok: true,
              url: res.url,
              redirectId: res.redirectId,
            },
            window.location.origin,
          );
        })
        .catch((err) => {
          window.postMessage(
            {
              source: 'sensiedge-tap-reply',
              nonce: NONCE,
              requestId: msg.requestId,
              ok: false,
              error: String(err instanceof Error ? err.message : err),
            },
            window.location.origin,
          );
        });
      return;
    }

    if (msg.command === 'active-fetch' && msg.url && msg.requestId) {
      const validatedUrl = validateActiveFetchUrl(msg.url);
      if (!validatedUrl) {
        window.postMessage(
          {
            source: 'sensiedge-tap-reply',
            nonce: NONCE,
            requestId: msg.requestId,
            ok: false,
            error: 'URL not in read-only allowlist',
          },
          window.location.origin,
        );
        return;
      }
      origFetch(validatedUrl, { method: 'GET', credentials: 'include' })
        .then(async (res) => {
          if (!res.ok) throw httpError('Active fetch', res);
          const data = await res.json();
          const kind = matchUrl(validatedUrl);
          if (kind) emit(kind, validatedUrl, data);
          window.postMessage(
            {
              source: 'sensiedge-tap-reply',
              nonce: NONCE,
              requestId: msg.requestId,
              ok: true,
            },
            window.location.origin,
          );
        })
        .catch((err) => {
          window.postMessage(
            {
              source: 'sensiedge-tap-reply',
              nonce: NONCE,
              requestId: msg.requestId,
              ok: false,
              error: String(err instanceof Error ? err.message : err),
            },
            window.location.origin,
          );
        });
    }
  });
})();

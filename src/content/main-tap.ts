import type { TapMessageKind } from '../types/messages';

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

  // Expose nonce on a transient event so ISOLATED bridge can authenticate messages
  window.dispatchEvent(new CustomEvent('sensiedge:tap-ready', { detail: { nonce: NONCE } }));

  const MATCHERS: Array<{ kind: TapMessageKind; re: RegExp }> = [
    { kind: 'live_derivative_prices', re: /\/v1\/compute\/cache\/live_derivative_prices\//i },
    { kind: 'instrument_metacache_addon', re: /\/v1\/compute\/cache\/instrument_metacache_addon\//i },
    { kind: 'instrument_metacache', re: /\/v1\/compute\/cache\/instrument_metacache\//i },
    { kind: 'quotes_v2', re: /\/v1\/compute\/cache\/quotes_v2/i },
    { kind: 'get_expiries', re: /\/v1\/compute\/[^/]+\/get_expiries/i },
    { kind: 'oi_graph', re: /\/v1\/compute\/oi_graphs\//i },
    { kind: 'compute_strategy_chart', re: /\/v1\/compute\/(?:insights\/)?compute_strategy_chart/i },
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
  const fetchedBrokers = new Set<string>();
  let lastBrokerId: string | null = null;

  function inferBrokerIdFromHost(): string[] {
    const h = window.location.hostname.toLowerCase();
    if (h.includes('zerodha')) return ['1', '2', '0'];
    if (h.includes('angel')) return ['9', '1', '0'];
    if (h.includes('upstox')) return ['8', '1', '0'];
    if (h.includes('icici')) return ['6', '1', '0'];
    return lastBrokerId ? [lastBrokerId, '1', '2', '0'] : ['1', '2', '0', '9', '8', '6'];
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

      const defaultLotSize = Number(block.default_lot_size ?? 1) || 1;
      const defaultMultiplier = Number(block.default_multiplier ?? 1) || 1;
      const defaultTickSize = Number(block.default_ticksize ?? 0.05) || 0.05;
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
              lot_size: Number(leaf.lot_size || defaultLotSize) || 1,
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

  function indexMetacachePayload(payload: unknown): void {
    const root = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
    if (!root) return;
    const dataObj = root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : null;
    const payloadObj = root.payload && typeof root.payload === 'object' ? (root.payload as Record<string, unknown>) : null;
    const dataPayload =
      dataObj?.payload && typeof dataObj.payload === 'object'
        ? (dataObj.payload as Record<string, unknown>)
        : null;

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

  function emit(kind: TapMessageKind, url: string, payload: unknown): void {
    if (kind === 'instrument_metacache' || kind === 'instrument_metacache_addon') {
      const bm = url.match(/\/instrument_metacache(?:_addon)?\/(\d+)/i);
      if (bm?.[1]) lastBrokerId = bm[1];
      try {
        indexMetacachePayload(payload);
      } catch {
        // ignore indexing failures
      }
    }
    try {
      window.postMessage(
        {
          source: 'sensiedge-tap',
          nonce: NONCE,
          kind,
          url,
          payload,
          ts: Date.now(),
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

  // 3. Tap WebSocket frames from wsrelay.sensibull.com
  const OrigWebSocket = window.WebSocket;
  const PatchedWebSocket = function (this: WebSocket, url: string | URL, protocols?: string | string[]) {
    const ws = protocols !== undefined ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
    const urlStr = typeof url === 'string' ? url : url.href;
    if (/wsrelay\.sensibull/i.test(urlStr)) {
      ws.addEventListener('message', (ev: MessageEvent) => {
        try {
          if (typeof ev.data === 'string' && (ev.data.startsWith('{') || ev.data.startsWith('['))) {
            emit('ws_message', urlStr, JSON.parse(ev.data));
          }
        } catch {
          // ignore non-JSON frames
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
  const ALLOWED_ACTIVE_FETCH = /^https:\/\/oxide\.sensibull\.com\/v1\/compute\/(?:cache\/live_derivative_prices\/[A-Za-z0-9_&-]+|cache\/instrument_metacache\/\d+|[A-Za-z0-9_&-]+\/get_expiries)/i;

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

  async function ensureMetacacheForSymbol(underlying: string): Promise<void> {
    const u = underlying.toUpperCase();
    const hasSym = Array.from(metaLookup.keys()).some((k) => k.startsWith(`${u}|`));
    if (hasSym) return;

    const candidates = inferBrokerIdFromHost();
    const tried = new Set<string>();
    for (const bid of candidates) {
      if (tried.has(bid)) continue;
      tried.add(bid);
      if (!fetchedBrokers.has(bid)) {
        fetchedBrokers.add(bid);
        try {
          const r = await origFetch(`https://oxide.sensibull.com/v1/compute/cache/instrument_metacache/${bid}`, {
            method: 'GET',
            credentials: 'include',
          });
          if (r.ok) {
            const json = await r.json();
            lastBrokerId = bid;
            indexMetacachePayload(json);
            if (Array.from(metaLookup.keys()).some((k) => k.startsWith(`${u}|`))) return;
          }
        } catch {
          // try next broker id
        }
      }
      // For F&O stocks not included in base index metacache, fetch addon
      try {
        const addonRes = await origFetch(`https://oxide.sensibull.com/v1/compute/cache/instrument_metacache_addon/${bid}`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ underlyer_list: [u] }),
        });
        if (addonRes.ok) {
          const addonJson = await addonRes.json();
          indexMetacachePayload(addonJson);
          if (Array.from(metaLookup.keys()).some((k) => k.startsWith(`${u}|`))) return;
        }
      } catch {
        // ignore addon failure
      }
    }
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
      // Leg integrity: resolved instrument must match the displayed leg.
      if (
        Number(meta.strike) !== Number(l.strike) ||
        String(meta.expiry).slice(0, 10) !== String(l.expiry).slice(0, 10) ||
        String(meta.instrument_type).toUpperCase() !== l.optionType
      ) {
        throw new Error(
          `Builder leg mismatch for ${u} ${l.expiry} ${l.strike}${l.optionType}: resolved ${meta.tradingsymbol} (${meta.expiry} ${meta.strike}${meta.instrument_type}). Aborting instead of sending a different leg.`,
        );
      }
      if (!Number.isInteger(l.lots) || l.lots < 1 || l.lots > 4) {
        throw new Error(`Invalid lots (${l.lots}) for ${u} ${l.strike}${l.optionType}: 1-lot lock allows integer 1-4 (ratio legs).`);
      }
      const lotSize = meta.lot_size || l.lotSize || 1;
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
        isLiquid: true,
        liquidityWarnings: [],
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
      throw new Error(`Sensibull Portal API returned HTTP ${res.status}. Make sure you are logged into Sensibull.`);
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
    const u = underlying.toUpperCase();
    const sig = `${u}::${legs
      .map((l) => `${l.expiry}:${l.strike}:${l.optionType}:${l.action}:${l.lots}`)
      .sort()
      .join('|')}`;
    const cached = exactMarginCache.get(sig);
    if (cached && Date.now() - cached.ts < 30_000) {
      return cached.data;
    }

    await ensureMetacacheForSymbol(u);
    const trades = legs.map((l) => {
      const meta =
        (l.tradingsymbol ? metaLookup.get(`SYM|${l.tradingsymbol}`) : undefined) ??
        metaLookup.get(`${u}|${l.expiry}|${l.strike}|${l.optionType}`);
      const lotSize = meta?.lot_size || l.lotSize || 1;
      const qty = Math.min(4, Math.max(1, Math.round(l.lots))) * lotSize;
      const exchange = meta?.exchange || (u === 'SENSEX' || u === 'BANKEX' ? 'BFO' : 'NFO');
      return {
        exchange,
        tradingsymbol: meta?.tradingsymbol ?? l.tradingsymbol ?? `${u}${l.expiry.replace(/-/g, '').slice(2)}${l.strike}${l.optionType}`,
        instrument_type: l.optionType,
        expiry: l.expiry,
        strike_price: l.strike,
        multiplier: meta?.multiplier || 1,
        quantity: l.action === 'BUY' ? qty : -qty,
        price: l.entryPrice,
        product: 'NRML',
      };
    });

    const brokers = inferBrokerIdFromHost();
    let lastErr = 'Exact margin API unavailable';
    for (const bid of brokers) {
      try {
        const res = await origFetch(`https://oxide.sensibull.com/v1/compute/${bid}/broker_data/calculate_margin_v4`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trades }),
        });
        if (!res.ok) {
          lastErr = `Margin API HTTP ${res.status}`;
          continue;
        }
        const json = (await res.json()) as Record<string, unknown>;
        const p =
          (json.payload && typeof json.payload === 'object' ? (json.payload as Record<string, unknown>) : null) ??
          (json.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : null) ??
          json;
        const total = Number(p.total_margin ?? p.final_margin ?? p.total ?? p.margin_required ?? 0);
        const span = Number(p.span ?? p.span_margin ?? 0);
        const exposure = Number(p.exposure ?? p.exposure_margin ?? 0);
        const hedgeBenefit = Number(p.hedge_benefit ?? p.margin_benefit ?? 0);
        if (Number.isFinite(total) && total > 0) {
          const data = { total: Math.round(total), span: Math.round(span), exposure: Math.round(exposure), hedgeBenefit: Math.round(hedgeBenefit) };
          exactMarginCache.set(sig, { ts: Date.now(), data });
          return data;
        }
        lastErr = 'Margin response did not contain total margin';
      } catch (err) {
        lastErr = String(err instanceof Error ? err.message : err);
      }
    }
    throw new Error(lastErr);
  }

  async function fetchBlockedStrikes(): Promise<void> {
    const res = await origFetch('https://oxide.sensibull.com/v1/compute/cache/blocked_strikes/1', {
      method: 'GET',
      credentials: 'include',
    });
    if (!res.ok) throw new Error(`Blocked strikes HTTP ${res.status}`);
    const json = await res.json();
    emit('blocked_strikes', 'https://oxide.sensibull.com/v1/compute/cache/blocked_strikes/1', json);
  }

  async function scanSymbolPrices(underlying: string): Promise<void> {
    const u = encodeURIComponent(underlying.toUpperCase());
    const url = `https://oxide.sensibull.com/v1/compute/cache/live_derivative_prices/${u}?get_nse_feed=false`;
    const res = await origFetch(url, { method: 'GET', credentials: 'include' });
    if (!res.ok) throw new Error(`${underlying} HTTP ${res.status}`);
    const json = await res.json();
    emit('live_derivative_prices', url, json);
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
      window.dispatchEvent(new CustomEvent('sensiedge:tap-ready', { detail: { nonce: NONCE } }));
      return;
    }

    if (msg.nonce !== NONCE) return;

    if (msg.command === 'scan-symbol' && msg.requestId && msg.underlying) {
      scanSymbolPrices(msg.underlying)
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
      if (!ALLOWED_ACTIVE_FETCH.test(msg.url)) {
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
      origFetch(msg.url, { method: 'GET', credentials: 'include' })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          const kind = matchUrl(msg.url!);
          if (kind) emit(kind, msg.url!, data);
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

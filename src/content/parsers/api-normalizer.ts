import type {
  ActionSide,
  BuilderCapturedLeg,
  BuilderCapturedState,
  ExpiryChainData,
  InstrumentMeta,
  IntradayChartMetrics,
  OptionContract,
  OptionType,
  SensibullPageKind,
} from '../../types/market';
import type { BridgeIngestEvent, TapMessageKind } from '../../types/messages';
import { formatShortExpiry, guessLotSize, normalizeSymbol } from './utils';
import { extractBidAsk } from '../../engine/executable-pricing';
import type { DecodedWsOptionChain, DecodedWsQuote } from '../ws-codec';

interface RawGreeksWithIv {
  delta?: number;
  gamma?: number;
  theta?: number;
  vega?: number;
  rho?: number;
  iv?: number;
}

interface RawOptionEntry {
  token?: number;
  instrument_token?: number;
  last_price?: number;
  ltp?: number;
  ltp_change?: number | null;
  last_trade_time?: string;
  oi?: number;
  oi_change?: number;
  volume?: number;
  is_liquid?: boolean;
  greeks_with_iv?: RawGreeksWithIv | null;
  liquidity_warnings?: string[];
  strike?: number;
  instrument_type?: string;
  tradingsymbol?: string;
  expiry?: string;
  lot_size?: number;
}

interface RawExpiryBlock {
  atm_iv?: number | null;
  atm_strike?: number;
  future_data?: {
    token?: number;
    tradingsymbol?: string;
    last_price?: number;
    oi?: number;
    oi_change?: number;
  } | null;
  future_price?: number;
  max_oi?: number;
  options?: RawOptionEntry[];
}

export interface MetacacheIndex {
  byToken: Map<number, InstrumentMeta>;
  bySymbol: Map<string, InstrumentMeta[]>;
  byTradingSymbol?: Map<string, InstrumentMeta>;
  byUnderlyingToken?: Map<number, string>;
}

export function createMetacacheIndex(): MetacacheIndex {
  return {
    byToken: new Map(),
    bySymbol: new Map(),
    byTradingSymbol: new Map(),
    byUnderlyingToken: new Map(),
  };
}

function findMetaByTradingSymbol(metaIndex: MetacacheIndex, tradingsymbol: string): InstrumentMeta | undefined {
  if (metaIndex.byTradingSymbol) return metaIndex.byTradingSymbol.get(tradingsymbol);
  for (const m of metaIndex.byToken.values()) {
    if (m.tradingsymbol === tradingsymbol) return m;
  }
  return undefined;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function toIvDecimal(iv: unknown): number | null {
  const n = typeof iv === 'number' ? iv : null;
  if (n === null || !Number.isFinite(n) || n <= 0) return null;
  // Sensibull oxide APIs sometimes return percentage (e.g. 12.5) and sometimes decimal (0.125)
  return n > 1.5 ? n / 100 : n;
}

function extractUnderlyingFromDerivative(
  url: string,
  data: Record<string, unknown>,
  perExpiry: Record<string, unknown>,
  metaIndex: MetacacheIndex,
  activeSymbolHint: string,
): string {
  const m = url.match(/\/live_derivative_prices\/([^/?#]+)/i);
  const seg = m ? decodeURIComponent(m[1]).trim() : '';
  if (/^\d+$/.test(seg)) {
    const mapped = metaIndex.byUnderlyingToken?.get(Number(seg));
    if (mapped) return normalizeSymbol(mapped);
  }
  const bodyTok = Number(data.underlying_token ?? -1);
  if (Number.isFinite(bodyTok) && bodyTok > 0) {
    const mapped = metaIndex.byUnderlyingToken?.get(bodyTok);
    if (mapped) return normalizeSymbol(mapped);
  }
  if (typeof data.underlying_symbol === 'string' && data.underlying_symbol.trim()) {
    return normalizeSymbol(data.underlying_symbol);
  }
  if (seg && !/^\d+$/.test(seg)) {
    return normalizeSymbol(seg);
  }
  // Resolve via first option token present in per_expiry_data
  for (const expVal of Object.values(perExpiry)) {
    const block = asRecord(expVal);
    const opts = Array.isArray(block?.options) ? block.options : [];
    for (const raw of opts) {
      const rec = asRecord(raw);
      const tok = Number(rec?.token ?? rec?.instrument_token ?? -1);
      const meta = tok > 0 ? metaIndex.byToken.get(tok) : undefined;
      if (meta?.underlying) return normalizeSymbol(meta.underlying);
    }
  }
  return normalizeSymbol(activeSymbolHint);
}

export function ingestMetacachePayload(
  payload: unknown,
  metaIndex: MetacacheIndex,
): InstrumentMeta[] {
  const collected: InstrumentMeta[] = [];
  const root = asRecord(payload);
  if (!root) return collected;

  const dataObj = asRecord(root.data);
  const payloadObj = asRecord(root.payload);
  const dataPayload = asRecord(dataObj?.payload);

  const underlyerList =
    asRecord(root.underlyer_list) ??
    asRecord(dataObj?.underlyer_list) ??
    asRecord(payloadObj?.underlyer_list) ??
    asRecord(dataPayload?.underlyer_list);
  if (underlyerList && metaIndex.byUnderlyingToken) {
    const skipKeys = new Set(['default_lot_size', 'default_multiplier', 'default_tick_size', 'default_ticksize']);
    for (const [exKey, segMapRaw] of Object.entries(underlyerList)) {
      if (skipKeys.has(exKey)) continue;
      const segMap = asRecord(segMapRaw);
      if (!segMap) continue;
      for (const typeMapRaw of Object.values(segMap)) {
        const typeMap = asRecord(typeMapRaw);
        if (!typeMap) continue;
        for (const symMapRaw of Object.values(typeMap)) {
          const symMap = asRecord(symMapRaw);
          if (!symMap) continue;
          for (const [symRaw, leafRaw] of Object.entries(symMap)) {
            const leaf = asRecord(leafRaw);
            const tok = Number(leaf?.instrument_token ?? -1);
            if (Number.isFinite(tok) && tok > 0) {
              metaIndex.byUnderlyingToken.set(tok, normalizeSymbol(symRaw));
            }
          }
        }
      }
    }
  }

  const derivatives =
    asRecord(root.derivatives) ??
    asRecord(dataObj?.derivatives) ??
    asRecord(payloadObj?.derivatives) ??
    asRecord(dataPayload?.derivatives);

  if (derivatives) {
    // Exact Sensibull SQ() / RRe() schema:
    // derivatives[underlying] = { default_lot_size, default_multiplier, default_ticksize,
    //   derivatives: { [expiry]: { FUT?: {...}, options: { [strikeStr]: { CE?: {...}, PE?: {...} } } } } }
    for (const [rawUnderlying, rawBlock] of Object.entries(derivatives)) {
      const underlying = normalizeSymbol(rawUnderlying);
      let block: Record<string, unknown> | null = null;
      if (typeof rawBlock === 'string') {
        try {
          block = asRecord(JSON.parse(rawBlock));
        } catch {
          continue;
        }
      } else {
        block = asRecord(rawBlock);
      }
      if (!block) continue;

      const defaultLot = Number(block.default_lot_size ?? guessLotSize(underlying)) || guessLotSize(underlying);
      const defaultMult = Number(block.default_multiplier ?? 1) || 1;
      const defaultTick = Number(block.default_ticksize ?? block.default_tick_size ?? 0.05) || 0.05;
      const perExpiry = asRecord(block.derivatives);
      if (!perExpiry) continue;

      const addMeta = (
        leaf: Record<string, unknown>,
        instrumentType: 'CE' | 'PE' | 'FUT',
        expiry: string,
        strike: number,
      ) => {
        const token = Number(leaf.instrument_token ?? leaf.token ?? -1);
        const tradingsymbol = String(leaf.tradingsymbol ?? '');
        if (!Number.isFinite(token) || token <= 0 || !tradingsymbol) return;
        const meta: InstrumentMeta = {
          token,
          tradingsymbol,
          underlying,
          instrumentType,
          strike,
          expiry,
          expiryType: typeof leaf.expiry_type === 'string' ? leaf.expiry_type : undefined,
          lotSize: Number(leaf.lot_size || defaultLot) || defaultLot,
          tickSize: Number(leaf.tick_size || defaultTick) || defaultTick,
          multiplier: Number(leaf.multiplier || defaultMult) || defaultMult,
        };
        metaIndex.byToken.set(token, meta);
        metaIndex.byTradingSymbol?.set(tradingsymbol, meta);
        const list = metaIndex.bySymbol.get(underlying) ?? [];
        list.push(meta);
        metaIndex.bySymbol.set(underlying, list);
        collected.push(meta);
      };

      for (const [rawExp, rawExpVal] of Object.entries(perExpiry)) {
        const expiry = rawExp.slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) continue;
        const expObj = asRecord(rawExpVal);
        if (!expObj) continue;
        const fut = asRecord(expObj.FUT);
        if (fut) addMeta(fut, 'FUT', expiry, 0);
        const optionsMap = asRecord(expObj.options);
        if (!optionsMap) continue;
        for (const [strikeStr, pairRaw] of Object.entries(optionsMap)) {
          const strike = Number.parseFloat(strikeStr);
          if (!Number.isFinite(strike)) continue;
          const pair = asRecord(pairRaw);
          if (!pair) continue;
          const ce = asRecord(pair.CE);
          const pe = asRecord(pair.PE);
          if (ce) addMeta(ce, 'CE', expiry, strike);
          if (pe) addMeta(pe, 'PE', expiry, strike);
        }
      }
    }
  }
  return collected;
}

export function normalizeTapMessage(
  kind: TapMessageKind,
  url: string,
  payload: unknown,
  page: SensibullPageKind,
  pageUrl: string,
  pageTitle: string,
  metaIndex: MetacacheIndex,
  ts: number,
  activeSymbolHint: string,
): BridgeIngestEvent | null {
  if (kind === 'instrument_metacache' || kind === 'instrument_metacache_addon') {
    const metas = ingestMetacachePayload(payload, metaIndex);
    if (metas.length === 0) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: pageTitle,
      source: 'API',
      underlying: activeSymbolHint,
      metas,
      ts,
    };
  }

  if (kind === 'live_derivative_prices') {
    const root = asRecord(payload);
    const data = asRecord(root?.data) ?? asRecord(root?.payload) ?? root;
    if (!data) return null;
    const perExpiry = asRecord(data.per_expiry_data);
    if (!perExpiry) return null;
    const underlying = extractUnderlyingFromDerivative(url, data, perExpiry, metaIndex, activeSymbolHint);

    const chains: Record<string, ExpiryChainData> = {};
    const expiries = Object.keys(perExpiry).sort();
    let lotSize = guessLotSize(underlying);
    let spotPrice: number | null = null;
    if (typeof data.underlying_price === 'number' && data.underlying_price > 0) {
      spotPrice = data.underlying_price;
    }

    for (const expiry of expiries) {
      const block = perExpiry[expiry] as RawExpiryBlock | undefined;
      if (!block || typeof block !== 'object') continue;
      const calls: Record<number, OptionContract> = {};
      const puts: Record<number, OptionContract> = {};
      const opts = Array.isArray(block.options) ? block.options : [];
      const futPrice = Number(block.future_price ?? block.future_data?.last_price ?? 0);

      for (const raw of opts) {
        const token = Number(raw.token ?? raw.instrument_token ?? -1);
        const meta = token > 0 ? metaIndex.byToken.get(token) : undefined;
        const rawType = (meta?.instrumentType ?? String(raw.instrument_type ?? '')).toUpperCase();
        if (rawType !== 'CE' && rawType !== 'PE') continue;
        const optionType = rawType as OptionType;
        const strike = Number(meta?.strike ?? raw.strike ?? 0);
        if (!Number.isFinite(strike) || strike <= 0) continue;

        const ls = meta?.lotSize ?? raw.lot_size ?? lotSize;
        if (ls > 1) lotSize = ls;

        const g = raw.greeks_with_iv;
        const iv = toIvDecimal(g?.iv);
        const oi = Number(raw.oi ?? 0);
        const oiChange = Number(raw.oi_change ?? 0);
        const prevOi = oi - oiChange;
        const ba = extractBidAsk(raw);
        const contract: OptionContract = {
          token: token > 0 ? token : undefined,
          tradingsymbol: meta?.tradingsymbol ?? raw.tradingsymbol,
          underlying,
          expiry,
          expiryLabel: formatShortExpiry(expiry),
          expiryType: meta?.expiryType,
          strike,
          optionType,
          lotSize: ls,
          multiplier: meta?.multiplier ?? 1,
          tickSize: meta?.tickSize ?? 0.05,
          ltp: Number(raw.last_price ?? raw.ltp ?? 0),
          bid: ba.bid,
          ask: ba.ask,
          bidQty: ba.bidQty,
          askQty: ba.askQty,
          quoteUpdatedAt: ba.bid !== null ? ts : undefined,
          ltpChange: raw.ltp_change ?? null,
          oi,
          oiChange,
          oiChangePct: prevOi > 0 ? (oiChange / prevOi) * 100 : null,
          volume: Number(raw.volume ?? 0),
          iv,
          greeks:
            g && iv !== null
              ? {
                  delta: Number(g.delta ?? 0),
                  gamma: Number(g.gamma ?? 0),
                  theta: Number(g.theta ?? 0),
                  vega: Number(g.vega ?? 0),
                  rho: g.rho !== undefined ? Number(g.rho) : undefined,
                  iv,
                }
              : null,
          isLiquid: raw.is_liquid ?? true,
          liquidityWarnings: Array.isArray(raw.liquidity_warnings) ? raw.liquidity_warnings : [],
          lastTradeTime: raw.last_trade_time,
          source: 'API',
          updatedAt: ts,
        };
        if (optionType === 'CE') calls[strike] = contract;
        else puts[strike] = contract;
      }

      chains[expiry] = {
        expiry,
        expiryLabel: formatShortExpiry(expiry),
        atmStrike: Number(block.atm_strike ?? 0),
        atmIv: toIvDecimal(block.atm_iv),
        futurePrice: futPrice,
        futureToken: block.future_data?.token,
        futureSymbol: block.future_data?.tradingsymbol,
        futureOi: block.future_data?.oi,
        futureOiChange: block.future_data?.oi_change,
        maxOi: block.max_oi,
        calls,
        puts,
        source: 'API',
        updatedAt: ts,
      };
    }

    if (Object.keys(chains).length === 0) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: pageTitle,
      source: 'API',
      underlying,
      spotPrice,
      lotSize,
      availableExpiries: expiries,
      chains,
      ts,
    };
  }

  if (kind === 'get_expiries') {
    const root = asRecord(payload);
    const data = asRecord(root?.payload)?.data ?? root?.data;
    if (!Array.isArray(data)) return null;
    const symMatch = url.match(/underlying_symbol=([^&]+)/i);
    const underlying = normalizeSymbol(symMatch ? decodeURIComponent(symMatch[1]) : activeSymbolHint);
    const expiries = data
      .map((item) => (typeof item === 'string' ? item.slice(0, 10) : String(asRecord(item)?.expiry ?? '').slice(0, 10)))
      .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s));
    if (expiries.length === 0) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: pageTitle,
      source: 'API',
      underlying,
      availableExpiries: Array.from(new Set(expiries)).sort(),
      ts,
    };
  }

  if (kind === 'calculate_margin_v3' || kind === 'calculate_margin_v4' || kind === 'calculate_margin_v5') {
    const root = asRecord(payload);
    const data = asRecord(root?.payload) ?? asRecord(root?.data) ?? root;
    if (!data) return null;
    const total = Number(data.margin_required ?? data.total_margin ?? data.total ?? data.final_margin ?? 0);
    const span = Number(data.span ?? data.span_margin ?? 0);
    const exposure = Number(data.exposure ?? data.exposure_margin ?? 0);
    if (!Number.isFinite(total) || total <= 0) return null;
    const builderState: BuilderCapturedState = {
      legs: [],
      exactMargin: total,
      spanMargin: span || undefined,
      exposureMargin: exposure || undefined,
      updatedAt: ts,
    };
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: pageTitle,
      source: 'API',
      underlying: activeSymbolHint,
      builderState,
      ts,
    };
  }

  if (kind === 'user_positions_v2') {
    const root = asRecord(payload);
    const dataNode = asRecord(root?.payload)?.data ?? asRecord(root?.data)?.data ?? root?.data ?? root?.payload ?? payload;
    const rows = Array.isArray(dataNode) ? dataNode : [];
    const positions: BuilderCapturedLeg[] = [];
    for (const raw of rows) {
      const rec = asRecord(raw);
      if (!rec) continue;
      const qty = Number(rec.quantity ?? 0);
      if (!Number.isFinite(qty) || qty === 0) continue;
      const tradingsymbol = String(rec.trading_symbol ?? rec.tradingsymbol ?? '').trim();
      if (!tradingsymbol) continue;
      const meta = findMetaByTradingSymbol(metaIndex, tradingsymbol);
      if (!meta) continue;
      const lotSize = meta.lotSize || guessLotSize(meta.underlying);
      const lots = Math.max(1, Math.round(Math.abs(qty) / lotSize));
      const action: ActionSide = qty > 0 ? 'BUY' : 'SELL';
      const entryRaw = Number(rec.open_position_avg_price ?? rec.average_price ?? 0);
      positions.push({
        tradingsymbol,
        underlying: meta.underlying,
        expiry: meta.expiry,
        strike: meta.strike,
        instrumentType: meta.instrumentType,
        action,
        lots,
        lotSize,
        entryPrice: Number.isFinite(entryRaw) && entryRaw > 0 ? entryRaw : 0,
      });
    }
    if (positions.length === 0) return null;
    return {
      type: 'INGEST',
      page: page === 'unknown' ? 'positions' : page,
      url: pageUrl,
      title: pageTitle,
      source: 'API',
      underlying: positions[0].underlying,
      positions,
      ts,
    };
  }

  if (kind === 'quotes_v2') {
    const root = asRecord(payload);
    const mapNode = asRecord(root?.payload) ?? asRecord(root?.data) ?? root;
    if (!mapNode) return null;
    const entries = Array.isArray(mapNode) ? mapNode : Object.entries(mapNode);
    const partialContracts: OptionContract[] = [];
    let inferredSymbol: string | null = null;
    for (const item of entries) {
      let symKey = '';
      let rec: Record<string, unknown> | null = null;
      if (Array.isArray(item)) {
        symKey = String(item[0]);
        rec = asRecord(item[1]);
      } else {
        rec = asRecord(item);
        symKey = String(rec?.tradingsymbol ?? rec?.tradingSymbol ?? '');
      }
      if (!rec) continue;
      const token = Number(rec.instrument_token ?? rec.instrumentToken ?? rec.token ?? -1);
      const meta =
        (token > 0 ? metaIndex.byToken.get(token) : undefined) ??
        (symKey ? findMetaByTradingSymbol(metaIndex, symKey) : undefined);
      if (!meta || (meta.instrumentType !== 'CE' && meta.instrumentType !== 'PE')) continue;
      const ltp = Number(rec.last_price ?? rec.lastPrice ?? rec.ltp ?? NaN);
      if (!Number.isFinite(ltp) || ltp < 0) continue;
      const ba = extractBidAsk(rec);
      inferredSymbol = meta.underlying;
      partialContracts.push({
        token: meta.token,
        tradingsymbol: meta.tradingsymbol,
        underlying: meta.underlying,
        expiry: meta.expiry,
        expiryLabel: formatShortExpiry(meta.expiry),
        expiryType: meta.expiryType,
        strike: meta.strike,
        optionType: meta.instrumentType,
        lotSize: meta.lotSize,
        multiplier: meta.multiplier,
        tickSize: meta.tickSize,
        ltp,
        bid: ba.bid,
        ask: ba.ask,
        bidQty: ba.bidQty,
        askQty: ba.askQty,
        quoteUpdatedAt: ba.bid !== null ? ts : undefined,
        ltpChange: typeof rec.change === 'number' ? rec.change : null,
        oi: Number(rec.oi ?? rec.openInterest ?? 0),
        oiChange: Number(rec.oi_change ?? 0),
        volume: Number(rec.volume_traded ?? rec.volume ?? 0),
        iv: null,
        greeks: null,
        isLiquid: true,
        liquidityWarnings: [],
        source: 'API',
        updatedAt: ts,
      });
    }
    if (partialContracts.length === 0) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: pageTitle,
      source: 'API',
      underlying: inferredSymbol ?? activeSymbolHint,
      partialContracts,
      ts,
    };
  }

  if (kind === 'oi_graph') {
    const root = asRecord(payload);
    const data = asRecord(root?.payload) ?? asRecord(root?.data) ?? root;
    if (!data) return null;
    const rows = Array.isArray(data.oi_data)
      ? data.oi_data
      : Array.isArray(data.data)
        ? data.data
        : [];
    const profile = rows
      .map((r) => {
        const rec = asRecord(r);
        if (!rec) return null;
        const strike = Number(rec.strike ?? rec.strike_price ?? 0);
        if (!Number.isFinite(strike) || strike <= 0) return null;
        return {
          strike,
          callOi: Number(rec.call_oi ?? rec.ce_oi ?? 0),
          putOi: Number(rec.put_oi ?? rec.pe_oi ?? 0),
          callOiChange: Number(rec.call_oi_change ?? rec.ce_oi_change ?? 0),
          putOiChange: Number(rec.put_oi_change ?? rec.pe_oi_change ?? 0),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (profile.length === 0) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: pageTitle,
      source: 'API',
      underlying: normalizeSymbol(typeof data.underlying_symbol === 'string' ? data.underlying_symbol : activeSymbolHint),
      oiProfile: profile,
      ts,
    };
  }

  if (kind === 'blocked_strikes') {
    const blocked = new Set<string>();
    const visitBlocked = (node: unknown, symHint = '') => {
      if (!node) return;
      if (typeof node === 'string') {
        const s = node.trim().toUpperCase();
        if (s.length >= 4) blocked.add(s);
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) visitBlocked(item, symHint);
        return;
      }
      const rec = asRecord(node);
      if (!rec) return;
      for (const [k, v] of Object.entries(rec)) {
        const upper = k.toUpperCase();
        if (upper === 'PAYLOAD' || upper === 'DATA' || upper === 'BLOCKED_STRIKES') {
          visitBlocked(v, symHint);
          continue;
        }
        if (typeof v === 'boolean' && v) {
          blocked.add(symHint ? `${symHint}|${upper}` : upper);
        } else if (Array.isArray(v) || typeof v === 'object') {
          const nextSym = /^[A-Z][A-Z0-9&-]{1,18}$/.test(upper) ? upper : symHint;
          visitBlocked(v, nextSym);
        }
      }
    };
    visitBlocked(payload);
    if (blocked.size === 0) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: pageTitle,
      source: 'API',
      underlying: activeSymbolHint,
      blockedStrikes: Array.from(blocked),
      ts,
    };
  }

  if (kind === 'ws_quote_batch') {
    const quotes = Array.isArray(payload) ? (payload as DecodedWsQuote[]) : [];
    const partialContracts: OptionContract[] = [];
    let inferredSymbol: string | null = null;
    for (const q of quotes) {
      if (!q || typeof q.instrumentToken !== 'number') continue;
      const meta = metaIndex.byToken.get(q.instrumentToken);
      if (!meta || (meta.instrumentType !== 'CE' && meta.instrumentType !== 'PE')) continue;
      if (!Number.isFinite(q.lastPrice) || q.lastPrice < 0) continue;
      inferredSymbol = meta.underlying;
      const ba = extractBidAsk({ depth: q.depth });
      partialContracts.push({
        token: meta.token,
        tradingsymbol: meta.tradingsymbol,
        underlying: meta.underlying,
        expiry: meta.expiry,
        expiryLabel: formatShortExpiry(meta.expiry),
        expiryType: meta.expiryType,
        strike: meta.strike,
        optionType: meta.instrumentType,
        lotSize: meta.lotSize,
        multiplier: meta.multiplier,
        tickSize: meta.tickSize,
        ltp: q.lastPrice,
        bid: ba.bid,
        ask: ba.ask,
        bidQty: ba.bidQty,
        askQty: ba.askQty,
        quoteUpdatedAt: ba.bid !== null ? ts : undefined,
        ltpChange: Number.isFinite(q.change) ? q.change : null,
        oi: typeof q.oi === 'number' && Number.isFinite(q.oi) ? q.oi : 0,
        oiChange: 0,
        volume: typeof q.volume === 'number' && Number.isFinite(q.volume) ? q.volume : 0,
        iv: null,
        greeks: null,
        isLiquid: true,
        liquidityWarnings: [],
        source: 'WS',
        updatedAt: ts,
      });
    }
    if (partialContracts.length === 0) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: pageTitle,
      source: 'WS',
      underlying: inferredSymbol ?? activeSymbolHint,
      partialContracts,
      ts,
    };
  }

  if (kind === 'ws_option_chain') {
    const oc = payload as DecodedWsOptionChain | null;
    if (!oc || !oc.expiry || !oc.chain) return null;
    let underlying: string | null = metaIndex.byToken.get(oc.underlyingToken)?.underlying ?? null;
    if (!underlying) {
      for (const entry of Object.values(oc.chain)) {
        const tok = Number(entry.call?.token ?? entry.put?.token ?? -1);
        const m = tok > 0 ? metaIndex.byToken.get(tok) : undefined;
        if (m) {
          underlying = m.underlying;
          break;
        }
      }
    }
    const sym = normalizeSymbol(underlying ?? activeSymbolHint);
    const lotSize = metaIndex.bySymbol.get(sym)?.[0]?.lotSize ?? guessLotSize(sym);
    const calls: Record<number, OptionContract> = {};
    const puts: Record<number, OptionContract> = {};

    for (const [strikeKey, entry] of Object.entries(oc.chain)) {
      const strike = Number(entry.strike ?? strikeKey);
      if (!Number.isFinite(strike) || strike <= 0) continue;
      const g = entry.greeks;
      const iv = toIvDecimal(g?.iv);
      const callDelta = typeof g?.call_delta === 'number' && Number.isFinite(g.call_delta) ? g.call_delta : null;
      const putDelta =
        typeof g?.put_delta === 'number' && Number.isFinite(g.put_delta)
          ? g.put_delta
          : callDelta !== null
            ? callDelta - 1
            : null;

      const buildSide = (side: 'CE' | 'PE', rawSide: DecodedWsOptionChain['chain'][string]['call']): OptionContract | null => {
        if (!rawSide) return null;
        const ltp = Number(rawSide.last_price ?? rawSide.ltp ?? NaN);
        if (!Number.isFinite(ltp) || ltp < 0) return null;
        const token = Number(rawSide.token ?? -1);
        const meta = token > 0 ? metaIndex.byToken.get(token) : undefined;
        const oi = Number(rawSide.oi ?? 0);
        const oiChange = Number(rawSide.oi_change ?? 0);
        const prevOi = oi - oiChange;
        const ba = extractBidAsk(rawSide);
        const delta = side === 'CE' ? callDelta : putDelta;
        return {
          token: token > 0 ? token : undefined,
          tradingsymbol: meta?.tradingsymbol,
          underlying: sym,
          expiry: oc.expiry,
          expiryLabel: formatShortExpiry(oc.expiry),
          expiryType: meta?.expiryType,
          strike,
          optionType: side,
          lotSize: meta?.lotSize ?? lotSize,
          multiplier: meta?.multiplier ?? 1,
          tickSize: meta?.tickSize ?? 0.05,
          ltp,
          bid: ba.bid,
          ask: ba.ask,
          bidQty: ba.bidQty,
          askQty: ba.askQty,
          quoteUpdatedAt: ba.bid !== null ? ts : undefined,
          ltpChange: typeof rawSide.ltp_change === 'number' ? rawSide.ltp_change : null,
          oi,
          oiChange,
          oiChangePct: prevOi > 0 ? (oiChange / prevOi) * 100 : null,
          volume: Number(rawSide.volume ?? 0),
          iv,
          greeks:
            g && iv !== null && delta !== null
              ? {
                  delta,
                  gamma: Number(g.gamma ?? 0),
                  theta: Number(g.theta ?? 0),
                  vega: Number(g.vega ?? 0),
                  iv,
                }
              : null,
          isLiquid: rawSide.is_liquid ?? true,
          liquidityWarnings: Array.isArray(rawSide.liquidity_warnings) ? rawSide.liquidity_warnings : [],
          source: 'WS',
          updatedAt: ts,
        };
      };

      const ce = buildSide('CE', entry.call);
      const pe = buildSide('PE', entry.put);
      if (ce) calls[strike] = ce;
      if (pe) puts[strike] = pe;
    }

    if (Object.keys(calls).length === 0 && Object.keys(puts).length === 0) return null;
    const metrics: IntradayChartMetrics = {};
    if (oc.pcr !== null) metrics.pcr = { value: oc.pcr, source: 'WS', updatedAt: ts, page, underlying: sym, expiry: oc.expiry };
    if (oc.maxPainStrike !== null) metrics.maxPain = { value: oc.maxPainStrike, source: 'WS', updatedAt: ts, page, underlying: sym, expiry: oc.expiry };
    const atmIvDec = toIvDecimal(oc.atmIv);
    if (atmIvDec !== null) metrics.optionIv = { value: atmIvDec * 100, source: 'WS', updatedAt: ts, page, underlying: sym, expiry: oc.expiry };

    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: pageTitle,
      source: 'WS',
      underlying: sym,
      selectedExpiry: oc.expiry,
      availableExpiries: [oc.expiry],
      chains: {
        [oc.expiry]: {
          expiry: oc.expiry,
          expiryLabel: formatShortExpiry(oc.expiry),
          atmStrike: oc.atmStrike ?? 0,
          atmIv: atmIvDec,
          futurePrice: oc.futurePrice ?? 0,
          calls,
          puts,
          source: 'WS',
          updatedAt: ts,
        },
      },
      metrics: Object.keys(metrics).length > 0 ? metrics : undefined,
      ts,
    };
  }

  if (kind === 'ws_message') {
    // Parse JSON quote ticks from wsrelay when keyed by instrument_token
    const root = asRecord(payload);
    const ticks = Array.isArray(payload)
      ? payload
      : Array.isArray(root?.ticks)
        ? root.ticks
        : Array.isArray(root?.data)
          ? root.data
          : root && ('instrument_token' in root || 'token' in root)
            ? [root]
            : [];
    const partialContracts: OptionContract[] = [];
    let inferredSymbol: string | null = null;
    for (const t of ticks) {
      const rec = asRecord(t);
      if (!rec) continue;
      const token = Number(rec.instrument_token ?? rec.token ?? -1);
      const meta = token > 0 ? metaIndex.byToken.get(token) : undefined;
      if (!meta || (meta.instrumentType !== 'CE' && meta.instrumentType !== 'PE')) continue;
      const ltp = Number(rec.last_price ?? rec.ltp ?? NaN);
      if (!Number.isFinite(ltp) || ltp < 0) continue;
      inferredSymbol = meta.underlying;
      const ba = extractBidAsk(rec);
      partialContracts.push({
        token,
        tradingsymbol: meta.tradingsymbol,
        underlying: meta.underlying,
        expiry: meta.expiry,
        expiryLabel: formatShortExpiry(meta.expiry),
        expiryType: meta.expiryType,
        strike: meta.strike,
        optionType: meta.instrumentType,
        lotSize: meta.lotSize,
        multiplier: meta.multiplier,
        tickSize: meta.tickSize,
        ltp,
        bid: ba.bid,
        ask: ba.ask,
        bidQty: ba.bidQty,
        askQty: ba.askQty,
        quoteUpdatedAt: ba.bid !== null ? ts : undefined,
        ltpChange: typeof rec.change === 'number' ? rec.change : null,
        oi: Number(rec.oi ?? 0),
        oiChange: Number(rec.oi_change ?? 0),
        volume: Number(rec.volume_traded ?? rec.volume ?? 0),
        iv: null,
        greeks: null,
        isLiquid: true,
        liquidityWarnings: [],
        source: 'WS',
        updatedAt: ts,
      });
    }
    if (partialContracts.length === 0) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: pageTitle,
      source: 'WS',
      underlying: inferredSymbol ?? activeSymbolHint,
      partialContracts,
      ts,
    };
  }

  return null;
}

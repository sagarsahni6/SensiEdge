import type {
  BuilderCapturedState,
  ExpiryChainData,
  InstrumentMeta,
  IntradayChartMetrics,
  OptionContract,
  OptionType,
  SensibullPageKind,
} from '../../types/market';
import type { BridgeIngestEvent, TapMessageKind } from '../../types/messages';
import { formatShortExpiry, normalizeSymbol } from './utils';
import { isValidCalendarExpiry } from '../../engine/security-validation';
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

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function finiteOrZero(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function finiteOrUndef(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function finiteOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function extractUnderlyingFromDerivative(
  url: string,
  data: Record<string, unknown>,
  perExpiry: Record<string, unknown>,
  metaIndex: MetacacheIndex,
  activeSymbolHint: string,
): string {
  const m = url.match(/\/live_derivative_prices\/([^/?#]+)/i);
  const seg = m ? safeDecode(m[1]).trim() : '';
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
  void activeSymbolHint;
  return '';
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
              const sym = normalizeSymbol(symRaw);
              if (sym) metaIndex.byUnderlyingToken.set(tok, sym);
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
      if (!underlying) continue;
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

      const defaultLot = Number(block.default_lot_size ?? 0) || 0;
      const defaultMult = Number(block.default_multiplier ?? 1) || 1;
      const defaultTick = Number(block.default_ticksize ?? block.default_tick_size ?? 0.05) || 0.05;
      const perExpiry = asRecord(block.derivatives);
      if (!perExpiry) continue;

      const symMap = new Map<number, InstrumentMeta>();
      for (const existing of metaIndex.bySymbol.get(underlying) ?? []) {
        symMap.set(existing.token, existing);
      }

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
        symMap.set(token, meta);
        collected.push(meta);
      };

      for (const [rawExp, rawExpVal] of Object.entries(perExpiry)) {
        const expiry = rawExp.slice(0, 10);
        if (!isValidCalendarExpiry(expiry)) continue;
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
      metaIndex.bySymbol.set(underlying, Array.from(symMap.values()).slice(-5000));
    }
  }
  return collected;
}

export interface NormalizeTapResult {
  event: BridgeIngestEvent | null;
  reason?: string;
}

function summarizeKeys(obj: Record<string, unknown> | null): string {
  if (!obj) return 'none';
  return Object.keys(obj).slice(0, 8).join(',');
}

function findDerivativeEnvelope(root: Record<string, unknown> | null): {
  data: Record<string, unknown>;
  perExpiry: Record<string, unknown>;
} | null {
  if (!root) return null;
  const dataObj = asRecord(root.data);
  const payloadObj = asRecord(root.payload);
  const candidates = [
    asRecord(dataObj?.payload),
    asRecord(payloadObj?.data),
    dataObj,
    payloadObj,
    root,
  ];
  for (const cand of candidates) {
    if (!cand) continue;
    const perExpiry = asRecord(cand.per_expiry_data);
    if (perExpiry) return { data: cand, perExpiry };
  }
  return null;
}

export function normalizeTapMessageDetailed(
  kind: TapMessageKind,
  url: string,
  payload: unknown,
  page: SensibullPageKind,
  pageUrl: string,
  pageTitle: string,
  metaIndex: MetacacheIndex,
  ts: number,
  activeSymbolHint: string,
): NormalizeTapResult {
  if (kind === 'instrument_metacache' || kind === 'instrument_metacache_addon') {
    const metas = ingestMetacachePayload(payload, metaIndex);
    if (metas.length === 0) {
      return { event: null, reason: `${kind}: 0 parsed instruments (keys=[${summarizeKeys(asRecord(payload))}])` };
    }
    const targetSym = normalizeSymbol(activeSymbolHint) || metas[0].underlying;
    const symbolLotSizes: Record<string, number> = {};
    for (const m of metas) {
      if (m.lotSize > 0 && Number.isFinite(m.lotSize) && m.lotSize <= 1_000_000 && !(m.underlying in symbolLotSizes)) {
        if (Object.keys(symbolLotSizes).length >= 500) break;
        symbolLotSizes[m.underlying] = m.lotSize;
      }
    }
    const matchedLotSize = symbolLotSizes[targetSym];
    return {
      event: {
        type: 'INGEST',
        page,
        url: pageUrl,
        title: pageTitle,
        source: 'API',
        underlying: targetSym,
        // Never stamp another symbol's lot size onto the active underlying.
        lotSize: matchedLotSize,
        symbolLotSizes: Object.keys(symbolLotSizes).length > 0 ? symbolLotSizes : undefined,
        metas: metas.slice(0, 20000),
        ts,
      },
    };
  }

  if (kind === 'live_derivative_prices') {
    const root = asRecord(payload);
    const envelope = findDerivativeEnvelope(root);
    if (!envelope) {
      const inner = asRecord(root?.payload) ?? asRecord(root?.data);
      return {
        event: null,
        reason: `live_derivative_prices: missing per_expiry_data (rootKeys=[${summarizeKeys(root)}] innerKeys=[${summarizeKeys(inner)}])`,
      };
    }
    const { data, perExpiry } = envelope;
    const underlying = extractUnderlyingFromDerivative(url, data, perExpiry, metaIndex, activeSymbolHint);
    if (!underlying) {
      return {
        event: null,
        reason: `live_derivative_prices: could not resolve underlying for ${url.split('?')[0].split('/').pop() ?? ''} (metaTokens=${metaIndex.byToken.size}, underlyerTokens=${metaIndex.byUnderlyingToken?.size ?? 0})`,
      };
    }

    const chains: Record<string, ExpiryChainData> = {};
    const rawExpiries = Object.keys(perExpiry).sort();
    let lotSize = 0;
    let totalContracts = 0;
    let skippedNoStrikeOrType = 0;
    let skippedMetaMismatch = 0;
    let skippedBadLtp = 0;
    const rawSpot = finiteOrNull(data.underlying_price);
    const spotPrice = rawSpot !== null && rawSpot > 0 ? rawSpot : null;

    for (const rawExp of rawExpiries) {
      const expiry = rawExp.slice(0, 10);
      if (!isValidCalendarExpiry(expiry)) continue;
      const block = perExpiry[rawExp] as RawExpiryBlock | undefined;
      if (!block || typeof block !== 'object') continue;
      const calls: Record<number, OptionContract> = {};
      const puts: Record<number, OptionContract> = {};
      const optsRec = asRecord(block.options);
      const rawOpts = Array.isArray(block.options)
        ? block.options
        : optsRec
          ? (Object.values(optsRec) as RawOptionEntry[])
          : [];
      const futPrice = finiteOrZero(block.future_price ?? block.future_data?.last_price);

      for (const raw of rawOpts) {
        if (!raw || typeof raw !== 'object') continue;
        const token = Number(raw.token ?? raw.instrument_token ?? -1);
        const meta = token > 0 ? metaIndex.byToken.get(token) : undefined;
        if (meta && (meta.underlying !== underlying || meta.expiry !== expiry)) {
          skippedMetaMismatch += 1;
          continue;
        }
        const rawType = (meta?.instrumentType ?? String(raw.instrument_type ?? '')).toUpperCase();
        if (rawType !== 'CE' && rawType !== 'PE') {
          skippedNoStrikeOrType += 1;
          continue;
        }
        const optionType = rawType as OptionType;
        const strike = Number(meta?.strike ?? raw.strike ?? 0);
        if (!Number.isFinite(strike) || strike <= 0) {
          skippedNoStrikeOrType += 1;
          continue;
        }

        const ls = Number(meta?.lotSize || raw.lot_size || lotSize);
        const cleanLs = Number.isFinite(ls) && ls > 0 ? ls : 0;
        if (cleanLs > 0) lotSize = cleanLs;

        const g = raw.greeks_with_iv;
        const iv = toIvDecimal(g?.iv);
        const oi = finiteOrZero(raw.oi);
        const oiChange = finiteOrZero(raw.oi_change);
        const prevOi = oi - oiChange;
        const ba = extractBidAsk(raw);
        const ltp = Number(raw.last_price ?? raw.ltp ?? NaN);
        if (!Number.isFinite(ltp) || ltp < 0) {
          skippedBadLtp += 1;
          continue;
        }
        const contract: OptionContract = {
          token: token > 0 ? token : undefined,
          tradingsymbol: meta?.tradingsymbol ?? raw.tradingsymbol,
          underlying,
          expiry,
          expiryLabel: formatShortExpiry(expiry),
          expiryType: meta?.expiryType,
          strike,
          optionType,
          lotSize: cleanLs,
          multiplier: meta?.multiplier ?? 1,
          tickSize: meta?.tickSize ?? 0.05,
          ltp,
          bid: ba.bid,
          ask: ba.ask,
          bidQty: ba.bidQty,
          askQty: ba.askQty,
          quoteUpdatedAt: undefined, // payload quote time unavailable; do not stamp receipt as quote time
          ltpChange: finiteOrNull(raw.ltp_change),
          oi,
          oiChange,
          oiChangePct: prevOi > 0 ? (oiChange / prevOi) * 100 : null,
          volume: finiteOrZero(raw.volume),
          iv,
          greeks:
            g && iv !== null
              ? {
                  delta: finiteOrZero(g.delta),
                  gamma: finiteOrZero(g.gamma),
                  theta: finiteOrZero(g.theta),
                  vega: finiteOrZero(g.vega),
                  rho: finiteOrUndef(g.rho),
                  iv,
                }
              : null,
          isLiquid: raw.is_liquid ?? false,
          liquidityWarnings: Array.isArray(raw.liquidity_warnings) ? raw.liquidity_warnings : raw.is_liquid === undefined ? ['Liquidity unavailable from source'] : [],
          lastTradeTime: raw.last_trade_time,
          source: 'API',
          updatedAt: ts,
          dataUpdatedAt: ts,
          receivedAt: ts,
        };
        if (optionType === 'CE') calls[strike] = contract;
        else puts[strike] = contract;
        totalContracts += 1;
      }

      chains[expiry] = {
        expiry,
        expiryLabel: formatShortExpiry(expiry),
        atmStrike: finiteOrZero(block.atm_strike),
        atmIv: toIvDecimal(block.atm_iv),
        futurePrice: futPrice,
        futureToken: block.future_data?.token,
        futureSymbol: block.future_data?.tradingsymbol,
        futureOi: finiteOrUndef(block.future_data?.oi),
        futureOiChange: finiteOrUndef(block.future_data?.oi_change),
        maxOi: finiteOrUndef(block.max_oi),
        calls,
        puts,
        source: 'API',
        updatedAt: ts,
        dataUpdatedAt: ts,
        receivedAt: ts,
      };
    }

    if (Object.keys(chains).length === 0) {
      return {
        event: null,
        reason: `live_derivative_prices (${underlying}): 0 valid expiry chains (rawExpiries=[${rawExpiries.slice(0, 6).join(',')}])`,
      };
    }
    if (totalContracts === 0) {
      return {
        event: null,
        reason: `live_derivative_prices (${underlying}): 0 matched options across ${Object.keys(chains).length} expiries (noStrikeOrType=${skippedNoStrikeOrType}, metaMismatch=${skippedMetaMismatch}, badLtp=${skippedBadLtp}, metaTokens=${metaIndex.byToken.size})`,
      };
    }
    return {
      event: {
        type: 'INGEST',
        page,
        url: pageUrl,
        title: pageTitle,
        source: 'API',
        underlying,
        spotPrice,
        lotSize,
        availableExpiries: Object.keys(chains).sort(),
        chains,
        ts,
      },
    };
  }

  return {
    event: normalizeTapMessageLegacy(kind, url, payload, page, pageUrl, pageTitle, metaIndex, ts, activeSymbolHint),
  };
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
  return normalizeTapMessageDetailed(kind, url, payload, page, pageUrl, pageTitle, metaIndex, ts, activeSymbolHint).event;
}

function normalizeTapMessageLegacy(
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

  if (kind === 'get_expiries') {
    const root = asRecord(payload);
    const data = asRecord(root?.payload)?.data ?? root?.data;
    if (!Array.isArray(data)) return null;
    const symMatch = url.match(/underlying_symbol=([^&]+)/i);
    const underlying = normalizeSymbol(symMatch ? safeDecode(symMatch[1]) : activeSymbolHint);
    if (!underlying) return null;
    const expiries = data
      .map((item) => (typeof item === 'string' ? item.slice(0, 10) : String(asRecord(item)?.expiry ?? '').slice(0, 10)))
      .filter(isValidCalendarExpiry);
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
      underlying: normalizeSymbol(activeSymbolHint),
      builderState,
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
      inferredSymbol ??= meta.underlying;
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
        quoteUpdatedAt: undefined,
        ltpChange: finiteOrNull(rec.change),
        oi: finiteOrZero(rec.oi ?? rec.openInterest),
        oiChange: finiteOrZero(rec.oi_change),
        volume: finiteOrZero(rec.volume_traded ?? rec.volume),
        iv: null,
        greeks: null,
        isLiquid: false,
        liquidityWarnings: ['Liquidity unavailable from partial quote'],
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
      underlying: inferredSymbol ?? normalizeSymbol(activeSymbolHint),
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
          callOi: finiteOrZero(rec.call_oi ?? rec.ce_oi),
          putOi: finiteOrZero(rec.put_oi ?? rec.pe_oi),
          callOiChange: finiteOrZero(rec.call_oi_change ?? rec.ce_oi_change),
          putOiChange: finiteOrZero(rec.put_oi_change ?? rec.pe_oi_change),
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
        if (/^[A-Z0-9&._|:-]{4,128}$/.test(s)) {
          if (symHint && /^\d+(?:\.\d+)?(?:CE|PE)$/i.test(s)) {
            blocked.add(`${symHint}|${s}`);
          } else {
            blocked.add(s);
          }
        }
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
      underlying: normalizeSymbol(activeSymbolHint),
      blockedStrikes: Array.from(blocked).slice(0, 5000),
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
      inferredSymbol ??= meta.underlying;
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
        quoteUpdatedAt: undefined,
        ltpChange: Number.isFinite(q.change) ? q.change : null,
        oi: typeof q.oi === 'number' && Number.isFinite(q.oi) ? q.oi : 0,
        oiChange: 0,
        volume: typeof q.volume === 'number' && Number.isFinite(q.volume) ? q.volume : 0,
        iv: null,
        greeks: null,
        isLiquid: false,
        liquidityWarnings: ['Liquidity unavailable from partial quote'],
        source: 'WS',
        updatedAt: ts,
        dataUpdatedAt: typeof q.timestampEpochSec === 'number' && q.timestampEpochSec > 0 ? q.timestampEpochSec * 1000 : ts,
        receivedAt: ts,
      });
    }
    if (partialContracts.length === 0) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: pageTitle,
      source: 'WS',
      underlying: inferredSymbol ?? normalizeSymbol(activeSymbolHint),
      partialContracts,
      ts,
    };
  }

  if (kind === 'ws_option_chain') {
    const oc = payload as DecodedWsOptionChain | null;
    if (!oc || !isValidCalendarExpiry(oc.expiry) || !oc.chain) return null;
    let underlying: string | null = metaIndex.byUnderlyingToken?.get(oc.underlyingToken) ?? metaIndex.byToken.get(oc.underlyingToken)?.underlying ?? null;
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
    const sym = normalizeSymbol(underlying ?? '');
    if (!sym) return null;
    const lotSize = metaIndex.bySymbol.get(sym)?.find((m) => m.lotSize > 0)?.lotSize ?? 0;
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
        if (meta && (meta.underlying !== sym || meta.expiry !== oc.expiry || meta.instrumentType !== side || meta.strike !== strike)) return null;
        const oi = finiteOrZero(rawSide.oi);
        const oiChange = finiteOrZero(rawSide.oi_change);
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
          lotSize: meta?.lotSize || lotSize,
          multiplier: meta?.multiplier ?? 1,
          tickSize: meta?.tickSize ?? 0.05,
          ltp,
          bid: ba.bid,
          ask: ba.ask,
          bidQty: ba.bidQty,
          askQty: ba.askQty,
          quoteUpdatedAt: undefined, // payload quote time unavailable; do not stamp receipt as quote time
          ltpChange: finiteOrNull(rawSide.ltp_change),
          oi,
          oiChange,
          oiChangePct: prevOi > 0 ? (oiChange / prevOi) * 100 : null,
          volume: finiteOrZero(rawSide.volume),
          iv,
          greeks:
            g && iv !== null && delta !== null
              ? {
                  delta,
                  gamma: finiteOrZero(g.gamma),
                  theta: finiteOrZero(g.theta),
                  vega: finiteOrZero(g.vega),
                  iv,
                }
              : null,
          isLiquid: rawSide.is_liquid ?? false,
          liquidityWarnings: Array.isArray(rawSide.liquidity_warnings) ? rawSide.liquidity_warnings : rawSide.is_liquid === undefined ? ['Liquidity unavailable from source'] : [],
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
      inferredSymbol ??= meta.underlying;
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
        quoteUpdatedAt: undefined,
        ltpChange: finiteOrNull(rec.change),
        oi: finiteOrZero(rec.oi),
        oiChange: finiteOrZero(rec.oi_change),
        volume: finiteOrZero(rec.volume_traded ?? rec.volume),
        iv: null,
        greeks: null,
        isLiquid: false,
        liquidityWarnings: ['Liquidity unavailable from partial quote'],
        source: 'WS',
        updatedAt: ts,
        dataUpdatedAt: ts,
        receivedAt: ts,
      });
    }
    if (partialContracts.length === 0) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: pageTitle,
      source: 'WS',
      underlying: inferredSymbol ?? normalizeSymbol(activeSymbolHint),
      partialContracts,
      ts,
    };
  }

  return null;
}

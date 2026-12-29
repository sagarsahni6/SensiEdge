/**
 * Decoder for Sensibull's binary `wsrelay.sensibull.com` WebSocket frames.
 * Matches Sensibull's SGe() / Vte() / Mq() / yGe() / gGe() / _Ge() / vGe() protocol.
 * Zero external dependencies — uses native DecompressionStream ('gzip' | 'deflate').
 */

export interface WsDepthLevel {
  price: number;
  quantity: number;
  orders: number;
}

export interface DecodedWsQuote {
  tradable: boolean;
  mode: 'ltp' | 'mini' | 'full';
  instrumentToken: number;
  tickSize: number;
  lastPrice: number;
  change: number;
  volume?: number;
  oi?: number;
  lastTradeTime?: number;
  timestampEpochSec?: number;
  depth: {
    buy: WsDepthLevel[];
    sell: WsDepthLevel[];
  };
}

export interface DecodedWsOptionChainSide {
  token?: number;
  last_price?: number;
  ltp?: number;
  ltp_change?: number | null;
  oi?: number;
  oi_change?: number;
  volume?: number;
  is_liquid?: boolean;
  liquidity_warnings?: string[];
  [key: string]: unknown;
}

export interface DecodedWsOptionChainEntry {
  strike: number;
  pcr?: number | null;
  iv_change?: number | null;
  greeks?: {
    call_delta?: number | null;
    put_delta?: number | null;
    gamma?: number | null;
    theta?: number | null;
    vega?: number | null;
    iv?: number | null;
  } | null;
  call?: DecodedWsOptionChainSide;
  put?: DecodedWsOptionChainSide;
}

export interface DecodedWsOptionChain {
  underlyingToken: number;
  expiry: string; // YYYY-MM-DD
  atmStrike: number | null;
  atmIv: number | null; // annualized decimal if present
  pcr: number | null;
  maxPainStrike: number | null;
  futurePrice: number | null;
  chain: Record<string, DecodedWsOptionChainEntry>;
}

export type DecodedWsFrame =
  | { kind: 'quote'; packetId: 1; payload: DecodedWsQuote }
  | { kind: 'quote-batch'; packetId: 2 | 101; payload: DecodedWsQuote[] }
  | { kind: 'option-chain'; packetId: 3; payload: DecodedWsOptionChain }
  | { kind: 'underlying-stats'; packetId: 5; payload: Record<number, unknown> }
  | { kind: 'screener-stats'; packetId: 7; payload: unknown }
  | { kind: 'ping'; packetId: 253; payload: Record<string, never> };

function roundToTick(val: number, tick: number): number {
  const rem = val % tick;
  const rounded = val - rem + (rem > 0.5 * tick ? tick : 0);
  return parseFloat(rounded.toFixed(4));
}

function pctChange(ltp: number, close: number): number {
  return close !== 0 ? ((ltp - close) * 100) / close : 0;
}

function decodeDepth(view: DataView, offset: number, divider: number): WsDepthLevel[] {
  const levels: WsDepthLevel[] = [];
  for (let i = 0; i < 5; i++) {
    const pos = offset + 12 * i;
    if (pos + 10 > view.byteLength) break;
    levels.push({
      quantity: view.getUint32(pos, false),
      price: view.getInt32(pos + 4, false) / divider,
      orders: view.getInt16(pos + 8, false),
    });
  }
  return levels;
}

export function decodeQuotePacket(buf: ArrayBuffer): DecodedWsQuote | null {
  if (buf.byteLength < 12 || buf.byteLength > 1024) return null;
  const view = new DataView(buf);
  const token = view.getInt32(0, false);
  const seg = token & 255;
  const tradable = seg !== 9;
  const tickSize = seg === 3 ? 0.0025 : 0.01;
  const divider = seg === 3 ? 1e7 : 100;
  const lastPrice = roundToTick(view.getInt32(4, false) / divider, tickSize);
  if (!Number.isFinite(lastPrice) || lastPrice < 0) return null;

  if (buf.byteLength === 12) {
    const close = view.getInt32(8, false) / divider;
    return {
      tradable,
      mode: 'ltp',
      instrumentToken: token,
      tickSize,
      lastPrice,
      change: pctChange(lastPrice, close),
      timestampEpochSec: Math.floor(Date.now() / 1000),
      depth: { buy: [], sell: [] },
    };
  }

  if (buf.byteLength === 32) {
    const close = view.getInt32(20, false) / divider;
    const tsSec = view.getInt32(28, false);
    return {
      tradable,
      mode: 'ltp',
      instrumentToken: token,
      tickSize,
      lastPrice,
      change: pctChange(lastPrice, close),
      timestampEpochSec: tsSec || undefined,
      depth: { buy: [], sell: [] },
    };
  }

  if (buf.byteLength === 64) {
    const close = view.getInt32(40, false) / divider;
    const ltt = view.getInt32(44, false);
    const tsSec = view.getInt32(60, false);
    return {
      tradable,
      mode: 'mini',
      instrumentToken: token,
      tickSize,
      lastPrice,
      change: pctChange(lastPrice, close),
      volume: view.getUint32(16, false),
      oi: view.getUint32(48, false),
      lastTradeTime: ltt || undefined,
      timestampEpochSec: tsSec || undefined,
      depth: { buy: [], sell: [] },
    };
  }

  if (buf.byteLength === 184) {
    const close = view.getInt32(40, false) / divider;
    const ltt = view.getInt32(44, false);
    const tsSec = view.getInt32(60, false);
    return {
      tradable,
      mode: 'full',
      instrumentToken: token,
      tickSize,
      lastPrice,
      change: pctChange(lastPrice, close),
      volume: view.getUint32(16, false),
      oi: view.getUint32(48, false),
      lastTradeTime: ltt || undefined,
      timestampEpochSec: tsSec || undefined,
      depth: {
        buy: decodeDepth(view, 64, divider),
        sell: decodeDepth(view, 124, divider),
      },
    };
  }

  return null;
}

export function decodeQuoteBatch(buf: ArrayBuffer): DecodedWsQuote[] {
  if (buf.byteLength <= 2) return [];
  const view = new DataView(buf);
  const count = view.getInt16(0, false);
  if (count <= 0 || count > 5000) return [];
  const quotes: DecodedWsQuote[] = [];
  let offset = 2;
  for (let i = 0; i < count && offset + 2 <= buf.byteLength; i++) {
    const len = view.getInt16(offset, false);
    if (len <= 0 || offset + 2 + len > buf.byteLength) break;
    const q = decodeQuotePacket(buf.slice(offset + 2, offset + 2 + len));
    if (q) quotes.push(q);
    offset += 2 + len;
  }
  return quotes;
}

const MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
async function decompressBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.byteLength < 2) return bytes;
  if (bytes.byteLength > MAX_DECOMPRESSED_BYTES) throw new Error('Compressed WS frame too large');
  const isGzip = bytes[0] === 31 && bytes[1] === 139 && (bytes.byteLength < 3 || bytes[2] === 8);
  const isZlib = (bytes[0] & 15) === 8 && bytes[0] >> 4 <= 7 && ((bytes[0] << 8) | bytes[1]) % 31 === 0;
  const format = isGzip ? 'gzip' : isZlib ? 'deflate' : null;
  if (!format) return bytes;
  if (typeof DecompressionStream === 'undefined') throw new Error('DecompressionStream unavailable');
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  void writer.write(copy).then(() => writer.close()).catch(() => {});
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_DECOMPRESSED_BYTES) {
      await reader.cancel().catch(() => {});
      await writer.abort().catch(() => {});
      throw new Error('Decompressed WS frame exceeds size cap');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

const utf8 = new TextDecoder('utf-8');

async function decodeCompressedJson<T = unknown>(bytes: Uint8Array): Promise<T> {
  const inflated = await decompressBytes(bytes);
  return JSON.parse(utf8.decode(inflated)) as T;
}

export async function decodeSensibullWsFrame(buf: ArrayBuffer): Promise<DecodedWsFrame | null> {
  if (!buf || buf.byteLength <= 0 || buf.byteLength > 8 * 1024 * 1024) return null;
  const packetId = new DataView(buf).getUint8(0);
  const body = buf.slice(1);

  if (packetId === 1) {
    const quote = decodeQuotePacket(body);
    return quote ? { kind: 'quote', packetId: 1, payload: quote } : null;
  }
  if (packetId === 2 || packetId === 101) {
    const quotes = decodeQuoteBatch(body);
    return quotes.length > 0 ? { kind: 'quote-batch', packetId, payload: quotes } : null;
  }
  if (packetId === 3) {
    if (body.byteLength <= 12) return null;
    const underlyingToken = new DataView(body).getInt32(0, false);
    const yyyy = utf8.decode(body.slice(4, 8));
    const mm = utf8.decode(body.slice(8, 10));
    const dd = utf8.decode(body.slice(10, 12));
    const expiry = `${yyyy}-${mm}-${dd}`;
    const expiryDate = new Date(`${expiry}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || !Number.isFinite(expiryDate.getTime()) || expiryDate.toISOString().slice(0,10) !== expiry) return null;
    const raw = await decodeCompressedJson<Record<string, unknown>>(new Uint8Array(body.slice(12)));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rawChain = raw.chain && typeof raw.chain === 'object' ? (raw.chain as Record<string, unknown>) : {};
    const chain: Record<string, DecodedWsOptionChainEntry> = {};
    for (const [strikeKey, entryRaw] of Object.entries(rawChain)) {
      if (!entryRaw || typeof entryRaw !== 'object') continue;
      const entry = entryRaw as Record<string, unknown>;
      const strike = Number(strikeKey);
      if (!Number.isFinite(strike) || strike <= 0) continue;
      chain[strikeKey] = {
        strike,
        pcr: typeof entry.pcr === 'number' ? entry.pcr : null,
        iv_change: typeof entry.iv_change === 'number' ? entry.iv_change : null,
        greeks: entry.greeks && typeof entry.greeks === 'object' ? (entry.greeks as DecodedWsOptionChainEntry['greeks']) : null,
        call: entry.call && typeof entry.call === 'object' ? (entry.call as DecodedWsOptionChainSide) : undefined,
        put: entry.put && typeof entry.put === 'object' ? (entry.put as DecodedWsOptionChainSide) : undefined,
      };
    }
    return {
      kind: 'option-chain',
      packetId: 3,
      payload: {
        underlyingToken,
        expiry,
        atmStrike: typeof raw.atm_strike === 'number' && Number.isFinite(raw.atm_strike) ? raw.atm_strike : null,
        atmIv: typeof raw.atm_iv === 'number' && Number.isFinite(raw.atm_iv) ? raw.atm_iv : null,
        pcr: typeof raw.pcr === 'number' && Number.isFinite(raw.pcr) ? raw.pcr : null,
        maxPainStrike: typeof raw.max_pain_strike === 'number' && Number.isFinite(raw.max_pain_strike) ? raw.max_pain_strike : null,
        futurePrice: typeof raw.future_price === 'number' && Number.isFinite(raw.future_price) ? raw.future_price : null,
        chain,
      },
    };
  }
  if (packetId === 5 || packetId === 7) {
    // Stats packets are not consumed by the decision-support pipeline;
    // do not spend CPU decompressing or invent metrics from them.
    return null;
  }
  if (packetId === 253) {
    return { kind: 'ping', packetId: 253, payload: {} };
  }
  return null;
}

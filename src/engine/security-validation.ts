/**
 * Shared trust-boundary validation for scanner/content/service-worker code.
 * Page-world data is untrusted: the MAIN-world nonce is page-observable and
 * is never treated as authentication here.
 */

export const SENSIBULL_HTTPS_HOSTS = new Set([
  'web.sensibull.com',
  'sensibull.zerodha.com',
  'sensibull.angelbroking.com',
  'sensibull.upstox.com',
  'sensibull.icicidirect.com',
]);

export function isSensibullHttpsUrl(raw: string | undefined | null): boolean {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      SENSIBULL_HTTPS_HOSTS.has(url.hostname)
    );
  } catch {
    return false;
  }
}

export function validateBuilderRedirectUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || !SENSIBULL_HTTPS_HOSTS.has(url.hostname)) return null;
    if (url.username || url.password || url.port || url.hash) return null;
    if (url.pathname !== '/option-strategy-builder') return null;
    const redirectIds = url.searchParams.getAll('builder_redirect_id');
    if (redirectIds.length !== 1 || !/^[A-Za-z0-9._-]{1,256}$/.test(redirectIds[0])) return null;
    for (const [key, value] of url.searchParams.entries()) {
      if (!['builder_redirect_id', 'instrument_symbol', 'tradingsymbol'].includes(key)) return null;
      if (key !== 'builder_redirect_id' && !/^[A-Za-z0-9&._-]{1,64}$/.test(value)) return null;
    }
    for (const symKey of ['instrument_symbol', 'tradingsymbol']) {
      if (url.searchParams.getAll(symKey).length > 1) return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

const ACTIVE_FETCH_PATHS: RegExp[] = [
  /^\/v1\/compute\/cache\/live_derivative_prices\/[A-Za-z0-9_&-]{1,64}$/,
  /^\/v1\/compute\/cache\/instrument_metacache\/\d{1,8}$/,
  /^\/v1\/compute\/cache\/instrument_metacache_addon\/\d{1,8}$/,
  /^\/v1\/compute\/cache\/blocked_strikes\/\d{1,8}$/,
  /^\/v1\/compute\/\d{1,8}\/get_expiries$/,
];

export function validateActiveFetchUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'oxide.sensibull.com') return null;
  if (url.username || url.password || url.port || url.hash) return null;
  const decodedPath = (() => {
    try { return decodeURIComponent(url.pathname); } catch { return ''; }
  })();
  if (!decodedPath || decodedPath.includes('..') || decodedPath.includes('\\') || decodedPath !== url.pathname) return null;
  if (!ACTIVE_FETCH_PATHS.some((re) => re.test(url.pathname))) return null;
  const allowedQuery = new Set(['get_nse_feed', 'underlying_symbol', 'feature']);
  for (const [key, value] of url.searchParams.entries()) {
    if (!allowedQuery.has(key) || value.length > 64 || /[<>"'`\s]/.test(value)) return null;
  }
  return url.toString();
}

export function isValidCalendarExpiry(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validateContract(raw: unknown, expectedUnderlying?: string): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  if (typeof c.underlying !== 'string' || !/^[A-Z0-9&._-]{1,32}$/.test(c.underlying)) return false;
  if (expectedUnderlying && c.underlying !== expectedUnderlying) return false;
  if (!isValidCalendarExpiry(c.expiry)) return false;
  if (!isFiniteNumber(c.strike) || c.strike <= 0 || c.strike > 10_000_000) return false;
  if (c.optionType !== 'CE' && c.optionType !== 'PE') return false;
  if (!isFiniteNumber(c.lotSize) || c.lotSize < 0 || c.lotSize > 1_000_000) return false;
  if (!isFiniteNumber(c.ltp) || c.ltp < 0 || c.ltp > 10_000_000) return false;
  for (const key of ['oi', 'oiChange', 'volume']) {
    if (c[key] !== undefined && (!isFiniteNumber(c[key]) || Math.abs(c[key] as number) > 1e15)) return false;
  }
  for (const key of ['bid', 'ask', 'bidQty', 'askQty']) {
    if (c[key] !== undefined && c[key] !== null && (!isFiniteNumber(c[key]) || (c[key] as number) < 0)) return false;
  }
  if (c.iv !== undefined && c.iv !== null && (!isFiniteNumber(c.iv) || (c.iv as number) < 0 || (c.iv as number) > 500)) {
    return false;
  }
  if (c.greeks !== undefined && c.greeks !== null) {
    if (typeof c.greeks !== 'object' || Array.isArray(c.greeks)) return false;
    for (const v of Object.values(c.greeks as Record<string, unknown>)) {
      if (v !== undefined && v !== null && !isFiniteNumber(v)) return false;
    }
  }
  if (typeof c.tradingsymbol === 'string' && c.tradingsymbol.length > 128) return false;
  return true;
}

function validateChain(raw: unknown, expectedUnderlying: string, expectedExpiryKey?: string): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const chain = raw as Record<string, unknown>;
  if (!isValidCalendarExpiry(chain.expiry)) return false;
  if (expectedExpiryKey && chain.expiry !== expectedExpiryKey) return false;
  for (const key of ['atmStrike', 'atmIv', 'futurePrice', 'futureOi', 'futureOiChange']) {
    if (chain[key] !== undefined && chain[key] !== null && !isFiniteNumber(chain[key])) return false;
  }
  for (const side of ['calls', 'puts'] as const) {
    const contracts = chain[side];
    if (!contracts || typeof contracts !== 'object' || Array.isArray(contracts)) return false;
    const entries = Object.entries(contracts as Record<string, unknown>);
    if (entries.length > 1000) return false;
    for (const [strikeKey, contract] of entries) {
      if (!strikeKey.trim() || !isFiniteNumber(Number(strikeKey))) return false;
      if (!validateContract(contract, expectedUnderlying)) return false;
      const c = contract as Record<string, unknown>;
      if (c.expiry !== chain.expiry) return false;
      if (Math.abs(Number(strikeKey) - (c.strike as number)) > 1e-6) return false;
    }
  }
  return true;
}

export interface IngestValidationResult {
  ok: boolean;
  reason?: string;
  droppedContracts?: number;
}

/**
 * Runtime schema/size validation for INGEST. This deliberately rejects
 * malformed shapes instead of letting hub code throw or invent identity.
 */
export function validateIngestEvent(raw: unknown): IngestValidationResult {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'INGEST payload is not an object.' };
  const ev = raw as Record<string, unknown>;
  if (ev.type !== 'INGEST') return { ok: false, reason: 'INGEST type missing.' };
  if (typeof ev.underlying !== 'string' || !/^[A-Z0-9&._-]{1,32}$/.test(ev.underlying)) {
    return { ok: false, reason: 'INGEST underlying identity is invalid; event dropped, no default symbol invented.' };
  }
  if (typeof ev.url !== 'string' || ev.url.length > 2048 || !isSensibullHttpsUrl(ev.url)) {
    return { ok: false, reason: 'INGEST URL is not an HTTPS Sensibull URL.' };
  }
  if (typeof ev.title === 'string' && ev.title.length > 512) return { ok: false, reason: 'INGEST title too large.' };
  if (!isFiniteNumber(ev.ts) || ev.ts <= 0) return { ok: false, reason: 'INGEST timestamp invalid.' };
  if (ev.selectedExpiry !== undefined && ev.selectedExpiry !== null && !isValidCalendarExpiry(ev.selectedExpiry)) {
    return { ok: false, reason: 'INGEST selected expiry is not a calendar date.' };
  }
  if (ev.availableExpiries !== undefined) {
    if (!Array.isArray(ev.availableExpiries) || ev.availableExpiries.length > 64) {
      return { ok: false, reason: 'INGEST expiry list invalid or too large.' };
    }
    if (!ev.availableExpiries.every(isValidCalendarExpiry)) {
      return { ok: false, reason: 'INGEST expiry list contains a non-calendar date.' };
    }
  }
  if (ev.chain !== undefined && !validateChain(ev.chain, ev.underlying)) {
    return { ok: false, reason: 'INGEST chain failed identity/schema validation.' };
  }
  if (ev.chains !== undefined) {
    if (!ev.chains || typeof ev.chains !== 'object' || Array.isArray(ev.chains)) {
      return { ok: false, reason: 'INGEST chains shape invalid.' };
    }
    const entries = Object.entries(ev.chains as Record<string, unknown>);
    if (entries.length > 32) return { ok: false, reason: 'INGEST contains too many expiries.' };
    for (const [expiry, chain] of entries) {
      if (!isValidCalendarExpiry(expiry) || !validateChain(chain, ev.underlying, expiry)) {
        return { ok: false, reason: 'INGEST chains failed identity/schema validation.' };
      }
    }
  }
  if (ev.spotPrice !== undefined && ev.spotPrice !== null && (!isFiniteNumber(ev.spotPrice) || (ev.spotPrice as number) < 0)) {
    return { ok: false, reason: 'INGEST spotPrice invalid.' };
  }
  if (ev.spotChangePct !== undefined && ev.spotChangePct !== null && !isFiniteNumber(ev.spotChangePct)) {
    return { ok: false, reason: 'INGEST spotChangePct invalid.' };
  }
  if (ev.lotSize !== undefined && ev.lotSize !== null && (!isFiniteNumber(ev.lotSize) || (ev.lotSize as number) < 0)) {
    return { ok: false, reason: 'INGEST lotSize invalid.' };
  }
  if (ev.symbolLotSizes !== undefined) {
    if (!ev.symbolLotSizes || typeof ev.symbolLotSizes !== 'object' || Array.isArray(ev.symbolLotSizes)) {
      return { ok: false, reason: 'INGEST symbolLotSizes shape invalid.' };
    }
    const entries = Object.entries(ev.symbolLotSizes as Record<string, unknown>);
    if (entries.length > 500) {
      return { ok: false, reason: 'INGEST symbolLotSizes exceeds size limit.' };
    }
    for (const [symKey, val] of entries) {
      if (!/^[A-Z0-9&._-]{1,32}$/.test(symKey) || !isFiniteNumber(val) || val <= 0 || val > 1_000_000) {
        return { ok: false, reason: 'INGEST symbolLotSizes entry invalid.' };
      }
    }
  }
  if (ev.partialContracts !== undefined) {
    if (!Array.isArray(ev.partialContracts) || ev.partialContracts.length > 5000) {
      return { ok: false, reason: 'INGEST partial contracts invalid or too large.' };
    }
    // Mixed-symbol partials are allowed at the boundary only because the hub
    // groups by each contract's own underlying and never applies them to the
    // event symbol. Malformed contracts still reject the event.
    if (!ev.partialContracts.every((c) => validateContract(c))) {
      return { ok: false, reason: 'INGEST partial contract failed schema validation.' };
    }
  }
  if (ev.metas !== undefined && (!Array.isArray(ev.metas) || ev.metas.length > 20000)) {
    return { ok: false, reason: 'INGEST metacache payload too large.' };
  }
  if (ev.blockedStrikes !== undefined) {
    if (!Array.isArray(ev.blockedStrikes) || ev.blockedStrikes.length > 5000) {
      return { ok: false, reason: 'INGEST blocked-strike list invalid or too large.' };
    }
    if (!ev.blockedStrikes.every((s) => typeof s === 'string' && s.length <= 128 && /^[A-Z0-9&._|:-]+$/i.test(s))) {
      return { ok: false, reason: 'INGEST blocked-strike entry invalid.' };
    }
  }
  // Positions are intentionally not collected in the decision-support product.
  if (ev.positions !== undefined) return { ok: false, reason: 'Positions ingest is disabled.' };
  return { ok: true };
}

export function redactLogMessage(message: string): string {
  return message
    .replace(/(["']?(?:token|cookie|password|secret|authorization|device[-_ ]?id|api[-_ ]?key)["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s,;'"}\]]+/gi, '$1[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .slice(0, 500);
}

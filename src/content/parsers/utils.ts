import type { SensibullPageKind } from '../../types/market';

export const INDEX_SYMBOLS = new Set([
  'NIFTY',
  'BANKNIFTY',
  'FINNIFTY',
  'MIDCPNIFTY',
  'NIFTYNXT50',
  'SENSEX',
  'BANKEX',
  'INDIAVIX',
]);

export function isIndexSymbol(symbol: string): boolean {
  return INDEX_SYMBOLS.has(symbol.toUpperCase());
}

/** Lot size must come from captured instrument data; 0 means unavailable. */
export function guessLotSize(_symbol: string): number {
  return 0;
}

export function normalizeSymbol(raw: string | null | undefined): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/\u00a0/g, ' ')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9&-]/g, '');
  if (!cleaned) return '';
  if (cleaned === 'NIFTY50' || cleaned === 'NIFTY_50') return 'NIFTY';
  if (cleaned === 'NIFTYBANK' || cleaned === 'BANKNIFTYINDEX') return 'BANKNIFTY';
  if (cleaned === 'NIFTYFINSERVICE') return 'FINNIFTY';
  if (cleaned === 'NIFTYMIDSELECT') return 'MIDCPNIFTY';
  if (cleaned === 'NIFTYNEXT50') return 'NIFTYNXT50';
  return cleaned;
}

const MONTH_MAP: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

/**
 * Parse Indian/Sensibull compact numbers: "+4.03Cr", "-16.18L", "25,280.40", "1.04Cr", "6,890", "-0.96%"
 */
export function parseCompactNumber(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/\u00a0/g, ' ')
    .replace(/[₹,\s]/g, '')
    .trim();
  if (!cleaned || cleaned === '-' || cleaned === '--' || cleaned === 'NA' || cleaned === 'N/A') {
    return null;
  }
  const m = cleaned.match(/^([+-]?\d+(?:\.\d+)?)(?:(cr|lakhs|lakh|l|k|m)(?![a-z])|(%))?/i);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return null;
  const suffix = (m[2] ?? m[3] ?? '').toLowerCase();
  if (suffix === 'cr') return num * 1e7;
  if (suffix === 'l' || suffix === 'lakh' || suffix === 'lakhs') return num * 1e5;
  if (suffix === 'k') return num * 1e3;
  if (suffix === 'm') return num * 1e6;
  return num;
}

/**
 * Extract leading numeric value from a table cell that may include hover buttons like "1985.15 B S"
 */
export function parseCellNumber(el: Element | null | undefined): number | null {
  if (!el) return null;
  // Clone without button/svg elements when available
  let txt = '';
  if (el.querySelector && (el.querySelector('button') || el.querySelector('svg'))) {
    const clone = el.cloneNode(true) as Element;
    clone.querySelectorAll('button, svg, .hover-actions').forEach((n) => n.remove());
    txt = clone.textContent ?? '';
  } else {
    txt = el.textContent ?? '';
  }
  return parseCompactNumber(txt);
}

/**
 * Parse "29 Dec", "05 Jan (12 days)", "2026-12-29" into ISO "YYYY-MM-DD".
 */
export function parseSensibullExpiry(raw: string | null | undefined, refDate = new Date()): string | null {
  if (!raw) return null;
  const s = raw.replace(/\u00a0/g, ' ').trim();
  const isoMatch = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    const iso = `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    const d = new Date(`${iso}T00:00:00Z`);
    return Number.isFinite(d.getTime()) && d.toISOString().slice(0,10) === iso ? iso : null;
  }

  const dmyMatch = s.match(/(\d{1,2})\s+([A-Za-z]{3})(?:\s+(\d{4}))?/);
  if (!dmyMatch) return null;
  const day = Number(dmyMatch[1]);
  const mon = MONTH_MAP[dmyMatch[2].toLowerCase()];
  if (mon === undefined || day < 1 || day > 31) return null;

  let year = dmyMatch[3] ? Number(dmyMatch[3]) : refDate.getUTCFullYear();
  if (!dmyMatch[3]) {
    const candidate = new Date(Date.UTC(year, mon, day));
    const refUtc = new Date(Date.UTC(refDate.getUTCFullYear(), refDate.getUTCMonth(), refDate.getUTCDate()));
    // If more than 45 days in the past, assume next year (e.g. viewing "05 Jan" in late Dec)
    if (refUtc.getTime() - candidate.getTime() > 45 * 86400_000) {
      year += 1;
    }
  }
  const candidate = new Date(Date.UTC(year, mon, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== mon ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }
  const mm = String(mon + 1).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

export function formatShortExpiry(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const idx = Number(m[2]) - 1;
  return `${m[3]} ${names[idx] ?? m[2]}`;
}

export function detectPageKind(urlStr: string, doc: Document): SensibullPageKind {
  const lowerUrl = urlStr.toLowerCase();
  if (doc.querySelector('.sn-page--option-chain') || lowerUrl.includes('/option-chain') || lowerUrl.includes('option-chain')) {
    return 'option-chain';
  }
  if (doc.querySelector('.sn-page--intraday-charts') || lowerUrl.includes('/live-options-charts')) {
    return 'live-options-charts';
  }
  if (doc.querySelector('.sn-page--oigraphs') || lowerUrl.includes('/open-interest')) {
    return 'open-interest';
  }
  if (lowerUrl.includes('option-strategy-builder') || lowerUrl.includes('/builder')) {
    return 'option-strategy-builder';
  }
  if (lowerUrl.includes('multi-straddle-strangle')) {
    return 'multi-straddle-strangle';
  }
  if (lowerUrl.includes('implied-volatility-chart')) {
    return 'iv-chart';
  }
  if (lowerUrl.includes('fii-dii-data')) {
    return 'fii-dii';
  }
  if (lowerUrl.includes('futures-options-data')) {
    return 'futures-options-data';
  }
  if (lowerUrl.includes('options-screener')) {
    return 'screener';
  }
  return 'unknown';
}

export function extractSymbolFromUrl(urlStr: string): string | null {
  try {
    const parsed = new URL(urlStr);
    const ts = parsed.searchParams.get('tradingsymbol') ?? parsed.searchParams.get('instrument_symbol') ?? parsed.searchParams.get('symbol') ?? parsed.searchParams.get('underlying');
    if (ts) return normalizeSymbol(ts);
    const path = parsed.pathname.toLowerCase();
    if (path.includes('banknifty')) return 'BANKNIFTY';
    if (path.includes('finnifty')) return 'FINNIFTY';
    if (path.includes('midcpnifty')) return 'MIDCPNIFTY';
    if (path.includes('bankex')) return 'BANKEX';
    if (path.includes('sensex')) return 'SENSEX';
    if (path.includes('nifty')) return 'NIFTY';
  } catch {
    // ignore malformed or file:// URLs
  }
  return null;
}

export function extractExpiryFromUrl(urlStr: string): string | null {
  try {
    const parsed = new URL(urlStr);
    return parseSensibullExpiry(parsed.searchParams.get('expiry'));
  } catch {
    return null;
  }
}

/**
 * Extract spot price and % change from Sensibull's common top ticker bar text.
 */
export function parseSpotHeader(doc: Document, fallbackSymbol?: string): {
  underlying: string;
  spot: number | null;
  spotChangePct: number | null;
} {
  const savedCommentMatch = doc.documentElement.innerHTML.slice(0, 600).match(/saved from url=\(\d+\)([^\s>]+)/);
  const urlHint = savedCommentMatch?.[1] ?? '';
  let underlying = fallbackSymbol ?? extractSymbolFromUrl(urlHint) ?? '';
  let spot: number | null = null;
  let spotChangePct: number | null = null;

  // Sensibull displays ticker in nav/header next to "Info" button, e.g. "NIFTY 25280.40 -0.96%"
  const infoBtn = Array.from(doc.querySelectorAll('button, span, div')).find(
    (el) => el.childElementCount === 0 && (el.textContent ?? '').trim() === 'Info',
  );
  let headerEl: Element | null = infoBtn?.parentElement ?? null;
  for (let i = 0; i < 4 && headerEl; i++) {
    const txt = (headerEl.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    const m = txt.match(/\b([A-Z][A-Z0-9&-]{1,18})\s+(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d{2,6}(?:\.\d{1,2})?)\s*([+-]?\d+(?:\.\d+)?%)/);
    if (m) {
      underlying = normalizeSymbol(m[1]);
      spot = parseCompactNumber(m[2]);
      spotChangePct = parseCompactNumber(m[3]);
      break;
    }
    headerEl = headerEl.parentElement;
  }

  // Fallback scan in main page container
  if (spot === null) {
    const bodyText = (doc.body?.textContent ?? '').slice(0, 4000).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
    const escapedUnderlying = underlying ? underlying.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
    const symbols = [escapedUnderlying, 'NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'].filter(Boolean);
    const symRe = new RegExp(`\\b(${symbols.join('|')})\\s+(\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,2})?|\\d{3,6}(?:\\.\\d{1,2})?)\\s*([+-]?\\d+(?:\\.\\d+)?%)`);
    const m = bodyText.match(symRe);
    if (m) {
      underlying = normalizeSymbol(m[1]);
      spot = parseCompactNumber(m[2]);
      spotChangePct = parseCompactNumber(m[3]);
    }
  }

  return { underlying, spot, spotChangePct };
}

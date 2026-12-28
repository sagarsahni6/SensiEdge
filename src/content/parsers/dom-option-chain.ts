import type { ExpiryChainData, IntradayChartMetrics, OptionContract } from '../../types/market';
import type { BridgeIngestEvent } from '../../types/messages';
import {
  extractExpiryFromUrl,
  formatShortExpiry,
  parseCellNumber,
  parseCompactNumber,
  parseSensibullExpiry,
  parseSpotHeader,
} from './utils';

type ColField = 'gamma' | 'vega' | 'theta' | 'delta' | 'volume' | 'oiChgPct' | 'oi' | 'intVal' | 'ltp' | 'bid' | 'ask' | 'strike' | 'iv';

function classifyHeader(raw: string): ColField | null {
  const s = raw.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!s) return null;
  if (s.includes('gamma')) return 'gamma';
  if (s.includes('vega')) return 'vega';
  if (s.includes('theta')) return 'theta';
  if (s.includes('delta')) return 'delta';
  if (s.includes('volume') || s === 'vol') return 'volume';
  if (s.includes('oi chg') || s.includes('oi %')) return 'oiChgPct';
  if (s.includes('oi')) return 'oi';
  if (s.includes('int val')) return 'intVal';
  if (s === 'bid' || s.startsWith('bid ')) return 'bid';
  if (s === 'offer' || s === 'ask' || s.startsWith('offer ') || s.startsWith('ask ')) return 'ask';
  if (s === 'ltp' || s.startsWith('ltp ')) return 'ltp';
  if (s.includes('strike')) return 'strike';
  if (s === 'iv' || s.startsWith('iv ')) return 'iv';
  return null;
}

/**
 * Dynamic header-mapped DOM fallback parser for Sensibull's `sn-page--option-chain` table.
 * Resilient to styled-components class hash changes and toggled column sets.
 */
export function parseOptionChainDom(doc: Document, pageUrl: string, ts = Date.now()): BridgeIngestEvent | null {
  const table = doc.querySelector('.sn-page--option-chain table') ?? doc.querySelector('table');
  if (!table) return null;
  const theadRows = Array.from(table.querySelectorAll('thead tr'));
  const tbody = table.querySelector('tbody');
  if (theadRows.length === 0 || !tbody) return null;

  // Use the last header row (column titles)
  const colHeaders = Array.from(theadRows[theadRows.length - 1].querySelectorAll('th'));
  if (colHeaders.length < 5) return null;

  const strikeIdx = colHeaders.findIndex((th) => classifyHeader(th.textContent ?? '') === 'strike');
  if (strikeIdx < 0) return null;

  const ceMap: Partial<Record<ColField, number>> = {};
  const peMap: Partial<Record<ColField, number>> = {};
  let ivIdx = -1;
  let oiIsLakh = false;
  let oiIsPerLot = false;

  colHeaders.forEach((th, idx) => {
    const raw = (th.textContent ?? '').toLowerCase();
    if (raw.includes('oi-lakh') || raw.includes('lakh')) oiIsLakh = true;
    const field = classifyHeader(raw);
    if (!field) return;
    if (field === 'iv') {
      ivIdx = idx;
    } else if (idx < strikeIdx) {
      ceMap[field] = idx;
    } else if (idx > strikeIdx) {
      peMap[field] = idx;
    }
  });

  const { underlying, spot, spotChangePct } = parseSpotHeader(doc);
  if (!underlying) return null;
  const lotSize = 0; // DOM does not reliably expose lot size; captured API/metacache supplies it

  // Header metadata: Expiry, Fut Price, INDIAVIX, IVP, Per Lot
  const pageText = (doc.querySelector('.sn-page--option-chain')?.textContent ?? doc.body?.textContent ?? '')
    .slice(0, 6000)
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ');

  // Detect Per Lot toggle state (if switch labeled Per Lot is checked)
  const perLotMatch = pageText.match(/Per Lot/i);
  if (perLotMatch) {
    const perLotEl = Array.from(doc.querySelectorAll('label, span, div')).find(
      (el) => el.childElementCount === 0 && (el.textContent ?? '').trim().toLowerCase() === 'per lot',
    );
    const sw =
      perLotEl?.parentElement?.querySelector('[role="switch"], input[type="checkbox"]') ??
      perLotEl?.parentElement?.parentElement?.querySelector('[role="switch"], input[type="checkbox"]');
    if (sw) {
      oiIsPerLot =
        sw.getAttribute('aria-checked') === 'true' ||
        sw.getAttribute('data-state') === 'checked' ||
        (sw as HTMLInputElement).checked === true;
    }
  }

  const savedCommentMatch = doc.documentElement.innerHTML.slice(0, 600).match(/saved from url=\(\d+\)([^\s>]+)/);
  const urlExpiry = extractExpiryFromUrl(savedCommentMatch?.[1] ?? pageUrl);
  const expText = doc.querySelector('.oc-expiries')?.textContent?.trim();
  const expiry = urlExpiry ?? parseSensibullExpiry(expText);
  if (!expiry) return null; // never invent today's expiry
  const expiryLabel = expText || formatShortExpiry(expiry);

  const futMatch = pageText.match(/Fut Price\s*([\d,]+\.\d+|[\d,]+)/i);
  const futurePrice = futMatch ? parseCompactNumber(futMatch[1]) ?? spot ?? 0 : spot ?? 0;

  const vixMatch = pageText.match(/INDIAVIX\s*([\d.]+)\s*([+-]?\d+(?:\.\d+)?)?/i);
  const ivpMatch = pageText.match(/IVP\s*([\d.]+)/i);

  const metrics: IntradayChartMetrics = {};
  if (vixMatch) {
    const vix = parseCompactNumber(vixMatch[1]);
    if (vix !== null) metrics.indiaVix = { value: vix, source: 'DOM', updatedAt: ts, page: 'option-chain', underlying, expiry };
    if (vixMatch[2]) {
      const chg = parseCompactNumber(vixMatch[2]);
      if (chg !== null) metrics.indiaVixChange = { value: chg, source: 'DOM', updatedAt: ts, page: 'option-chain', underlying, expiry };
    }
  }
  if (ivpMatch) {
    const ivp = parseCompactNumber(ivpMatch[1]);
    if (ivp !== null) metrics.ivp = { value: ivp, source: 'DOM', updatedAt: ts, page: 'option-chain', underlying, expiry };
  }

  const oiScale = oiIsPerLot ? lotSize : oiIsLakh ? 1e5 : 1;
  const volScale = oiIsPerLot ? lotSize : oiIsLakh ? 1e5 : 1;

  const calls: Record<number, OptionContract> = {};
  const puts: Record<number, OptionContract> = {};
  let atmStrike = 0;
  let atmIv: number | null = null;
  let maxOi = 0;

  const trs = Array.from(tbody.querySelectorAll('tr'));
  for (const tr of trs) {
    const tds = Array.from(tr.querySelectorAll('td'));
    if (tds.length < colHeaders.length) continue;

    const strikeEl = tds[strikeIdx].querySelector('.strike-value') ?? tds[strikeIdx];
    const strike = parseCellNumber(strikeEl) ?? parseCompactNumber(tr.getAttribute('id'));
    if (strike === null || strike <= 0) continue;

    const ivPct = ivIdx >= 0 ? parseCellNumber(tds[ivIdx]) : null;
    const iv = ivPct !== null && ivPct > 0 ? ivPct / 100 : null;

    const isAtm =
      tr.id === 'oc_atm_row' ||
      tr.classList.contains('atm-row') ||
      tds[strikeIdx].id === 'oc_atm_strike';
    if (isAtm) {
      atmStrike = strike;
      atmIv = iv;
    }

    const readSide = (map: Partial<Record<ColField, number>>, side: 'CE' | 'PE'): OptionContract | null => {
      const ltpIdx = map.ltp;
      if (ltpIdx === undefined) return null;
      const ltp = parseCellNumber(tds[ltpIdx]);
      if (ltp === null) return null;
      const bidRaw = map.bid !== undefined ? parseCellNumber(tds[map.bid]) : null;
      const askRaw = map.ask !== undefined ? parseCellNumber(tds[map.ask]) : null;
      const validQuote = bidRaw !== null && askRaw !== null && bidRaw > 0 && askRaw >= bidRaw;
      const oiRaw = map.oi !== undefined ? parseCellNumber(tds[map.oi]) ?? 0 : 0;
      const oi = oiRaw * oiScale;
      const oiChgPct = map.oiChgPct !== undefined ? parseCellNumber(tds[map.oiChgPct]) : null;
      let oiChange = 0;
      if (oiChgPct !== null && oi > 0 && oiChgPct > -100) {
        const prev = oi / (1 + oiChgPct / 100);
        oiChange = oi - prev;
      }
      const volRaw = map.volume !== undefined ? parseCellNumber(tds[map.volume]) ?? 0 : 0;
      const volume = volRaw * volScale;
      const delta = map.delta !== undefined ? parseCellNumber(tds[map.delta]) : null;
      const theta = map.theta !== undefined ? parseCellNumber(tds[map.theta]) : null;
      const vega = map.vega !== undefined ? parseCellNumber(tds[map.vega]) : null;
      const gamma = map.gamma !== undefined ? parseCellNumber(tds[map.gamma]) : null;
      const intVal = map.intVal !== undefined ? parseCellNumber(tds[map.intVal]) : null;
      if (oi > maxOi) maxOi = oi;

      const hasGreeks = delta !== null || theta !== null || vega !== null || gamma !== null;
      return {
        underlying,
        expiry,
        expiryLabel,
        strike,
        optionType: side,
        lotSize,
        ltp,
        bid: validQuote ? bidRaw : null,
        ask: validQuote ? askRaw : null,
        quoteUpdatedAt: undefined,
        intrinsicForward: intVal,
        oi,
        oiChange,
        oiChangePct: oiChgPct,
        volume,
        iv,
        greeks:
          hasGreeks && iv !== null
            ? {
                delta: delta ?? 0,
                gamma: gamma ?? 0,
                theta: theta ?? 0,
                vega: vega ?? 0,
                iv,
              }
            : null,
        isLiquid: ltp >= 0.05 && (oi > 0 || volume > 0),
        liquidityWarnings: oi === 0 && volume === 0 ? ['Zero OI/Volume'] : [],
        source: 'DOM',
        updatedAt: ts,
        dataUpdatedAt: ts,
        receivedAt: ts,
      };
    };

    const ce = readSide(ceMap, 'CE');
    const pe = readSide(peMap, 'PE');
    if (ce) calls[strike] = ce;
    if (pe) puts[strike] = pe;
  }

  if (Object.keys(calls).length === 0 && Object.keys(puts).length === 0) return null;

  if (atmStrike === 0 && spot !== null) {
    const strikes = Object.keys({ ...calls, ...puts }).map(Number);
    atmStrike = strikes.reduce((best, s) => (Math.abs(s - spot) < Math.abs(best - spot) ? s : best), strikes[0]);
    atmIv = calls[atmStrike]?.iv ?? puts[atmStrike]?.iv ?? null;
  }

  const chain: ExpiryChainData = {
    expiry,
    expiryLabel,
    atmStrike,
    atmIv,
    futurePrice,
    maxOi,
    calls,
    puts,
    source: 'DOM',
    updatedAt: ts,
    dataUpdatedAt: ts,
    receivedAt: ts,
  };

  return {
    type: 'INGEST',
    page: 'option-chain',
    url: pageUrl,
    title: doc.title,
    source: 'DOM',
    underlying,
    spotPrice: spot,
    spotChangePct,
    lotSize,
    selectedExpiry: expiry,
    availableExpiries: [expiry],
    chain,
    metrics: Object.keys(metrics).length > 0 ? metrics : undefined,
    ts,
  };
}

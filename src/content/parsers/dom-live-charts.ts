import type { IntradayChartMetrics } from '../../types/market';
import type { BridgeIngestEvent } from '../../types/messages';
import { parseCompactNumber, parseSensibullExpiry, parseSpotHeader } from './utils';

function cardText(doc: Document, id: string): string {
  const el = doc.getElementById(id);
  if (!el) return '';
  return (el.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseCurrentValue(txt: string): number | null {
  const m = txt.match(/Current Value:\s*([+-]?[\d.,]+\s*(?:Cr|L|K|%)?)/i);
  return m ? parseCompactNumber(m[1]) : null;
}

/**
 * Parses Sensibull `sn-page--intraday-charts` (Live Options OI, IV, PCR, IVP & Max Pain Charts)
 * using stable `intraday-chart-*` card IDs rather than hashed styled-components classes.
 */
export function parseLiveChartsDom(doc: Document, pageUrl: string, ts = Date.now()): BridgeIngestEvent | null {
  const hasPage =
    doc.querySelector('.sn-page--intraday-charts') !== null ||
    doc.getElementById('intraday-chart-pcr') !== null ||
    doc.getElementById('intraday-chart-max_pain') !== null;
  if (!hasPage) return null;

  const { underlying, spot, spotChangePct } = parseSpotHeader(doc);
  if (!underlying) return null;
  const metrics: IntradayChartMetrics = {};

  // Extract available expiry IDs if present
  const expSet = new Set<string>();
  doc.querySelectorAll('input[id], button[id]').forEach((el) => {
    const m = el.id.match(/(\d{4}-\d{2}-\d{2})/);
    if (m) expSet.add(m[1]);
  });
  const checkedExpInput = doc.querySelector('input[id]:checked')?.id.match(/(\d{4}-\d{2}-\d{2})/)?.[1];

  const setNum = <K extends keyof IntradayChartMetrics>(key: K, val: number | null) => {
    if (val === null || !Number.isFinite(val)) return;
    metrics[key] = {
      value: val,
      source: 'DOM',
      updatedAt: ts,
      page: 'live-options-charts',
      underlying,
      ...(checkedExpInput ? { expiry: checkedExpInput } : {}),
    } as IntradayChartMetrics[K];
  };

  setNum('pcr', parseCurrentValue(cardText(doc, 'intraday-chart-pcr')));
  setNum('maxPain', parseCurrentValue(cardText(doc, 'intraday-chart-max_pain')));
  setNum('optionIv', parseCurrentValue(cardText(doc, 'intraday-chart-iv')));
  setNum('ivp', parseCurrentValue(cardText(doc, 'intraday-chart-ivp')));
  setNum('indiaVix', parseCurrentValue(cardText(doc, 'intraday-chart-indiavix')));
  setNum('futOi', parseCurrentValue(cardText(doc, 'intraday-chart-oi_futures')));
  setNum('futOiChange', parseCurrentValue(cardText(doc, 'intraday-chart-oi_change_futures')));

  const oiOptsTxt = cardText(doc, 'intraday-chart-oi_options');
  if (oiOptsTxt) {
    const callM = oiOptsTxt.match(/Call OI\s*([+-]?[\d.,]+\s*(?:Cr|L|K)?)/i);
    const putM = oiOptsTxt.match(/Put OI\s*([+-]?[\d.,]+\s*(?:Cr|L|K)?)/i);
    if (callM) setNum('totalCallOi', parseCompactNumber(callM[1]));
    if (putM) setNum('totalPutOi', parseCompactNumber(putM[1]));
  }

  const oiChgTxt = cardText(doc, 'intraday-chart-oi_change_options');
  if (oiChgTxt) {
    const callM = oiChgTxt.match(/Call OI(?: Chg| Change)\s*([+-]?[\d.,]+\s*(?:Cr|L|K)?)/i);
    const putM = oiChgTxt.match(/Put OI(?: Chg| Change)\s*([+-]?[\d.,]+\s*(?:Cr|L|K)?)/i);
    if (callM) setNum('callOiChange', parseCompactNumber(callM[1]));
    if (putM) setNum('putOiChange', parseCompactNumber(putM[1]));
  }

  const straddleTxt = cardText(doc, 'intraday-chart-rolling_atm_straddle');
  if (straddleTxt) {
    const atmM = straddleTxt.match(/ATM Strike\s*(\d{3,6})/i);
    if (atmM) setNum('atmStraddleStrike', parseCompactNumber(atmM[1]));
    const valM = straddleTxt.match(/Auto ATM Straddle\s*-\s*\d+\s*([\d.,]+)\s*\(([+-]?[\d.,]+)\)/i);
    if (valM) {
      setNum('atmStraddleLtp', parseCompactNumber(valM[1]));
      setNum('atmStraddleChange', parseCompactNumber(valM[2]));
    }
  }

  const availableExpiries = Array.from(expSet).sort();

  // If no card ID matched, fallback to simple text extraction
  if (Object.keys(metrics).length === 0) {
    const body = (doc.body?.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
    const mp = body.match(/Max Pain\s*Current Value:\s*([\d,]+)/i);
    if (mp) setNum('maxPain', parseCompactNumber(mp[1]));
    const pcr = body.match(/Put-Call Ratio\s*Current Value:\s*([\d.]+)/i);
    if (pcr) setNum('pcr', parseCompactNumber(pcr[1]));
    const iv = body.match(/Option IV\s*Current Value:\s*([\d.]+)/i);
    if (iv) setNum('optionIv', parseCompactNumber(iv[1]));
    const ivp = body.match(/IV Percentile\s*Current Value:\s*([\d.]+)/i);
    if (ivp) setNum('ivp', parseCompactNumber(ivp[1]));
  }

  // Also grab displayed expiry labels if ISO IDs absent
  if (availableExpiries.length === 0 && oiOptsTxt) {
    const matches = oiOptsTxt.match(/\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/gi) ?? [];
    for (const lbl of matches) {
      const iso = parseSensibullExpiry(lbl);
      if (iso) expSet.add(iso);
    }
  }

  if (Object.keys(metrics).length === 0 && spot === null) return null;

  return {
    type: 'INGEST',
    page: 'live-options-charts',
    url: pageUrl,
    title: doc.title,
    source: 'DOM',
    underlying,
    spotPrice: spot,
    spotChangePct,
    availableExpiries: Array.from(expSet).sort(),
    metrics,
    ts,
  };
}

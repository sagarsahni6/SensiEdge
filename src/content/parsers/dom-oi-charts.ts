import type { IntradayChartMetrics } from '../../types/market';
import type { BridgeIngestEvent } from '../../types/messages';
import { parseCompactNumber, parseSensibullExpiry, parseSpotHeader } from './utils';

/**
 * Parses Sensibull `sn-page--oigraphs` (Open Interest Charts) using Radix tab states
 * and summary counters rather than brittle styled-components class names.
 */
export function parseOiChartsDom(doc: Document, pageUrl: string, ts = Date.now()): BridgeIngestEvent | null {
  const hasPage =
    doc.querySelector('.sn-page--oigraphs') !== null ||
    doc.querySelector('[id*="-trigger-oi-change-vs-strike"]') !== null;
  if (!hasPage) return null;

  const { underlying, spot, spotChangePct } = parseSpotHeader(doc);
  if (!underlying) return null;
  const metrics: IntradayChartMetrics = {};

  const setNum = <K extends keyof IntradayChartMetrics>(key: K, val: number | null) => {
    if (val === null || !Number.isFinite(val)) return;
    metrics[key] = {
      value: val,
      source: 'DOM',
      updatedAt: ts,
      page: 'open-interest',
      underlying,
    } as IntradayChartMetrics[K];
  };

  // Detect active tab via Radix trigger
  const activeTabEl = doc.querySelector('[role="tab"][data-state="active"]');
  let oiActiveTab: string | undefined;
  if (activeTabEl?.id) {
    const m = activeTabEl.id.match(/trigger-(.+)$/);
    oiActiveTab = m?.[1];
  } else if (activeTabEl?.textContent) {
    oiActiveTab = activeTabEl.textContent.trim();
  }

  const pageText = (doc.querySelector('.sn-page--oigraphs')?.textContent ?? doc.body?.textContent ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ');

  const vixM = pageText.match(/INDIAVIX[:\s]*([\d.]+)\s*([+-]?\d+(?:\.\d+)?)?/i);
  if (vixM) {
    setNum('indiaVix', parseCompactNumber(vixM[1]));
    if (vixM[2]) setNum('indiaVixChange', parseCompactNumber(vixM[2]));
  }
  const pcrM = pageText.match(/(?<![A-Z])PCR[:\s]*([\d.]+)/i);
  if (pcrM) setNum('pcr', parseCompactNumber(pcrM[1]));

  // Summary block in Sensibull OI Change tab often lists labels together then values together:
  // "Call OI change Put OI change +4.03Cr -16.18L" OR paired "Call OI change +4.03Cr"
  const pairedCall = pageText.match(/Call OI change\s*([+-]?\d+(?:\.\d+)?\s*(?:Cr|L|K))/i);
  const pairedPut = pageText.match(/Put OI change\s*([+-]?\d+(?:\.\d+)?\s*(?:Cr|L|K))/i);
  const groupedBlock = pageText.match(
    /Call OI change\s*Put OI change\s*([+-]?\d+(?:\.\d+)?\s*(?:Cr|L|K))\s*([+-]?\d+(?:\.\d+)?\s*(?:Cr|L|K))/i,
  );
  if (groupedBlock) {
    setNum('callOiChange', parseCompactNumber(groupedBlock[1]));
    setNum('putOiChange', parseCompactNumber(groupedBlock[2]));
  } else {
    if (pairedCall) setNum('callOiChange', parseCompactNumber(pairedCall[1]));
    if (pairedPut) setNum('putOiChange', parseCompactNumber(pairedPut[1]));
  }

  const escapedUnd = underlying.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const openSpotM = pageText.match(new RegExp(`${escapedUnd}\\s+at\\s+9:15\\s*AM\\s*(?:${escapedUnd}\\s+at\\s+\\d{1,2}:\\d{2}\\s*[AP]M\\s*)?(\\d{3,6}(?:\\.\\d+)?)`, 'i'));
  if (openSpotM) setNum('spotAtOpen', parseCompactNumber(openSpotM[1]));

  const refreshM = pageText.match(/OI last refreshed time\s*[-–—]\s*([^|]+?)(?:Data is refreshed|$)/i);
  if (refreshM) {
    metrics.lastRefreshedLabel = {
      value: refreshM[1].trim(),
      source: 'DOM',
      updatedAt: ts,
      page: 'open-interest',
      underlying,
    };
  }

  // Extract expiries listed in checkbox labels e.g. "29 Dec (5 days)"
  const expSet = new Set<string>();
  const expMatches = pageText.match(/\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s*\(\d+\s*days?\)/gi) ?? [];
  for (const m of expMatches) {
    const iso = parseSensibullExpiry(m);
    if (iso) expSet.add(iso);
  }

  if (Object.keys(metrics).length === 0 && spot === null) return null;

  return {
    type: 'INGEST',
    page: 'open-interest',
    url: pageUrl,
    title: doc.title,
    source: 'DOM',
    underlying,
    spotPrice: spot,
    spotChangePct,
    availableExpiries: Array.from(expSet).sort(),
    oiActiveTab,
    metrics,
    ts,
  };
}

import type { BuilderCapturedLeg, FiiDiiSummary, InstrumentType, SensibullPageKind } from '../../types/market';
import type { BridgeIngestEvent } from '../../types/messages';
import { guessLotSize, parseCompactNumber, parseSensibullExpiry, parseSpotHeader } from './utils';

/**
 * Extensible fallback parsers for additional Sensibull pages:
 * - option-strategy-builder (margin & legs)
 * - positions / virtual-portfolios (open legs)
 * - fii-dii-data (net institutional flows)
 * - multi-straddle-strangle, iv-chart, futures-options-data, screener
 */
export function parseExtrasDom(
  page: SensibullPageKind,
  doc: Document,
  pageUrl: string,
  ts = Date.now(),
): BridgeIngestEvent | null {
  const { underlying, spot, spotChangePct } = parseSpotHeader(doc);
  const text = (doc.body?.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');

  if (page === 'option-strategy-builder') {
    const marginM = text.match(/(?:Final|Approx\.?|Est\.?|Required)\s*Margin\s*[:₹]?\s*([\d.,]+\s*(?:Cr|L|K)?)/i);
    const exactMargin = marginM ? parseCompactNumber(marginM[1]) ?? undefined : undefined;
    const legs = parseOptionLegRows(text, underlying);
    if (!exactMargin && legs.length === 0) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: doc.title,
      source: 'DOM',
      underlying,
      spotPrice: spot,
      spotChangePct,
      builderState: { legs, exactMargin, updatedAt: ts },
      ts,
    };
  }

  if (page === 'positions') {
    const legs = parseOptionLegRows(text, underlying);
    if (legs.length === 0) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: doc.title,
      source: 'DOM',
      underlying,
      spotPrice: spot,
      spotChangePct,
      positions: legs,
      ts,
    };
  }

  if (page === 'fii-dii') {
    const fiiCashM = text.match(/FII(?:\s*Cash)?\s*[:|]?\s*([+-]?[\d.,]+\s*(?:Cr|L)?)/i);
    const diiCashM = text.match(/DII(?:\s*Cash)?\s*[:|]?\s*([+-]?[\d.,]+\s*(?:Cr|L)?)/i);
    const longPctM = text.match(/Long\s*(?:%|Ratio)\s*[:|]?\s*([\d.]+)\s*%/i);
    const fiiDii: FiiDiiSummary = {
      fiiCashNet: fiiCashM ? parseCompactNumber(fiiCashM[1]) ?? undefined : undefined,
      diiCashNet: diiCashM ? parseCompactNumber(diiCashM[1]) ?? undefined : undefined,
      fiiIndexFutLongPct: longPctM ? parseCompactNumber(longPctM[1]) ?? undefined : undefined,
      updatedAt: ts,
    };
    if (fiiDii.fiiCashNet === undefined && fiiDii.diiCashNet === undefined && fiiDii.fiiIndexFutLongPct === undefined) {
      return null;
    }
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: doc.title,
      source: 'DOM',
      underlying,
      fiiDii,
      ts,
    };
  }

  if (page === 'multi-straddle-strangle' || page === 'iv-chart' || page === 'futures-options-data' || page === 'screener') {
    if (spot === null) return null;
    return {
      type: 'INGEST',
      page,
      url: pageUrl,
      title: doc.title,
      source: 'DOM',
      underlying,
      spotPrice: spot,
      spotChangePct,
      ts,
    };
  }

  return null;
}

function parseOptionLegRows(text: string, fallbackUnderlying: string): BuilderCapturedLeg[] {
  const legs: BuilderCapturedLeg[] = [];
  const re = /\b(B|S|BUY|SELL)\s+(\d+)x\s*(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))?\s*(\d{3,6})(CE|PE|FUT)/gi;
  let m: RegExpExecArray | null;
  let safety = 0;
  while ((m = re.exec(text)) !== null && safety < 24) {
    safety += 1;
    const action = m[1].toUpperCase().startsWith('B') ? 'BUY' : 'SELL';
    const lots = Math.max(1, Number(m[2]) || 1);
    const expiry = parseSensibullExpiry(m[3]) ?? '';
    const strike = Number(m[4]);
    const instrumentType = m[5].toUpperCase() as InstrumentType;
    if (!Number.isFinite(strike) || !expiry) continue;
    legs.push({
      underlying: fallbackUnderlying,
      expiry,
      strike,
      instrumentType,
      action,
      lots,
      lotSize: guessLotSize(fallbackUnderlying),
      entryPrice: 0,
    });
  }
  return legs;
}

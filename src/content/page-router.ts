import type { SensibullPageKind } from '../types/market';
import type { BridgeIngestEvent } from '../types/messages';
import { parseOptionChainDom } from './parsers/dom-option-chain';
import { parseLiveChartsDom } from './parsers/dom-live-charts';
import { parseOiChartsDom } from './parsers/dom-oi-charts';
import { parseExtrasDom } from './parsers/dom-extras';
import { detectPageKind } from './parsers/utils';

export function parseCurrentPageDom(doc: Document, pageUrl: string, ts = Date.now()): {
  page: SensibullPageKind;
  event: BridgeIngestEvent | null;
} {
  const page = detectPageKind(pageUrl, doc);
  let event: BridgeIngestEvent | null = null;
  if (page === 'option-chain') {
    event = parseOptionChainDom(doc, pageUrl, ts);
  } else if (page === 'live-options-charts') {
    event = parseLiveChartsDom(doc, pageUrl, ts);
  } else if (page === 'open-interest') {
    event = parseOiChartsDom(doc, pageUrl, ts);
  } else if (page !== 'unknown') {
    event = parseExtrasDom(page, doc, pageUrl, ts);
  }
  return { page, event };
}

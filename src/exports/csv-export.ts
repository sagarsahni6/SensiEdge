import type { StrategyAnalytics, StrategyLeg } from '../types/strategy';
import { DEFAULT_FREEZE_QTY_MAP, sliceOrderByFreezeQty } from '../engine/order-slice';

function csvEscape(v: string | number | null | undefined): string {
  let s = v === null || v === undefined ? '' : String(v);
  // Neutralise spreadsheet formula injection (=, +, -, @, tab/CR prefixes).
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function triggerDownload(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportGenericStrategyCsv(
  name: string,
  legs: StrategyLeg[],
  analytics: StrategyAnalytics,
): string {
  const headers = [
    'Strategy',
    'Underlying',
    'Expiry',
    'Tradingsymbol',
    'Strike',
    'OptionType',
    'Action',
    'Lots',
    'LotSize',
    'Qty',
    'EntryLTP',
    'IVPct',
    'Delta',
    'Theta',
    'Vega',
    'Gamma',
    'OI',
    'Volume',
    'EstChargesTotal',
  ];
  const rows = legs.map((l) => [
    name,
    l.underlying,
    l.expiry,
    l.tradingsymbol ?? `${l.underlying}-${l.expiry}-${l.strike}${l.optionType}`,
    l.strike,
    l.optionType,
    l.action,
    l.lots,
    l.lotSize,
    l.lots * l.lotSize,
    l.entryPrice.toFixed(2),
    (l.iv * 100).toFixed(2),
    l.greeks ? l.greeks.delta.toFixed(4) : '',
    l.greeks ? l.greeks.theta.toFixed(2) : '',
    l.greeks ? l.greeks.vega.toFixed(2) : '',
    l.greeks ? l.greeks.gamma.toFixed(6) : '',
    l.oi ?? '',
    l.volume ?? '',
    analytics.charges.total.toFixed(2),
  ]);
  return [headers, ...rows].map((r) => r.map(csvEscape).join(',')).join('\n');
}

function inferExchange(underlying: string): 'NFO' | 'BFO' {
  const u = underlying.toUpperCase();
  return u === 'SENSEX' || u === 'BANKEX' ? 'BFO' : 'NFO';
}

function inferSymbolFallback(leg: StrategyLeg): string {
  const d = new Date(`${leg.expiry}T00:00:00Z`);
  const yy = String(d.getUTCFullYear()).slice(-2);
  const mon = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'][d.getUTCMonth()];
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${leg.underlying}${yy}${mon}${dd}${leg.strike}${leg.optionType}`;
}

export function exportZerodhaBasketCsv(
  legs: StrategyLeg[],
  product: 'NRML' | 'MIS' = 'NRML',
  freezeMap: Record<string, number> = DEFAULT_FREEZE_QTY_MAP,
): string {
  const headers = ['Exchange', 'Tradingsymbol', 'TransactionType', 'Quantity', 'Product', 'OrderType', 'Price', 'Note'];
  const rows: Array<Array<string | number>> = [];
  for (const l of legs) {
    const inferred = !l.tradingsymbol;
    const slicing = sliceOrderByFreezeQty(l.underlying, l.lots, l.lotSize, freezeMap);
    slicing.slices.forEach((sl, idx) => {
      const sliceNote = slicing.requiresSplit ? ` [Slice ${idx + 1}/${slicing.slices.length} freeze-qty]` : '';
      rows.push([
        inferExchange(l.underlying),
        l.tradingsymbol ?? inferSymbolFallback(l),
        l.action,
        sl.qty,
        product,
        'LIMIT',
        l.currentLtp.toFixed(2),
        (inferred ? 'Verify symbol format (DOM fallback)' : 'Exact metacache symbol') + sliceNote,
      ]);
    });
  }
  return [headers, ...rows].map((r) => r.map(csvEscape).join(',')).join('\n');
}

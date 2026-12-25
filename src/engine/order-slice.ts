export const DEFAULT_FREEZE_QTY_MAP: Record<string, number> = {
  NIFTY: 1800,
  BANKNIFTY: 600,
  FINNIFTY: 1200,
  MIDCPNIFTY: 2800,
  NIFTYNXT50: 600,
  SENSEX: 1000,
  BANKEX: 900,
};

export interface OrderSlice {
  lots: number;
  qty: number;
}

export interface FreezeSliceSummary {
  totalLots: number;
  totalQty: number;
  freezeQtyLimit: number | null;
  maxLotsPerSlice: number;
  requiresSplit: boolean;
  slices: OrderSlice[];
  label: string;
}

export function getFreezeQtyForSymbol(
  underlying: string,
  freezeMap: Record<string, number> = DEFAULT_FREEZE_QTY_MAP,
): number | null {
  const u = underlying.toUpperCase();
  const limit = freezeMap[u] ?? DEFAULT_FREEZE_QTY_MAP[u];
  return limit && limit > 0 ? limit : null;
}

/**
 * Split a multi-lot option order into valid exchange freeze-compliant lot-multiple slices.
 * Example: NIFTY (lot=65, freeze=1800) => max 27 lots (1755 qty) per slice.
 *          30 lots => [27 lots (1755), 3 lots (195)].
 */
export function sliceOrderByFreezeQty(
  underlying: string,
  lots: number,
  lotSize: number,
  freezeMap: Record<string, number> = DEFAULT_FREEZE_QTY_MAP,
): FreezeSliceSummary {
  const safeLots = Math.max(1, Math.round(lots));
  const safeLotSize = Math.max(1, Math.round(lotSize));
  const totalQty = safeLots * safeLotSize;
  const limit = getFreezeQtyForSymbol(underlying, freezeMap);

  if (!limit || totalQty <= limit) {
    return {
      totalLots: safeLots,
      totalQty,
      freezeQtyLimit: limit,
      maxLotsPerSlice: safeLots,
      requiresSplit: false,
      slices: [{ lots: safeLots, qty: totalQty }],
      label: `${safeLots}L (${totalQty})`,
    };
  }

  const maxLotsPerSlice = Math.max(1, Math.floor(limit / safeLotSize));
  const slices: OrderSlice[] = [];
  let rem = safeLots;
  while (rem > 0) {
    const chunkLots = Math.min(rem, maxLotsPerSlice);
    slices.push({ lots: chunkLots, qty: chunkLots * safeLotSize });
    rem -= chunkLots;
  }

  // Build compact summary e.g. "2×27L + 1×6L"
  const grouped = new Map<number, number>();
  for (const s of slices) grouped.set(s.lots, (grouped.get(s.lots) ?? 0) + 1);
  const label = Array.from(grouped.entries())
    .map(([l, cnt]) => (cnt > 1 ? `${cnt}×${l}L` : `${l}L`))
    .join(' + ');

  return {
    totalLots: safeLots,
    totalQty,
    freezeQtyLimit: limit,
    maxLotsPerSlice,
    requiresSplit: slices.length > 1,
    slices,
    label,
  };
}

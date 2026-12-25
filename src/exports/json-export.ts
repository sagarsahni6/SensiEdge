import type { StrategyExportV1, StrategyFamilyId, StrategyLeg } from '../types/strategy';

export function serializeStrategyJson(
  underlying: string,
  name: string,
  family: StrategyFamilyId,
  legs: StrategyLeg[],
  notes?: string,
): string {
  const doc: StrategyExportV1 = {
    schema: 'sensiedge-v1',
    exportedAt: new Date().toISOString(),
    underlying,
    name,
    family,
    legs,
    notes,
  };
  return JSON.stringify(doc, null, 2);
}

export function parseStrategyJson(raw: string): StrategyExportV1 {
  if (raw.length > 256_000) throw new Error('Import file too large.');
  const parsed = JSON.parse(raw) as Partial<StrategyExportV1>;
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid JSON object.');
  if (parsed.schema !== 'sensiedge-v1') throw new Error('Unsupported schema (expected sensiedge-v1).');
  if (!Array.isArray(parsed.legs) || parsed.legs.length === 0 || parsed.legs.length > 12) {
    throw new Error('Strategy must contain 1-12 legs.');
  }
  const legs: StrategyLeg[] = parsed.legs.map((leg, i) => {
    const bad = (why: string) => new Error(`Malformed leg ${i + 1}: ${why}`);
    if (!leg || typeof leg !== 'object') throw bad('not an object');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(leg.expiry ?? ''))) throw bad('expiry must be YYYY-MM-DD');
    if (!Number.isFinite(leg.strike) || leg.strike <= 0) throw bad('strike must be positive');
    if (leg.optionType !== 'CE' && leg.optionType !== 'PE') throw bad('optionType must be CE or PE');
    if (leg.action !== 'BUY' && leg.action !== 'SELL') throw bad('action must be BUY or SELL');
    if (!Number.isInteger(leg.lots) || leg.lots < 1 || leg.lots > 10) throw bad('lots must be an integer 1-10');
    if (!Number.isInteger(leg.lotSize) || leg.lotSize < 1 || leg.lotSize > 10_000) throw bad('lotSize out of range');
    if (!Number.isFinite(leg.entryPrice) || leg.entryPrice < 0) throw bad('entryPrice must be >= 0');
    const iv = Number(leg.iv ?? 0);
    if (!Number.isFinite(iv) || iv < 0 || iv > 3) throw bad('iv must be decimal 0-3');
    const underlying = String(leg.underlying ?? parsed.underlying ?? '').toUpperCase();
    if (!/^[A-Z0-9&-]{1,20}$/.test(underlying)) throw bad('underlying symbol invalid');
    // Rebuild with known fields only (drops unknown/proto keys).
    return {
      id: String(leg.id ?? `imported-${i + 1}`).slice(0, 80),
      underlying,
      expiry: String(leg.expiry),
      expiryLabel: leg.expiryLabel ? String(leg.expiryLabel).slice(0, 40) : undefined,
      strike: leg.strike,
      optionType: leg.optionType,
      action: leg.action,
      lots: leg.lots,
      lotSize: leg.lotSize,
      entryPrice: leg.entryPrice,
      currentLtp: Number.isFinite(leg.currentLtp) ? Math.max(0, leg.currentLtp) : leg.entryPrice,
      iv,
      forwardPrice: Number.isFinite(leg.forwardPrice) ? Math.max(0, leg.forwardPrice) : 0,
      tradingsymbol: leg.tradingsymbol ? String(leg.tradingsymbol).slice(0, 60) : undefined,
      isLiquid: leg.isLiquid === true,
      warnings: Array.isArray(leg.warnings) ? leg.warnings.slice(0, 10).map((w) => String(w).slice(0, 200)) : [],
    };
  });
  return {
    schema: 'sensiedge-v1',
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : new Date().toISOString(),
    underlying: legs[0].underlying,
    name: String(parsed.name ?? 'Imported Strategy').slice(0, 120),
    family: parsed.family ?? 'custom',
    legs,
    notes: parsed.notes ? String(parsed.notes).slice(0, 1000) : undefined,
  };
}

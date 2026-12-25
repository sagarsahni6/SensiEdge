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
  const parsed = JSON.parse(raw) as Partial<StrategyExportV1>;
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid JSON object.');
  if (parsed.schema !== 'sensiedge-v1') throw new Error('Unsupported schema (expected sensiedge-v1).');
  if (!Array.isArray(parsed.legs) || parsed.legs.length === 0) {
    throw new Error('Strategy contains no legs.');
  }
  for (const leg of parsed.legs) {
    if (!leg.expiry || !Number.isFinite(leg.strike) || (leg.optionType !== 'CE' && leg.optionType !== 'PE')) {
      throw new Error('Malformed leg entry.');
    }
    if (leg.action !== 'BUY' && leg.action !== 'SELL') {
      throw new Error('Leg action must be BUY or SELL.');
    }
  }
  return {
    schema: 'sensiedge-v1',
    exportedAt: parsed.exportedAt ?? new Date().toISOString(),
    underlying: String(parsed.underlying ?? parsed.legs[0].underlying ?? 'NIFTY'),
    name: String(parsed.name ?? 'Imported Strategy'),
    family: parsed.family ?? 'custom',
    legs: parsed.legs,
    notes: parsed.notes,
  };
}

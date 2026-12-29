import type { StrategyExportV1, StrategyFamilyId, StrategyLeg } from '../types/strategy';
import type { SavedOpportunity, ScoreBreakdown, ScoreWeights } from '../ui/utils/opportunities';
import { isValidCalendarExpiry } from '../engine/security-validation';

/** v2 export: legs plus metrics/model/timestamp/weights for auditability. */
export interface StrategyExportV2 {
  schema: 'sensiedge-v2';
  exportedAt: string;
  underlying: string;
  name: string;
  family: StrategyFamilyId;
  expiry?: string;
  regimeLabel?: string;
  legs: StrategyLeg[];
  metrics?: SavedOpportunity['metrics'];
  breakdown?: ScoreBreakdown;
  weights?: ScoreWeights;
  winnerCategories?: string[];
  assumptions?: string[];
  limitations?: string[];
  generatedAt?: number;
  dataUpdatedAt?: number | null;
  notes?: string;
}

export function serializeStrategyJson(
  underlying: string,
  name: string,
  family: StrategyFamilyId,
  legs: StrategyLeg[],
  notes?: string,
  extra: Omit<StrategyExportV2, 'schema' | 'exportedAt' | 'underlying' | 'name' | 'family' | 'legs' | 'notes'> = {},
): string {
  const doc: StrategyExportV2 = {
    schema: 'sensiedge-v2',
    exportedAt: new Date().toISOString(),
    underlying,
    name,
    family,
    legs,
    notes,
    ...extra,
  };
  return JSON.stringify(doc, null, 2);
}

export function serializeSavedOpportunityJson(saved: SavedOpportunity): string {
  return serializeStrategyJson(
    saved.symbol,
    saved.name,
    saved.family as StrategyFamilyId,
    saved.legs,
    saved.rationale,
    {
      expiry: saved.expiry,
      regimeLabel: saved.regimeLabel,
      metrics: saved.metrics,
      breakdown: saved.breakdown,
      weights: saved.weights,
      winnerCategories: saved.winnerCategories,
      assumptions: saved.assumptions,
      limitations: saved.limitations,
      generatedAt: saved.generatedAt,
      dataUpdatedAt: saved.dataUpdatedAt,
    },
  );
}

/** Parse v1 or v2 strategy JSON. Returns the v1-shaped core for Builder import. */
export function parseStrategyJson(raw: string): StrategyExportV1 & { metrics?: SavedOpportunity['metrics']; weights?: ScoreWeights } {
  if (raw.length > 256_000) throw new Error('Import file too large.');
  const parsed = JSON.parse(raw) as Partial<StrategyExportV2> & Partial<StrategyExportV1>;
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid JSON object.');
  if (parsed.schema !== 'sensiedge-v1' && parsed.schema !== 'sensiedge-v2') {
    throw new Error('Unsupported schema (expected sensiedge-v1 or sensiedge-v2).');
  }
  if (!Array.isArray(parsed.legs) || parsed.legs.length === 0 || parsed.legs.length > 12) {
    throw new Error('Strategy must contain 1-12 legs.');
  }
  const legs: StrategyLeg[] = parsed.legs.map((leg, i) => {
    const bad = (why: string) => new Error(`Malformed leg ${i + 1}: ${why}`);
    if (!leg || typeof leg !== 'object') throw bad('not an object');
    if (!isValidCalendarExpiry(String(leg.expiry ?? ''))) throw bad('expiry must be a valid YYYY-MM-DD date');
    if (!Number.isFinite(leg.strike) || leg.strike <= 0) throw bad('strike must be positive');
    if (leg.optionType !== 'CE' && leg.optionType !== 'PE') throw bad('optionType must be CE or PE');
    if (leg.action !== 'BUY' && leg.action !== 'SELL') throw bad('action must be BUY or SELL');
    if (!Number.isInteger(leg.lots) || leg.lots < 1 || leg.lots > 4) throw bad('lots must be an integer 1-4');
    if (!Number.isInteger(leg.lotSize) || leg.lotSize < 1 || leg.lotSize > 10_000) throw bad('lotSize out of range');
    if (!Number.isFinite(leg.entryPrice) || leg.entryPrice < 0) throw bad('entryPrice must be >= 0');
    const iv = Number(leg.iv ?? 0);
    if (!Number.isFinite(iv) || iv < 0 || iv > 3) throw bad('iv must be decimal 0-3');
    const underlying = String(leg.underlying ?? parsed.underlying ?? '').toUpperCase();
    if (!/^[A-Z0-9&-]{1,20}$/.test(underlying)) throw bad('underlying symbol invalid');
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
  const rootUnderlying = legs[0].underlying;
  if (legs.some((l) => l.underlying !== rootUnderlying)) {
    throw new Error('All imported legs must belong to the same underlying.');
  }
  return {
    schema: 'sensiedge-v1',
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : new Date().toISOString(),
    underlying: rootUnderlying,
    name: String(parsed.name ?? 'Imported Strategy').slice(0, 120),
    family: parsed.family ?? 'custom',
    legs,
    notes: parsed.notes ? String(parsed.notes).slice(0, 1000) : undefined,
    metrics: parsed.schema === 'sensiedge-v2' ? parsed.metrics : undefined,
    weights: parsed.schema === 'sensiedge-v2' ? parsed.weights : undefined,
  };
}

import { isValidCalendarExpiry } from './security-validation';

/**
 * Floating dock / Sensibull-page overlay gating (pure, unit-tested).
 * Overlay runs in isolated world + Shadow DOM; it never trusts page
 * postMessage. Privileged actions go through runtime messaging and are
 * re-validated in the service worker.
 */

export const OVERLAY_ACTIONS = [
  'open-sidepanel',
  'open-dashboard',
  'scan-universe',
  'cancel-scan',
  'top5',
  'refresh',
  'open-suite',
  'open-missing',
  'open-builder',
  'start-scan',
  'pause-scan',
  'resume-scan',
  'stop-scan',
  'settings',
  'ai-brief',
] as const;
export type OverlayAction = (typeof OVERLAY_ACTIONS)[number];

export function isOverlayAction(v: unknown): v is OverlayAction {
  return typeof v === 'string' && (OVERLAY_ACTIONS as readonly string[]).includes(v);
}

const SENSIBULL_HOSTS = new Set([
  'web.sensibull.com',
  'sensibull.zerodha.com',
  'sensibull.angelbroking.com',
  'sensibull.upstox.com',
  'sensibull.icicidirect.com',
]);

export function isSensibullSenderUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      SENSIBULL_HOSTS.has(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export interface DockState {
  updatedAt: number;
  verdict: 'HIGH_CONVICTION' | 'MODERATE' | 'NO_TRADE' | null;
  dataStatus?: string;
  scannerState?: string;
  topOpportunityLabel?: string | null;
  topPickLabel: string | null;
  topBalancedScore?: number | null;
  validStrategyCount?: number;
  builderWarning?: string | null;
  selected: {
    name: string;
    underlying: string;
    legs: Array<{
      expiry: string;
      strike: number;
      optionType: 'CE' | 'PE';
      action: 'BUY' | 'SELL';
      lots: number;
      lotSize: number;
      entryPrice: number;
      tradingsymbol?: string;
    }>;
  } | null;
  gatesPass: boolean;
  gateReason: string;
  dataUpdatedAt?: number;
  dataAgeSec?: number | null;
}

export function builderGate(
  dock: DockState | null | undefined,
  nowMs: number,
): { enabled: boolean; reason: string } {
  if (!dock) return { enabled: false, reason: 'Open SensiEdge and select a strategy first.' };
  if (nowMs - dock.updatedAt > 60_000)
    return { enabled: false, reason: 'Strategy state stale (>60s) — reopen SensiEdge to refresh gates.' };
  if (!dock.selected || dock.selected.legs.length === 0)
    return { enabled: false, reason: 'No strategy selected in SensiEdge.' };
  if (!dock.gatesPass) return { enabled: false, reason: dock.gateReason || 'Freshness check not passing. Refresh data before manual Builder hand-off.' };
  return { enabled: true, reason: `Open ${dock.selected.name} in Sensibull Builder (no order placed).` };
}

export function validateBuilderLegs(legs: unknown): boolean {
  if (!Array.isArray(legs) || legs.length === 0 || legs.length > 12) return false;
  return legs.every((l) => {
    if (!l || typeof l !== 'object') return false;
    const o = l as Record<string, unknown>;
    return (
      isValidCalendarExpiry(o.expiry) &&
      typeof o.strike === 'number' && Number.isFinite(o.strike) && o.strike > 0 &&
      (o.optionType === 'CE' || o.optionType === 'PE') &&
      (o.action === 'BUY' || o.action === 'SELL') &&
      typeof o.lots === 'number' && Number.isInteger(o.lots) && o.lots >= 1 && o.lots <= 4 &&
      typeof o.lotSize === 'number' && Number.isFinite(o.lotSize) && o.lotSize > 0 &&
      (o.entryPrice === undefined || (typeof o.entryPrice === 'number' && Number.isFinite(o.entryPrice) && o.entryPrice >= 0))
    );
  });
}

export function overlayStatusLabel(args: {
  chainAgeSec: number | null;
  maxAgeSec?: number;
  verdict: DockState['verdict'];
  topPickLabel: string | null;
}): string {
  const maxAge = args.maxAgeSec ?? 30;
  if (args.chainAgeSec === null) return 'UNAVAILABLE — no chain captured yet';
  const live = args.chainAgeSec <= maxAge;
  const base = live ? `LIVE ${Math.round(args.chainAgeSec)}s` : `STALE ${Math.round(args.chainAgeSec)}s — refresh before acting`;
  if (!live) return base;
  if (args.verdict === 'NO_TRADE') return `${base} • no ranked opportunity`;
  if (args.topPickLabel) return `${base} • Top: ${args.topPickLabel}`;
  return `${base} • open Auto for Top pick`;
}

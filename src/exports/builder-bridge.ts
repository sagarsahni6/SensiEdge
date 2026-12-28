import type { StrategyAnalytics, StrategyLeg } from '../types/strategy';
import { formatStrategySummary, type StrategySummaryMeta } from './trade-ticket';
import { ageLabel } from '../ui/utils/opportunities';

export function getSensibullBuilderUrl(underlying: string): string {
  return `https://web.sensibull.com/option-strategy-builder?instrument_symbol=${encodeURIComponent(underlying)}`;
}

export interface BuilderGateInput {
  hasSelection: boolean;
  dataUpdatedAt?: number | null;
  freshnessMaxAgeSec?: number;
  nowMs?: number;
}

export interface BuilderGateResult {
  /** True when Builder may open (possibly after the stale warning is shown). */
  ok: boolean;
  /** Blocking reason (no selection). */
  reason?: string;
  /** Non-blocking freshness warning the user must see/acknowledge. */
  warning?: string;
  stale: boolean;
}

/**
 * The single Builder gate: a strategy must be selected; stale data only
 * warns (manual hand-off, user verifies live prices) — it never silently
 * blocks on score/risk and never places an order.
 */
export function builderGate(input: BuilderGateInput): BuilderGateResult {
  if (!input.hasSelection) {
    return { ok: false, reason: 'Select a strategy first.', stale: false };
  }
  const now = input.nowMs ?? Date.now();
  const maxAgeMs = (input.freshnessMaxAgeSec ?? 30) * 1000;
  if (!input.dataUpdatedAt) {
    return {
      ok: true,
      stale: true,
      warning: 'Data timestamp unavailable — verify live prices in Sensibull Builder before any manual action.',
    };
  }
  if (now - input.dataUpdatedAt > maxAgeMs) {
    return {
      ok: true,
      stale: true,
      warning: `Data is stale (${ageLabel(input.dataUpdatedAt, now)}). Verify live prices in Sensibull Builder before any manual action.`,
    };
  }
  return { ok: true, stale: false };
}

/**
 * Explicit copy only. This is the ONLY clipboard write in the Builder
 * flow, it runs solely from a user "Copy summary" action, and the result
 * is reported honestly (success or failure).
 */
export async function copyStrategySummary(
  name: string,
  underlying: string,
  legs: StrategyLeg[],
  analytics: StrategyAnalytics,
  rationale?: string,
  meta: StrategySummaryMeta = {},
): Promise<{ ok: boolean; message: string }> {
  const summary = formatStrategySummary(name, underlying, legs, analytics, rationale, meta);
  try {
    await navigator.clipboard.writeText(summary);
    return { ok: true, message: 'Strategy summary copied to clipboard.' };
  } catch {
    return { ok: false, message: 'Copy failed — clipboard unavailable or permission denied. Nothing was copied.' };
  }
}

/**
 * Manual Builder hand-off. Never touches the clipboard, never places an
 * order. Stale data requires acknowledgeStale (after showing the gate
 * warning); without it the warning is returned and nothing opens.
 */
export async function openInSensibullBuilder(
  name: string,
  underlying: string,
  legs: StrategyLeg[],
  analytics: StrategyAnalytics,
  rationale?: string,
  opts: {
    dataUpdatedAt?: number | null;
    freshnessMaxAgeSec?: number;
    acknowledgeStale?: boolean;
    generatedAt?: number;
  } = {},
): Promise<{ ok: boolean; message: string; warning?: string; needsStaleAck?: boolean }> {
  void name;
  void analytics;
  void rationale;
  const gate = builderGate({
    hasSelection: legs.length > 0,
    dataUpdatedAt: opts.dataUpdatedAt,
    freshnessMaxAgeSec: opts.freshnessMaxAgeSec,
  });
  if (!gate.ok) return { ok: false, message: gate.reason ?? 'Select a strategy first.' };
  if (gate.warning && !opts.acknowledgeStale) {
    return { ok: false, message: gate.warning, warning: gate.warning, needsStaleAck: true };
  }
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(
        {
          type: 'SEND_TO_BUILDER',
          underlying,
          legs: legs.map((l) => ({
            tradingsymbol: l.tradingsymbol,
            expiry: l.expiry,
            strike: l.strike,
            optionType: l.optionType,
            action: l.action,
            lots: l.lots,
            lotSize: l.lotSize,
            entryPrice: l.entryPrice,
            iv: l.iv,
          })),
        },
        (resp) => {
          if (chrome.runtime.lastError) {
            resolve({
              ok: false,
              message: `Could not reach the extension worker. Open Sensibull Builder manually: ${getSensibullBuilderUrl(underlying)}`,
              warning: gate.warning,
            });
            return;
          }
          if (resp?.ok) {
            resolve({
              ok: true,
              message: resp.message ?? 'Opened Sensibull Builder (manual hand-off; no order placed).',
              warning: gate.warning,
            });
          } else {
            resolve({
              ok: false,
              message: resp?.error ?? `Builder did not open. Open it manually: ${getSensibullBuilderUrl(underlying)}`,
              warning: gate.warning,
            });
          }
        },
      );
    } catch {
      resolve({
        ok: false,
        message: `Open Sensibull Builder manually: ${getSensibullBuilderUrl(underlying)}`,
        warning: gate.warning,
      });
    }
  });
}

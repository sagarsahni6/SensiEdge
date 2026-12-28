import type { UnderlyingMarketState } from '../types/market';

/**
 * Freshness & identity gate (Bundle A #2): stale data is labelled and excluded from winners;
 * identity mismatches are invalid and never silently fused. maxAgeSec <= 0 disables the age check
 * (identity checks still apply).
 */

export interface FreshnessAssessment {
  ok: boolean;
  /** Blocking reasons (empty when ok). */
  reasons: string[];
  warnings: string[];
  chainAgeSec: number | null;
  spotAgeSec: number | null;
  expiry: string | null;
}

export function assessFreshness(
  market: UnderlyingMarketState,
  nowMs: number,
  maxAgeSec: number,
  expiryHint?: string | null,
): FreshnessAssessment {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const expiry =
    expiryHint && market.chains[expiryHint]
      ? expiryHint
      : market.selectedExpiry && market.chains[market.selectedExpiry]
        ? market.selectedExpiry
        : Object.keys(market.chains).sort()[0] ?? null;
  const chain = expiry ? market.chains[expiry] : undefined;

  if (!expiry || !chain) {
    return {
      ok: false,
      reasons: [`No option chain loaded for ${market.underlying}.`],
      warnings,
      chainAgeSec: null,
      spotAgeSec: null,
      expiry,
    };
  }

  // Identity: chain key, chain.expiry and contract identity must agree.
  if (chain.expiry !== expiry) {
    reasons.push(`Chain identity mismatch: key ${expiry} vs chain expiry ${chain.expiry}.`);
  }
  if (market.selectedExpiry && expiryHint && market.selectedExpiry !== expiryHint) {
    warnings.push(
      `Selected expiry ${market.selectedExpiry} differs from requested ${expiryHint}; using ${expiry}.`,
    );
  }
  const sample = [...Object.values(chain.calls), ...Object.values(chain.puts)].slice(0, 40);
  const foreign = sample.find(
    (c) => c.underlying.toUpperCase() !== market.underlying.toUpperCase() || c.expiry !== expiry,
  );
  if (foreign) {
    reasons.push(
      `Cross-symbol/expiry fusion detected: ${foreign.underlying} ${foreign.expiry} contract inside ${market.underlying} ${expiry} chain.`,
    );
  }
  // Metrics identity, when stamped.
  for (const [name, m] of Object.entries(market.metrics)) {
    const sv = m as { underlying?: string; expiry?: string } | undefined;
    if (sv?.underlying && sv.underlying.toUpperCase() !== market.underlying.toUpperCase()) {
      reasons.push(`Metric ${name} belongs to ${sv.underlying}, not ${market.underlying}.`);
    }
    if (sv?.expiry && sv.expiry !== expiry) {
      warnings.push(`Metric ${name} is for expiry ${sv.expiry}, chain is ${expiry}.`);
    }
  }

  const chainAgeSec = chain.updatedAt > 0 ? Math.max(0, (nowMs - chain.updatedAt) / 1000) : null;
  const spotAgeSec =
    market.spotPrice && market.spotPrice.updatedAt > 0
      ? Math.max(0, (nowMs - market.spotPrice.updatedAt) / 1000)
      : null;

  if (maxAgeSec > 0) {
    if (chainAgeSec === null) reasons.push('Chain timestamp missing — freshness unverifiable.');
    else if (chainAgeSec > maxAgeSec)
      reasons.push(
        `Stale chain: ${Math.round(chainAgeSec)}s old (limit ${maxAgeSec}s). Refresh the Sensibull tab.`,
      );
    if (spotAgeSec !== null && spotAgeSec > maxAgeSec * 2) {
      warnings.push(`Spot is ${Math.round(spotAgeSec)}s old.`);
    }
  }

  return { ok: reasons.length === 0, reasons, warnings, chainAgeSec, spotAgeSec, expiry };
}

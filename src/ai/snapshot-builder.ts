import type { JournalEntry } from '../engine/journal';
import { calibrationReport, computeJournalStats } from '../engine/journal';
import type { UnderlyingMarketState } from '../types/market';
import type { OpportunityRow, SavedOpportunity } from '../ui/utils/opportunities';
import { redactSecrets, type AiFeature, type AiSnapshot } from './types';

function safeIso(ts: number | null | undefined): string | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(ts) > 8.64e15) return null;
  return new Date(ts).toISOString();
}

const round = (v: number | null | undefined, digits = 2): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(digits)) : null;

export function candidateSummary(row: OpportunityRow): Record<string, unknown> {
  const s = row.strategy;
  const a = s.analytics;
  return {
    id: row.id,
    symbol: row.symbol,
    strategy: s.name,
    family: s.family,
    category: s.category,
    expiry: row.expiry,
    regime: row.regimeLabel,
    stale: row.stale,
    data_age_sec: row.dataUpdatedAt === null ? null : Math.max(0, Math.round((Date.now() - row.dataUpdatedAt) / 1000)),
    balanced_score: round(row.breakdown.total, 1),
    factor_scores: row.factors,
    winner_categories: row.winnerCategories,
    legs: s.legs.map((l) => ({
      action: l.action,
      option_type: l.optionType,
      strike: l.strike,
      expiry: l.expiry,
      lots: l.lots,
      lot_size: l.lotSize,
      entry_price: round(l.entryPrice),
      bid: round(l.bid),
      ask: round(l.ask),
      price_source: l.priceSource ?? 'LTP',
      iv_pct: round(l.iv * 100),
      iv_source: l.ivSource ?? a.ivSource,
      oi: l.oi ?? null,
      volume: l.volume ?? null,
    })),
    metrics: {
      pop_pct: round(a.popPct, 1),
      pop_model: a.popModelLabel,
      pop_confidence: a.popConfidence,
      data_quality: a.dataQuality,
      reward_risk: round(a.riskReward, 3),
      reward_risk_label: a.rewardRiskLabel,
      expected_value_inr: round(a.expectedValue, 0),
      roi_pct: round(a.roiPct, 2),
      expected_roi_pct: round(a.expectedRoiPct, 2),
      roi_denominator_inr: round(a.roiDenominator, 0),
      roi_denominator_label: a.roiDenominatorLabel,
      max_profit_inr: round(a.maxProfit, 0),
      max_loss_inr: round(a.maxLoss, 0),
      unlimited_profit: a.isUnlimitedProfit,
      unlimited_loss: a.isUnlimitedLoss,
      net_premium_inr: round(a.netPremium, 0),
      breakevens: a.breakevens.map((x) => round(x, 1)),
      margin_estimate_inr: round(a.margin.estimated, 0),
      margin_source: a.margin.source,
      charges_inr: round(a.charges.total, 0),
      liquidity_score: round(a.liquidityScore, 1),
      quote_quality: a.quoteQuality,
      days_to_expiry: a.daysToEvalExpiry,
      greeks: {
        delta: round(a.netGreeks.delta, 3),
        gamma: round(a.netGreeks.gamma, 5),
        theta: round(a.netGreeks.theta, 2),
        vega: round(a.netGreeks.vega, 2),
      },
      assumptions: a.popAssumptions,
      limitations: a.popLimitations,
    },
    rationale: s.rationale,
  };
}

function candidateFacts(row: OpportunityRow): Record<string, number | null> {
  const a = row.strategy.analytics;
  return {
    popPct: round(a.popPct, 1),
    roiPct: round(a.roiPct, 2),
    balancedScore: round(row.breakdown.total, 1),
    expectedValue: round(a.expectedValue, 0),
    maxLoss: round(a.maxLoss, 0),
    maxProfit: round(a.maxProfit, 0),
  };
}

function base(
  feature: AiFeature,
  title: string,
  data: Record<string, unknown>,
  opts: {
    dataUpdatedAt?: number | null;
    stale?: boolean;
    numericFacts?: Record<string, number | null>;
    untrustedText?: string;
    question?: string;
  } = {},
): AiSnapshot {
  return {
    version: 1,
    feature,
    title,
    createdAt: Date.now(),
    dataUpdatedAt: opts.dataUpdatedAt ?? null,
    stale: opts.stale ?? false,
    data,
    numericFacts: opts.numericFacts ?? {},
    untrustedText: opts.untrustedText,
    question: opts.question,
  };
}

export function strategySnapshot(
  row: OpportunityRow,
  feature: 'strategy-explainer' | 'strategy-critic' | 'multi-agent-review',
): AiSnapshot {
  return base(feature, `${row.symbol} ${row.strategy.name}`, { candidate: candidateSummary(row) }, {
    dataUpdatedAt: row.dataUpdatedAt,
    stale: row.stale,
    numericFacts: candidateFacts(row),
  });
}

export function compareSnapshot(rows: OpportunityRow[]): AiSnapshot {
  const selected = rows.slice(0, 4);
  return base('compare', `Compare ${selected.length} strategies`, {
    candidates: selected.map(candidateSummary),
  }, {
    dataUpdatedAt: selected.reduce<number | null>(
      (min, r) => (r.dataUpdatedAt === null ? min : min === null ? r.dataUpdatedAt : Math.min(min, r.dataUpdatedAt)),
      null,
    ),
    stale: selected.some((r) => r.stale),
    numericFacts: selected[0] ? candidateFacts(selected[0]) : {},
  });
}

export function savedCompareSnapshot(saved: SavedOpportunity[]): AiSnapshot {
  const selected = saved.slice(0, 4);
  return base('compare', `Compare ${selected.length} saved strategies`, {
    candidates: selected.map((s) => ({
      id: s.id,
      symbol: s.symbol,
      strategy: s.name,
      family: s.family,
      expiry: s.expiry,
      regime: s.regimeLabel,
      legs: s.legs.map((l) => ({
        action: l.action, option_type: l.optionType, strike: l.strike, expiry: l.expiry,
        lots: l.lots, lot_size: l.lotSize, entry_price: round(l.entryPrice),
      })),
      metrics: s.metrics,
      balanced_score: s.breakdown.total,
      factor_scores: {
        pop: s.breakdown.pop, rewardRisk: s.breakdown.rewardRisk,
        expectedValue: s.breakdown.expectedValue, roi: s.breakdown.roi,
        regimeFit: s.breakdown.regimeFit, liquidity: s.breakdown.liquidity,
        historicalAccuracy: s.breakdown.historicalAccuracy,
      },
      assumptions: s.assumptions,
      limitations: s.limitations,
      rationale: s.rationale,
    })),
  }, {
    dataUpdatedAt: selected.reduce<number | null>(
      (min, s) => (s.dataUpdatedAt === null ? min : min === null ? s.dataUpdatedAt : Math.min(min, s.dataUpdatedAt)),
      null,
    ),
    stale: selected.some((s) => s.dataUpdatedAt === null || Date.now() - s.dataUpdatedAt > 30_000),
  });
}

export function marketSummary(market: UnderlyingMarketState | null): Record<string, unknown> {
  if (!market) return { available: false };
  const chain = market.selectedExpiry ? market.chains[market.selectedExpiry] : undefined;
  const m = market.metrics;
  const walls = [...market.oiProfile]
    .sort((a, b) => b.callOi + b.putOi - (a.callOi + a.putOi))
    .slice(0, 5)
    .map((p) => ({
      strike: p.strike, call_oi: p.callOi, put_oi: p.putOi,
      call_oi_change: p.callOiChange, put_oi_change: p.putOiChange,
    }));
  return {
    available: true,
    symbol: market.underlying,
    is_index: market.isIndex,
    spot: round(market.spotPrice?.value),
    spot_change_pct: round(market.spotChangePct?.value),
    selected_expiry: market.selectedExpiry,
    available_expiries: market.availableExpiries.slice(0, 8),
    futures_price: round(chain?.futurePrice),
    atm_strike: chain?.atmStrike ?? null,
    atm_iv_pct: chain?.atmIv === null || chain?.atmIv === undefined ? null : round(chain.atmIv * 100),
    pcr: round(m.pcr?.value, 3),
    max_pain: round(m.maxPain?.value, 0),
    ivp: round(m.ivp?.value, 1),
    option_iv_pct: round(m.optionIv?.value),
    india_vix: round(m.indiaVix?.value),
    total_call_oi: m.totalCallOi?.value ?? null,
    total_put_oi: m.totalPutOi?.value ?? null,
    call_oi_change: m.callOiChange?.value ?? null,
    put_oi_change: m.putOiChange?.value ?? null,
    atm_straddle: round(m.atmStraddleLtp?.value),
    top_oi_strikes: walls,
    last_updated_at: safeIso(market.lastUpdatedAt),
  };
}

export function marketBriefSnapshot(args: {
  market: UnderlyingMarketState | null;
  regimeLabel: string;
  rows: OpportunityRow[];
  configuredCount: number;
  scannedCount: number;
  staleCount: number;
}): AiSnapshot {
  const top = args.rows.slice(0, 8);
  return base('market-brief', 'SensiEdge market brief', {
    active_market: marketSummary(args.market),
    regime: args.regimeLabel,
    universe: {
      configured_count: args.configuredCount,
      scanned_count: args.scannedCount,
      stale_count: args.staleCount,
      valid_strategy_count: args.rows.length,
    },
    top_candidates: top.map(candidateSummary),
  }, {
    dataUpdatedAt: args.market?.lastUpdatedAt ?? top[0]?.dataUpdatedAt ?? null,
    stale: top.length > 0 && top.every((r) => r.stale),
    numericFacts: top[0] ? candidateFacts(top[0]) : {},
  });
}

export function askSnapshot(args: {
  question: string;
  market: UnderlyingMarketState | null;
  regimeLabel: string;
  rows: OpportunityRow[];
}): AiSnapshot {
  const brief = marketBriefSnapshot({
    market: args.market,
    regimeLabel: args.regimeLabel,
    rows: args.rows,
    configuredCount: 0,
    scannedCount: 0,
    staleCount: args.rows.filter((r) => r.stale).length,
  });
  return { ...brief, feature: 'ask', title: 'Ask SensiEdge', question: args.question.slice(0, 1000) };
}

export function journalCoachSnapshot(entries: JournalEntry[]): AiSnapshot {
  const stats = computeJournalStats(entries);
  const calibration = calibrationReport(entries);
  return base('journal-coach', 'Journal coach', {
    open_count: stats.openCount,
    closed_count: stats.closedCount,
    overall: stats.overall,
    by_family: stats.byFamily.slice(0, 10),
    by_symbol: stats.bySymbol.slice(0, 10),
    by_regime: stats.byRegime.slice(0, 10),
    by_pop_bucket: stats.byPopBucket,
    calibration_sufficient: calibration.sufficient,
    calibration_note: calibration.note,
  }, {
    dataUpdatedAt: entries.reduce<number | null>((max, e) => Math.max(max ?? 0, e.closedTs ?? e.ts), null),
    stale: false,
  });
}

export function backtestSnapshot(summary: Record<string, unknown>, modeLabel: string): AiSnapshot {
  return base('backtest-analyst', 'Backtest analyst', {
    mode: modeLabel,
    summary,
    limitation:
      modeLabel.toLowerCase().includes('approximation')
        ? 'Spot/ATM-IV approximation — not a genuine options backtest.'
        : 'Historical-chain result depends on imported file honesty, costs and slippage assumptions.',
  });
}

export function eventNotesSnapshot(notes: string, market: UnderlyingMarketState | null): AiSnapshot {
  return base('event-notes', 'Event notes extraction', {
    active_market: marketSummary(market),
    note_length: notes.length,
  }, {
    dataUpdatedAt: market?.lastUpdatedAt ?? null,
    untrustedText: notes.slice(0, 20_000),
  });
}

/** Exact minimized payload preview shown before sending. */
export function payloadPreview(snapshot: AiSnapshot): string {
  return JSON.stringify(
    {
      feature: snapshot.feature,
      title: snapshot.title,
      stale: snapshot.stale,
      data_updated_at: safeIso(snapshot.dataUpdatedAt),
      data: snapshot.data,
      numeric_facts: snapshot.numericFacts,
      question: snapshot.question ? redactSecrets(snapshot.question) : null,
      untrusted_text: snapshot.untrustedText ? redactSecrets(snapshot.untrustedText).slice(0, 2000) : null,
      untrusted_text_length: snapshot.untrustedText?.length ?? 0,
      excluded: ['cookies', 'session tokens', 'device ID', 'account identity', 'positions', 'full raw option chains'],
    },
    null,
    2,
  );
}

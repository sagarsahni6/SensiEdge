import type { IntradaySnapshotRow, UnderlyingMarketState } from '../types/market';
import { liveStatus } from './realtime';

/**
 * Smart alerts (Tier 3 #14): wall break, IV spike, stale feed.
 * Notification-only market alerts; they never gate recommendations or Builder.
 * Telegram intentionally skipped: a bot token in extension storage
 * would be readable by any extension-page XSS and adds third-party
 * egress, breaking the local-only promise. Chrome notifications only.
 */

export interface SmartAlert {
  key: string;
  title: string;
  message: string;
  level: 'INFO' | 'WARN' | 'CRITICAL';
}

export function evaluateSmartAlerts(
  m: UnderlyingMarketState,
  snapshots: IntradaySnapshotRow[] = [],
  nowMs = Date.now(),
  freshnessMaxAgeSec = 30,
): SmartAlert[] {
  const alerts: SmartAlert[] = [];
  const spot = m.spotPrice?.value ?? 0;
  const live = liveStatus(m, nowMs, freshnessMaxAgeSec);
  if (live.status === 'STALE') {
    alerts.push({
      key: `stale-${m.underlying}`,
      title: `SensiEdge STALE ${m.underlying}`,
      message: live.label,
      level: 'WARN',
    });
  }
  const rows = snapshots
    .filter((r) => r.underlying.toUpperCase() === m.underlying.toUpperCase() && Number.isFinite(r.ts))
    .filter((r) => nowMs - r.ts <= 30 * 60_000)
    .sort((a, b) => a.ts - b.ts);
  const prev = rows[rows.length - 2];
  const last = rows[rows.length - 1];
  if (spot > 0 && prev) {
    if (prev.callWallStrike && prev.spot <= prev.callWallStrike && spot > prev.callWallStrike) {
      alerts.push({
        key: `wall-break-call-${m.underlying}-${prev.callWallStrike}`,
        title: `Wall break ${m.underlying}`,
        message: `Spot ${Math.round(spot)} broke call wall ${prev.callWallStrike} — upside gamma squeeze risk; review undefined-risk labels before any manual decision.`,
        level: 'CRITICAL',
      });
    }
    if (prev.putWallStrike && prev.spot >= prev.putWallStrike && spot < prev.putWallStrike) {
      alerts.push({
        key: `wall-break-put-${m.underlying}-${prev.putWallStrike}`,
        title: `Wall break ${m.underlying}`,
        message: `Spot ${Math.round(spot)} broke put wall ${prev.putWallStrike} — downside acceleration risk; review undefined-risk labels before any manual decision.`,
        level: 'CRITICAL',
      });
    }
  }
  if (prev?.atmIv != null && last?.atmIv != null && last.atmIv - prev.atmIv >= 2) {
    alerts.push({
      key: `iv-spike-${m.underlying}-${Math.round(last.ts / 300_000)}`,
      title: `IV spike ${m.underlying}`,
      message: `ATM IV ${prev.atmIv}% → ${last.atmIv}% (+${(last.atmIv - prev.atmIv).toFixed(1)}pts) — volatility expansion; review regime fit and data freshness.`,
      level: 'WARN',
    });
  }
  return alerts;
}

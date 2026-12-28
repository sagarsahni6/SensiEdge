# SensiEdge Production-Grade Upgrade — Implementation Plan

Branch `feat/production-grade-upgrade` from `1c9e7e3`. Local commits only; no
push, PR, or merge without Sagar approval. Preserve Sagar's binary WS codec,
token-based chain API, overlay sync, and scan auto-open fixes.

## Product contract

Decision-support only. No automated trading, broker execution, automatic risk
engine, position sizing, Kelly, risk-of-ruin, automated exit management, basket
execution, kill switch, capital/max-loss rejection filters, or hidden risk
thresholds. Maximum loss is display only; undefined/unbounded risk is labelled,
not silently excluded. POP, Reward:Risk, EV, and ROI are required with explicit
conventions/denominators. Balanced weights default POP 25 / R:R 20 / EV 20 /
ROI 10 / regime fit 10 / liquidity 10 / historical accuracy 5, configurable and
normalized to 100. Universe is all configured indices + F&O stocks discovered
dynamically with actual count shown. Continuous managed multi-tab scanning uses
the authenticated Sensibull session, pool default 8 adjustable 8–12, never
closes/interferes with unrelated tabs, respects auth/CAPTCHA/rate limits, and
reports unavailable fields honestly. Light theme only. Floating dock and
auto-open are integrated with the managed scanner. Local-first storage,
minimum permissions, no credential storage/transmission, no third-party
egress, no unsafe eval.

## Shared contracts

- **Universe:** configured indices/stocks are data, deduplicated/normalized;
  actual configured/scanned/stale/failed counts are derived, never hardcoded.
- **Scanner state:** `idle|running|paused|stopping|error|auth_required`;
  per-symbol `pending|scanning|ok|stale|failed|skipped|unavailable` with
  timestamps/reason/next refresh; managed-tab registry distinguishes managed
  vs user tabs; persisted recovery after MV3 restart.
- **Opportunity:** symbol, strategy/family, expiry, legs, POP + model/
  confidence/data quality/timestamp/assumptions/limitations, R:R convention,
  distribution EV after reliable costs, ROI + denominator, balanced score +
  factor breakdown + weights used, max profit/loss incl. undefined labels,
  regime + fit, liquidity/spread, data confidence/freshness, recommendation
  timestamp, winner-category tags.
- **Ranking:** one balanced module for single-symbol and universe ranking.
  Missing factor data is excluded and remaining weights renormalized with a
  label; never substitute an arbitrary high score. Tie-breakers: data quality
  → model confidence → quote quality → expected net P&L. Dedupe by symbol,
  expiry, family, and normalized legs.
- **Winners:** Best Overall, Highest POP, Best Reward-to-Risk, Highest EV,
  Best ROI, Best Market Fit, Best Liquidity are selected independently from the
  full evaluated eligible set. Never fabricate a Top 5.

## Phases

1. **Audit docs first:** `AUDIT_REPORT.md`, `EXISTING_ARCHITECTURE.md`,
   `IMPLEMENTATION_PLAN.md`, `DATA_FLOW.md`, `SECURITY_REVIEW.md`; commit
   before code changes.
2. **Architecture/scanner/security:** universe discovery; service-worker
   managed pool/controller; extraction validation; identity/freshness/versioned
   snapshots; change detection/debounce/cache/backoff/concurrency/error
   isolation/recovery/eviction; sender/message/schema validation; request
   governor; overlay/auto-open integration.
3. **Market intelligence:** strong bullish/bullish/neutral/bearish/strong
   bearish/high-volatility/vol-expansion/vol-contraction/unclear regimes with
   reasons, conflicting signals, uncertainty, PCR/MaxPain/GEX caveats; regime
   is fit score/warning, not a family block.
4. **Strategy generator:** long/short straddle/strangle, iron condor/butterfly,
   butterflies, broken-wing variants, all verticals, long call/put, ratios,
   calendars/diagonals/double calendar, jade/reverse-jade/backspreads and other
   existing families; multiple strike combinations; contract/expiry/strike/
   quantity/lot/leg validation; disclosed bounded candidate budget/pruning;
   dedupe.
5. **POP/metrics:** risk-neutral/lognormal/distribution complete-payoff POP;
   historical calibration only with sufficient data; multi-expiry horizon
   labelled; R:R, distribution EV incl. costs where reliable, ROI denominator,
   structural extremes, breakevens, premium, expected P&L/ROI, Greeks,
   liquidity/spread/DTE, theoretical vs executable distinction.
6. **Ranking/winners:** documented normalization and transforms, comparable
   metrics, missing-data/freshness handling, duplicate prevention, factor and
   overall scores, configurable weights, specified tie-breakers, independent
   categories.
7. **Backtest/calibration:** historical option-chain import/use where feasible;
   walk-forward/out-of-sample, costs/slippage, predicted vs realized, Brier/
   calibration error/POP buckets/by strategy/symbol/regime; spot/ATM-IV
   approximation labelled not a genuine options backtest; insufficient-data
   gates.
8. **Dashboard/side panel:** scanner/market status, configured/scanned/stale
   counts, managed tabs, last/next refresh, regime, valid count, top
   opportunity; 15-column opportunity table; detail legs/metrics/model/regime/
   freshness/assumptions; filters/sorting; start/stop/pause/resume/refresh
   symbol/open Sensibull/chain/chart/save/compare/export CSV/configure weights;
   timestamped recommendations; manual Builder with freshness warning.
9. **Settings/performance/security:** versioned settings/migration, draft-commit
   numeric inputs, bounded rendering/recompute, redacted logging, numeric/DOM
   validation, sender/message validation, accessibility.
10. **Removal:** delete/decouple risk/sizing/exit/basket/target-capital/kill
    code, UI, storage, messages, and tied tests; document any retained
    non-risk module. Maximum-loss display remains.
11. **Tests/docs/build:** POP/metrics/ranking/scanner/tab/failure/timeout/stale/
    SW-restart/pause-resume/partial-recovery/dashboard filter-sort-export-
    compare/security/math tests; component/DOM/integration where feasible; E2E
    only if environment supports it, otherwise state what did not run. Strict
    TS, typecheck, full tests, build; lint only if configured without
    unnecessary dependencies, otherwise report no lint script. `TEST_REPORT.md`,
    README, and `SensiEdge-production-build-2026-12-28.zip` with verified
    manifest/dist contents.

## Verification and honesty gates

- Report exact branch/commit/suite/passed/failed/skipped/total/environment and
  unrun suites in the same paragraph as any test count.
- Do not claim live Sensibull integration or production readiness without
  verification in Sagar's authenticated Chrome.
- If a criterion cannot be met honestly, report the gap rather than creating
  placeholders or fake data.

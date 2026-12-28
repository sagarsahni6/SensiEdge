# SensiEdge Production-Grade Upgrade — Audit Report

Baseline: `feat/production-grade-upgrade` from `origin/main` `1c9e7e3`
(Sagar's 2026-12-26 binary WS codec, token-based chain API, overlay sync,
scan auto-open; parent `451c241`). Audit completed before production-upgrade
code changes. Three independent read-only clusters audited architecture/scanner/
security, engine/metrics/ranking, and UI/tests/removal.

## Baseline health (2026-12-28, local sandbox)

- 133 tracked files (84 TS, 32 TSX), about 26,063 LOC in
  TS/TSX/CSS/MJS/JSON/MD; MIT licence.
- Configured default universe is dynamic data: 6 indices + 50 F&O stocks = 56
  symbols at baseline. Product code must show the actual configured count and
  must not hardcode 56.
- TypeScript strict mode is enabled, including `noUnusedLocals` and
  `noUnusedParameters`.
- Typecheck green; production build green (ECharts UI chunk >500 kB warning).
- Vitest on `1c9e7e3`: **102 passed / 3 skipped, 105 total, 22 files**.
  Skipped: three local-only real Sensibull DOM fixture tests in
  `src/tests/dom-parsers.test.ts`, gated on saved HTML fixtures absent from
  repo/CI. Prior local basis `8a72840` was 96 passed / 3 skipped, 99 total,
  21 files; it is not the baseline for this upgrade.
- CI `.github/workflows/ci.yml`: `npm ci` → typecheck → test → build → upload
  `dist`; no `continue-on-error`. No lint script/configuration.
- Secret-pattern scan: no working-tree hits and no high-confidence history
  matches for AWS/GitHub/OpenAI/NVIDIA/private-key patterns. No values are
  recorded in this report.

## Executive verdict

The capture and pricing foundations are real: binary WS codec, token-based
chain fetch, auto-open planner, Black-76/Greeks, complete-payoff POP/EV
integration, structural unlimited-risk detection, executable bid/ask pricing,
light-theme-only UI, and honest stale labels in several places should be kept.

It is not yet the specified product. Scanning is sequential and UI-owned, not a
continuous service-worker managed pool. Cross-symbol partial ticks can be fused
into the wrong chain, and DOM re-parsing can renew freshness on frozen data.
Long call/long put are missing, several families are narrower than their names,
and ranking layers hide capital/defined-risk/opportunity exclusions. The score
does not implement POP 25 / R:R 20 / EV 20 / ROI 10 / regime 10 / liquidity 10 /
history 5, weights are not configurable in UI, ROI denominators penalise debit
and calendar structures, and null R:R/ROM can render as infinity. The dashboard
is a single-symbol workbench clone rather than a live opportunity dashboard.
Risk/sizing/Kelly/ruin/exit/basket/target-capital/kill-switch surfaces remain
woven through recommendations and UI.

## Findings by cluster

### A. Architecture, scanner, security — 3 Critical, 11 High, 14 Medium, 8 Low

Critical:

- **A-01 Cross-symbol fusion (`incorrect`/`broken`)**:
  `src/content/parsers/api-normalizer.ts` stamps multi-underlying
  `quotes_v2`/`ws_quote_batch`/`ws_message` partials with the last-seen symbol;
  `src/background/state-hub.ts` applies every partial without checking
  `pc.underlying`. Fix: group by underlying and defence-in-depth skip mismatch
  in hub; mixed-symbol regression test.
- **A-02 No managed scanner pool (`incomplete`/`broken`)**:
  `src/ui/components/ScannerView.tsx` owns a sequential loop that dies on
  unmount/panel close. Rotate mode uses three page tabs; keep-separate can open
  unbounded tabs (56×3 possible, confirm-only above 12). No default-8,
  adjustable 8–12 pool, worker health, queue, affinity, pause/resume, or MV3
  recovery. Fix: service-worker scanner controller + managed tab pool.
- **A-03 Freshness renewal (`incorrect`/`stale`)**: bridge DOM re-parse and
  hub `updatedAt=max` renew chain age even when merges are rejected; quote and
  exchange timestamps are discarded. Fix: separate data/receipt timestamps,
  content-change detection, only advance freshness on actual accepted change,
  stamp metrics identity.

High: MAIN↔bridge nonce is page-observable and cannot authenticate page
scripts; `INGEST` lacks sender-host/schema/size validation and bridge runs on
`file:///*Sensibull*.html`; Builder redirect URL is opened unchecked;
active-fetch allowlist is not end-anchored; selected expiry is
last-writer-wins; identity defaults invent NIFTY/today; contract identity is
not verified against metacache; no 401/403/429/`Retry-After` governor and
broker-guessing multiplies requests; MV3 port/hydrate/tab-registry recovery is
incomplete; hub never evicts expired data and full-snapshot persistence can
silently exceed session quota; decision-support-only violations remain wired.

Medium/low: scanner cache/routing defects, `GET_STATE` amplification, overlay
polling and Dexie query frequency, full-snapshot broadcast cloning, port/bridge
sender validation gaps, duplicate metacache/host/symbol/freshness logic,
auto-open consent/defaults, WS packet 5/7 waste and decompression cap, DOM
identity/lot-size fragility, file-bridge surface, permission minimisation,
blocked-strike schema risk, wrong-symbol tab fallback, double-scan races,
layered timeouts, test gaps, stale README claims.

### B. Engine, metrics, ranking

Critical/high:

- 24 families exist; **long call and long put are missing**, and default
  `minLegs: 2` would block them. Reverse jade, put butterfly, and both
  backspreads are default-deselected. Broken-wing is call-only; straddles are
  ATM-only; ratios 1:2 only; diagonals have three shapes; jade-lizard
  no-upside-risk condition is not checked/labelled.
- Global ranking is defined-risk-only with a hidden 3%-of-capital max-loss
  budget and opportunity ≥55 gate. Advisor kill switch, event stripping,
  profile gates, and NO-TRADE zero-card behaviour hide candidates. Target
  solver and playbooks embed capital/POP/R:R filters.
- Null R:R/ROM renders `∞`, including finite-profit/unlimited-loss structures.
- Margin estimator assigns width-based margin to debit/calendar structures;
  worked examples show ROI understated about 5–17×. ROI denominator must be
  defined max loss or a labelled margin estimate, unavailable if neither.
- Score is POP/ROM-EV/OI-safety/Greeks/liquidity, not the specified balanced
  weights; it triple-counts correlated quantities and invents constants for
  unlimited cases. Global ranking counts POP/EV/liquidity again. Winner
  categories are sequential picks from a truncated pool, not independent.
- Roll simulator EV double-counts premium/charges. Backtest invents payoff
  shape/charges and is not a genuine options backtest. Spot/forward variable
  confusion, unchecked implied-PDF mean, entry-price charge basis, fabricated
  IV/liquidity/gamma/bias values, and probability language for heuristics need
  correction or explicit unavailable/assumption labels.

What works: Black-76/Greeks/IV solver, complete-payoff POP, distribution EV
(not POP × max profit), PV adjustment, structural unlimited detection,
executable pricing when quotes exist, journal minimum-sample discipline.

### C. UI, tests, removal

P0: no live dashboard/status header/opportunity table; scanner state is
component-local; three inconsistent rankings and no weights editor; capital
changes Top-5 membership and undefined risk is excluded; Solver and Exit &
Risk are core navigation; alerts-pause is conflated with kill switch and gates
verdict/Builder across App, FloatingDock, overlay, and service worker.

P1: no scanner pause/resume/next refresh; stale honesty absent per universe
row; clickable div/tr cards are keyboard-inaccessible; labels are not
associated; ARIA tabs lack tab pattern; canvas charts lack text alternatives;
persistence is fragmented/unversioned; Builder bridge silently overwrites
clipboard with inconsistent gating; notifications duplicate and lack a centre.

Tests/build: zero component/UI/store/overlay tests except light-theme source
guard; DOM fixture skips never run in CI; strict TS is strong but lint absent;
CI lacks lint/coverage/bundle/skip/manifest guards; full ECharts imports and
static view imports create bundle risk. Real extension E2E is not feasible in
this sandbox without Chromium/Playwright; jsdom component tests are feasible,
and live Sensibull verification remains Sagar's authenticated Chrome.

## Removal/decouple inventory

Delete or rewrite: position sizer, risk heat, exit manager, basket execution,
target solver, order slicing/freeze quantities, SolverView, ExitRiskView,
capital/Kelly/limits/freeze/Positions settings, sizing/exit strips, basket
plan/Zerodha basket CSV, kill-switch/alerts-pause gating, store
`sizingConfig`/`freezeQtyMap`, ProfitSettings risk fields, related storage
keys, service-worker toggle-alerts-pause and Positions kind, tied tests.
Advisor/global ranking/overlay gate/exports are rewrites. Maximum-loss display,
undefined-risk labels, margin source labels, charges, POP model labels,
freshness/liquidity information, and manual Builder hand-off with freshness
warning remain decision support.

## Fix/gap mapping

1. Identity/freshness/security boundaries before trusting pool-scale ranking.
2. Service-worker managed scanner, universe discovery, governor/backoff,
   persisted recovery, eviction, status protocol.
3. Complete generator breadth and validation with disclosed candidate budget.
4. POP/metrics metadata, ROI/R:R conventions, liquidity/confidence honesty.
5. Single balanced ranking, configurable normalized weights, independent
   winner categories, no hidden exclusions.
6. Market intelligence/regime fit with reasons/conflicts/uncertainty and
   PCR/MaxPain/GEX caveats.
7. Calibration/backtest honesty and historical chain import where feasible.
8. Live dashboard/side panel, filters/sorting/save/compare/export/weights,
   accessibility and timestamp honesty.
9. Removal pass and legacy-storage migration.
10. Tests, README/TEST_REPORT, production zip, live-verification gap stated.

No live Sensibull or production-readiness claim is made from this audit.

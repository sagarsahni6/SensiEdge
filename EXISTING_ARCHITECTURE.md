# SensiEdge — Existing Architecture at `1c9e7e3`

## Surfaces and build

- Manifest V3 Chrome extension: side panel (`sidepanel.html`), dashboard tab
  (`dashboard.html`), module service worker, and three content scripts.
- Permissions: `sidePanel`, `storage`, `tabs`, `notifications`.
- Host permissions: `web`, `oxide`, and `portal` Sensibull plus Zerodha, Angel,
  Upstox, and ICICI Sensibull subdomains.
- Content scripts: MAIN-world `main-tap.js` at `document_start`; isolated
  `bridge.js` and `overlay.js` at `document_idle`. Baseline bridge also matches
  `file:///*Sensibull*.html`, a production surface to remove/gate.
- Build: `scripts/build-ext.mjs` runs Vite builds for UI/worker, IIFE bundles
  for main-tap/bridge/overlay, and an ES service worker.
- Stack: React 19, Zustand, Dexie/IndexedDB, ECharts, lucide-react, strict
  TypeScript, Vitest/jsdom.
- CSP for extension pages: `script-src 'self'; object-src 'self'`; no
  `web_accessible_resources`, `externally_connectable`, `alarms`, or
  `offscreen` at baseline.

## Component map

| Component | Files | Existing role |
|---|---|---|
| MAIN tap | `src/content/main-tap.ts` | Patches fetch/XHR/WebSocket, passive capture of allowlisted oxide endpoints, binary WS decode, metacache index, active scan/margin/blocked/Builder/allowlisted fetch commands |
| WS codec | `src/content/ws-codec.ts` | Bounds-checked wsrelay quote/batch/chain/stats/ping decoding, gzip/zlib chain frames, depth extraction |
| Bridge | `src/content/bridge.ts` | Normalizes tap messages, DOM fallback parse, relays `INGEST`, forwards commands with request IDs/timeouts |
| Normalizer | `src/content/parsers/api-normalizer.ts` | Converts endpoint/WS payloads to ingest events: metacache, chains, expiries, margin, positions, quotes, OI, blocked strikes |
| DOM parsers | `src/content/parsers/dom-*.ts`, `utils.ts`, `page-router.ts` | Option-chain/live-chart/OI/extras fallback extraction and page identity heuristics |
| Overlay | `src/content/overlay.ts` | Closed Shadow DOM floating dock on Sensibull pages; polls status and sends validated actions |
| Service worker | `src/background/service-worker.ts` | Hub owner, UI port broadcast, session persistence, auto-open executor, command router, Dexie writes, overlay actions |
| State hub | `src/background/state-hub.ts` | Multi-tab per-symbol fusion, source priority, stale guards, tab health, hydrate/snapshot |
| Auto-open | `src/engine/auto-open.ts` | Pure planner for exact tab reuse, managed rotation, cooldowns, URL allowlist, dedupe; Builder never planned |
| Snapshot DB | `src/background/snapshot-db.ts` | Dexie snapshots, blast signals, journal |
| Engine | `src/engine/*.ts` | Templates/generator, Black-76, payoff/POP/EV, margin/charges, advisor/global ranking, regime/bias/gamma/edge, journal/backtest, plus risk/sizing/exit/basket/target modules slated for removal |
| UI/store | `src/ui/App.tsx`, components, `src/store/useAppStore.ts` | Shared side-panel/dashboard app, Zustand store, settings/watchlist persistence, ScannerView-owned scan loop, FloatingDock |

## Existing strengths to preserve

- Binary WS codec and token-based chain API from `1c9e7e3`.
- Auto-open planner's exact reuse, managed-tab rotation, cooldowns, URL
  allowlist, and never-hijack-user-tabs rule.
- Overlay Shadow DOM isolation and honest unavailable state.
- Sender gating concept for privileged commands; no credential/cookie reading;
  no third-party egress; CSP locked to self.
- Fusion stale guards and source priority, once identity/freshness defects are
  fixed.
- Black-76/Greeks/IV solver, complete-payoff POP/EV, structural unlimited-risk
  detection, executable bid/ask pricing.
- Light-theme-only UI and guard test; 1-base-lot comparison convention.

## Architectural gaps

- Scanner orchestration is UI-owned and sequential; no service-worker pool,
  queue, worker health, pause/resume, governor, or restart recovery.
- Identity can default to NIFTY/today, selected expiry is last-writer-wins,
  partials can cross symbols, and freshness can renew on re-parse.
- Hub does not evict expired expiries/symbols; full snapshots are broadcast and
  persisted, creating quota/performance risk at universe scale.
- Ranking is split across generator score, advisor profiles, opportunity score,
  and global norm score with hidden exclusions.
- Dashboard duplicates the single-symbol workbench instead of presenting
  scanner status and a universe opportunity table.
- Persistence is fragmented across settings/prefs/dock/scan/alert keys without
  a versioned migration/validation layer.
- Risk/sizing/exit/basket/target/kill-switch modules are coupled to
  recommendations, settings, overlay, and service worker.

## Target architecture for this upgrade

Keep capture, codec, token chain fetch, auto-open planner, pricing/payoff core,
overlay, and light UI. Add a service-worker-owned managed scanner controller,
shared identity/freshness/security validation, market-intelligence/regime fit,
complete candidate generation with disclosed budget, POP/metrics metadata, one
balanced ranking module, independent winner categories, calibration/backtest
honesty, and a live dashboard/side-panel opportunity workflow. Remove the
risk/execution pipeline rather than rewriting working capture/pricing modules.

# SensiEdge Production Upgrade — Test Report

Date: 2026-12-28 (IST)
Branch: `feat/production-grade-upgrade`
Code commit tested: `f9eaf5d` (docs: decision-support README and scanner config wiring), on top of integration merges of scanner (`5cf3006`), engine (`7ebac9c`, `ae5ab2c`) and UI (`26b220d`) tracks, from baseline `origin/main` `1c9e7e3`.
Environment: local Linux sandbox, Node/Vite 6.4.6, Vitest 3.2.7, TypeScript strict (`strict`, `noUnusedLocals`, `noUnusedParameters`).

## Results

| Check | Command | Result |
|---|---|---|
| Typecheck | `npm run typecheck` | Pass, 0 errors |
| Full test suite | `npm test` | **142 passed / 3 skipped / 145 total, 25 files passed** |
| Production build | `npm run build` | Pass; unpacked extension in `dist/` |
| Lint | — | No lint script configured in `package.json`; not run, no dependency added |
| Secret-pattern scan | grep for AWS/GitHub/OpenAI/NVIDIA/private-key patterns over working tree (excluding `node_modules`, `dist`) | 0 hits |
| Live Sensibull / real Chrome E2E | — | **Not run.** No authenticated Sensibull session in this environment; live integration is not claimed |

Skipped tests (3): local-only real Sensibull DOM fixture tests in `src/tests/dom-parsers.test.ts` (fixtures not present in CI/sandbox). All other suites ran.

Baseline for comparison, measured separately on `1c9e7e3` before changes: typecheck pass; Vitest 102 passed / 3 skipped / 105 total, 22 files; production build pass with a >500 kB UI chunk warning. Earlier basis at `8a72840` was 96 passed / 3 skipped / 99 total, 21 files.

## Coverage by area

- **Financial math:** Black-76 price/Greeks reference cases, implied-PDF POP, payoff/max profit/max loss/breakevens, charges, vol surface, opportunity ranker (`black76`, `implied-pdf`, `payoff`, `charges`, `vol-surface`, `opportunity-ranker`).
- **Production engine (21 tests):** balanced weights normalization and missing-factor renormalization, independent winner categories, stale excluded from winners, undefined-risk labelled not excluded, honest R:R/ROI denominator, complete-payoff POP/EV, generator breadth (all families default-selected incl. long call/put, broken-wing both sides, straddle bodies, jade labels), disclosed candidate-budget pruning, historical-chain CSV parse + walk-forward settlement with costs/segments, removal guard.
- **Scanner/security (9 tests):** pool clamp 8–12, dynamic universe count, rotation/completion, pause/resume/stop/refresh, failure/auth/stale handling, MV3 restart partial recovery, active-fetch traversal rejection, Builder redirect validation, INGEST schema/identity validation and positions rejection, mixed-symbol fusion isolation, DOM re-parse does not renew freshness.
- **UI (30 tests):** opportunity filter/sort/export/compare/weights/winners (`ui-opportunities` 19), removal guard (4), component SSR smoke (4), light-theme-only guard (3).
- **Existing suites retained:** advisor, generator, global ranking/watchlist, auto-open, WS binary codec, metacache, gamma blast, playbooks, audit fixes, profit bundles A–C/tier 3 (rewritten where they encoded removed risk/sizing/exit behaviour).

## Build output

Production build emits `dist/` with `manifest.json`, `sidepanel.html`, `dashboard.html`, `service-worker.js`, `main-tap.js`, `bridge.js`, `overlay.js`, icons and code-split assets. Heavy views (ECharts) are lazy-loaded: initial UI chunk ≈388 kB (gzip ≈119 kB); the ≈1,036 kB ECharts chunk loads only when a chart view opens, so Vite still prints a >500 kB chunk warning for that lazy chunk. Packaged as `SensiEdge-production-build-2026-12-28.zip` (dist contents at zip root, suitable for Load unpacked after unzip) and verified by listing zip contents and parsing `manifest.json`.

Manifest permissions: `sidePanel`, `storage`, `tabs`, `notifications`, `alarms`. Host permissions are Sensibull domains only (`web`, `oxide`, `portal`, and broker-branded Sensibull subdomains). No `cookies`, `webRequest`, `scripting`, `<all_urls>` or `file://` matches. CSP: `script-src 'self'; object-src 'self'`.

## Not verified / gaps

- No live Sensibull verification in an authenticated Chrome profile (scanner tab pool, token chain fetch, Builder redirect, overlay, auto-open) — must be checked by Sagar after Load unpacked.
- No real-extension E2E (no Chromium/Playwright harness in sandbox); component tests are SSR smoke + pure-helper tests.
- Real Sensibull DOM fixtures skipped (3 tests) as above.
- Performance under a full live 56-symbol feed was not measured; dashboard evaluation is bounded (≤360 candidates/symbol, top 6/symbol, debounced ≥15 s) and scanner concurrency is capped by pool size with stagger/backoff.


## NVIDIA NIM AI addendum (2026-12-28)

Branch: `feat/nvidia-nim-ai` from `origin/main` `cccdf50`.
Environment: local Linux sandbox, Vitest 3.2.7, TypeScript strict, mocked
NVIDIA fetch (no live NVIDIA call, no user key).

| Check | Result |
|---|---|
| Typecheck | Pass, 0 errors |
| Full test suite | **166 passed / 3 skipped / 169 total, 27 files passed** |
| Production build | Pass; unpacked extension in `dist/` |
| Manifest | `optional_host_permissions` is exactly `["https://integrate.api.nvidia.com/*"]`; base permissions unchanged (`sidePanel`, `storage`, `tabs`, `notifications`, `alarms`) |
| Secret-pattern scan | 0 hits over `dist`, `src`, `public`, `README.md` |
| Live NVIDIA / Sensibull | **Not run.** Requires Sagar's fresh dedicated key entered in Settings in authenticated Chrome |

Baseline on `cccdf50` before AI work: typecheck pass; Vitest 142 passed /
3 skipped / 145 total, 25 files. New AI suites: `ai-nim.test.ts` (21 tests:
client auth/SSE/reasoning-strip, 401/403/404/429/5xx mapping, timeout/abort/
offline, structured/judge/event parsing, forbidden-field and oversized
snapshot rejection, injection delimiting, numeric mismatch warnings, secret
redaction/settings sanitization, permission/key gates, session-key storage,
cache/usage/budget, JSON repair, model-unavailable fallback, 429 retry,
multi-agent judge, queue concurrency/cancel, calibration gates, local
knowledge search) and `ai-security.test.ts` (3 tests: optional-permission-only
manifest, no key pattern in source/public, content scripts never reference
NVIDIA endpoint or AI key commands). Skipped tests remain the 3 local-only
real Sensibull DOM fixture tests.

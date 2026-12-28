# SensiEdge

SensiEdge is a Manifest V3 Chrome extension for **options strategy discovery and decision support** using your authenticated Sensibull browser session. It scans the configured index/F&O-stock universe through a managed pool of Sensibull tabs, generates supported option strategies, and ranks them with a configurable balanced score.

**Decision-support only.** SensiEdge does not place broker orders, execute baskets, size positions, run an automatic risk-management engine, or manage exits. Maximum loss is displayed as a financial metric. Undefined/unbounded-risk strategies are labelled, not silently excluded. Every trade decision remains manual.

## What it does

- **Managed multi-tab scanner:** service-worker-owned pool (default 8 tabs, adjustable 8–12), rotation across every configured symbol, pause/resume/stop/refresh-symbol, retry/backoff, rate-limit/auth handling, stale/failed accounting, and recovery after MV3 service-worker restart. It never closes unrelated user tabs; “Close managed tabs” closes only tabs SensiEdge opened and registered.
- **Dynamic universe:** all configured indices + F&O stocks are discovered from Settings/watchlist configuration and the actual count is shown. The default configuration currently contains 6 indices + 50 stocks, but the count is not hardcoded.
- **Live dashboard + side panel:** scanner/market status, configured/scanned/stale/failed counts, managed tabs, last/next refresh, regime, valid strategy count, top opportunity, filters/sorting, detail panel, save/compare (max 4), CSV export, weights editor, and manual Sensibull Builder hand-off with a freshness warning.
- **Opportunity table:** Rank, Symbol, Strategy, Expiry, POP, Reward:Risk, EV, ROI, Balanced Score, Max Profit, Max Loss, Regime, Liquidity, Data Confidence, Updated, plus actions. Stale and undefined-risk rows are badged. No Top 5 is fabricated when fewer valid strategies exist.
- **Balanced ranking:** default weights POP 25%, Reward:Risk 20%, Expected Value 20%, ROI 10%, Market Regime Fit 10%, Liquidity 10%, Historical Accuracy 5%. Weights are configurable and normalized to 100. Unavailable factors are excluded and remaining weights renormalized with a label — never replaced by an arbitrary high score.
- **Independent winner categories:** Best Overall, Highest POP, Best Reward-to-Risk, Highest EV, Best ROI, Best Market Fit, Best Liquidity. Stale rows remain listed/labelled but do not win categories.
- **Strategy generation:** all supported families (including long call/long put, spreads, condors/flies, straddles/strangles, butterflies/broken-wing, ratios/backspreads, calendars/diagonals, jade/reverse-jade), multiple strike combinations, contract/expiry/strike/lot/leg validation, deduplication, and a disclosed bounded candidate budget. Dashboard evaluation is bounded to ≤360 candidates/symbol and top 6/symbol so the full universe stays responsive; single-symbol Scan uses the fuller budget.
- **POP / EV / ROI honesty:** POP is a model-implied complete-payoff probability (implied-PDF/lognormal family), shown with model, confidence, data quality, timestamp, assumptions and limitations. It is **not** a guaranteed real-world win rate and is never delta-only. EV integrates the payoff distribution and deducts modelled charges where reliable. ROI always states its denominator (defined max loss or labelled margin estimate; unavailable if neither is reliable). Reward:Risk is never shown as infinity for finite-profit/unlimited-loss structures.
- **Market intelligence:** regime label with reasons, conflicting signals and uncertainty. PCR, Max Pain and GEX are context signals with caveats — none is treated as proof of direction or price gravitation.
- **Backtesting/calibration:** import historical option-chain CSV for walk-forward evaluation (each date sees only that date’s chain; intrinsic settlement at expiry-date spot in the file; charges + slippage deducted; calibration vs out-of-sample segments; Brier/calibration error/POP buckets/by strategy/symbol/regime). Below 30 settled trades results are labelled insufficient-data. The separate spot/ATM-IV tool is explicitly labelled **not a genuine options backtest**.
- **Floating dock + auto-open:** light-theme floating dock over Sensibull pages with scanner controls and manual Builder action; missing Option Chain/Live Charts/OI pages can auto-open in background tabs when enabled. Builder is never auto-opened.
- **Local-first:** settings, snapshots, journal and saved opportunities stay in browser storage/IndexedDB. No passwords, cookies or session tokens are stored or transmitted by SensiEdge. Network calls are to Sensibull domains through your existing browser session, plus optional NVIDIA NIM AI calls (off by default) described below.

## Install in Chrome (Load unpacked)

From a production build zip:

1. Unzip `SensiEdge-production-build-2026-12-28.zip` to a folder.
2. Open `chrome://extensions`, enable **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder (it contains `manifest.json`).
4. Log in to Sensibull in the same Chrome profile, then open SensiEdge from the toolbar/side panel.
5. On the Live Dashboard, confirm the configured symbol count, then **Start scanner**. Managed Sensibull tabs open in the background.

From source:

```bash
npm ci
npm run build
```

Then Load unpacked the generated `dist/` folder. After reloading/updating the extension, refresh already-open Sensibull tabs so content scripts reconnect.

## Sensibull connection

SensiEdge reads data from Sensibull pages in your authenticated Chrome session (option chain, live options charts, open interest, Strategy Builder where opened). It respects Sensibull authentication, CAPTCHA and rate limits: if Sensibull requires login or returns 401/403/429, the scanner pauses/backs off and reports the state instead of bypassing anything. Fields Sensibull does not provide are shown as unavailable — market data is never invented.

Manual Builder hand-off opens Sensibull Strategy Builder with the selected legs after a freshness check (stale data requires explicit acknowledgement). SensiEdge does not submit orders there; verify every leg, price, lot size and margin in Sensibull/your broker before any manual action.

## Dashboard guide

1. **Start scanner** and watch configured/scanned/stale/failed counts and per-symbol state.
2. Use filters (symbol, expiry, category, min POP, min balanced, defined/undefined, fresh-only, winners-only) and sortable headers. Null metrics sort last and are never displayed as infinity.
3. Open a row’s detail for legs, POP model/confidence/data quality, regime, freshness, assumptions/limitations and the full score breakdown.
4. **Configure weights** to change the seven ranking factors; the table re-ranks instantly from cached factors and weights persist.
5. Save snapshots, compare up to 4 across symbols, export the visible table to CSV, refresh a single symbol, open its Sensibull chain/chart, or open the manual Builder hand-off.

Every recommendation is timestamped (IST) with data age. “Real-time” means Sensibull feed latency through open/managed tabs, not a direct exchange feed.

## Configuration guide

- **Universe:** Settings → watchlist indices/stocks. Add/remove symbols; the dashboard and scanner use the actual configured count.
- **Scanner:** pool size 8–12 and refresh interval in dashboard/Settings. Larger pools refresh faster but open more Sensibull tabs and make more requests — respect Sensibull rate limits.
- **Weights:** dashboard → Configure weights (presets + reset to 25/20/20/10/10/10/5).
- **Filters:** generator filters are explicit user choices only. There are no hidden capital, max-loss, POP or defined-risk rejection filters in the recommendation pipeline.
- **Pricing/charges/margin:** broker charge preset and margin settings affect EV/ROI estimates; exact Sensibull margin can be fetched on demand where available and is display-only.
- **Auto-open:** Settings → Auto-Open Important Pages (when-needed/startup/off, per-page toggles). Builder is never auto-opened.
- **Notifications:** per-type toggles with a local log; notification pause never gates recommendations.

## Known limitations

- Live Sensibull integration must be verified in your authenticated Chrome after installation; Sensibull page/API changes can break extraction, in which case affected fields show unavailable/stale rather than fabricated values.
- POP/EV are risk-neutral model estimates, not real-world probabilities or profit guarantees. Historical accuracy only feeds ranking with ≥30 closed samples; otherwise that factor is unavailable and renormalized.
- Margin is an estimate unless exact Sensibull margin is fetched; ROI labels its denominator and is unavailable when neither defined max loss nor a reliable margin estimate exists.
- Multi-expiry POP/EV uses a labelled approximation at the evaluation horizon.
- Historical-chain backtest quality depends entirely on the imported file (survivorship/lookahead, fills and liquidity may differ from reality).
- Dashboard generation runs bounded evaluation on the UI thread (≤360 candidates/symbol, debounced); very large custom universes may still feel slower on low-end machines.
- No lint script is configured; verification is TypeScript strict typecheck + Vitest + production build (see `TEST_REPORT.md`).

## Development & verification

```bash
npm run typecheck   # TypeScript strict
npm test            # Vitest
npm run build       # production extension in dist/
```

Audit/architecture/security documents: `AUDIT_REPORT.md`, `EXISTING_ARCHITECTURE.md`, `IMPLEMENTATION_PLAN.md`, `DATA_FLOW.md`, `SECURITY_REVIEW.md`, `TEST_REPORT.md`.

## Disclaimers

- **Not financial advice.** Educational/research decision support only. Options trading involves substantial risk of loss, including undefined-risk structures whose maximum loss is not capped.
- **Unofficial tool.** Not affiliated with or endorsed by Sensibull or any brokerage. Sensibull schemas/UI may change at any time.
- Verify live bid/ask, lot size, expiry, margin and charges in Sensibull/your broker before placing any manual order.

## License

[MIT](LICENSE)


## Optional NVIDIA NIM AI (no backend, off by default)

SensiEdge can optionally use NVIDIA NIM hosted models for explanation and
critique. There is no SensiEdge backend: when you enable AI in Settings and
grant the optional `https://integrate.api.nvidia.com/*` host permission, the
extension service worker calls NVIDIA's OpenAI-compatible chat-completions
endpoint directly with a key you enter yourself.

- **Deterministic math stays in charge.** POP, Reward:Risk, EV, ROI, Greeks,
  freshness, liquidity and balanced ranking are computed locally. AI explains,
  critiques, compares and synthesizes; the separate AI Review score does not
  change balanced ranking in v1. An optional AI overlay display score is off
  by default and locked until at least 30 closed AI reviews calibrate better
  than a 0.25 Brier score.
- **Features:** Market Brief, Ask SensiEdge, Strategy Explainer, AI Critic,
  Analyst → Critic → Judge multi-agent review, Compare with AI, Journal Coach,
  Backtest Analyst, event/notes structured extraction, voice brief
  (`speechSynthesis`), and deterministic local knowledge search over journal /
  AI reviews / saved snapshots / built-in docs. Local search was chosen over
  NIM embeddings for v1: no extra egress, no embedding-model dependency, and
  it works offline on a small corpus.
- **Key handling:** use a **fresh dedicated NVIDIA key**; never reuse an
  exposed key. The key is entered in a password field in Settings, stored
  session-only by default (`chrome.storage.session`), optionally remembered on
  this device (`chrome.storage.local`), never synced, exported, logged, put in
  prompts, or committed. Content scripts and the Sensibull-page overlay never
  see the key and never call NVIDIA; the overlay AI Brief button only opens
  SensiEdge.
- **Data sent:** minimized snapshots only (symbol/regime/candidate metrics),
  with payload preview before sending. Cookies, session tokens, device ID,
  account identity, positions and full raw option chains are never sent by
  default. Pasted/imported notes are treated as untrusted data, not
  instructions. AI output is validated structured JSON where applicable,
  numerically cross-checked against deterministic facts, and rendered as text.
- **Controls:** per-feature toggles, daily call/token budgets, usage display,
  cache, queue/cancel/timeout, clear AI cache/history, auto-brief and
  auto-review-top-5 off by default. If AI fails (no key, permission revoked,
  401/403/404/429/5xx, timeout, offline, invalid JSON), deterministic
  SensiEdge keeps working and the error is shown honestly.
- **Models:** presets verified on official build.nvidia.com model pages on
  2026-12-28: fast `nvidia/nemotron-3.5-lightning-30b-a3b`, reasoning
  `nvidia/nemotron-3-ultra-550b-a55b`, fallback
  `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, small
  `nvidia/nemotron-3.5-bolt-e4b`. Catalog availability can change; a custom
  model ID field and model-unavailable fallback are provided. Live availability
  for your key is only proven by Settings → Test connection.

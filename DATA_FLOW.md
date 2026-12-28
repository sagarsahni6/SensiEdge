# SensiEdge — Data Flow

## Baseline flow at `1c9e7e3`

```text
Sensibull page (each tab)
  main-tap (MAIN world, document_start)
    passive fetch/XHR responses for allowlisted oxide endpoints
    wsrelay WebSocket frames -> ws-codec decode
    active commanded token chain / margin / blocked / Builder / allowlist GET
        | window.postMessage {source, nonce, kind, url, payload, ts}
        v
  bridge (ISOLATED world)
    normalizeTapMessage(...) and DOM fallback parse
        | chrome.runtime.sendMessage(INGEST)
        v
Service worker
  hub.ingest(tabId, event) -> per-symbol fusion (WS > API > DOM)
    Dexie market snapshots / blast outcomes
    full HubStateSnapshot broadcast to UI ports (1s throttle)
    full snapshot to chrome.storage.session (2s debounce)
        v
Side panel / dashboard
  Zustand hub state -> generator/advisor/scanner/global ranking recompute
  commands -> service worker -> bridge -> main-tap active fetch

Overlay dock: OVERLAY_STATUS poll -> service worker dock/scan/hub state.
Auto-open: UI/overlay/startup -> planner -> managed background tabs.
Scanner: ScannerView loop -> ensure pages + SCAN_SYMBOL -> any hub tab ->
bridge -> main-tap token chain fetch -> INGEST.
```

## Identity and timestamps at baseline

- Symbol is a normalized string; empty/invalid identity can default to NIFTY.
- Chain key is expiry date string; contract key is strike within CE/PE.
- Instrument identity comes from numeric instrument token/tradingsymbol in
  metacache.
- Timestamps are mostly receipt/parse time. WS exchange timestamps are decoded
  then discarded, quote age can be stamped as receipt time, and DOM re-parse
  can renew chain freshness. These are audit defects A-03/A-09/A-10.

## Storage at baseline

| Store | Contents |
|---|---|
| `chrome.storage.session` | Full hub snapshot, last broker ID, managed auto-open registry |
| `chrome.storage.local` | Settings, prefs/watchlist/sizing/playbooks, auto-open cooldown/status, dock/scan/alert/overlay coordination keys |
| IndexedDB (Dexie) | Market snapshots, blast signals, journal |
| Per-tab memory | Tap and bridge metacache indexes |
| Sensibull page localStorage | Device identifier read for Builder header; type only, never recorded |

No passwords, cookies, session tokens, or API keys are read/stored/transmitted
by extension code. Credentialed Sensibull fetches rely on the browser attaching
the user's existing session cookies; the extension never reads them.

## Required production flow

```text
Configured universe (dynamic indices + F&O stocks, actual count)
  -> service-worker scanner controller (persisted state machine)
  -> managed tab pool (default 8, adjustable 8-12; never user tabs)
  -> token chain fetch primary capture + page metrics where needed
  -> validated ingest (sender host, schema, size, identity, expiry, contracts)
  -> versioned per-symbol/per-expiry snapshots with data/receipt timestamps,
     source, change detection, debounce, cache, backoff, error isolation
  -> market intelligence/regime + complete strategy generation (bounded budget)
  -> POP/metrics/liquidity/confidence -> balanced ranking + winner categories
  -> dashboard/side panel/overlay status and opportunity table
  -> manual save/compare/export/Builder hand-off only; no orders
```

Rules: never mix symbols/expiries; unavailable fields stay unavailable; stale
data is labelled and excluded from ranked winners with reason rather than
hidden or renewed; auth/CAPTCHA/rate-limit responses pause/back off and ask the
user to act manually; unrelated tabs are never closed or navigated.


## Optional NVIDIA NIM AI flow (2026-12-28)

```text
Side panel / dashboard (AI off by default)
  build minimized AiSnapshot locally (candidate/market/journal/backtest summary)
  payload preview available before sending
        | chrome.runtime AI_RUN / sensiedge-ai Port (own pages only)
        v
Service worker AiService
  settings + feature toggle + permission contains() + key presence checks
  budget reservation, queue (concurrency 1-2), cache by
    snapshot hash + feature + model + prompt version
  versioned prompt: deterministic facts + delimited untrusted text
        | POST https://integrate.api.nvidia.com/v1/chat/completions
        | Authorization: Bearer <user-entered key, service worker only>
        v
NVIDIA NIM hosted model
        | streamed text (Brief/Ask) or structured JSON (reviews/events)
        v
Service worker validation
  JSON parse/sanitize, one repair retry, numeric cross-check warnings,
  usage accounting, cache store, redacted errors
        v
UI renders text only; AI Review stored locally with snapshot hash/model/
prompt/verdict; journal close can link outcome for calibration.
```

Never sent by default: cookies, session tokens, device ID, account identity,
broker credentials, positions, full raw option chains. Content scripts and the
Sensibull overlay never see the key; overlay AI Brief only opens SensiEdge.
Local knowledge search runs entirely on-device over journal/AI reviews/saved
snapshots/built-in docs (no NIM embeddings in v1).

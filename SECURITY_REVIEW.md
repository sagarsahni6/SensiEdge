# SensiEdge — Security Review

Baseline `1c9e7e3`. This review names file/line/type only for sensitive values;
no secret values are recorded.

## Assets and trust boundaries

Assets: the user's authenticated Sensibull session (cookies never read by the
extension), market data in hub/IndexedDB, ability to open/navigate tabs,
credentialed requests from page context, and a device-identifier header value
read from page localStorage for the Builder POST (`src/content/main-tap.ts`,
type: device identifier string).

1. **Web page MAIN world ↔ isolated bridge:** `postMessage` + CustomEvent.
   The nonce is page-observable and re-disclosed on handshake request, so it is
   not authentication against page scripts. Tap payloads/commands must be
   treated as untrusted input.
2. **Content scripts ↔ service worker:** privileged commands are gated to
   extension pages and overlay actions to Sensibull hosts, but baseline
   `INGEST` is gated only by tab presence, the UI port is not sender-validated,
   and bridge commands do not validate sender extension ID.
3. **Extension pages ↔ service worker:** trusted, but sender checks should pin
   `sender.id === chrome.runtime.id` and allowed page paths, not only a
   `chrome-extension://` prefix.
4. **Storage/IndexedDB:** local-first. Baseline session snapshot can include
   positions; decision-support removal should stop collecting positions.
5. **Network:** Sensibull hosts only at baseline; no third-party egress,
   analytics, CDN, unsafe eval, `externally_connectable`, or
   `web_accessible_resources`. Credentialed fetches inherit page origin, so URL
   allowlists and request governance are the controls.

## Sound baseline properties

- No password, cookie, session-token, or API-key reading/storage/transmission.
- Instrument tokens are public identifiers, not auth credentials.
- CSP `script-src 'self'; object-src 'self'`.
- Overlay uses closed Shadow DOM and static HTML; actions are allowlisted.
- Auto-open planner sanitizes symbols, allowlists URLs, reuses exact managed
  tabs, never hijacks user tabs, and never plans Builder.
- Builder leg identity checks abort on strike/expiry/type mismatch.
- Secret-pattern scan found no working-tree or high-confidence history matches.

## Must-fix findings

- **Page-forgeable tap channel:** validate/normalize defensively in bridge and
  hub, rate-limit active commands, remove privileged surfaces not needed for
  decision support, and never describe the nonce as authentication.
- **`INGEST` validation:** require Sensibull HTTPS host and own extension ID;
  runtime schema validation with caps for symbols/expiries/strikes/string
  lengths/finite numbers; drop and count invalid events; wrap ingest in
  try/catch. Remove the production `file:///*Sensibull*.html` bridge match.
- **Builder redirect:** only open validated Sensibull Builder HTTPS URLs with
  the expected redirect parameter; reject arbitrary URLs. Builder is manual
  hand-off only, with freshness warning and no silent clipboard overwrite.
- **Active-fetch allowlist:** parse with `URL`, require exact origin and fully
  anchored pathname, reject traversal/encoded separators, allowlist query
  parameters.
- **Identity:** never default symbol to NIFTY or expiry to today; verify
  contract underlying/expiry/strike/type against metacache when available;
  group partials by underlying and skip hub mismatches.
- **Rate/auth respect:** central governor, concurrency tied to pool size,
  exponential backoff/circuit breaker on 401/403/429 honoring `Retry-After`,
  negative cache for metacache misses, single-flight per symbol, auth-expired
  pause with manual-login message. Never bypass CAPTCHA/auth/access controls.
- **Sender pinning:** UI port, bridge commands, overlay, and extension-page
  commands validate extension ID, host, scheme, frame/tab where applicable.
- **Decompression/DOM safety:** cap WS decompression output, validate expiry
  calendar dates, numeric ranges, DOM-derived identity, and message sizes.
- **Logging:** redacted, bounded, no payloads containing identifiers or market
  account data; surface health counters instead of raw sensitive content.

## Permissions target

Keep `sidePanel`, `storage`, `tabs`. Add `alarms` only if needed for MV3 scan
cadence/restart recovery, with justification. Re-evaluate `notifications`
after alert redesign; drop if unused. Keep Sensibull host permissions needed
for capture/Builder; drop `portal.sensibull.com` if Builder hand-off no longer
needs it. Explicitly avoid `cookies`, `webRequest`, `scripting`, and
`<all_urls>`.

## Authenticated-session requirement

Live scanning, token chain fetch, page metrics, exact margin if retained, and
manual Builder hand-off require Sagar's logged-in Sensibull Chrome session.
Unit tests and local fixtures do not prove live integration. On login expiry,
CAPTCHA, or access restriction, the extension must pause and ask Sagar to act
manually; it must not automate login or bypass protections.


## NVIDIA NIM AI addendum (2026-12-28, branch `feat/nvidia-nim-ai`)

- AI is off by default. The only new manifest entry is
  `optional_host_permissions: ["https://integrate.api.nvidia.com/*"]`,
  requested inside the Settings enable click and checked with
  `chrome.permissions.contains()` before calls; revoked permission fails
  honestly. No `<all_urls>`, `cookies`, `webRequest`, or new content-script
  matches were added.
- Only the service worker calls NVIDIA, with a user-entered Bearer key.
  Privileged AI runtime messages and the `sensiedge-ai` Port are accepted only
  from SensiEdge's own sidepanel/dashboard pages; content scripts/overlay
  cannot save keys or run AI. The overlay `ai-brief` action is navigation only.
- Key storage: session-only default, optional remember-on-device local
  storage, never sync/export/log/prompt/commit. Status returns masked
  saved/not-saved only. Secret-pattern guard tests cover source/public assets
  and assert content scripts never reference the NVIDIA endpoint or AI key
  commands. Users are warned to use a fresh dedicated key and never reuse an
  exposed key.
- Egress is minimized snapshots with payload preview, per-feature toggles,
  budgets, cache and clear-history controls. Cookies, tokens, device ID,
  account identity, positions and full raw chains are excluded by snapshot
  construction and schema validation.
- Model output is untrusted: structured JSON is parsed/sanitized locally,
  numeric claims are cross-checked against deterministic facts with visible
  warnings, rendering is text-only, and output cannot trigger Builder,
  scanner, settings, storage or any other action. Pasted/imported/journal
  text is delimited as untrusted data with injection-defence prompting.
- Residual risks: NVIDIA sees minimized snapshots when AI is used; model
  availability/quality/rate limits are provider-controlled; AI text can be
  wrong despite cross-checks, so deterministic metrics remain authoritative.
  Live NVIDIA and Sensibull verification require the user's fresh key in
  authenticated Chrome and are not claimed from sandbox tests.

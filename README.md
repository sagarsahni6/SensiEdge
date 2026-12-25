# SensiEdge

**SensiEdge** is an advanced Manifest V3 Chrome extension that fuses live data from open **Sensibull** browser tabs (`option-chain`, `live-options-charts`, `open-interest/*`, and Strategy Builder) into an institutional-grade options strategy generator, Black-76 calculator, Gamma Blast predictor, and risk workbench — running **locally in your browser** (no external backend; on your actions it makes authenticated calls to Sensibull itself, e.g. exact margin and Builder redirect).

## Features

- **Multi-Tab Live Capture & Fusion**
  - Passive `MAIN`-world tap for `fetch`, `XHR`, and `wss://wsrelay.sensibull.com` JSON feeds (`live_derivative_prices`, `instrument_metacache`, `instrument_metacache_addon`, `get_expiries`, `oi_graphs`, `blocked_strikes`, `calculate_margin_v3`).
  - Resilient semantic DOM fallback parsers (no reliance on hashed `styled-components` classes) for Option Chain, Live Options Charts, Open Interest Charts, Builder, Positions, and FII/DII pages.
- **Auto-Suggest Best Index / Stock & Strategy Advisor (`Auto`)**
  - Evaluates `5` major indices (`NIFTY`, `BANKNIFTY`, `FINNIFTY`, `MIDCPNIFTY`, `SENSEX`) + `25` editable liquid NSE F&O stocks across 4 edge archetypes (`HIGH_IV_SELLING`, `LOW_IV_CALENDAR`, `DIRECTIONAL_BREAKOUT`, `EXPIRY_PIN`).
  - Produces **Top Pick + 3 Profiles** (`Best Overall`, `High-POP Conservative`, `Max-ROM Aggressive`, `Low-IV / Hedge`) with plain-English **Why This Trade?** thesis, strategy-aware Exit/Roll Plans, Event Risk Guard, and a **`NO-TRADE`** safety gate (`< 55/100`).
- **Gamma Blast Predictor & GEX Engine (`Blast`)**
  - Strike-by-strike **Gamma Exposure (GEX)** chart + **Zero-Gamma Flip** level & **Peak Gamma Strike**.
  - 6-factor weighted ensemble (GEX/Flip, DTE/Straddle Coil, IndexedDB `5m/15m` OI unwinding velocity, Wall proximity, Vol/OI & IV surge, Range compression) with anti-false-positive suppression filters.
  - Logs `PRIMED` / `TRIGGERED` signals locally in IndexedDB to track empirical hit-rate across real expiry sessions.
- **Polite Multi-Symbol Universe Scanner (`Universe`)**
  - User-triggered sequential scan (`~500ms/symbol`) with progress bar, cancel button, and `5m` cache.
- **Institutional Black-76 Pricing & Strategy Engine**
  - Forward-referenced **Black-76** pricing, Newton-Raphson + bisection IV solver, `15:30 IST` expiry anchoring, Calendar (`365d`) vs Trading (`252d`) DTE.
  - 1st + Higher-Order Greeks (**Δ, Γ, Θ, ν, ρ, Vanna, Charm, Vomma, Speed**) and interactive **Greek Curves vs Spot**.
  - **Sticky-Delta** (default), **Sticky-Strike**, and **Flat** volatility smile dynamics + **IV Term Structure** (`CONTANGO` / `BACKWARDATION`).
  - **Breeden-Litzenberger Implied Risk-Neutral PDF POP** with automatic Lognormal fallback (`PDF` vs `LOGN`).
  - **2026 NSE Options Statutory Charges** (editable presets: Zerodha, Angel One, Dhan, Upstox, Groww, Custom; STT `0.15%`, NSE txn `0.03553%`, SEBI `₹10/cr`, Stamp `0.003%`, GST `18%`).
  - Local SPAN+Exposure margin estimator, on-demand exact exchange margin (`calculate_margin_v4`, `30s` cache), blocked-strike filtering, and **2026 NSE/BSE freeze-quantity order slicing**.
  - **1-Lot Fixed Mode**: Strategies and sizing default to **1 base lot** (ratio/butterfly structures keep their internal 1:2 leg ratio, so the short leg is 2 lots). Sizing recommends **0 lots (NO-TRADE)** when 1 lot breaches your risk/margin caps.
- **Native Sensibull Strategy Builder Bridge & Exports**
  - One-click **Open in Sensibull Builder** resolving exact `SQ()`/`RRe()` metacache tokens and creating a native `?builder_redirect_id=...` URL (with lot-unit quantity handling).
  - Exports: Generic Strategy CSV, Freeze-Sliced Zerodha Basket CSV, validated `sensiedge-v1` JSON export/import, and formatted Clipboard Trade Ticket.
- **Dual Responsive UI (OLED Dark & Light Themes)**
  - One-click **`3 Tabs`** launcher button in the top bar (and **`Open All 3 Tabs`** empty-state button) that opens Option Chain, Live Options Charts, and Open Interest Charts for your active symbol while skipping already-open tabs.
  - **Chrome Side Panel** with 2-tier 5-group dock (`Discover`, `Strategies`, `Build`, `Analytics`, `Settings`) — zero horizontal scrolling.
  - **Pop-out Dashboard Tab** with 3-column layout, **Option Chain Explorer** (`B`/`S` add to Builder, OI bars, `BLK` badges), **Compare View** (2–4 overlaid strategies), **Time-Decay & IV Scrubbing Sliders**, **Playbooks** (5 built-in + custom), **Custom Builder & Leg-Rolling Simulator**, and **IndexedDB Intraday Trend Charts**.

## Install in Chrome (Load Unpacked)

1. Clone and build:
   ```bash
   git clone https://github.com/sagarsahni6/SensiEdge.git
   cd SensiEdge
   npm install
   npm run build
   ```
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the `dist/` folder.
4. Open the **SensiEdge** toolbar icon and click **`3 Tabs`** (or **`Open All 3 Tabs`**) to launch your Sensibull workspace.

## Usage Guide (For Best Results)

### 1. Best Tab Setup
Click **`3 Tabs`** in the top bar to open all three core Sensibull pages (skipping any already open):
1. **Option Chain** (`web.sensibull.com/option-chain`) — core prices, IV, Greeks, OI.
2. **Live Options Charts** (`web.sensibull.com/live-options-charts`) — live **PCR**, **IVP**, **Max Pain**, **INDIAVIX**, **Futures OI**, and **ATM Straddle**.
3. **Open Interest Charts** (`web.sensibull.com/open-interest/oi-change-vs-strike`) — intraday Call/Put OI change totals.

Check the source pills at the top of SensiEdge:
- **`API` / `WS` (green)**: Full strikes, exact `tradingsymbol` tokens, and live ticks (best accuracy).
- **`DOM` (amber)**: Fallback scraped from visible table rows only — refresh the Sensibull tab once so `main-tap.js` captures live API feeds.
- Click the **Expiries** download icon once when you want multi-expiry data for Calendars / Diagonals.

### 2. One-Time Settings Check (`Settings`)
- **Account Capital & Risk Limits**: Set your real capital and risk budget (defaults: `₹5,00,000` / `1.0%` risk / `35%` margin cap).
- **Broker Preset**: Choose `Zerodha`, `Angel One`, `Dhan`, `Upstox`, `Groww`, or `Custom` so 2026 NSE charges (`STT 0.15%`, exchange txn, SEBI, stamp, GST) match your contract notes.
- **Vol Smile Model**: Keep **Sticky-Delta Smile** as default; toggle **Sticky-Strike** briefly to stress-test pinned-skew behavior.
- **Event Risk Flags** (`Discover → Auto Brief → Events`): Add upcoming **RBI MPC, Union Budget, Fed, or Stock Earnings** dates marked `HIGH` to block naked short-vol picks into gap events.
- **Watchlist**: Trim the 25-stock list to the F&O symbols you actually trade for faster scans.

### 3. Daily Trading Routine

#### A. Find the Best Symbol (`Discover → Universe` & `Auto Brief`)
1. Open **`Universe → Run Polite Sequential Scan`**: start with **`Indices (5)`** (~3s) or **`Indices + Stocks`** (~15s at `500ms/symbol`).
2. Read the **Score** and **Edge** columns:
   - **`>= 70` (green)**: Clean edge (`HIGH_IV`, `LOW_IV CAL`, `DIRECTIONAL`, or `EXPIRY PIN`).
   - **`55–69` (amber)**: Moderate — favor defined-risk spreads.
   - **`< 55` (red / `NO TRADE`)**: Stay out rather than forcing choppy setups.
3. Click the top symbol to open **`Auto Brief`** with 4 profiles (`Best Overall`, `High-POP Conservative`, `Max-ROM Aggressive`, `Low-IV / Hedge`), plain-English thesis bullets, and strategy-aware **Exit Plans** (`TP / SL / Time Exit / Invalidation`).

#### B. Scan, Compare & Stress-Test (`Strategies → Scan / Payoff / Compare`)
1. Pick a **Playbook** first (*High-IV Weekly Condor*, *Low-IV Calendar Edge*, *Momentum Debit*, *Expiry Theta Scalp*, or *Conservative Defined-Risk*).
2. Keep **Skip illiquid** and **Skip blocked strikes** checked (sync blocked strikes from **`Build → Chain → Blocked`**).
3. **Pin 2–4 candidates** and inspect **`Compare`**: compare **`PDF` POP** (skew-adjusted) against **`LN`** (lognormal) in parentheses — large gaps reveal extra tail risk priced by skew. Prefer positive EV, short strikes outside Call/Put OI Walls, and Max Pain inside breakevens for neutral trades.
4. In **`Payoff`**, drag **Time Scrub** and **IV Shift** sliders before entering, check **`Greek Curves`** (`Δ`, `Γ`, `Θ`, `ν`, `Vanna`, `Charm`), and click **Fetch Exact Margin** to replace local `EST` margin with Sensibull's live `EXACT_V4` SPAN+Exposure margin.
5. Strategies are locked to **1 lot**; click **Open in Sensibull Builder** to push `1`-lot legs natively into Sensibull Builder.

#### C. Expiry-Day Gamma Moves (`Discover → Gamma Blast`)
1. Keep Sensibull open **20–30 minutes** before relying on a blast signal:
   - **`SNAPSHOT-ONLY`**: Static estimate (lower reliability).
   - **`LIVE-SERIES`**: Uses real `5m/15m` OI unwinding velocity & range compression (higher reliability).
2. Read the **Phase**: `COILING` (`50–67`, watch only) → `PRIMED` (`68–75`, near `UP`/`DN` trigger or **Zero-Gamma Flip**) → `TRIGGERED_UP` / `TRIGGERED_DOWN` (`>= 76` + wall test, prefer the auto-linked defined-risk debit spread).
3. Respect **suppression warnings** (e.g., *two-sided OI unwinding* or *PCR conflicts with wall break* often signal theta washes/traps).
4. Review the **Signal Log & Empirical Hit-Rate** across real expiry sessions — every `PRIMED`/`TRIGGERED` call auto-evaluates after 45 minutes.

#### D. Manage & Track (`Build → Builder` & `Analytics → Trends`)
- Use **`Builder`** roll controls (`+1`/`-1` strike, **Roll Out** to next expiry, **Add Wing**) to inspect **Cashflow**, **Δ/Θ/ν/Margin Δ**, and the overlaid adjusted curve before trading.
- Watch **`Analytics → Trends`** (`5m / 15m / 30m` deltas): falling Call OI + rising Put OI + climbing PCR confirms bullish continuation better than any single candle.

### 4. Quick Checklist to Avoid Bad Results
- Always **refresh open Sensibull tabs after reloading** the extension in `chrome://extensions`.
- Always **verify live bid-ask spreads and limit prices** on your broker before placing orders (SensiEdge prices off LTP).
- Never ignore **`NO-TRADE` banners** or **`HIGH` Event Flags**.
- Use **Copy Trade Ticket** or **Zerodha Basket CSV** alongside **Open in Sensibull Builder** to double-check every leg.

## Development & Verification

```bash
npm run typecheck   # TypeScript strict check
npm test            # Vitest suite (Black-76, PDF POP, GEX Blast, Advisor, Charges, DOM parsers, Metacache)
npm run build       # Builds sidepanel, dashboard, worker, main-tap.js (IIFE), bridge.js (IIFE), service-worker.js
```

To regenerate PNG icons after tweaking `scripts/gen-icons.py`:
```bash
python scripts/gen-icons.py
```

## Disclaimers

- **Not Financial Advice**: SensiEdge is an analytical calculator and decision-support tool for educational and research use only. Options trading involves substantial risk of loss.
- **Unofficial Tool**: SensiEdge is an independent open-source project and is not affiliated with, endorsed by, or sponsored by Sensibull or any brokerage. Sensibull API schemas and UI layouts may change at any time.
- **Privacy**: All market processing, strategy scoring, IndexedDB snapshots, and signal logs stay **local in your browser**. No external backend servers, analytics, or credential harvesting exist; the only network calls are to Sensibull domains, some authenticated and user-triggered (exact margin, Builder redirect, expiry fetch). POP/EV are **risk-neutral** model estimates priced off LTP, not real-world probabilities or executable prices — verify bid-ask before ordering.

## License

[MIT](LICENSE)

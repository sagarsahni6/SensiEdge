# SensiEdge

**SensiEdge** is an advanced Manifest V3 Chrome extension that fuses live data from open **Sensibull** browser tabs (`option-chain`, `live-options-charts`, `open-interest/*`, and Strategy Builder) into an institutional-grade options strategy generator, Black-76 calculator, Gamma Blast predictor, and risk workbench — running **100% locally in your browser**.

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
  - **1-Lot Fixed Mode**: All strategies and sizing recommendations default strictly to **1 lot**.
- **Native Sensibull Strategy Builder Bridge & Exports**
  - One-click **Open in Sensibull Builder** resolving exact `SQ()`/`RRe()` metacache tokens and creating a native `?builder_redirect_id=...` URL (with lot-unit quantity handling).
  - Exports: Generic Strategy CSV, Freeze-Sliced Zerodha Basket CSV, validated `sensiedge-v1` JSON export/import, and formatted Clipboard Trade Ticket.
- **Dual Responsive UI (OLED Dark & Light Themes)**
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
4. Open Sensibull (`https://web.sensibull.com/option-chain`, `live-options-charts`, or `open-interest/*`) and click the **SensiEdge** toolbar icon.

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
- **Privacy**: All market processing, strategy scoring, IndexedDB snapshots, and signal logs stay **100% local in your browser**. No external backend servers or credential harvesting exist.

## License

[MIT](LICENSE)

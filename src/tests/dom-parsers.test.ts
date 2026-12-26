import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { parseOptionChainDom } from '../content/parsers/dom-option-chain';
import { parseLiveChartsDom } from '../content/parsers/dom-live-charts';
import { parseOiChartsDom } from '../content/parsers/dom-oi-charts';

const FIXTURE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../');
const OC_FILE = 'Live NSE Option Chain_ NIFTY, BANKNIFTY, Stocks - Sensibull.html';
const LC_FILE = 'Live Options OI, IV, PCR, IVP & Max Pain Charts - Sensibull.html';
const OI_FILE = 'Open Interest Charts of NIFTY, BANKNIFTY, NSE - Sensibull.html';
const hasLocalFixtures =
  existsSync(resolve(FIXTURE_DIR, OC_FILE)) &&
  existsSync(resolve(FIXTURE_DIR, LC_FILE)) &&
  existsSync(resolve(FIXTURE_DIR, OI_FILE));

function loadLocalDom(filename: string): Document {
  const html = readFileSync(resolve(FIXTURE_DIR, filename), 'utf8');
  return new JSDOM(html).window.document;
}

describe('DOM fallback parsers (portable synthetic fixtures)', () => {
  it('parses minimal Sensibull Option Chain DOM via header mapping', () => {
    const html = `
      <div class="sn-page--option-chain">
        <div><span>NIFTY 25280.40 -0.96%</span><button>Info</button></div>
        <div>Expiry <button class="oc-expiries">29 Dec</button> Fut Price 25277.00 INDIAVIX 12.7 -0.4 IVP 10</div>
        <table>
          <thead>
            <tr><th colspan="3">CALLS</th><th>&nbsp;</th><th colspan="3">PUTS</th></tr>
            <tr><th>OI-lakh</th><th>Bid</th><th>Offer</th><th>LTP</th><th>Strike</th><th>IV</th><th>LTP</th><th>Offer</th><th>Bid</th><th>OI-lakh</th></tr>
          </thead>
          <tbody>
            <tr id="25200">
              <td>12.5</td><td>144.00</td><td>146.00</td><td>145.00 B S</td><td>25200</td><td>9.5</td><td>72.40 B S</td><td>73.10</td><td>71.90</td><td>18.2</td>
            </tr>
            <tr id="oc_atm_row" class="atm-row">
              <td>20.0</td><td>98.00</td><td>99.10</td><td>98.50 B S</td><td id="oc_atm_strike"><div class="strike-value">25300</div></td><td>8.9</td><td>121.15 B S</td><td>121.90</td><td>120.50</td><td>15.4</td>
            </tr>
          </tbody>
        </table>
      </div>
    `;
    const doc = new JSDOM(html).window.document;
    const ev = parseOptionChainDom(doc, 'https://web.sensibull.com/option-chain?tradingsymbol=NIFTY&expiry=2026-12-29');
    expect(ev).not.toBeNull();
    expect(ev!.underlying).toBe('NIFTY');
    expect(ev!.spotPrice).toBeCloseTo(25280.4, 1);
    expect(ev!.chain!.futurePrice).toBeCloseTo(25277, 0);
    expect(ev!.chain!.atmStrike).toBe(25300);
    expect(ev!.chain!.puts[25300]?.ltp).toBeCloseTo(121.15, 2);
    expect(ev!.chain!.puts[25300]?.bid).toBeCloseTo(120.5, 2);
    expect(ev!.chain!.puts[25300]?.ask).toBeCloseTo(121.9, 2);
    expect(ev!.chain!.calls[25200]?.bid).toBeCloseTo(144, 2);
    expect(ev!.chain!.calls[25200]?.ask).toBeCloseTo(146, 2);
    expect(ev!.chain!.calls[25200]?.oi).toBeCloseTo(12.5e5, -2);
    expect(ev!.metrics?.indiaVix?.value).toBeCloseTo(12.7, 1);
    expect(ev!.metrics?.ivp?.value).toBeCloseTo(10, 0);
  });

  it('parses minimal Live Options Charts DOM via intraday-chart-* card IDs', () => {
    const html = `
      <div class="sn-page--intraday-charts">
        <div><span>NIFTY 25280.40 -0.96%</span><button>Info</button></div>
        <div id="intraday-chart-pcr">Put-Call Ratio Current Value: 0.65</div>
        <div id="intraday-chart-max_pain">Max Pain Current Value: 25400</div>
        <div id="intraday-chart-iv">Option IV Current Value: 8.9</div>
        <div id="intraday-chart-ivp">IV Percentile Current Value: 10.1</div>
        <div id="intraday-chart-indiavix">INDIAVIX Current Value: 12.6</div>
        <div id="intraday-chart-oi_options">Call OI 25.57Cr Put OI 16.57Cr</div>
      </div>
    `;
    const doc = new JSDOM(html).window.document;
    const ev = parseLiveChartsDom(doc, 'https://web.sensibull.com/live-options-charts?tradingsymbol=NIFTY');
    expect(ev).not.toBeNull();
    expect(ev!.metrics?.pcr?.value).toBeCloseTo(0.65, 2);
    expect(ev!.metrics?.maxPain?.value).toBe(25400);
    expect(ev!.metrics?.optionIv?.value).toBeCloseTo(8.9, 1);
    expect(ev!.metrics?.ivp?.value).toBeCloseTo(10.1, 1);
    expect(ev!.metrics?.totalCallOi?.value).toBeCloseTo(25.57e7, -4);
  });

  it('parses minimal Open Interest Charts DOM with adjacent tags', () => {
    const html = `
      <div class="sn-page--oigraphs">
        <div role="tab" id="radix-:r1:-trigger-oi-change-vs-strike" data-state="active">OI Change</div>
        <div><span>NIFTY 25280.40 -0.96%</span><button>Info</button></div>
        <div><p>INDIAVIX</p><p>12.7</p><p>-0.4</p><p>PCR</p><p>0.6</p></div>
        <div><p>Call OI change</p><p>Put OI change</p><p>+4.03Cr</p><p>-16.18L</p></div>
      </div>
    `;
    const doc = new JSDOM(html).window.document;
    const ev = parseOiChartsDom(doc, 'https://web.sensibull.com/open-interest/oi-change-vs-strike?tradingsymbol=NIFTY');
    expect(ev).not.toBeNull();
    expect(ev!.oiActiveTab).toBe('oi-change-vs-strike');
    expect(ev!.metrics?.pcr?.value).toBeCloseTo(0.6, 1);
    expect(ev!.metrics?.indiaVix?.value).toBeCloseTo(12.7, 1);
    expect(ev!.metrics?.callOiChange?.value).toBeCloseTo(4.03e7, -4);
    expect(ev!.metrics?.putOiChange?.value).toBeCloseTo(-16.18e5, -3);
  });
});

describe.skipIf(!hasLocalFixtures)('DOM fallback parsers against local saved Sensibull HTML files', () => {
  it('parses Live NSE Option Chain HTML', () => {
    const doc = loadLocalDom(OC_FILE);
    const ev = parseOptionChainDom(doc, 'https://web.sensibull.com/option-chain?tradingsymbol=NIFTY&expiry=2026-12-29');
    expect(ev).not.toBeNull();
    expect(ev!.underlying).toBe('NIFTY');
    expect(ev!.spotPrice).toBeCloseTo(25280.4, 1);
    expect(ev!.chain!.futurePrice).toBeCloseTo(25277, 0);
    expect(ev!.chain!.expiry).toBe('2026-12-29');
    expect(ev!.chain!.atmStrike).toBe(25300);
    expect(ev!.metrics?.indiaVix?.value).toBeCloseTo(12.7, 1);
    expect(ev!.metrics?.ivp?.value).toBeCloseTo(10, 0);
    expect(Object.keys(ev!.chain!.calls).length).toBe(41);
    expect(Object.keys(ev!.chain!.puts).length).toBe(41);
    expect(ev!.chain!.puts[25300]?.ltp).toBeCloseTo(121.15, 2);
    expect(ev!.chain!.puts[25300]?.iv).toBeCloseTo(0.089, 3);
  });

  it('parses Live Options OI, IV, PCR, IVP & Max Pain Charts HTML', () => {
    const doc = loadLocalDom(LC_FILE);
    const ev = parseLiveChartsDom(doc, 'https://web.sensibull.com/live-options-charts?tradingsymbol=NIFTY');
    expect(ev).not.toBeNull();
    expect(ev!.underlying).toBe('NIFTY');
    expect(ev!.metrics?.pcr?.value).toBeCloseTo(0.65, 2);
    expect(ev!.metrics?.maxPain?.value).toBe(25400);
    expect(ev!.metrics?.optionIv?.value).toBeCloseTo(8.9, 1);
    expect(ev!.metrics?.ivp?.value).toBeCloseTo(10.1, 1);
    expect(ev!.metrics?.indiaVix?.value).toBeCloseTo(12.6, 1);
    expect(ev!.metrics?.futOi?.value).toBeCloseTo(1.04e7, -4);
    expect(ev!.metrics?.futOiChange?.value).toBeCloseTo(6890, 0);
    expect(ev!.metrics?.totalCallOi?.value).toBeCloseTo(25.57e7, -4);
    expect(ev!.metrics?.totalPutOi?.value).toBeCloseTo(16.57e7, -4);
  });

  it('parses Open Interest Charts HTML', () => {
    const doc = loadLocalDom(OI_FILE);
    const ev = parseOiChartsDom(doc, 'https://web.sensibull.com/open-interest/oi-change-vs-strike?tradingsymbol=NIFTY');
    expect(ev).not.toBeNull();
    expect(ev!.underlying).toBe('NIFTY');
    expect(ev!.metrics?.pcr?.value).toBeCloseTo(0.6, 1);
    expect(ev!.metrics?.indiaVix?.value).toBeCloseTo(12.7, 1);
    expect(ev!.metrics?.callOiChange?.value).toBeCloseTo(4.03e7, -4);
    expect(ev!.metrics?.putOiChange?.value).toBeCloseTo(-16.18e5, -3);
    expect(ev!.oiActiveTab).toBe('oi-change-vs-strike');
  });
});

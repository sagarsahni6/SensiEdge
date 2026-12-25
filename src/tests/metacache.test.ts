import { describe, expect, it } from 'vitest';
import { createMetacacheIndex, ingestMetacachePayload, normalizeTapMessage } from '../content/parsers/api-normalizer';

describe('Sensibull SQ/RRe metacache normalizer', () => {
  it('parses exact nested instrument_metacache schema (without leaf expiry/strike/instrument_type)', () => {
    const mockPayload = {
      data: {
        derivatives: {
          NIFTY: {
            default_lot_size: 65,
            default_multiplier: 1,
            default_ticksize: 0.05,
            derivatives: {
              '2026-12-29': {
                FUT: {
                  instrument_token: 1001,
                  tradingsymbol: 'NIFTY26DECFUT',
                  exchange: 'NFO',
                  expiry_type: 'monthly',
                },
                options: {
                  '25200': {
                    CE: {
                      instrument_token: 2001,
                      tradingsymbol: 'NIFTY26D2925200CE',
                      exchange: 'NFO',
                      expiry_type: 'monthly',
                    },
                    PE: {
                      instrument_token: 2002,
                      tradingsymbol: 'NIFTY26D2925200PE',
                      exchange: 'NFO',
                      expiry_type: 'monthly',
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const idx = createMetacacheIndex();
    const metas = ingestMetacachePayload(mockPayload, idx);
    expect(metas.length).toBe(3);

    const pe = idx.byToken.get(2002);
    expect(pe).toBeDefined();
    expect(pe!.underlying).toBe('NIFTY');
    expect(pe!.expiry).toBe('2026-12-29');
    expect(pe!.strike).toBe(25200);
    expect(pe!.instrumentType).toBe('PE');
    expect(pe!.lotSize).toBe(65);
    expect(pe!.tradingsymbol).toBe('NIFTY26D2925200PE');

    // Verify addon JSON-stringified format too
    const addonIdx = createMetacacheIndex();
    const addonPayload = {
      payload: {
        derivatives: {
          RELIANCE: JSON.stringify({
            default_lot_size: 500,
            derivatives: {
              '2026-12-29': {
                options: {
                  '1300.0': {
                    CE: {
                      instrument_token: 9001,
                      tradingsymbol: 'RELIANCE26DEC1300CE',
                      exchange: 'NFO',
                    },
                  },
                },
              },
            },
          }),
        },
      },
    };
    const addonMetas = ingestMetacachePayload(addonPayload, addonIdx);
    expect(addonMetas.length).toBe(1);
    expect(addonIdx.byToken.get(9001)?.strike).toBe(1300);
    expect(addonIdx.byToken.get(9001)?.lotSize).toBe(500);

    // Verify live_derivative_prices joins cleanly against the parsed metacache
    const chainEv = normalizeTapMessage(
      'live_derivative_prices',
      'https://oxide.sensibull.com/v1/compute/cache/live_derivative_prices/NIFTY',
      {
        data: {
          per_expiry_data: {
            '2026-12-29': {
              atm_strike: 25200,
              atm_iv: 10.5,
              future_price: 25277,
              options: [
                {
                  token: 2002,
                  last_price: 82.5,
                  oi: 500000,
                  oi_change: 10000,
                  volume: 120000,
                  is_liquid: true,
                  greeks_with_iv: { delta: -0.4, gamma: 0.001, theta: -12, vega: 8, iv: 10.5 },
                },
              ],
            },
          },
        },
      },
      'option-chain',
      'https://web.sensibull.com/option-chain?tradingsymbol=NIFTY',
      'Option Chain',
      idx,
      1000,
      'NIFTY',
    );
    expect(chainEv?.chains?.['2026-12-29']?.puts[25200]?.tradingsymbol).toBe('NIFTY26D2925200PE');
  });
});

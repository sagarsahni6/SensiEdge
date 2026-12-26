import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeSensibullWsFrame } from '../content/ws-codec';
import { createMetacacheIndex, normalizeTapMessage } from '../content/parsers/api-normalizer';
import { MultiTabStateHub } from '../background/state-hub';
import { validateBuilderLegs } from '../engine/overlay-gate';

function makeQuotePacket12(token: number, ltp: number, close: number): ArrayBuffer {
  const buf = new ArrayBuffer(12);
  const v = new DataView(buf);
  const div = (token & 255) === 3 ? 1e7 : 100;
  v.setInt32(0, token, false);
  v.setInt32(4, Math.round(ltp * div), false);
  v.setInt32(8, Math.round(close * div), false);
  return buf;
}

function makeQuotePacket64(token: number, ltp: number, close: number, volume: number, oi: number): ArrayBuffer {
  const buf = new ArrayBuffer(64);
  const v = new DataView(buf);
  v.setInt32(0, token, false);
  v.setInt32(4, Math.round(ltp * 100), false);
  v.setUint32(16, volume, false);
  v.setInt32(40, Math.round(close * 100), false);
  v.setInt32(44, 1700000000, false);
  v.setUint32(48, oi, false);
  v.setInt32(60, 1700000001, false);
  return buf;
}

function makeQuotePacket184(
  token: number,
  ltp: number,
  close: number,
  volume: number,
  oi: number,
  bid: number,
  bidQty: number,
  ask: number,
  askQty: number,
): ArrayBuffer {
  const buf = new ArrayBuffer(184);
  const v = new DataView(buf);
  v.setInt32(0, token, false);
  v.setInt32(4, Math.round(ltp * 100), false);
  v.setUint32(16, volume, false);
  v.setInt32(40, Math.round(close * 100), false);
  v.setInt32(44, 1700000000, false);
  v.setUint32(48, oi, false);
  v.setInt32(60, 1700000001, false);
  // Top buy level at offset 64
  v.setUint32(64, bidQty, false);
  v.setInt32(68, Math.round(bid * 100), false);
  v.setInt16(72, 3, false);
  // Top sell level at offset 124
  v.setUint32(124, askQty, false);
  v.setInt32(128, Math.round(ask * 100), false);
  v.setInt16(132, 4, false);
  return buf;
}

function prependPacketId(id: number, body: ArrayBuffer | Uint8Array): ArrayBuffer {
  const bodyBytes = body instanceof Uint8Array ? body : new Uint8Array(body);
  const out = new Uint8Array(1 + bodyBytes.byteLength);
  out[0] = id;
  out.set(bodyBytes, 1);
  return out.buffer;
}

describe('Sensibull binary WebSocket codec & API parity', () => {
  it('decodes 12B, 64B, 184B quote packets including 5-level bid/ask depth and currency scaling', async () => {
    const f12 = await decodeSensibullWsFrame(prependPacketId(1, makeQuotePacket12(25603, 84.5125, 84.5)));
    expect(f12?.kind).toBe('quote');
    if (f12?.kind === 'quote') {
      expect(f12.payload.tickSize).toBe(0.0025);
      expect(f12.payload.lastPrice).toBeCloseTo(84.5125, 4);
      expect(f12.payload.depth.buy).toEqual([]);
    }

    const f64 = await decodeSensibullWsFrame(prependPacketId(1, makeQuotePacket64(10101, 145.25, 140, 25000, 120000)));
    expect(f64?.kind).toBe('quote');
    if (f64?.kind === 'quote') {
      expect(f64.payload.mode).toBe('mini');
      expect(f64.payload.volume).toBe(25000);
      expect(f64.payload.oi).toBe(120000);
    }

    const f184 = await decodeSensibullWsFrame(
      prependPacketId(1, makeQuotePacket184(10101, 145.5, 140, 30000, 125000, 145.2, 650, 145.8, 520)),
    );
    expect(f184?.kind).toBe('quote');
    if (f184?.kind === 'quote') {
      expect(f184.payload.mode).toBe('full');
      expect(f184.payload.depth.buy[0]).toEqual({ price: 145.2, quantity: 650, orders: 3 });
      expect(f184.payload.depth.sell[0]).toEqual({ price: 145.8, quantity: 520, orders: 4 });
    }
  });

  it('decodes quote-batch (packet 2) and zlib-compressed option-chain (packet 3)', async () => {
    const q1 = makeQuotePacket12(10101, 150.0, 140.0);
    const q2 = makeQuotePacket184(10102, 80.5, 85.0, 9000, 50000, 80.25, 130, 80.75, 195);
    const batchBody = new ArrayBuffer(2 + 2 + q1.byteLength + 2 + q2.byteLength);
    const bv = new DataView(batchBody);
    bv.setInt16(0, 2, false);
    bv.setInt16(2, q1.byteLength, false);
    new Uint8Array(batchBody, 4, q1.byteLength).set(new Uint8Array(q1));
    bv.setInt16(4 + q1.byteLength, q2.byteLength, false);
    new Uint8Array(batchBody, 6 + q1.byteLength, q2.byteLength).set(new Uint8Array(q2));

    const batchFrame = await decodeSensibullWsFrame(prependPacketId(2, batchBody));
    expect(batchFrame?.kind).toBe('quote-batch');
    if (batchFrame?.kind === 'quote-batch') {
      expect(batchFrame.payload).toHaveLength(2);
      expect(batchFrame.payload[1].depth.buy[0].price).toBeCloseTo(80.25, 2);
      expect(batchFrame.payload[1].depth.sell[0].price).toBeCloseTo(80.75, 2);
    }

    const ocJson = JSON.stringify({
      atm_strike: 25300,
      atm_iv: 0.112,
      pcr: 0.85,
      max_pain_strike: 25300,
      future_price: 25310,
      chain: {
        '25300': {
          greeks: { call_delta: 0.52, gamma: 0.0011, theta: -18.5, vega: 11.2, iv: 0.112 },
          call: { token: 10101, last_price: 151.0, oi: 200000, oi_change: 15000, volume: 40000 },
          put: { token: 10102, last_price: 120.0, oi: 180000, oi_change: -5000, volume: 35000 },
        },
      },
    });
    const compressed = deflateSync(Buffer.from(ocJson, 'utf8'));
    const ocBody = new Uint8Array(4 + 8 + compressed.byteLength);
    new DataView(ocBody.buffer).setInt32(0, 256265, false);
    ocBody.set(Buffer.from('20261229', 'utf8'), 4);
    ocBody.set(compressed, 12);

    const ocFrame = await decodeSensibullWsFrame(prependPacketId(3, ocBody));
    expect(ocFrame?.kind).toBe('option-chain');
    if (ocFrame?.kind === 'option-chain') {
      expect(ocFrame.payload.expiry).toBe('2026-12-29');
      expect(ocFrame.payload.atmStrike).toBe(25300);
      expect(ocFrame.payload.pcr).toBe(0.85);
      expect(ocFrame.payload.chain['25300'].call?.last_price).toBe(151.0);
    }
  });

  it('preserves bid/ask, OI, volume, IV, and greeks across partial WS merges and handles API parity', async () => {
    const metaIndex = createMetacacheIndex();
    const metaPayload = {
      derivatives: {
        NIFTY: {
          default_lot_size: 65,
          default_multiplier: 1,
          default_tick_size: 0.1,
          derivatives: {
            '2026-12-29': {
              options: {
                '25300': {
                  CE: { instrument_token: 10101, tradingsymbol: 'NIFTY26DEC25300CE' },
                  PE: { instrument_token: 10102, tradingsymbol: 'NIFTY26DEC25300PE' },
                },
              },
            },
          },
        },
        BANKNIFTY: {
          default_lot_size: 30,
          default_multiplier: 1,
          default_tick_size: 0.05,
          derivatives: {
            '2026-12-29': {
              options: {
                '52000': {
                  CE: { instrument_token: 20201, tradingsymbol: 'BANKNIFTY26DEC52000CE' },
                },
              },
            },
          },
        },
      },
    };
    const metaEv = normalizeTapMessage(
      'instrument_metacache',
      'https://oxide.sensibull.com/v1/compute/cache/instrument_metacache/1',
      metaPayload,
      'option-chain',
      'https://web.sensibull.com/option-chain',
      'OC',
      metaIndex,
      1000,
      'NIFTY',
    );
    expect(metaEv?.metas?.[0].tickSize).toBe(0.1);

    const hub = new MultiTabStateHub();
    // Initial full API chain snapshot
    const apiEv = normalizeTapMessage(
      'live_derivative_prices',
      'https://oxide.sensibull.com/v1/compute/cache/live_derivative_prices/NIFTY',
      {
        data: {
          underlying_price: 25305,
          per_expiry_data: {
            '2026-12-29': {
              atm_strike: 25300,
              atm_iv: 11.2,
              future_price: 25315,
              options: [
                {
                  token: 10101,
                  last_price: 150,
                  oi: 500000,
                  oi_change: 20000,
                  volume: 100000,
                  greeks_with_iv: { delta: 0.5, gamma: 0.001, theta: -15, vega: 10, iv: 11.2 },
                },
              ],
            },
          },
        },
      },
      'option-chain',
      'https://web.sensibull.com/option-chain',
      'OC',
      metaIndex,
      2000,
      'NIFTY',
    );
    expect(apiEv).not.toBeNull();
    hub.ingest(1, apiEv!);

    // 184B WS quote carries bid/ask depth, updates LTP and preserves API greeks/IV
    const fullFrame = await decodeSensibullWsFrame(
      prependPacketId(1, makeQuotePacket184(10101, 152.5, 140, 120000, 520000, 152.2, 650, 152.8, 520)),
    );
    const wsFullEv = normalizeTapMessage(
      'ws_quote_batch',
      'wss://wsrelay.sensibull.com/broker/1',
      fullFrame?.kind === 'quote' ? [fullFrame.payload] : [],
      'option-chain',
      'https://web.sensibull.com/option-chain',
      'OC',
      metaIndex,
      3000,
      'NIFTY',
    );
    expect(wsFullEv).not.toBeNull();
    hub.ingest(1, wsFullEv!);

    let ce = hub.getSnapshot().underlyings.NIFTY.chains['2026-12-29'].calls[25300];
    expect(ce.bid).toBeCloseTo(152.2, 2);
    expect(ce.ask).toBeCloseTo(152.8, 2);
    expect(ce.bidQty).toBe(650);
    expect(ce.greeks?.delta).toBe(0.5);
    expect(ce.oi).toBe(520000);

    // Subsequent 12B LTP-only WS quote must NOT wipe bid/ask, OI, volume, or greeks
    const ltpFrame = await decodeSensibullWsFrame(prependPacketId(1, makeQuotePacket12(10101, 153.0, 140)));
    const wsLtpEv = normalizeTapMessage(
      'ws_quote_batch',
      'wss://wsrelay.sensibull.com/broker/1',
      ltpFrame?.kind === 'quote' ? [ltpFrame.payload] : [],
      'option-chain',
      'https://web.sensibull.com/option-chain',
      'OC',
      metaIndex,
      4000,
      'NIFTY',
    );
    hub.ingest(1, wsLtpEv!);

    ce = hub.getSnapshot().underlyings.NIFTY.chains['2026-12-29'].calls[25300];
    expect(ce.ltp).toBe(153.0);
    expect(ce.bid).toBeCloseTo(152.2, 2);
    expect(ce.ask).toBeCloseTo(152.8, 2);
    expect(ce.oi).toBe(520000);
    expect(ce.volume).toBe(120000);
    expect(ce.greeks?.delta).toBe(0.5);

    // Margin v5 response normalization (margin_required)
    const marginEv = normalizeTapMessage(
      'calculate_margin_v5',
      'https://oxide.sensibull.com/v1/compute/1/broker_data/calculate_margin_v5',
      { payload: { margin_required: 142500 } },
      'option-strategy-builder',
      'https://web.sensibull.com/option-strategy-builder',
      'Builder',
      metaIndex,
      4500,
      'NIFTY',
    );
    expect(marginEv?.builderState?.exactMargin).toBe(142500);

    // user_positions_v2 multi-symbol routing
    const posEv = normalizeTapMessage(
      'user_positions_v2',
      'https://oxide.sensibull.com/v1/compute/1/broker_data/user_positions_v2',
      {
        payload: {
          data: [
            { trading_symbol: 'NIFTY26DEC25300CE', quantity: -65, open_position_avg_price: 148.5 },
            { trading_symbol: 'BANKNIFTY26DEC52000CE', quantity: 30, average_price: 320.0 },
          ],
        },
      },
      'positions',
      'https://web.sensibull.com/positions',
      'Positions',
      metaIndex,
      5000,
      'NIFTY',
    );
    expect(posEv?.positions).toHaveLength(2);
    hub.ingest(2, posEv!);
    expect(hub.getSnapshot().underlyings.NIFTY.positions?.[0].entryPrice).toBe(148.5);
    expect(hub.getSnapshot().underlyings.NIFTY.positions?.[0].action).toBe('SELL');
    expect(hub.getSnapshot().underlyings.BANKNIFTY.positions?.[0].entryPrice).toBe(320.0);
    expect(hub.getSnapshot().underlyings.BANKNIFTY.positions?.[0].action).toBe('BUY');

    // quotes_v2 normalization with depth
    const qv2Ev = normalizeTapMessage(
      'quotes_v2',
      'https://oxide.sensibull.com/v1/compute/cache/quotes_v2',
      {
        payload: {
          NIFTY26DEC25300CE: {
            instrument_token: 10101,
            last_price: 154.0,
            depth: { buy: [{ price: 153.8, quantity: 325 }], sell: [{ price: 154.2, quantity: 260 }] },
          },
        },
      },
      'option-chain',
      'https://web.sensibull.com/option-chain',
      'OC',
      metaIndex,
      6000,
      'NIFTY',
    );
    expect(qv2Ev?.partialContracts?.[0].bid).toBe(153.8);
    expect(qv2Ev?.partialContracts?.[0].ask).toBe(154.2);

    // setActiveUnderlying switches even before the new symbol has ingested a chain
    hub.setActiveUnderlying('RELIANCE');
    expect(hub.getSnapshot().activeUnderlying).toBe('RELIANCE');
  });

  it('resolves numeric underlying tokens in live_derivative_prices via underlyer_list', () => {
    const metaIndex = createMetacacheIndex();
    normalizeTapMessage(
      'instrument_metacache',
      'https://oxide.sensibull.com/v1/compute/cache/instrument_metacache/1',
      {
        underlyer_list: {
          default_lot_size: 1,
          default_multiplier: 1,
          default_tick_size: 0.05,
          NSE: { INDICES: { INDEX: { BANKNIFTY: { instrument_token: 260105 } } } },
        },
        derivatives: {
          BANKNIFTY: {
            default_lot_size: 30,
            default_multiplier: 1,
            default_tick_size: 0.05,
            derivatives: {
              '2026-12-29': {
                options: {
                  '63000': {
                    CE: { instrument_token: 90101, tradingsymbol: 'BANKNIFTY26DEC63000CE' },
                  },
                },
              },
            },
          },
        },
      },
      'option-chain',
      'https://web.sensibull.com/option-chain',
      'OC',
      metaIndex,
      1000,
      'NIFTY',
    );
    const ev = normalizeTapMessage(
      'live_derivative_prices',
      'https://oxide.sensibull.com/v1/compute/cache/live_derivative_prices/260105?get_nse_feed=false',
      {
        data: {
          underlying_token: 260105,
          underlying_price: 62977.1,
          per_expiry_data: {
            '2026-12-29': {
              atm_strike: 63000,
              atm_iv: 12.1,
              future_price: 62945.6,
              options: [{ token: 90101, last_price: 350, oi: 120000, oi_change: 5000, volume: 25000 }],
            },
          },
        },
      },
      'option-chain',
      'https://web.sensibull.com/option-chain',
      'OC',
      metaIndex,
      2000,
      'NIFTY',
    );
    expect(ev).not.toBeNull();
    expect(ev!.underlying).toBe('BANKNIFTY');
    expect(ev!.chains?.['2026-12-29'].calls[63000].ltp).toBe(350);
  });

  it('aligns overlay validateBuilderLegs with 1-lot lock (integer 1-4)', () => {
    expect(
      validateBuilderLegs([
        { expiry: '2026-12-29', strike: 25300, optionType: 'CE', action: 'SELL', lots: 4, lotSize: 65, entryPrice: 120 },
      ]),
    ).toBe(true);
    expect(
      validateBuilderLegs([
        { expiry: '2026-12-29', strike: 25300, optionType: 'CE', action: 'SELL', lots: 5, lotSize: 65, entryPrice: 120 },
      ]),
    ).toBe(false);
  });
});

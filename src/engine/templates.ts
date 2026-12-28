import type { ExpiryChainData, OptionContract } from '../types/market';
import type { StrategyFamilyId, StrategyLeg } from '../types/strategy';
import { executableEntryPrice, suggestedLimitPrice } from './executable-pricing';

export interface StrategyFamilyMeta {
  id: StrategyFamilyId;
  label: string;
  category: 'NEUTRAL' | 'BULLISH' | 'BEARISH' | 'VOLATILITY' | 'MULTI_EXPIRY';
  requiresMultiExpiry?: boolean;
  defaultSelected?: boolean;
}

export const STRATEGY_FAMILIES: StrategyFamilyMeta[] = [
  { id: 'iron_condor', label: 'Iron Condor', category: 'NEUTRAL', defaultSelected: true },
  { id: 'iron_fly', label: 'Iron Fly', category: 'NEUTRAL', defaultSelected: true },
  { id: 'short_strangle', label: 'Short Strangle', category: 'NEUTRAL', defaultSelected: true },
  { id: 'short_straddle', label: 'Short Straddle', category: 'NEUTRAL', defaultSelected: true },
  { id: 'jade_lizard', label: 'Jade Lizard', category: 'NEUTRAL', defaultSelected: true },
  { id: 'reverse_jade_lizard', label: 'Reverse Jade Lizard', category: 'NEUTRAL', defaultSelected: true },
  { id: 'broken_wing_butterfly', label: 'Broken-Wing Fly', category: 'NEUTRAL', defaultSelected: true },
  { id: 'bull_put_spread', label: 'Bull Put Spread', category: 'BULLISH', defaultSelected: true },
  { id: 'bull_call_spread', label: 'Bull Call Spread', category: 'BULLISH', defaultSelected: true },
  { id: 'bear_call_spread', label: 'Bear Call Spread', category: 'BEARISH', defaultSelected: true },
  { id: 'bear_put_spread', label: 'Bear Put Spread', category: 'BEARISH', defaultSelected: true },
  { id: 'long_call_butterfly', label: 'Long Call Fly', category: 'NEUTRAL', defaultSelected: true },
  { id: 'long_put_butterfly', label: 'Long Put Fly', category: 'NEUTRAL', defaultSelected: true },
  { id: 'call_ratio_spread', label: 'Call Ratio (1:2)', category: 'BULLISH', defaultSelected: true },
  { id: 'put_ratio_spread', label: 'Put Ratio (1:2)', category: 'BEARISH', defaultSelected: true },
  { id: 'call_backspread', label: 'Call Backspread (1:2)', category: 'VOLATILITY', defaultSelected: true },
  { id: 'put_backspread', label: 'Put Backspread (1:2)', category: 'VOLATILITY', defaultSelected: true },
  { id: 'long_call', label: 'Long Call', category: 'BULLISH', defaultSelected: true },
  { id: 'long_put', label: 'Long Put', category: 'BEARISH', defaultSelected: true },
  { id: 'long_straddle', label: 'Long Straddle', category: 'VOLATILITY', defaultSelected: true },
  { id: 'long_strangle', label: 'Long Strangle', category: 'VOLATILITY', defaultSelected: true },
  { id: 'call_calendar', label: 'Call Calendar', category: 'MULTI_EXPIRY', requiresMultiExpiry: true, defaultSelected: true },
  { id: 'put_calendar', label: 'Put Calendar', category: 'MULTI_EXPIRY', requiresMultiExpiry: true, defaultSelected: true },
  { id: 'call_diagonal', label: 'Call Diagonal', category: 'MULTI_EXPIRY', requiresMultiExpiry: true, defaultSelected: true },
  { id: 'put_diagonal', label: 'Put Diagonal', category: 'MULTI_EXPIRY', requiresMultiExpiry: true, defaultSelected: true },
  { id: 'double_calendar', label: 'Double Calendar', category: 'MULTI_EXPIRY', requiresMultiExpiry: true, defaultSelected: true },
];

export interface CandidateBlueprint {
  name: string;
  family: StrategyFamilyId;
  category: StrategyFamilyMeta['category'];
  legs: StrategyLeg[];
  labels?: string[];
}

export function contractToLeg(
  c: OptionContract,
  action: 'BUY' | 'SELL',
  lots: number,
  forwardPrice: number,
  fallbackIv: number,
  idx: number,
): StrategyLeg {
  const exec = executableEntryPrice(c, action);
  return {
    id: `${c.expiry}-${c.strike}-${c.optionType}-${action}-${idx}`,
    underlying: c.underlying,
    expiry: c.expiry,
    expiryLabel: c.expiryLabel,
    strike: c.strike,
    optionType: c.optionType,
    action,
    lots,
    lotSize: c.lotSize,
    entryPrice: exec.price,
    currentLtp: c.ltp,
    bid: c.bid ?? null,
    ask: c.ask ?? null,
    midPrice: exec.mid,
    limitPrice: suggestedLimitPrice(c, action),
    spreadPct: exec.spreadPct,
    quoteUpdatedAt: (c.quoteUpdatedAt ?? c.updatedAt) > 0 ? (c.quoteUpdatedAt ?? c.updatedAt) : undefined,
    dataUpdatedAt: c.updatedAt > 0 ? c.updatedAt : undefined,
    priceSource: exec.source,
    bidQty: c.bidQty ?? null,
    askQty: c.askQty ?? null,
    iv: c.iv && c.iv > 0 ? c.iv : fallbackIv > 0 ? fallbackIv : 0,
    ivSource: c.iv && c.iv > 0 ? 'MARKET' : fallbackIv > 0 ? 'ASSUMED' : 'UNAVAILABLE',
    forwardPrice,
    tradingsymbol: c.tradingsymbol,
    oi: c.oi,
    volume: c.volume,
    greeks: c.greeks ?? undefined,
    isLiquid: c.isLiquid,
    warnings: [
      ...(c.liquidityWarnings ?? []),
      ...(exec.source === 'EXECUTABLE'
        ? []
        : ['Bid/ask unavailable — liquidity unverified, entry priced at LTP.']),
      ...(c.iv && c.iv > 0
        ? []
        : [fallbackIv > 0 ? 'Contract IV unavailable — assumed IV used and labelled.' : 'Contract IV unavailable.']),
    ],
  };
}

function getSortedStrikes(chain: ExpiryChainData, validCheck: (c: OptionContract) => boolean): number[] {
  const strikes = new Set<number>();
  for (const [k, c] of Object.entries(chain.calls)) {
    if (validCheck(c)) strikes.add(Number(k));
  }
  for (const [k, p] of Object.entries(chain.puts)) {
    if (validCheck(p)) strikes.add(Number(k));
  }
  return Array.from(strikes).sort((a, b) => a - b);
}

function findAtmIndex(strikes: number[], atm: number): number {
  let bestIdx = 0;
  let bestDist = Infinity;
  strikes.forEach((s, i) => {
    const d = Math.abs(s - atm);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  });
  return bestIdx;
}

export function enumerateCandidates(
  primary: ExpiryChainData,
  secondary: ExpiryChainData | null,
  enabledFamilies: Set<StrategyFamilyId>,
  lots: number,
  validCheck: (c: OptionContract) => boolean,
): CandidateBlueprint[] {
  const out: CandidateBlueprint[] = [];
  const strikes = getSortedStrikes(primary, validCheck);
  if (strikes.length < 3) return out;
  const fwd = primary.futurePrice > 0 ? primary.futurePrice : strikes[Math.floor(strikes.length / 2)];
  const atmIdx = findAtmIndex(strikes, primary.atmStrike > 0 ? primary.atmStrike : fwd);
  const atmIv = primary.atmIv && primary.atmIv > 0 ? primary.atmIv : 0;

  const ce = (s: number): OptionContract | undefined => {
    const c = primary.calls[s];
    return c && validCheck(c) ? c : undefined;
  };
  const pe = (s: number): OptionContract | undefined => {
    const p = primary.puts[s];
    return p && validCheck(p) ? p : undefined;
  };

  const push = (
    family: StrategyFamilyId,
    label: string,
    category: StrategyFamilyMeta['category'],
    rawLegs: Array<{ c: OptionContract | undefined; action: 'BUY' | 'SELL'; mult?: number; fwd?: number; iv?: number }>,
  ) => {
    if (!enabledFamilies.has(family)) return;
    if (rawLegs.some((x) => !x.c)) return;
    const legs = rawLegs.map((x, idx) =>
      contractToLeg(x.c!, x.action, lots * (x.mult ?? 1), x.fwd ?? fwd, x.iv ?? atmIv, idx),
    );
    const labels: string[] = [];
    // Jade lizard no-upside-risk condition: net credit must cover the
    // call-spread width. Checked and labelled, never assumed.
    if (family === 'jade_lizard' || family === 'reverse_jade_lizard') {
      const perUnitCredit = legs.reduce(
        (sum, l) => sum + (l.action === 'SELL' ? l.entryPrice : -l.entryPrice) * l.lots,
        0,
      );
      const spreadLegs = legs.filter((l) =>
        family === 'jade_lizard' ? l.optionType === 'CE' : l.optionType === 'PE',
      );
      const width =
        spreadLegs.length >= 2
          ? Math.abs(spreadLegs[0].strike - spreadLegs[1].strike)
          : 0;
      if (width > 0 && perUnitCredit >= width) {
        labels.push(
          family === 'jade_lizard'
            ? 'No upside risk at expiry: net credit covers the call-spread width.'
            : 'No downside risk at expiry: net credit covers the put-spread width.',
        );
      } else {
        labels.push(
          family === 'jade_lizard'
            ? 'Upside risk remains: net credit is below the call-spread width.'
            : 'Downside risk remains: net credit is below the put-spread width.',
        );
      }
    }
    out.push({ name: label, family, category, legs, labels });
  };

  // --- Single-leg directional ---
  for (const off of [-2, -1, 0, 1, 2, 3]) {
    const k = strikes[atmIdx + off];
    if (!k) continue;
    push('long_call', `Long Call ${k}C`, 'BULLISH', [{ c: ce(k), action: 'BUY' }]);
    push('long_put', `Long Put ${k}P`, 'BEARISH', [{ c: pe(k), action: 'BUY' }]);
  }

  // --- ATM-anchored neutral / volatility (straddle bodies ATM and ±1/±2) ---
  const atmK = strikes[atmIdx];
  for (const off of [-2, -1, 0, 1, 2]) {
    const k = strikes[atmIdx + off];
    if (!k) continue;
    push('short_straddle', `Short Straddle ${k}`, 'NEUTRAL', [
      { c: ce(k), action: 'SELL' },
      { c: pe(k), action: 'SELL' },
    ]);
    push('long_straddle', `Long Straddle ${k}`, 'VOLATILITY', [
      { c: ce(k), action: 'BUY' },
      { c: pe(k), action: 'BUY' },
    ]);
  }
  void atmK;

  // Iron Fly around ATM and ±1 strike
  for (const offset of [-1, 0, 1]) {
    const ci = atmIdx + offset;
    if (ci < 0 || ci >= strikes.length) continue;
    const bodyK = strikes[ci];
    for (const w of [2, 3, 4, 5]) {
      const loK = strikes[ci - w];
      const hiK = strikes[ci + w];
      if (!loK || !hiK) continue;
      push('iron_fly', `Iron Fly ${loK}/${bodyK}/${hiK}`, 'NEUTRAL', [
        { c: pe(loK), action: 'BUY' },
        { c: pe(bodyK), action: 'SELL' },
        { c: ce(bodyK), action: 'SELL' },
        { c: ce(hiK), action: 'BUY' },
      ]);
    }
  }

  // Short/Long Strangles & Iron Condors
  for (const pOff of [1, 2, 3, 4, 5, 6]) {
    for (const cOff of [1, 2, 3, 4, 5, 6]) {
      if (Math.abs(pOff - cOff) > 2) continue;
      const spK = strikes[atmIdx - pOff];
      const scK = strikes[atmIdx + cOff];
      if (!spK || !scK) continue;
      if (pOff >= 2 && cOff >= 2 && pOff <= 5 && cOff <= 5) {
        push('short_strangle', `Short Strangle ${spK}P / ${scK}C`, 'NEUTRAL', [
          { c: pe(spK), action: 'SELL' },
          { c: ce(scK), action: 'SELL' },
        ]);
        push('long_strangle', `Long Strangle ${spK}P / ${scK}C`, 'VOLATILITY', [
          { c: pe(spK), action: 'BUY' },
          { c: ce(scK), action: 'BUY' },
        ]);
      }
      for (const [putWing, callWing] of [[2, 2], [3, 3], [4, 4], [2, 3], [3, 2], [2, 4], [4, 2], [3, 5], [5, 3]] as const) {
        const lpK = strikes[atmIdx - pOff - putWing];
        const lcK = strikes[atmIdx + cOff + callWing];
        if (!lpK || !lcK) continue;
        push('iron_condor', `Iron Condor ${lpK}/${spK}P — ${scK}/${lcK}C`, 'NEUTRAL', [
          { c: pe(lpK), action: 'BUY' },
          { c: pe(spK), action: 'SELL' },
          { c: ce(scK), action: 'SELL' },
          { c: ce(lcK), action: 'BUY' },
        ]);
      }
    }
  }

  // Jade Lizard (Short Put + Bear Call Spread) & Reverse Jade Lizard
  for (const pOff of [1, 2, 3, 4]) {
    for (const cOff of [1, 2, 3, 4]) {
      const spK = strikes[atmIdx - pOff];
      const scK = strikes[atmIdx + cOff];
      const lcK = strikes[atmIdx + cOff + 2];
      const lpK = strikes[atmIdx - pOff - 2];
      if (spK && scK && lcK) {
        push('jade_lizard', `Jade Lizard ${spK}P / ${scK}-${lcK}C`, 'NEUTRAL', [
          { c: pe(spK), action: 'SELL' },
          { c: ce(scK), action: 'SELL' },
          { c: ce(lcK), action: 'BUY' },
        ]);
      }
      if (scK && spK && lpK) {
        push('reverse_jade_lizard', `Rev Jade Lizard ${lpK}-${spK}P / ${scK}C`, 'NEUTRAL', [
          { c: ce(scK), action: 'SELL' },
          { c: pe(spK), action: 'SELL' },
          { c: pe(lpK), action: 'BUY' },
        ]);
      }
    }
  }

  // Vertical Debit & Credit Spreads
  for (const startOff of [-3, -2, -1, 0, 1, 2, 3, 4]) {
    for (const w of [1, 2, 3, 4]) {
      const k1 = strikes[atmIdx + startOff];
      const k2 = strikes[atmIdx + startOff + w];
      if (!k1 || !k2) continue;
      if (startOff >= -1 && startOff <= 3) {
        push('bull_call_spread', `Bull Call ${k1}/${k2}C`, 'BULLISH', [
          { c: ce(k1), action: 'BUY' },
          { c: ce(k2), action: 'SELL' },
        ]);
      }
      if (startOff >= 0 && startOff <= 5) {
        push('bear_call_spread', `Bear Call ${k1}/${k2}C`, 'BEARISH', [
          { c: ce(k1), action: 'SELL' },
          { c: ce(k2), action: 'BUY' },
        ]);
      }
      const pk1 = strikes[atmIdx - startOff - w];
      const pk2 = strikes[atmIdx - startOff];
      if (!pk1 || !pk2) continue;
      if (startOff >= 0 && startOff <= 5) {
        push('bull_put_spread', `Bull Put ${pk2}/${pk1}P`, 'BULLISH', [
          { c: pe(pk2), action: 'SELL' },
          { c: pe(pk1), action: 'BUY' },
        ]);
      }
      if (startOff >= -1 && startOff <= 3) {
        push('bear_put_spread', `Bear Put ${pk2}/${pk1}P`, 'BEARISH', [
          { c: pe(pk2), action: 'BUY' },
          { c: pe(pk1), action: 'SELL' },
        ]);
      }
    }
  }

  // Butterflies & Broken-Wing Butterflies
  for (const cOff of [-1, 0, 1, 2]) {
    const mid = atmIdx + cOff;
    for (const w of [2, 3, 4]) {
      const lo = strikes[mid - w];
      const md = strikes[mid];
      const hi = strikes[mid + w];
      const hiBroken = strikes[mid + w + 1];
      if (lo && md && hi) {
        push('long_call_butterfly', `Call Fly ${lo}/${md}/${hi}`, 'NEUTRAL', [
          { c: ce(lo), action: 'BUY' },
          { c: ce(md), action: 'SELL', mult: 2 },
          { c: ce(hi), action: 'BUY' },
        ]);
        push('long_put_butterfly', `Put Fly ${lo}/${md}/${hi}`, 'NEUTRAL', [
          { c: pe(lo), action: 'BUY' },
          { c: pe(md), action: 'SELL', mult: 2 },
          { c: pe(hi), action: 'BUY' },
        ]);
      }
      const loBroken = strikes[mid - w - 1];
      if (lo && md && hiBroken) {
        push('broken_wing_butterfly', `Call BWB ${lo}/${md}/${hiBroken} (broken upside)`, 'NEUTRAL', [
          { c: ce(lo), action: 'BUY' },
          { c: ce(md), action: 'SELL', mult: 2 },
          { c: ce(hiBroken), action: 'BUY' },
        ]);
        push('broken_wing_butterfly', `Put BWB ${lo}/${md}/${hiBroken} (broken upside)`, 'NEUTRAL', [
          { c: pe(lo), action: 'BUY' },
          { c: pe(md), action: 'SELL', mult: 2 },
          { c: pe(hiBroken), action: 'BUY' },
        ]);
      }
      if (loBroken && md && hi) {
        push('broken_wing_butterfly', `Call BWB ${loBroken}/${md}/${hi} (broken downside)`, 'NEUTRAL', [
          { c: ce(loBroken), action: 'BUY' },
          { c: ce(md), action: 'SELL', mult: 2 },
          { c: ce(hi), action: 'BUY' },
        ]);
        push('broken_wing_butterfly', `Put BWB ${loBroken}/${md}/${hi} (broken downside)`, 'NEUTRAL', [
          { c: pe(loBroken), action: 'BUY' },
          { c: pe(md), action: 'SELL', mult: 2 },
          { c: pe(hi), action: 'BUY' },
        ]);
      }
    }
  }

  // Ratio Spreads & Backspreads (1:2)
  for (const off of [0, 1, 2]) {
    for (const w of [1, 2, 3]) {
      const ck1 = strikes[atmIdx + off];
      const ck2 = strikes[atmIdx + off + w];
      if (ck1 && ck2) {
        push('call_ratio_spread', `Call Ratio ${ck1}/${ck2} (1:2)`, 'BULLISH', [
          { c: ce(ck1), action: 'BUY' },
          { c: ce(ck2), action: 'SELL', mult: 2 },
        ]);
        push('call_backspread', `Call Backspread ${ck1}/${ck2} (1:2)`, 'VOLATILITY', [
          { c: ce(ck1), action: 'SELL' },
          { c: ce(ck2), action: 'BUY', mult: 2 },
        ]);
      }
      const pk2 = strikes[atmIdx - off];
      const pk1 = strikes[atmIdx - off - w];
      if (pk1 && pk2) {
        push('put_ratio_spread', `Put Ratio ${pk2}/${pk1} (1:2)`, 'BEARISH', [
          { c: pe(pk2), action: 'BUY' },
          { c: pe(pk1), action: 'SELL', mult: 2 },
        ]);
        push('put_backspread', `Put Backspread ${pk2}/${pk1} (1:2)`, 'VOLATILITY', [
          { c: pe(pk2), action: 'SELL' },
          { c: pe(pk1), action: 'BUY', mult: 2 },
        ]);
      }
    }
  }

  // Multi-expiry Calendars & Diagonals
  if (secondary && secondary.expiry > primary.expiry) {
    const fwd2 = secondary.futurePrice > 0 ? secondary.futurePrice : fwd;
    const iv2 = secondary.atmIv && secondary.atmIv > 0 ? secondary.atmIv : atmIv;
    const ce2 = (s: number) => {
      const c = secondary.calls[s];
      return c && validCheck(c) ? c : undefined;
    };
    const pe2 = (s: number) => {
      const p = secondary.puts[s];
      return p && validCheck(p) ? p : undefined;
    };

    for (const off of [-3, -2, -1, 0, 1, 2, 3]) {
      const k = strikes[atmIdx + off];
      if (!k) continue;
      push('call_calendar', `Call Calendar ${k} (${primary.expiryLabel ?? primary.expiry}/${secondary.expiryLabel ?? secondary.expiry})`, 'MULTI_EXPIRY', [
        { c: ce(k), action: 'SELL', fwd, iv: atmIv },
        { c: ce2(k), action: 'BUY', fwd: fwd2, iv: iv2 },
      ]);
      push('put_calendar', `Put Calendar ${k} (${primary.expiryLabel ?? primary.expiry}/${secondary.expiryLabel ?? secondary.expiry})`, 'MULTI_EXPIRY', [
        { c: pe(k), action: 'SELL', fwd, iv: atmIv },
        { c: pe2(k), action: 'BUY', fwd: fwd2, iv: iv2 },
      ]);
    }
    for (const w of [1, 2, 3, 4]) {
      for (const shift of [-2, -1, 1, 2]) {
        const scK = strikes[atmIdx + w];
        const lcK = strikes[atmIdx + w + shift];
        if (scK && lcK && lcK !== scK) {
          push('call_diagonal', `Call Diagonal ${lcK}→${scK}`, 'MULTI_EXPIRY', [
            { c: ce(scK), action: 'SELL', fwd, iv: atmIv },
            { c: ce2(lcK), action: 'BUY', fwd: fwd2, iv: iv2 },
          ]);
        }
        const spK = strikes[atmIdx - w];
        const lpK = strikes[atmIdx - w - shift];
        if (spK && lpK && lpK !== spK) {
          push('put_diagonal', `Put Diagonal ${lpK}→${spK}`, 'MULTI_EXPIRY', [
            { c: pe(spK), action: 'SELL', fwd, iv: atmIv },
            { c: pe2(lpK), action: 'BUY', fwd: fwd2, iv: iv2 },
          ]);
        }
      }
    }
    for (const off of [1, 2, 3]) {
      const pk = strikes[atmIdx - off];
      const ck = strikes[atmIdx + off];
      if (pk && ck) {
        push('double_calendar', `Double Calendar ${pk}P / ${ck}C`, 'MULTI_EXPIRY', [
          { c: pe(pk), action: 'SELL', fwd, iv: atmIv },
          { c: pe2(pk), action: 'BUY', fwd: fwd2, iv: iv2 },
          { c: ce(ck), action: 'SELL', fwd, iv: atmIv },
          { c: ce2(ck), action: 'BUY', fwd: fwd2, iv: iv2 },
        ]);
      }
    }
  }

  return out;
}

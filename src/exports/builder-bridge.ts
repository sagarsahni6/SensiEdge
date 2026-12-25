import type { StrategyAnalytics, StrategyLeg } from '../types/strategy';
import { formatTradeTicket } from './trade-ticket';

export function getSensibullBuilderUrl(underlying: string): string {
  return `https://web.sensibull.com/option-strategy-builder?instrument_symbol=${encodeURIComponent(underlying)}`;
}

export async function openInSensibullBuilder(
  name: string,
  underlying: string,
  legs: StrategyLeg[],
  analytics: StrategyAnalytics,
  rationale?: string,
): Promise<{ ok: boolean; message: string }> {
  const ticket = formatTradeTicket(name, underlying, legs, analytics, rationale);
  try {
    await navigator.clipboard.writeText(ticket);
  } catch {
    // clipboard may fail if unfocused
  }

  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        type: 'SEND_TO_BUILDER',
        underlying,
        legs: legs.map((l) => ({
          tradingsymbol: l.tradingsymbol,
          expiry: l.expiry,
          strike: l.strike,
          optionType: l.optionType,
          action: l.action,
          lots: l.lots,
          lotSize: l.lotSize,
          entryPrice: l.entryPrice,
          iv: l.iv,
        })),
      },
      (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, message: 'Ticket copied. Open Sensibull Builder manually.' });
          return;
        }
        if (resp?.ok) {
          resolve({ ok: true, message: resp.message ?? 'Opened Sensibull Builder & copied ticket.' });
        } else {
          resolve({ ok: false, message: resp?.error ?? 'Copied ticket; open Builder manually.' });
        }
      },
    );
  });
}

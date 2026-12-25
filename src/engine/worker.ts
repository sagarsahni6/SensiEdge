import { generateRankedStrategies, type GenerationRequest, type GenerationResult } from './generator';

self.onmessage = (ev: MessageEvent<{ requestId: number; payload: GenerationRequest }>) => {
  try {
    const result: GenerationResult = generateRankedStrategies(ev.data.payload);
    self.postMessage({ requestId: ev.data.requestId, ok: true, result });
  } catch (err) {
    self.postMessage({
      requestId: ev.data.requestId,
      ok: false,
      error: String(err instanceof Error ? err.message : err),
    });
  }
};

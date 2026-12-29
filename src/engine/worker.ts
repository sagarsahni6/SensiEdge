import { generateRankedStrategies, type GenerationRequest, type GenerationResult } from './generator';

self.onmessage = (ev: MessageEvent<{ requestId: number; payload: GenerationRequest }>) => {
  try {
    const result: GenerationResult = generateRankedStrategies(ev.data.payload);
    // Strip non-cloneable function property before structured cloning across Worker boundary.
    const safeResult: GenerationResult = result.regime
      ? {
          ...result,
          regime: (({ fitForFamily: _drop, ...rest }) => rest)(result.regime) as GenerationResult['regime'],
        }
      : result;
    self.postMessage({ requestId: ev.data.requestId, ok: true, result: safeResult });
  } catch (err) {
    self.postMessage({
      requestId: ev.data.requestId,
      ok: false,
      error: String(err instanceof Error ? err.message : err),
    });
  }
};

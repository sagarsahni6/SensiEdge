import {
  AiError,
  NVIDIA_NIM_BASE_URL,
  redactSecrets,
  type AiUsage,
} from './types';

export interface NimMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface NimCompletion {
  text: string;
  model: string;
  usage?: AiUsage;
}

type FetchImpl = typeof fetch;

export function stripReasoningTrace(text: string): string {
  let out = text;
  const close = out.lastIndexOf('</think>');
  if (close >= 0) out = out.slice(close + '</think>'.length);
  return out.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

export function parseRetryAfter(value: string | null, nowMs = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  return undefined;
}

function usageFrom(raw: unknown): AiUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    promptTokens: num(u.prompt_tokens),
    completionTokens: num(u.completion_tokens),
    totalTokens: num(u.total_tokens),
  };
}

async function errorFromResponse(response: Response): Promise<AiError> {
  let detail = '';
  try {
    const body = await response.text();
    detail = redactSecrets(body).slice(0, 300);
  } catch { /* ignore */ }
  const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
  const suffix = detail ? ` ${detail}` : '';
  if (response.status === 401) return new AiError('auth', `NVIDIA rejected the API key (401). Check or replace the key in Settings.${suffix}`, 401);
  if (response.status === 403) return new AiError('forbidden', `NVIDIA forbade this request (403). The key may lack model access.${suffix}`, 403);
  if (response.status === 404) return new AiError('model_unavailable', `NVIDIA model or endpoint unavailable (404). Check the model ID.${suffix}`, 404);
  if (response.status === 429) return new AiError('rate_limited', `NVIDIA rate limit reached (429). Wait and retry; deterministic SensiEdge still works.${suffix}`, 429, retryAfterMs);
  if (response.status >= 500) return new AiError('server', `NVIDIA server error (${response.status}). Retry later.${suffix}`, response.status, retryAfterMs);
  return new AiError('invalid_request', `NVIDIA request failed (${response.status}).${suffix}`, response.status, retryAfterMs);
}

function mapFetchError(err: unknown, timedOut: boolean): AiError {
  if (err instanceof AiError) return err;
  if (timedOut) return new AiError('timeout', 'NVIDIA request timed out. Try again or increase AI timeout in Settings.');
  const name = err instanceof Error ? err.name : '';
  if (name === 'AbortError') return new AiError('aborted', 'AI request cancelled.');
  return new AiError('offline', `Could not reach NVIDIA NIM: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
}

export interface NimRequestOptions {
  apiKey: string;
  model: string;
  messages: NimMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: FetchImpl;
  onToken?: (delta: string, fullText: string) => void;
}

/** Parse one SSE chunk buffer; returns complete data payloads + remainder. */
export function parseSseBuffer(buffer: string): { payloads: string[]; remainder: string } {
  const parts = buffer.split(/\r?\n\r?\n/);
  const remainder = parts.pop() ?? '';
  const payloads: string[] = [];
  for (const part of parts) {
    for (const line of part.split(/\r?\n/)) {
      if (line.startsWith('data:')) payloads.push(line.slice(5).trim());
    }
  }
  return { payloads, remainder };
}

export function deltaFromStreamPayload(payload: string): { delta: string; usage?: AiUsage; model?: string } {
  if (!payload || payload === '[DONE]') return { delta: '' };
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = (choices[0] ?? {}) as Record<string, unknown>;
    const deltaObj = (first.delta ?? first.message ?? {}) as Record<string, unknown>;
    const content = typeof deltaObj.content === 'string' ? deltaObj.content : '';
    return {
      delta: content,
      usage: usageFrom(parsed.usage),
      model: typeof parsed.model === 'string' ? parsed.model : undefined,
    };
  } catch {
    return { delta: '' };
  }
}

export async function nimChatCompletion(opts: NimRequestOptions): Promise<NimCompletion> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const controller = new AbortController();
  let timedOut = false;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const streaming = Boolean(opts.onToken);
  try {
    const response = await fetchImpl(`${NVIDIA_NIM_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opts.apiKey}`,
        'Content-Type': 'application/json',
        Accept: streaming ? 'text/event-stream' : 'application/json',
      },
      body: JSON.stringify({
        model: opts.model,
        messages: opts.messages,
        temperature: opts.temperature ?? 0.2,
        top_p: 0.95,
        max_tokens: opts.maxTokens ?? 1200,
        stream: streaming,
      }),
      signal: controller.signal,
    });
    if (!response.ok) throw await errorFromResponse(response);

    if (!streaming) {
      const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      const choices = parsed && Array.isArray(parsed.choices) ? parsed.choices : [];
      const first = (choices[0] ?? {}) as Record<string, unknown>;
      const message = (first.message ?? {}) as Record<string, unknown>;
      const content = typeof message.content === 'string' ? message.content : '';
      if (!content.trim()) throw new AiError('invalid_response', 'NVIDIA returned an empty completion.');
      return {
        text: stripReasoningTrace(content),
        model: typeof parsed?.model === 'string' ? parsed.model : opts.model,
        usage: usageFrom(parsed?.usage),
      };
    }

    if (!response.body) throw new AiError('invalid_response', 'NVIDIA streaming response had no body.');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let full = '';
    let usage: AiUsage | undefined;
    let model = opts.model;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parsedBuffer = parseSseBuffer(buffer);
      buffer = parsedBuffer.remainder;
      for (const payload of parsedBuffer.payloads) {
        const part = deltaFromStreamPayload(payload);
        if (part.usage) usage = part.usage;
        if (part.model) model = part.model;
        if (part.delta) {
          full += part.delta;
          opts.onToken?.(part.delta, stripReasoningTrace(full));
        }
      }
    }
    if (buffer.trim()) {
      const { payloads } = parseSseBuffer(`${buffer}\n\n`);
      for (const payload of payloads) {
        const part = deltaFromStreamPayload(payload);
        if (part.usage) usage = part.usage;
        if (part.delta) full += part.delta;
      }
    }
    const text = stripReasoningTrace(full);
    if (!text) throw new AiError('invalid_response', 'NVIDIA returned an empty streamed completion.');
    return { text, model, usage };
  } catch (err) {
    throw mapFetchError(err, timedOut);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

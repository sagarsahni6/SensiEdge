import { nimChatCompletion, type NimMessage } from './nim-client';
import { buildAiMessages, repairMessages, type AiRole } from './prompts';
import {
  numericCrossCheckWarnings,
  parseEventExtraction,
  parseJudgeReview,
  parseStructuredReview,
  validateAiSnapshot,
} from './schemas';
import {
  AI_PROMPT_VERSION,
  AiError,
  aiFeatureEnabled,
  redactSecrets,
  sanitizeAiSettings,
  snapshotHash,
  type AiFeature,
  type AiResult,
  type AiSettings,
  type AiSnapshot,
  type AiStatus,
  type AiStructuredReview,
  type AiUsage,
} from './types';

export interface AiStorageArea {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface AiServiceDeps {
  sessionStorage: AiStorageArea;
  localStorage: AiStorageArea;
  hasPermission: () => Promise<boolean>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const KEY_SESSION = 'sensiedge-ai-key-session';
const KEY_LOCAL = 'sensiedge-ai-key-local';
const USAGE_KEY = 'sensiedge-ai-usage-v1';
const CACHE_KEY = 'sensiedge-ai-cache-v1';

interface UsageState {
  day: string;
  calls: number;
  tokens: number;
  lastError: string | null;
  lastModel: string | null;
}
interface CacheEntry {
  result: AiResult;
  expiresAt: number;
}

function istDay(nowMs: number): string {
  return new Date(nowMs + 5.5 * 3600_000).toISOString().slice(0, 10);
}

function ttlMs(feature: AiFeature): number {
  if (feature === 'market-brief' || feature === 'ask') return 10 * 60_000;
  if (feature === 'journal-coach' || feature === 'backtest-analyst') return 60 * 60_000;
  return 30 * 60_000;
}

function isStructured(feature: AiFeature): boolean {
  return feature !== 'market-brief' && feature !== 'ask';
}

export class AiService {
  private queue: Array<() => void> = [];
  private active = 0;
  private controllers = new Map<string, AbortController>();
  private memoryCache = new Map<string, CacheEntry>();

  constructor(private deps: AiServiceDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
  private sleep(ms: number): Promise<void> {
    return this.deps.sleep?.(ms) ?? new Promise((r) => setTimeout(r, ms));
  }

  async saveKey(key: string, settings: AiSettings): Promise<void> {
    const clean = key.trim();
    if (clean.length < 12) throw new AiError('invalid_request', 'Enter a valid NVIDIA API key.');
    if (settings.keyStorageMode === 'local') {
      await this.deps.localStorage.set({ [KEY_LOCAL]: clean });
      await this.deps.sessionStorage.remove(KEY_SESSION).catch(() => {});
    } else {
      await this.deps.sessionStorage.set({ [KEY_SESSION]: clean });
      await this.deps.localStorage.remove(KEY_LOCAL).catch(() => {});
    }
  }

  async removeKey(): Promise<void> {
    await Promise.all([
      this.deps.sessionStorage.remove(KEY_SESSION).catch(() => {}),
      this.deps.localStorage.remove(KEY_LOCAL).catch(() => {}),
    ]);
  }

  private async readKey(settings: AiSettings): Promise<string | null> {
    const primary = settings.keyStorageMode === 'local' ? this.deps.localStorage : this.deps.sessionStorage;
    const primaryKey = settings.keyStorageMode === 'local' ? KEY_LOCAL : KEY_SESSION;
    const res = await primary.get(primaryKey).catch(() => ({} as Record<string, unknown>));
    const value = res[primaryKey];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  private async readUsage(): Promise<UsageState> {
    const today = istDay(this.now());
    try {
      const res = await this.deps.localStorage.get(USAGE_KEY);
      const raw = res[USAGE_KEY] as Partial<UsageState> | undefined;
      if (raw && raw.day === today) {
        return {
          day: today,
          calls: typeof raw.calls === 'number' ? raw.calls : 0,
          tokens: typeof raw.tokens === 'number' ? raw.tokens : 0,
          lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
          lastModel: typeof raw.lastModel === 'string' ? raw.lastModel : null,
        };
      }
    } catch { /* fresh usage */ }
    return { day: today, calls: 0, tokens: 0, lastError: null, lastModel: null };
  }

  private async writeUsage(usage: UsageState): Promise<void> {
    await this.deps.localStorage.set({ [USAGE_KEY]: usage }).catch(() => {});
  }

  async status(settingsRaw: unknown): Promise<AiStatus> {
    const settings = sanitizeAiSettings(settingsRaw);
    const [permissionGranted, key, usage, cache] = await Promise.all([
      this.deps.hasPermission().catch(() => false),
      this.readKey(settings),
      this.readUsage(),
      this.readCache(),
    ]);
    return {
      enabled: settings.enabled,
      permissionGranted,
      keySaved: Boolean(key),
      keyStorageMode: settings.keyStorageMode,
      callsToday: usage.calls,
      tokensToday: usage.tokens,
      dailyCallBudget: settings.dailyCallBudget,
      dailyTokenBudget: settings.dailyTokenBudget,
      cacheEntries: Object.keys(cache).length,
      lastError: usage.lastError,
      lastModel: usage.lastModel,
    };
  }

  async clearCacheAndUsage(): Promise<void> {
    this.memoryCache.clear();
    await this.deps.localStorage.remove([CACHE_KEY, USAGE_KEY]).catch(() => {});
  }

  cancel(requestId: string): boolean {
    const controller = this.controllers.get(requestId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  private async readCache(): Promise<Record<string, CacheEntry>> {
    const now = this.now();
    const out: Record<string, CacheEntry> = {};
    for (const [k, v] of this.memoryCache) if (v.expiresAt > now) out[k] = v;
    try {
      const res = await this.deps.localStorage.get(CACHE_KEY);
      const raw = res[CACHE_KEY] as Record<string, CacheEntry> | undefined;
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          if (v && typeof v === 'object' && typeof v.expiresAt === 'number' && v.expiresAt > now && v.result) {
            out[k] = v;
            this.memoryCache.set(k, v);
          }
        }
      }
    } catch { /* memory cache only */ }
    return out;
  }

  private async writeCache(cache: Record<string, CacheEntry>): Promise<void> {
    const entries = Object.entries(cache).slice(-50);
    const trimmed = Object.fromEntries(entries);
    this.memoryCache = new Map(entries);
    await this.deps.localStorage.set({ [CACHE_KEY]: trimmed }).catch(() => {});
  }

  private async withQueue<T>(concurrency: number, fn: () => Promise<T>): Promise<T> {
    if (this.active >= concurrency) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }

  private modelFor(settings: AiSettings, feature: AiFeature, role: AiRole): string {
    if (settings.customModel) return settings.customModel;
    if (role === 'critic' || role === 'judge' || feature === 'multi-agent-review') {
      return settings.reasoningModel;
    }
    return settings.fastModel;
  }

  private async assertReady(settings: AiSettings, feature?: AiFeature): Promise<string> {
    if (!settings.enabled) throw new AiError('disabled', 'AI is off. Enable NVIDIA NIM AI in Settings first.');
    if (feature && !aiFeatureEnabled(settings, feature)) {
      throw new AiError('feature_disabled', `AI feature "${feature}" is disabled in Settings.`);
    }
    if (!(await this.deps.hasPermission().catch(() => false))) {
      throw new AiError(
        'permission_missing',
        'NVIDIA host permission is missing or was revoked. Re-enable AI in Settings to grant integrate.api.nvidia.com access.',
      );
    }
    const key = await this.readKey(settings);
    if (!key) {
      throw new AiError(
        'key_missing',
        settings.keyStorageMode === 'session'
          ? 'No NVIDIA API key in this Chrome session. Enter a fresh dedicated key in Settings.'
          : 'No NVIDIA API key saved on this device. Enter a fresh dedicated key in Settings.',
      );
    }
    return key;
  }

  private async reserveBudget(settings: AiSettings): Promise<UsageState> {
    const usage = await this.readUsage();
    if (usage.calls >= settings.dailyCallBudget) {
      throw new AiError('budget_exhausted', `Daily AI call budget reached (${usage.calls}/${settings.dailyCallBudget}). Increase it in Settings or wait until tomorrow IST.`);
    }
    if (usage.tokens >= settings.dailyTokenBudget) {
      throw new AiError('budget_exhausted', `Daily AI token budget reached (${usage.tokens}/${settings.dailyTokenBudget}). Increase it in Settings or wait until tomorrow IST.`);
    }
    return usage;
  }

  private async recordCall(
    settings: AiSettings,
    model: string,
    usageTokens?: AiUsage,
    error?: string,
  ): Promise<void> {
    const usage = await this.readUsage();
    usage.calls += 1;
    usage.tokens += usageTokens?.totalTokens ?? 0;
    usage.lastModel = model;
    usage.lastError = error ? redactSecrets(error).slice(0, 300) : null;
    await this.writeUsage(usage);
    void settings;
  }

  private async callModel(args: {
    settings: AiSettings;
    apiKey: string;
    model: string;
    messages: NimMessage[];
    maxTokens: number;
    signal?: AbortSignal;
    onToken?: (delta: string, full: string) => void;
  }): Promise<{ text: string; model: string; usage?: AiUsage }> {
    const models = [args.model];
    if (args.settings.fallbackModel && args.settings.fallbackModel !== args.model) {
      models.push(args.settings.fallbackModel);
    }
    let lastError: unknown = null;
    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.reserveBudget(args.settings);
          const result = await nimChatCompletion({
            apiKey: args.apiKey,
            model,
            messages: args.messages,
            temperature: 0.2,
            maxTokens: args.maxTokens,
            timeoutMs: args.settings.timeoutSec * 1000,
            signal: args.signal,
            fetchImpl: this.deps.fetchImpl,
            onToken: args.onToken,
          });
          await this.recordCall(args.settings, result.model, result.usage);
          return result;
        } catch (err) {
          lastError = err;
          const aiErr = err instanceof AiError ? err : new AiError('offline', String(err));
          await this.recordCall(args.settings, model, undefined, aiErr.message);
          if (aiErr.kind === 'model_unavailable' && i < models.length - 1) break;
          const retryable = aiErr.kind === 'rate_limited' || aiErr.kind === 'server';
          if (!retryable || attempt >= 2 || args.signal?.aborted) throw aiErr;
          const backoff = aiErr.retryAfterMs ?? Math.min(8000, 500 * 2 ** attempt);
          await this.sleep(Math.min(backoff, 15_000));
        }
      }
    }
    throw lastError instanceof AiError ? lastError : new AiError('offline', String(lastError));
  }

  async testConnection(settingsRaw: unknown): Promise<{ model: string; message: string }> {
    const settings = sanitizeAiSettings(settingsRaw);
    const apiKey = await this.assertReady(settings);
    const model = settings.customModel || settings.fastModel;
    const result = await this.withQueue(settings.concurrency, () =>
      this.callModel({
        settings,
        apiKey,
        model,
        messages: [
          { role: 'system', content: 'Reply with OK only.' },
          { role: 'user', content: 'Connection test.' },
        ],
        maxTokens: 16,
      }),
    );
    return { model: result.model, message: `Connected to NVIDIA NIM model ${result.model}.` };
  }

  async run(args: {
    requestId: string;
    settings: unknown;
    snapshot: unknown;
    onToken?: (delta: string, full: string) => void;
  }): Promise<AiResult> {
    const settings = sanitizeAiSettings(args.settings);
    const snapshot = validateAiSnapshot(args.snapshot);
    const apiKey = await this.assertReady(settings, snapshot.feature);
    const hash = snapshotHash(snapshot);
    const model = this.modelFor(settings, snapshot.feature, 'analyst');
    const cacheKey = `${hash}|${snapshot.feature}|${model}|${AI_PROMPT_VERSION}`;
    const cache = await this.readCache();
    const hit = cache[cacheKey];
    if (hit && hit.expiresAt > this.now()) {
      return { ...hit.result, cached: true };
    }

    const controller = new AbortController();
    this.controllers.set(args.requestId, controller);
    try {
      const result = await this.withQueue(settings.concurrency, async () => {
        if (snapshot.feature === 'multi-agent-review') {
          return this.runMultiAgent(settings, apiKey, snapshot, hash, controller.signal);
        }
        const role: AiRole =
          snapshot.feature === 'market-brief' ? 'brief'
            : snapshot.feature === 'ask' ? 'ask'
              : snapshot.feature === 'strategy-critic' ? 'critic'
                : snapshot.feature === 'journal-coach' || snapshot.feature === 'backtest-analyst' ? 'coach'
                  : snapshot.feature === 'event-notes' ? 'event'
                    : 'analyst';
        const stream = snapshot.feature === 'market-brief' || snapshot.feature === 'ask';
        const completion = await this.callModel({
          settings,
          apiKey,
          model: this.modelFor(settings, snapshot.feature, role),
          messages: buildAiMessages(snapshot, role),
          maxTokens: stream ? 1400 : 1200,
          signal: controller.signal,
          onToken: stream ? args.onToken : undefined,
        });
        return this.toResult(settings, apiKey, snapshot, hash, completion, controller.signal);
      });
      const nextCache = await this.readCache();
      nextCache[cacheKey] = { result, expiresAt: this.now() + ttlMs(snapshot.feature) };
      await this.writeCache(nextCache);
      return result;
    } finally {
      this.controllers.delete(args.requestId);
    }
  }

  private async toResult(
    settings: AiSettings,
    apiKey: string,
    snapshot: AiSnapshot,
    hash: string,
    completion: { text: string; model: string; usage?: AiUsage },
    signal?: AbortSignal,
  ): Promise<AiResult> {
    let text = completion.text;
    let structured: AiStructuredReview | undefined;
    let event: AiResult['event'];
    const warnings = numericCrossCheckWarnings(text, snapshot);
    if (isStructured(snapshot.feature)) {
      try {
        if (snapshot.feature === 'event-notes') event = parseEventExtraction(text);
        else structured = parseStructuredReview(text);
      } catch {
        const repaired = await this.callModel({
          settings,
          apiKey,
          model: completion.model,
          messages: repairMessages(text, snapshot.feature),
          maxTokens: 1200,
          signal,
        });
        text = repaired.text;
        try {
          if (snapshot.feature === 'event-notes') event = parseEventExtraction(text);
          else structured = parseStructuredReview(text);
          warnings.push('AI returned invalid JSON first; one repair retry was used.');
        } catch {
          throw new AiError('invalid_response', 'NVIDIA returned invalid structured JSON even after one repair retry.');
        }
      }
    }
    return {
      id: `${hash}-${this.now()}`,
      feature: snapshot.feature,
      model: completion.model,
      promptVersion: AI_PROMPT_VERSION,
      createdAt: this.now(),
      snapshotHash: hash,
      snapshotAgeSec:
        snapshot.dataUpdatedAt === null ? null : Math.max(0, Math.round((this.now() - snapshot.dataUpdatedAt) / 1000)),
      stale: snapshot.stale,
      text,
      structured,
      event,
      usage: completion.usage,
      cached: false,
      warnings,
    };
  }

  private async structuredCall(
    settings: AiSettings,
    apiKey: string,
    snapshot: AiSnapshot,
    role: AiRole,
    signal?: AbortSignal,
  ): Promise<{ review: AiStructuredReview; model: string; usage?: AiUsage; text: string }> {
    const completion = await this.callModel({
      settings,
      apiKey,
      model: this.modelFor(settings, snapshot.feature, role),
      messages: buildAiMessages(snapshot, role),
      maxTokens: 1200,
      signal,
    });
    try {
      return { review: parseStructuredReview(completion.text), model: completion.model, usage: completion.usage, text: completion.text };
    } catch {
      const repaired = await this.callModel({
        settings,
        apiKey,
        model: completion.model,
        messages: repairMessages(completion.text, snapshot.feature),
        maxTokens: 1200,
        signal,
      });
      try {
        return { review: parseStructuredReview(repaired.text), model: repaired.model, usage: repaired.usage, text: repaired.text };
      } catch {
        throw new AiError('invalid_response', `NVIDIA ${role} returned invalid structured JSON after repair retry.`);
      }
    }
  }

  private async runMultiAgent(
    settings: AiSettings,
    apiKey: string,
    snapshot: AiSnapshot,
    hash: string,
    signal?: AbortSignal,
  ): Promise<AiResult> {
    const analyst = await this.structuredCall(settings, apiKey, snapshot, 'analyst', signal);
    const critic = await this.structuredCall(settings, apiKey, snapshot, 'critic', signal);
    const judgeSnapshot: AiSnapshot = {
      ...snapshot,
      data: {
        ...snapshot.data,
        analyst_review: analyst.review,
        critic_review: critic.review,
      },
    };
    const completion = await this.callModel({
      settings,
      apiKey,
      model: this.modelFor(settings, snapshot.feature, 'judge'),
      messages: buildAiMessages(judgeSnapshot, 'judge'),
      maxTokens: 1200,
      signal,
    });
    let judge;
    try {
      judge = parseJudgeReview(completion.text, analyst.review, critic.review);
    } catch {
      const repaired = await this.callModel({
        settings,
        apiKey,
        model: completion.model,
        messages: repairMessages(completion.text, snapshot.feature),
        maxTokens: 1200,
        signal,
      });
      try {
        judge = parseJudgeReview(repaired.text, analyst.review, critic.review);
      } catch {
        throw new AiError('invalid_response', 'NVIDIA judge returned invalid structured JSON after repair retry.');
      }
    }
    const warnings = numericCrossCheckWarnings(
      `${judge.summary} ${judge.risks.join(' ')}`,
      snapshot,
    );
    if (judge.agreementLevel === 'low') warnings.push('Analyst and critic disagree strongly; treat AI review as uncertain.');
    return {
      id: `${hash}-${this.now()}`,
      feature: snapshot.feature,
      model: completion.model,
      promptVersion: AI_PROMPT_VERSION,
      createdAt: this.now(),
      snapshotHash: hash,
      snapshotAgeSec:
        snapshot.dataUpdatedAt === null ? null : Math.max(0, Math.round((this.now() - snapshot.dataUpdatedAt) / 1000)),
      stale: snapshot.stale,
      text: judge.summary,
      structured: judge,
      judge,
      usage: completion.usage,
      cached: false,
      warnings,
    };
  }
}

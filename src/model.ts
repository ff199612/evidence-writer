import type { AppConfig } from './config.js';

export type Role = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: Role;
  content: string;
}

export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  /** Ask the provider for JSON output. Automatically retried without it if unsupported. */
  json?: boolean;
}

export interface ChatUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ChatResult {
  content: string;
  model: string;
  usage?: ChatUsage;
  /** True when the provider rejected response_format and we retried without it. */
  jsonModeFallback: boolean;
}

export class ModelError extends Error {
  readonly status?: number;
  readonly code?: string;

  constructor(message: string, options: { status?: number; code?: string } = {}) {
    super(message);
    this.name = 'ModelError';
    this.status = options.status;
    this.code = options.code;
  }
}

export interface ModelStatus {
  available: boolean;
  message: string;
  endpoint: string;
  model: string;
}

export function modelEndpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) return '';
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

export function checkModelConfig(config: AppConfig): ModelStatus {
  const model = config.model.model.trim();
  const endpoint = modelEndpoint(config.model.baseUrl);
  if (!endpoint || !model) {
    return {
      available: false,
      message: 'Model not configured. Set OPENAI_BASE_URL and OPENAI_MODEL (OPENAI_API_KEY optional for local servers).',
      endpoint,
      model,
    };
  }
  return {
    available: true,
    message: 'Model configured',
    endpoint,
    model,
  };
}

interface CompletionPayload {
  choices?: Array<{ message?: { content?: unknown }; finish_reason?: string }>;
  model?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message?: string; type?: string; code?: string };
}

function extractContent(data: CompletionPayload): string {
  const content = data.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'object' && part && 'text' in part ? String((part as { text: unknown }).text) : ''))
      .join('');
  }
  return '';
}

function isJsonFormatUnsupported(status: number, message: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /response_format|json_object|json schema/i.test(message);
}

function isRetryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isReasoningUnsupported(status: number, message: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /reasoning|effort|unsupported parameter|not supported/i.test(message);
}

async function postCompletion(
  endpoint: string,
  apiKey: string,
  body: Record<string, unknown>,
  timeoutMs: number
): Promise<{ payload: CompletionPayload; status: number }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/timeout|abort/i.test(message)) {
      throw new ModelError(`Model request timed out after ${timeoutMs}ms`, { code: 'timeout' });
    }
    throw new ModelError(`Model request failed: ${message}`, { code: 'network' });
  }

  let payload: CompletionPayload;
  const raw = await response.text();
  try {
    payload = JSON.parse(raw) as CompletionPayload;
  } catch {
    throw new ModelError(
      `Model returned non-JSON response (HTTP ${response.status}): ${raw.slice(0, 300)}`,
      { status: response.status, code: 'invalid_response' }
    );
  }

  if (!response.ok) {
    const message = payload.error?.message ?? raw.slice(0, 300);
    throw new ModelError(message, {
      status: response.status,
      code: payload.error?.code ?? payload.error?.type,
    });
  }

  return { payload, status: response.status };
}

export async function chatComplete(
  config: AppConfig,
  messages: ChatMessage[],
  options: ChatOptions = {}
): Promise<ChatResult> {
  const status = checkModelConfig(config);
  if (!status.available) throw new ModelError(status.message, { code: 'not_configured' });

  const baseBody: Record<string, unknown> = {
    model: status.model,
    messages,
    temperature: options.temperature ?? 0,
  };

  let maxTokens = options.maxTokens;
  let includeReasoning = Boolean(config.model.reasoningEffort);
  const retries = Math.max(0, Math.min(5, config.model.maxRetries));
  let lastError: unknown;
  let jsonModeFallback = false;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const useJson = Boolean(options.json) && !jsonModeFallback;
    const body: Record<string, unknown> = { ...baseBody };
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    if (useJson) body.response_format = { type: 'json_object' };
    if (includeReasoning && config.model.reasoningEffort) {
      body.reasoning = { effort: config.model.reasoningEffort };
    }

    try {
      const { payload } = await postCompletion(status.endpoint, config.model.apiKey, body, config.model.timeoutMs);
      const content = extractContent(payload);
      // A reasoning model can spend the entire token budget before emitting any content.
      // Treat that as truncation first so the retry gets a larger budget.
      if (payload.choices?.[0]?.finish_reason === 'length') {
        throw new ModelError('Model output was truncated by the provider token limit', { code: 'truncated' });
      }
      if (!content.trim()) throw new ModelError('Model returned an empty response', { code: 'empty' });
      return {
        content,
        model: payload.model ?? status.model,
        usage: payload.usage
          ? {
              promptTokens: payload.usage.prompt_tokens,
              completionTokens: payload.usage.completion_tokens,
              totalTokens: payload.usage.total_tokens,
            }
          : undefined,
        jsonModeFallback,
      };
    } catch (error) {
      lastError = error;
      if (error instanceof ModelError && isJsonFormatUnsupported(error.status ?? 0, error.message)) {
        jsonModeFallback = true;
        continue;
      }
      if (error instanceof ModelError && includeReasoning && isReasoningUnsupported(error.status ?? 0, error.message)) {
        includeReasoning = false;
        continue;
      }
      if (error instanceof ModelError && error.code === 'truncated' && maxTokens !== undefined && maxTokens < 4000) {
        maxTokens = Math.min(4000, maxTokens * 2);
        continue;
      }
      if (error instanceof ModelError && error.code !== 'network' && error.code !== 'timeout' && !isRetryable(error.status ?? 0)) {
        throw error;
      }
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
      }
    }
  }

  if (lastError instanceof Error) throw lastError;
  throw new ModelError(String(lastError), { code: 'unknown' });
}

/** Parse JSON from a model response, tolerating markdown fences and surrounding prose. */
export function parseJsonLoose<T>(text: string): T {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [trimmed, ...(fenced ? [fenced[1].trim()] : [])];
  const firstBrace = trimmed.search(/[{[]/);
  const lastBrace = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'));
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as T;
    } catch {
      continue;
    }
  }
  throw new ModelError(`Model output is not valid JSON: ${trimmed.slice(0, 300)}`, { code: 'invalid_json' });
}

export async function chatJson<T>(
  config: AppConfig,
  messages: ChatMessage[],
  options: ChatOptions = {}
): Promise<{ data: T; result: ChatResult }> {
  const result = await chatComplete(config, messages, { ...options, json: true });
  return { data: parseJsonLoose<T>(result.content), result };
}

/** Read-only probe for `doctor`; does not spend tokens. */
export async function probeModels(config: AppConfig, timeoutMs = 8000): Promise<{ ok: boolean; models: string[]; message: string }> {
  const status = checkModelConfig(config);
  if (!status.available) return { ok: false, models: [], message: status.message };

  const base = config.model.baseUrl.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  const headers: Record<string, string> = {};
  if (config.model.apiKey) headers.Authorization = `Bearer ${config.model.apiKey}`;

  try {
    const response = await fetch(`${base}/models`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { ok: false, models: [], message: `HTTP ${response.status}` };
    const payload = await response.json() as { data?: Array<{ id?: string }> };
    const models = (payload.data ?? []).map((m) => m.id ?? '').filter(Boolean);
    return {
      ok: true,
      models: models.slice(0, 20),
      message: models.length ? `${models.length} model(s) available` : 'endpoint reachable, no models listed',
    };
  } catch (error) {
    return { ok: false, models: [], message: error instanceof Error ? error.message : String(error) };
  }
}

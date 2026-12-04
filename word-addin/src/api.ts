import type { VerifyResponse, WebSearchStatus } from './types';

const DEFAULT_BASE = 'http://127.0.0.1:5173';
const KEY = 'evidence-writer.apiBase';

export function getApiBase(): string {
  return localStorage.getItem(KEY) || DEFAULT_BASE;
}

export function setApiBase(value: string): void {
  localStorage.setItem(KEY, value.replace(/\/$/, ''));
}

export interface HealthResponse {
  ok: boolean;
  service?: string;
  version?: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  try {
    const response = await fetch(`${getApiBase()}${path}`, {
      ...init,
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
    const data = await response.json() as T & { ok?: boolean; error?: string };
    if (!response.ok || data.ok === false) {
      throw new Error(data.error || `服务返回 ${response.status}`);
    }
    return data;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('请求超时，请确认 Evidence Writer 服务正在运行');
    }
    if (error instanceof TypeError) {
      throw new Error(`无法连接 ${getApiBase()}，请先运行 npm run web`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function checkHealth(): Promise<HealthResponse> {
  return request<HealthResponse>('/api/health');
}

export interface VerifyOptions {
  /** Lowest-priority live web fallback. Requires the service to have web search enabled. */
  includeWeb?: boolean;
  tiers?: string[];
}

export function verifyClaim(claim: string, options: VerifyOptions = {}): Promise<VerifyResponse> {
  return request<VerifyResponse>('/api/verify', {
    method: 'POST',
    body: JSON.stringify({ claim, ...options }),
  });
}

export function getWebSearchStatus(): Promise<WebSearchStatus> {
  return request<WebSearchStatus>('/api/web-search');
}

export function testWebSearch(query: string): Promise<{ hits: Array<{ title: string; url: string; snippet: string }>; warning: string }> {
  return request('/api/web-search/test', {
    method: 'POST',
    body: JSON.stringify({ query, enabled: true }),
  });
}

export function setSuggestionStatus(cardId: number, status: 'accepted' | 'dismissed'): Promise<unknown> {
  return request(`/api/cards/${cardId}/suggestion`, {
    method: 'POST',
    body: JSON.stringify({ status }),
  });
}

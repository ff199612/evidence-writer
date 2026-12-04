import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AppConfig } from '../src/config.js';

export interface MockRequest {
  body: Record<string, any>;
  headers: Record<string, string | string[] | undefined>;
  url?: string;
}

export interface MockResponse {
  status?: number;
  payload: unknown;
}

export interface MockModel {
  baseUrl: string;
  requests: MockRequest[];
  close: () => Promise<void>;
}

export async function startMockModel(
  handler: (req: MockRequest) => MockResponse
): Promise<MockModel> {
  const requests: MockRequest[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += String(chunk); });
    req.on('end', () => {
      let body: Record<string, any> = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
      const mockReq: MockRequest = { body, headers: req.headers, url: req.url };
      requests.push(mockReq);

      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-model' }, { id: 'mock-model-lite' }] }));
        return;
      }

      const result = handler(mockReq);
      res.writeHead(result.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.payload));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

export function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    dataDir: '',
    dbPath: '',
    sag: { cliPath: 'none', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 1 },
    ...overrides,
  };
}

export function userContent(req: MockRequest): string {
  const messages = req.body.messages as Array<{ role: string; content: string }> | undefined;
  return messages?.find((m) => m.role === 'user')?.content ?? '';
}

export function firstPassageId(content: string): number {
  const match = content.match(/passageId:\s*(\d+)/);
  return match ? Number(match[1]) : -1;
}

/** A verbatim excerpt from the first supplied passage, safe for citation validation. */
export function firstQuote(content: string): string {
  const match = content.match(/text:\n([^\n]+)/);
  return match ? match[1].trim().slice(0, 24) : '';
}

export function completion(content: string, model = 'mock-model'): MockResponse {
  return {
    payload: {
      model,
      choices: [{ message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
  };
}

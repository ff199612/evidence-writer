import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpSource } from './db.js';

/**
 * External MCP knowledge bases are queried live. Their snippets are NEVER written into
 * the local passages table: we have no verifiable character offsets or file hashes for
 * them, so citation validation must reject them. The synthetic passageId exists only
 * as a stable React key and as an explicit "do not cite" marker.
 */
export const MCP_ID_BASE = 2_000_000_000;

export interface McpEvidenceHit {
  source: 'mcp';
  tier: 'mcp';
  mcpSourceId: number;
  mcpSourceName: string;
  passageId: number;
  title: string;
  path: string;
  url?: string;
  text: string;
  score?: number;
  warning: string;
}

function stableId(sourceId: number, text: string): number {
  let hash = 2166136261;
  const input = `${sourceId}:${text}`;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  // Use the full 32-bit space: the old %100_000_000 threw away 97 digits of entropy
  // and started colliding at a few thousand snippets.
  return MCP_ID_BASE + (hash >>> 0);
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    const value = JSON.parse(raw || '') as T;
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function unwrapText(payload: unknown): unknown {
  if (Array.isArray(payload)) {
    const texts = payload
      .map((entry) => (entry && typeof entry === 'object' && (entry as { type?: unknown }).type === 'text'
        ? (entry as { text?: unknown }).text : undefined))
      .filter((value): value is string => typeof value === 'string');
    if (texts.length === 0) return payload;
    const parsed = texts.map((text) => {
      try { return JSON.parse(text) as unknown; } catch { return text; }
    });
    return parsed.length === 1 ? parsed[0] : parsed;
  }
  return payload;
}

/** Accept common MCP search payload shapes: arrays, {results}, {structuredContent}, plain text. */
export function extractMcpItems(payload: unknown): unknown[] {
  const value = unwrapText(payload);
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    for (const key of ['results', 'items', 'hits', 'documents', 'chunks', 'matches', 'snippets', 'data']) {
      if (Array.isArray(object[key])) return object[key] as unknown[];
    }
    for (const key of ['structuredContent', 'content', 'result']) {
      if (object[key] !== undefined) {
        const nested = extractMcpItems(object[key]);
        if (nested.length) return nested;
      }
    }
  }
  if (typeof value === 'string' && value.trim()) return [value];
  return [];
}

function pickString(item: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = item[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function pickNumber(item: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = item[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value);
  }
  return undefined;
}

/** Normalize an arbitrary MCP tool payload into display-only evidence hits. */
export function normalizeMcpPayload(
  payload: unknown,
  source: McpSource,
  limit = 8,
): McpEvidenceHit[] {
  const warning = '外部知识库片段：无本地页码与字符偏移，仅供比对参考，不可作为可回验引用';
  const hits: McpEvidenceHit[] = [];
  for (const raw of extractMcpItems(payload)) {
    const item = (raw && typeof raw === 'object' ? raw : { text: raw }) as Record<string, unknown>;
    const text = pickString(item, ['text', 'content', 'snippet', 'body', 'excerpt', 'chunk', 'value', 'summary']);
    if (!text) continue;
    const path = pickString(item, ['path', 'uri', 'url', 'source', 'file', 'filePath', 'link', 'id']);
    const url = pickString(item, ['url', 'link', 'href']) || (/^https?:\/\//i.test(path) ? path : '');
    hits.push({
      source: 'mcp',
      tier: 'mcp',
      mcpSourceId: source.id,
      mcpSourceName: source.name,
      passageId: stableId(source.id, text),
      title: pickString(item, ['title', 'name', 'fileName', 'filename', 'heading', 'source']) || source.name,
      path: path || `mcp://${source.name}`,
      ...(url ? { url } : {}),
      text: text.slice(0, 4000),
      ...(pickNumber(item, ['score', 'relevance', 'rank']) !== undefined
        ? { score: pickNumber(item, ['score', 'relevance', 'rank']) } : {}),
      warning,
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** Environment variables an MCP child process legitimately needs to start. */
const MCP_ENV_ALLOWLIST = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'COMSPEC',
  'HOME', 'USERPROFILE', 'USERNAME', 'USER', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP',
  'LANG', 'LC_ALL', 'SHELL', 'TERM', 'NODE_OPTIONS',
];

/**
 * Third-party MCP servers must not inherit this process's secrets.
 *
 * The previous version forwarded the whole environment, so any MCP source added by
 * the user could read the model API key, the Zhihu access secret and every other
 * credential the app holds. Only a documented allowlist is passed through, plus any
 * prefix the operator explicitly opts into.
 */
function mcpEnv(source: McpSource): Record<string, string> {
  const extraPrefixes = (process.env.MCP_ENV_PASSTHROUGH ?? '')
    .split(/[,;]/)
    .map((item) => item.trim())
    .filter(Boolean);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') continue;
    const allowed = MCP_ENV_ALLOWLIST.includes(key)
      || extraPrefixes.some((prefix) => key.startsWith(prefix));
    if (allowed) env[key] = value;
  }
  // Per-source variables the operator typed into the source config are opt-in.
  for (const [key, value] of Object.entries(parseJson<Record<string, string>>(source.headers, {}))) {
    if (/^[A-Z_][A-Z0-9_]*$/.test(key)) env[key] = value;
  }
  return env;
}

function createTransport(source: McpSource) {
  if (source.transport === 'http') {
    if (!source.url) throw new Error(`MCP 源「${source.name}」未配置 URL`);
    const headers = parseJson<Record<string, string>>(source.headers, {});
    return new StreamableHTTPClientTransport(new URL(source.url), {
      requestInit: { headers },
    });
  }
  if (!source.command) throw new Error(`MCP 源「${source.name}」未配置启动命令`);
  return new StdioClientTransport({
    command: source.command,
    args: parseJson<string[]>(source.args, []),
    env: mcpEnv(source),
    stderr: 'pipe',
  });
}

/** Query one MCP source with a short timeout; a failing source never breaks the whole search. */
export async function queryMcpSource(
  source: McpSource,
  query: string,
  limit = 8,
  timeoutMs = 8000,
): Promise<McpEvidenceHit[]> {
  const pooled = source.transport === 'http' ? await acquireHttpClient(source) : null;
  const client = pooled ?? new Client({ name: 'evidence-writer', version: '0.5.0' }, { capabilities: {} });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async () => {
      if (!pooled) await client.connect(createTransport(source));
      let toolName = source.tool_name.trim();
      if (!toolName) {
        const listed = await client.listTools();
        const found = listed.tools.find((tool) => /search|query|find|retriev|lookup/i.test(tool.name));
        if (!found) {
          throw new Error(`MCP 源「${source.name}」没有可识别的检索工具，请在配置中指定 toolName`);
        }
        toolName = found.name;
      }
      // Sources may pin fixed tool arguments (e.g. SAG MCP requires mode=fast because
      // deep search needs a separately configured decision model). Merge them into
      // every attempt so query-key probing still works without dropping the pin.
      const defaults = parseJson<Record<string, unknown>>(source.default_args ?? '{}', {});
      const attempts: Array<Record<string, unknown>> = [
        { ...defaults, query, limit },
        { ...defaults, query },
        { ...defaults, q: query, limit },
        { ...defaults, q: query },
        { ...defaults, searchQuery: query, topK: limit },
      ];
      // Remember which argument shape this source accepted: without it every single
      // verification pays for up to five failed round trips before the working call.
      const preferred = argShapeCache.get(sourceKey(source));
      if (preferred !== undefined && preferred < attempts.length) {
        const [hit] = attempts.splice(preferred, 1);
        attempts.unshift(hit);
      }
      let lastError = '';
      for (let index = 0; index < attempts.length; index += 1) {
        const args = attempts[index];
        try {
          const result = await client.callTool({ name: toolName, arguments: args });
          if (result.isError) {
            lastError = extractMcpItems(result.content).map(String).join(' ').slice(0, 200) || 'tool returned isError';
            continue;
          }
          argShapeCache.set(sourceKey(source), index === 0 && preferred !== undefined ? preferred : index);
          return normalizeMcpPayload(result, source, limit);
        } catch (error) {
          lastError = (error as Error).message.slice(0, 200);
        }
      }
      throw new Error(`MCP 源「${source.name}」工具 ${toolName} 调用失败：${lastError}`);
    })();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`MCP 源「${source.name}」查询超时（${timeoutMs}ms）`)), timeoutMs);
    });
    return await Promise.race([work, timeout]);
  } catch (error) {
    // A failure (especially a timeout) may leave an inconsistent session: drop it so
    // the next call starts clean instead of reusing a broken stream.
    if (pooled) await dropHttpClient(source);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (!pooled) await client.close().catch(() => { /* transport may already be closed */ });
  }
}

function sourceKey(source: McpSource): string {
  return `${source.id}|${source.transport}|${source.url ?? ''}|${source.command ?? ''}|${source.tool_name}|${source.default_args ?? ''}`;
}

/**
 * HTTP MCP sessions are kept alive briefly.
 *
 * SAG (the common source here) speaks Streamable HTTP, and creating a fresh session
 * for every verification added a full handshake to each claim. Pooling removes it,
 * with an idle TTL so a stopped server is not held open indefinitely.
 */
const HTTP_POOL_IDLE_MS = 5 * 60_000;
const httpPool = new Map<string, { client: Client; lastUsed: number }>();
/** Which probe shape each source accepted last time (avoids repeated failed calls). */
const argShapeCache = new Map<string, number>();

async function acquireHttpClient(source: McpSource): Promise<Client> {
  const key = sourceKey(source);
  const existing = httpPool.get(key);
  if (existing && Date.now() - existing.lastUsed < HTTP_POOL_IDLE_MS) {
    existing.lastUsed = Date.now();
    return existing.client;
  }
  if (existing) {
    await existing.client.close().catch(() => { /* already gone */ });
    httpPool.delete(key);
  }
  const client = new Client({ name: 'evidence-writer', version: '0.5.0' }, { capabilities: {} });
  await client.connect(createTransport(source));
  httpPool.set(key, { client, lastUsed: Date.now() });
  return client;
}

async function dropHttpClient(source: McpSource): Promise<void> {
  const key = sourceKey(source);
  const entry = httpPool.get(key);
  if (!entry) return;
  httpPool.delete(key);
  await entry.client.close().catch(() => { /* already gone */ });
}

/** Close every pooled MCP session (process shutdown). */
export async function closeMcpClients(): Promise<void> {
  const entries = [...httpPool.values()];
  httpPool.clear();
  argShapeCache.clear();
  await Promise.all(entries.map((entry) => entry.client.close().catch(() => { /* already gone */ })));
}

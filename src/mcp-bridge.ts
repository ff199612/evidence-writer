import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpSource } from './db.js';
import { MCP_ID_BASE, cleanSnippetText, extractMcpItems, normalizeMcpPayload, snippetKey, type McpEvidenceHit } from './mcp/normalize.js';
import { planMcpQueries, fallbackQueries, type McpQueryPlan } from './mcp/plan.js';
import {
  argumentFallbacks, buildToolArguments, capabilitiesFromTool, fallbackCapabilities,
  isProbeStale, pickSearchTool, sourceFingerprint, type McpCapabilities, type ProbeTool,
} from './mcp/probe.js';
import { coverageScore, queryTerms, DEFAULT_MIN_COVERAGE } from './mcp/score.js';
import { recordMcpCall, type McpCallOutcome } from './mcp/stats.js';

/**
 * External MCP knowledge bases are queried live. Their snippets are NEVER written into
 * the local passages table: we have no verifiable character offsets or file hashes for
 * them, so citation validation must reject them. The synthetic passageId exists only
 * as a stable React key and as an explicit "do not cite" marker.
 */
export { MCP_ID_BASE, extractMcpItems, normalizeMcpPayload };
export type { McpEvidenceHit };

export interface McpQueryOptions {
  /** Paraphrased angles produced by the LLM rewrite stage, if it already ran. */
  rewritten?: string[];
  /** Folder / collection scope, passed through only when the tool declares such an argument. */
  scopePaths?: string[];
  maxQueries?: number;
  /** Relevance floor in [0, 1]; snippets below it are dropped. */
  minCoverage?: number;
  /** Called once per configuration fingerprint so the caller can persist the probe. */
  onProbed?: (caps: McpCapabilities) => void;
  /** Timeout for one tool call; defaults to 60% of the overall budget. */
  callTimeoutMs?: number;
  /** Receives the executed query plan, for the retrieval trace. */
  onPlan?: (plan: McpQueryPlan) => void;
  /** Called once per call outcome so the caller can persist a daily rollup. */
  onCall?: (outcome: McpCallOutcome) => void;
}

/** Environment variables an MCP child process legitimately needs to start. */
const MCP_ENV_ALLOWLIST = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'COMSPEC',
  'HOME', 'USERPROFILE', 'USERNAME', 'USER', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP',
  'LANG', 'LC_ALL', 'SHELL', 'TERM', 'NODE_OPTIONS',
];

function parseJson<T>(raw: string, fallback: T): T {
  try {
    const value = JSON.parse(raw || '') as T;
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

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

/** Probe cache keyed by configuration fingerprint, so a config tweak re-probes once. */
const capabilityCache = new Map<string, McpCapabilities>();

/** Sources whose last call failed: their cached schema may be the reason. */
const forceReprobe = new Set<number>();

async function resolveCapabilities(
  client: Client,
  source: McpSource,
  onProbed?: (caps: McpCapabilities) => void,
): Promise<McpCapabilities> {
  const fingerprint = sourceFingerprint(source);
  const forced = forceReprobe.has(source.id);
  if (!forced) {
    // A persisted probe survives restarts; that is the whole point of storing it.
    // It is not trusted forever: see MCP_PROBE_TTL_DAYS.
    const persisted = parseJson<McpCapabilities | null>(source.capabilities ?? '', null);
    if (persisted && persisted.fingerprint === fingerprint && persisted.toolName
      && !isProbeStale(persisted)) return persisted;
    const cached = capabilityCache.get(fingerprint);
    if (cached && !isProbeStale(cached)) return cached;
  }

  const pinned = (source.tool_name ?? '').trim();
  let caps: McpCapabilities;
  try {
    const listed = await client.listTools();
    const tool = pickSearchTool(listed.tools as ProbeTool[], pinned);
    if (!tool) {
      throw new Error(`MCP 源「${source.name}」没有可识别的检索工具，请在配置中指定 toolName`);
    }
    caps = capabilitiesFromTool(tool, fingerprint);
  } catch (error) {
    // A server that refuses listTools (or advertises nothing usable) still works
    // through the historical argument shape — but only when a tool name is pinned,
    // because there is nothing left to guess from.
    if (!pinned) throw error;
    caps = fallbackCapabilities(pinned, fingerprint);
  }
  capabilityCache.set(fingerprint, caps);
  forceReprobe.delete(source.id);
  onProbed?.(caps);
  return caps;
}

interface CallOutcome {
  hits: McpEvidenceHit[];
  filtered: number;
}

async function callWithTimeout(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  budgetMs: number,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      client.callTool({ name, arguments: args }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`单次查询超时（${budgetMs}ms）`)), budgetMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Query one MCP source with a short overall timeout; a failing source never breaks
 * the whole search.
 *
 * One call now runs a query plan (up to `maxQueries` shapes of the same claim) in
 * parallel against a single session, then normalizes, scores and deduplicates the
 * union. Sources that return no score get a coverage score so the fusion stage can
 * rank them against local channels instead of appending them at the tail.
 */
export async function queryMcpSource(
  source: McpSource,
  query: string,
  limit = 8,
  timeoutMs = 8000,
  options: McpQueryOptions = {},
): Promise<McpEvidenceHit[]> {
  const started = Date.now();
  const pooled = source.transport === 'http' ? await acquireHttpClient(source) : null;
  const client = pooled ?? new Client({ name: 'evidence-writer', version: '0.5.0' }, { capabilities: {} });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async (): Promise<CallOutcome> => {
      if (!pooled) await client.connect(createTransport(source));
      const caps = await resolveCapabilities(client, source, options.onProbed);
      const plan = planMcpQueries(query, {
        max: options.maxQueries ?? source.max_queries ?? 3,
        rewritten: options.rewritten,
      });
      if (plan.queries.length === 0) return { hits: [], filtered: 0 };
      options.onPlan?.(plan);
      const defaults = parseJson<Record<string, unknown>>(source.default_args ?? '{}', {});
      const callBudget = Math.max(800, options.callTimeoutMs ?? Math.floor(timeoutMs * 0.6));
      const runOne = async (term: string) => {
        const primary = buildToolArguments(caps, defaults, {
          query: term, limit, scopePaths: options.scopePaths,
        });
        const attempts: Array<Record<string, unknown>> = [primary];
        for (const shape of argumentFallbacks(caps, term, limit)) {
          const mergedArgs = { ...defaults, ...shape };
          if (JSON.stringify(mergedArgs) === JSON.stringify(primary)) continue;
          attempts.push(mergedArgs);
        }
        let lastError = '';
        for (const args of attempts) {
          try {
            const result = await callWithTimeout(client, caps.toolName, args, callBudget);
            if (result.isError) {
              lastError = extractMcpItems(result.content).map(String).join(' ').slice(0, 200) || 'tool returned isError';
              continue;
            }
            return { query: term, hits: normalizeMcpPayload(result, source, limit * 2, caps) };
          } catch (error) {
            lastError = (error as Error).message.slice(0, 200);
          }
        }
        throw new Error(`MCP 源「${source.name}」工具 ${caps.toolName} 调用失败：${lastError}`);
      };
      const settled = await Promise.allSettled(plan.queries.map(runOne));

      // Two scores, deliberately separate:
      //
      // - relevance to the *executed* query decides whether the snippet is kept.
      //   Judging a narrow two-name query against the whole claim would drop every
      //   hit (one name out of six is under the floor) — that is how a query that
      //   demonstrably returns the right passage ended up reporting "0 hits".
      // - relevance to the *whole claim* orders the merged set, so a snippet that
      //   covers more of what the claim asserts outranks one that caught a single
      //   name.
      const claimTerms = queryTerms(query);
      const floor = options.minCoverage ?? source.min_coverage ?? DEFAULT_MIN_COVERAGE;
      const merged: McpEvidenceHit[] = [];
      const seen = new Set<string>();
      let lastError = '';
      let filtered = 0;
      const absorb = (outcome: { query: string; hits: McpEvidenceHit[] }): void => {
        const localTerms = queryTerms(outcome.query);
        for (const raw of outcome.hits) {
          const hit = { ...raw, text: cleanSnippetText(raw.text) };
          const key = snippetKey(hit);
          if (seen.has(key)) continue;
          seen.add(key);
          if (coverageScore(localTerms, hit.text) < floor) {
            filtered += 1;
            continue;
          }
          merged.push({
            ...hit,
            score: hit.score ?? (claimTerms.length ? coverageScore(claimTerms, hit.text) : 0.5),
          });
        }
      };
      for (const outcome of settled) {
        if (outcome.status === 'rejected') {
          lastError = String(outcome.reason).slice(0, 200);
          continue;
        }
        absorb(outcome.value);
      }

      if (merged.length === 0) {
        // Every planned query missed. A precision plan that misses is not evidence
        // that the corpus is empty: fall back to the literal sentence, then to a
        // keyword pair, before reporting zero.
        const fallbacks = fallbackQueries(query, plan.queries);
        if (fallbacks.length > 0) {
          options.onPlan?.({ queries: fallbacks, labels: fallbacks.map(() => 'fallback') });
          for (const term of fallbacks) {
            try {
              absorb(await runOne(term));
            } catch (error) {
              lastError = (error as Error).message.slice(0, 200);
            }
            if (merged.length > 0) break;
          }
        }
      }

      if (merged.length === 0) {
        // Every planned query failed: surface the reason so the settings page can.
        if (lastError) throw new Error(lastError);
        return { hits: [], filtered };
      }

      merged.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
      const kept = merged.slice(0, limit);
      return { hits: kept, filtered };
    })();

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`MCP 源「${source.name}」查询超时（${timeoutMs}ms）`)), timeoutMs);
    });
    const outcome = await Promise.race([work, timeout]);
    const record = {
      sourceId: source.id, name: source.name, ms: Date.now() - started,
      hits: outcome.hits.length, filtered: outcome.filtered,
    };
    recordMcpCall(record);
    options.onCall?.(record);
    return outcome.hits;
  } catch (error) {
    const record = {
      sourceId: source.id, name: source.name, ms: Date.now() - started,
      hits: 0, error: (error as Error).message,
    };
    recordMcpCall(record);
    options.onCall?.(record);
    // Re-probe next time: a renamed tool/argument is the most common reason a
    // source that used to work starts returning nothing.
    forceReprobe.add(source.id);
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
  capabilityCache.clear();
  await Promise.all(entries.map((entry) => entry.client.close().catch(() => { /* already gone */ })));
}

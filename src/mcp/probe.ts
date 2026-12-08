// Capability probing for MCP sources.
//
// The bridge used to call `listTools()`, read the tool name, and throw the
// inputSchema away — then brute-force five argument shapes per query to discover
// what the tool actually accepts. The schema it discarded answers that question
// directly, and it also declares the filter arguments (paths / collection /
// namespace) that make scoped retrieval possible at all. This module reads it
// once per source and caches the result.

import type { McpSource } from '../db.js';

export interface ProbeTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface McpCapabilities {
  toolName: string;
  /** Argument that carries the query text. */
  queryArg: string;
  /** Argument that caps the number of results, when the schema declares one. */
  limitArg?: string;
  /** Argument that scopes the search to a folder / collection / path list. */
  scopeArg?: string;
  scopeIsArray: boolean;
  /** Filter-ish arguments worth surfacing in the UI (mode, language, filters...). */
  extraArgs: string[];
  /** Field names this source is expected to use for snippet text. */
  textFields: string[];
  /** `schema` when read from inputSchema, `fallback` when the server refused to list tools. */
  origin: 'schema' | 'fallback';
  /** Configuration fingerprint; a config change invalidates the cached probe. */
  fingerprint: string;
  probedAt: string;
}

const QUERY_ARGS = [
  'query', 'q', 'search_query', 'searchQuery', 'searchQueries', 'keywords', 'keyword',
  'term', 'terms', 'text', 'prompt', 'question', 'input', 'search',
];
const LIMIT_ARGS = [
  'limit', 'top_k', 'topK', 'k', 'max_results', 'maxResults', 'count', 'n', 'size', 'num', 'num_results',
];
const SCOPE_ARGS = [
  'paths', 'path', 'folders', 'folder', 'collections', 'collection', 'corpus', 'corpora',
  'namespace', 'index', 'indexes', 'knowledge_base', 'knowledgeBase', 'kb', 'source_paths', 'scope',
];
const FILTER_ARGS = ['mode', 'search_type', 'searchType', 'strategy', 'lang', 'language', 'filter', 'filters'];
const SEARCH_TOOL = /search|query|find|retriev|lookup|recall/i;

function schemaProperties(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') return {};
  const properties = (schema as { properties?: unknown }).properties;
  return properties && typeof properties === 'object' && !Array.isArray(properties)
    ? properties as Record<string, unknown>
    : {};
}

function firstDeclared(properties: Record<string, unknown>, candidates: string[]): string | undefined {
  const keys = Object.keys(properties);
  for (const candidate of candidates) {
    // Accept the exact name or a case/separator variant (topK vs top_k vs top-k).
    const found = keys.find((key) => key.toLowerCase().replace(/[-_]/g, '') === candidate.toLowerCase().replace(/[-_]/g, ''));
    if (found) return found;
  }
  return undefined;
}

function declaresArray(properties: Record<string, unknown>, name: string | undefined): boolean {
  if (!name) return false;
  const node = properties[name];
  if (!node || typeof node !== 'object') return false;
  const record = node as { type?: unknown; items?: unknown };
  if (record.type === 'array') return true;
  return record.items !== undefined;
}

/** Fingerprint of everything that could change which tool/arguments a source needs. */
export function sourceFingerprint(source: McpSource): string {
  return [
    source.transport, source.url ?? '', source.command ?? '',
    source.args ?? '', source.tool_name ?? '', source.default_args ?? '',
  ].join('|');
}

/** Pick the search tool: an operator-pinned name wins, otherwise the first plausible one. */
export function pickSearchTool(tools: ProbeTool[], pinned: string): ProbeTool | undefined {
  if (pinned) {
    const exact = tools.find((tool) => tool.name === pinned);
    if (exact) return exact;
    // A pinned name that the server does not advertise is still worth calling:
    // the operator knows the server better than a name match does.
    return { name: pinned };
  }
  return tools.find((tool) => SEARCH_TOOL.test(tool.name));
}

/**
 * How long a persisted capability probe is trusted before it is re-confirmed.
 *
 * A probe records argument NAMES from the remote tool schema. When the server
 * upgrades and renames an argument, the cached probe keeps sending the old name:
 * the call then "succeeds" with no results, which reads as an empty knowledge base
 * instead of a broken integration. Age is the cheap defence; an explicit re-probe
 * after any transport error is the precise one.
 */
export const MCP_PROBE_TTL_DAYS = (() => {
  const raw = Number(process.env.MCP_PROBE_TTL_DAYS);
  return Number.isFinite(raw) && raw > 0 ? raw : 7;
})();

export function isProbeStale(
  caps: McpCapabilities,
  now: number = Date.now(),
  ttlDays: number = MCP_PROBE_TTL_DAYS,
): boolean {
  if (!caps.probedAt) return true;
  const at = Date.parse(caps.probedAt);
  if (Number.isNaN(at)) return true;
  return now - at > ttlDays * 86_400_000;
}

export function capabilitiesFromTool(tool: ProbeTool, fingerprint: string): McpCapabilities {
  const properties = schemaProperties(tool.inputSchema);
  const queryArg = firstDeclared(properties, QUERY_ARGS) ?? 'query';
  const limitArg = firstDeclared(properties, LIMIT_ARGS);
  const scopeArg = firstDeclared(properties, SCOPE_ARGS);
  const extraArgs = FILTER_ARGS
    .map((candidate) => firstDeclared(properties, [candidate]))
    .filter((name): name is string => Boolean(name));
  return {
    toolName: tool.name,
    queryArg,
    ...(limitArg ? { limitArg } : {}),
    ...(scopeArg ? { scopeArg } : {}),
    scopeIsArray: declaresArray(properties, scopeArg),
    extraArgs: [...new Set(extraArgs)],
    // Unknown until a response arrives; the normalizer probes for common names.
    textFields: [],
    origin: 'schema',
    fingerprint,
    probedAt: new Date().toISOString(),
  };
}

/** Capabilities for a server that refuses `listTools`: the historical argument shape. */
export function fallbackCapabilities(toolName: string, fingerprint: string): McpCapabilities {
  return {
    toolName,
    queryArg: 'query',
    limitArg: 'limit',
    scopeIsArray: true,
    extraArgs: [],
    textFields: [],
    origin: 'fallback',
    fingerprint,
    probedAt: new Date().toISOString(),
  };
}

/**
 * Build the tool arguments for one query.
 *
 * `base` is the operator's pinned defaults (e.g. `{"mode":"fast"}` for SAG); it
 * always wins, because those pins exist precisely to constrain a tool whose
 * schema-based defaults would otherwise enable an expensive mode.
 */
export function buildToolArguments(
  caps: McpCapabilities,
  base: Record<string, unknown>,
  request: { query?: string; limit?: number; scopePaths?: string[] },
): Record<string, unknown> {
  const args: Record<string, unknown> = { ...base };
  if (request.query !== undefined && args[caps.queryArg] === undefined) {
    args[caps.queryArg] = request.query;
  }
  if (request.limit !== undefined && caps.limitArg && args[caps.limitArg] === undefined) {
    args[caps.limitArg] = request.limit;
  }
  if (caps.scopeArg && request.scopePaths && request.scopePaths.length > 0 && args[caps.scopeArg] === undefined) {
    args[caps.scopeArg] = caps.scopeIsArray ? request.scopePaths : request.scopePaths[0];
  }
  return args;
}

/**
 * Alternative argument shapes, tried only after the schema-shaped call fails.
 *
 * Kept deliberately small: a server that rejects its own declared schema is
 * broken or wraps a different backend, and two shapes cover the historical
 * `q`-style aliases without re-introducing five round trips per query.
 */
export function argumentFallbacks(caps: McpCapabilities, query: string, limit: number): Array<Record<string, unknown>> {
  const shapes: Array<Record<string, unknown>> = [
    { [caps.queryArg]: query, limit },
    { [caps.queryArg]: query },
    { query, limit },
    { q: query, limit },
  ];
  const seen = new Set<string>();
  const unique: Array<Record<string, unknown>> = [];
  for (const shape of shapes) {
    const key = JSON.stringify(shape);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(shape);
  }
  return unique;
}

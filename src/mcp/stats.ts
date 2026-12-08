// Per-source health for external MCP knowledge bases.
//
// `collectLiveMcp` swallows every failure on purpose (one dead source must not
// break a verification), which also made a permanently broken source invisible:
// the user saw "0 external hits" and had no way to tell a misconfigured server
// from a genuinely empty corpus. This module records what happened per source so
// the settings page and the retrieval trace can say which one failed, how often,
// and how slow it is.

export interface McpSourceMetrics {
  sourceId: number;
  name: string;
  /** Tool calls attempted (one per planned query). */
  calls: number;
  errors: number;
  /** Calls that returned no snippet at all. */
  empty: number;
  /** Snippets dropped by the relevance floor. */
  filtered: number;
  /** Snippets returned to the caller. */
  hits: number;
  lastMs: number;
  p50Ms: number;
  p95Ms: number;
  lastError: string;
  lastAt: string;
}

interface SourceRecord {
  name: string;
  calls: number;
  errors: number;
  empty: number;
  filtered: number;
  hits: number;
  lastMs: number;
  latencies: number[];
  lastError: string;
  lastAt: string;
}

const LATENCY_WINDOW = 50;
const records = new Map<number, SourceRecord>();

function record(sourceId: number): SourceRecord {
  let entry = records.get(sourceId);
  if (!entry) {
    entry = {
      name: '', calls: 0, errors: 0, empty: 0, filtered: 0, hits: 0,
      lastMs: 0, latencies: [], lastError: '', lastAt: '',
    };
    records.set(sourceId, entry);
  }
  return entry;
}

export interface McpCallOutcome {
  sourceId: number;
  name: string;
  ms: number;
  /** Snippets handed back after filtering. */
  hits: number;
  /** Snippets dropped by the relevance floor. */
  filtered?: number;
  error?: string;
}

export function recordMcpCall(outcome: McpCallOutcome): void {
  const entry = record(outcome.sourceId);
  entry.name = outcome.name;
  entry.calls += 1;
  entry.lastMs = outcome.ms;
  entry.lastAt = new Date().toISOString();
  entry.latencies.push(outcome.ms);
  if (entry.latencies.length > LATENCY_WINDOW) entry.latencies.shift();
  entry.hits += outcome.hits;
  entry.filtered += outcome.filtered ?? 0;
  if (outcome.error) {
    entry.errors += 1;
    entry.lastError = outcome.error.slice(0, 300);
  } else if (outcome.hits === 0) {
    entry.empty += 1;
  }
}

function percentile(sorted: number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * ratio)));
  return sorted[index];
}

export function mcpSourceMetrics(): McpSourceMetrics[] {
  return [...records.entries()]
    .map(([sourceId, entry]) => {
      const sorted = [...entry.latencies].sort((a, b) => a - b);
      return {
        sourceId,
        name: entry.name,
        calls: entry.calls,
        errors: entry.errors,
        empty: entry.empty,
        filtered: entry.filtered,
        hits: entry.hits,
        lastMs: entry.lastMs,
        p50Ms: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95),
        lastError: entry.lastError,
        lastAt: entry.lastAt,
      };
    })
    .sort((a, b) => a.sourceId - b.sourceId);
}

export function resetMcpMetrics(): void {
  records.clear();
}

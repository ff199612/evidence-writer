// Offline acceptance baseline for the retrieval ladder.
//
// Without a fixed case set, "retrieval got better" is an opinion: every change
// looks fine against whichever claim the author happened to try. This script
// runs a JSON case list against a live Evidence Writer and prints four numbers
// per case — expected-term coverage, distinct sources, pollution, latency — so a
// change can be compared to the previous run instead of argued about.
//
//   npm run eval:retrieval
//   npm run eval:retrieval -- --url http://127.0.0.1:5173 --draft 3 --tiers project,general,mcp
//
// A case with an empty `expect` list is a negative case: the point is that
// nothing relevant exists, so coverage is not reported and pollution / mustNot
// violations carry the signal.

import { readFileSync } from 'node:fs';
import { extractKeywords, extractProperNouns } from '../src/evidence.js';

interface EvalCase {
  id: string;
  claim: string;
  expect?: string[];
  mustNot?: string[];
  note?: string;
}

interface CaseFile {
  draftId?: number;
  limit?: number;
  tiers?: string[];
  cases: EvalCase[];
}

interface TierHit {
  tier?: string;
  title?: string;
  path?: string;
  heading?: string;
  text?: string;
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.round((sorted.length - 1) * ratio))];
}

function bundleHits(payload: Record<string, unknown>): TierHit[] {
  const tiers = (payload.tiers ?? {}) as Record<string, TierHit[]>;
  const hits: TierHit[] = [];
  for (const [tier, list] of Object.entries(tiers)) {
    for (const hit of list ?? []) hits.push({ ...hit, tier: hit.tier ?? tier });
  }
  return hits;
}

function tokens(claim: string): string[] {
  return [...new Set([...extractProperNouns(claim, 8), ...extractKeywords(claim, 6)])]
    .map((term) => term.trim())
    .filter((term) => term.length >= 2);
}

function share(text: string, terms: string[]): number {
  if (terms.length === 0) return 0;
  const found = terms.filter((term) => text.includes(term)).length;
  return found / terms.length;
}

async function main(): Promise<void> {
  const url = arg('url', process.env.EVIDENCE_WRITER_URL ?? 'http://127.0.0.1:5173').replace(/\/$/, '');
  const file = JSON.parse(readFileSync(new URL('./eval-cases.json', import.meta.url), 'utf8')) as CaseFile;
  const draftId = Number(arg('draft', String(file.draftId ?? 0)));
  const limit = Number(arg('limit', String(file.limit ?? 6)));
  const tiers = arg('tiers', (file.tiers ?? ['project', 'general', 'mcp', 'sag']).join(','));

  const health = await fetch(`${url}/api/health`).then((r) => r.json()).catch(() => null) as
    { version?: string } | null;
  if (!health) {
    console.error(`服务不可达：${url}（先用 npm run web 启动）`);
    process.exitCode = 2;
    return;
  }
  console.log(`服务 ${url} · 版本 ${health.version ?? '?'} · draft=${draftId} · limit=${limit} · tiers=${tiers}\n`);

  const rows: Array<{ id: string; hits: number; coverage: string; sources: number; pollution: string; ms: number; violations: string[] }> = [];
  const latencies: number[] = [];

  for (const item of file.cases) {
    const started = Date.now();
    const params = new URLSearchParams({ q: item.claim, limit: String(limit), tiers, includeSag: 'true' });
    if (draftId > 0) params.set('draftId', String(draftId));
    const payload = await fetch(`${url}/api/search/tiered?${params}`).then((r) => r.json()) as Record<string, unknown>;
    const ms = Date.now() - started;
    latencies.push(ms);

    const hits = bundleHits(payload);
    const expect = item.expect ?? [];
    const claimTerms = tokens(item.claim);
    const union = hits.map((hit) => String(hit.text ?? '')).join('\n');
    const coverage = expect.length ? `${Math.round(share(union, expect) * 100)}%` : '—';
    const relevant = (hit: TierHit): boolean => share(String(hit.text ?? ''), claimTerms.length ? claimTerms : expect) > 0;
    const noise = hits.filter((hit) => !relevant(hit)).length;
    const sources = new Set(hits.map((hit) => `${hit.tier}:${hit.path ?? hit.title ?? '?'}`)).size;
    const violations = (item.mustNot ?? []).filter((term) => union.includes(term));

    rows.push({
      id: item.id,
      hits: hits.length,
      coverage,
      sources,
      pollution: hits.length ? `${Math.round((noise / hits.length) * 100)}%` : '—',
      ms,
      violations,
    });
  }

  const pad = (value: string, width: number): string => value.padEnd(width);
  console.log(`${pad('案例', 22)}${pad('命中', 6)}${pad('覆盖', 7)}${pad('来源', 6)}${pad('污染', 7)}${pad('耗时', 7)}违规`);
  console.log('-'.repeat(70));
  for (const row of rows) {
    console.log(
      `${pad(row.id, 22)}${pad(String(row.hits), 6)}${pad(row.coverage, 7)}${pad(String(row.sources), 6)}`
      + `${pad(row.pollution, 7)}${pad(`${row.ms}ms`, 7)}${row.violations.join('/') || '—'}`,
    );
  }

  const scored = rows.filter((row) => row.coverage !== '—');
  const meanCoverage = scored.length
    ? Math.round(scored.reduce((sum, row) => sum + Number(row.coverage.replace('%', '')), 0) / scored.length)
    : 0;
  const meanPollution = rows.filter((row) => row.pollution !== '—').length
    ? Math.round(rows.filter((row) => row.pollution !== '—')
      .reduce((sum, row) => sum + Number(row.pollution.replace('%', '')), 0)
      / rows.filter((row) => row.pollution !== '—').length)
    : 0;
  const violations = rows.reduce((sum, row) => sum + row.violations.length, 0);

  console.log('-'.repeat(70));
  console.log(`平均覆盖 ${meanCoverage}% · 平均污染 ${meanPollution}% · 违规 ${violations} · p50 ${percentile(latencies, 0.5)}ms · p95 ${percentile(latencies, 0.95)}ms`);

  const strict = process.argv.includes('--strict');
  if (strict && (violations > 0 || meanCoverage < 60)) {
    console.error('严格模式未通过：存在跨库污染或平均覆盖低于 60%');
    process.exitCode = 1;
  }
}

await main();

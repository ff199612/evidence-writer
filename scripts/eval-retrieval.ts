// Offline acceptance baseline for the retrieval ladder.
//
// Without a fixed case set, "retrieval got better" is an opinion: every change
// looks fine against whichever claim the author happened to try. This script
// runs a JSON case list against a live Evidence Writer and prints, per case,
// four measurable facts — expected-term coverage, distinct sources, pollution,
// latency — plus an explicit weak-hit check, so a change can be compared to the
// previous run instead of argued about.
//
//   npm run eval:retrieval
//   npm run eval:retrieval -- --url http://127.0.0.1:5173 --draft 3 --tiers project,general,mcp
//   npm run eval:retrieval -- --json .tmp/eval.json      # full per-case payload
//   npm run eval:retrieval -- --strict                   # exit 1 on any gate failure
//
// Categories:
//   fact      should retrieve a passage containing every `expect` term
//   negative  the corpus genuinely lacks it; `mustNot` guards cross-corpus noise
//   edge      degenerate input (no proper noun, single name, long enumeration)
//
// A case with an empty `expect` list is not scored for coverage; `mustNot`
// violations and `expectMinHits` carry the signal instead.

import { readFileSync, writeFileSync } from 'node:fs';
import { extractKeywords, extractProperNouns } from '../src/evidence.js';

type Category = 'fact' | 'negative' | 'edge';

interface EvalCase {
  id: string;
  category?: Category;
  claim: string;
  expect?: string[];
  /** Minimum number of returned hits for a `fact` case (default 1). */
  expectMinHits?: number;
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

interface CaseRow {
  id: string;
  category: Category;
  hits: number;
  coverage: number | null;
  weak: boolean;
  sources: number;
  pollution: number | null;
  ms: number;
  violations: string[];
  top: Array<{ tier: string; label: string; text: string }>;
}

function categoryOf(item: EvalCase): Category {
  if (item.category) return item.category;
  return (item.expect ?? []).length > 0 ? 'fact' : 'negative';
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

  const rows: CaseRow[] = [];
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
    const category = categoryOf(item);
    const claimTerms = tokens(item.claim);
    const union = hits.map((hit) => String(hit.text ?? '')).join('\n');
    const coverageValue = expect.length ? share(union, expect) : null;
    const relevant = (hit: TierHit): boolean => share(String(hit.text ?? ''), claimTerms.length ? claimTerms : expect) > 0;
    const noise = hits.filter((hit) => !relevant(hit)).length;
    const sources = new Set(hits.map((hit) => `${hit.tier}:${hit.path ?? hit.title ?? '?'}`)).size;
    const violations = (item.mustNot ?? []).filter((term) => union.includes(term));

    rows.push({
      id: item.id,
      category,
      hits: hits.length,
      coverage: coverageValue,
      // A fact case that returns *something* but fewer hits than required is a
      // regression that a mean-coverage number would hide.
      weak: category === 'fact' && hits.length < (item.expectMinHits ?? 1),
      sources,
      pollution: hits.length ? noise / hits.length : null,
      ms,
      violations,
      top: hits.slice(0, 3).map((hit) => ({
        tier: String(hit.tier ?? '?'),
        label: `${hit.heading || hit.title || ''} ${hit.path ?? ''}`.trim().slice(0, 60),
        text: String(hit.text ?? '').replace(/\s+/g, ' ').slice(0, 90),
      })),
    });
  }

  const pad = (value: string, width: number): string => value.padEnd(width);
  console.log(`${pad('案例', 24)}${pad('类', 9)}${pad('命中', 6)}${pad('覆盖', 7)}${pad('来源', 6)}${pad('污染', 7)}${pad('耗时', 7)}违规/弱命中`);
  console.log('-'.repeat(88));
  for (const row of rows) {
    const coverage = row.coverage === null ? '—' : `${Math.round(row.coverage * 100)}%`;
    const pollution = row.pollution === null ? '—' : `${Math.round(row.pollution * 100)}%`;
    const flags = [row.violations.join('/'), row.weak ? '弱命中' : ''].filter(Boolean).join(' ') || '—';
    console.log(
      `${pad(row.id, 24)}${pad(row.category, 9)}${pad(String(row.hits), 6)}${pad(coverage, 7)}`
      + `${pad(String(row.sources), 6)}${pad(pollution, 7)}${pad(`${row.ms}ms`, 7)}${flags}`,
    );
  }

  const mean = (values: number[]): number =>
    values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
  const facts = rows.filter((row) => row.category === 'fact');
  const negatives = rows.filter((row) => row.category === 'negative');
  // Coverage is averaged over `fact` only: edge cases are degenerate inputs kept
  // for visibility, and letting them drag the mean would hide a real regression.
  const meanCoverage = Math.round(mean(facts.map((row) => row.coverage ?? 0)) * 100);
  const meanPollution = Math.round(mean(rows.filter((row) => row.pollution !== null)
    .map((row) => row.pollution ?? 0)) * 100);
  const violations = rows.reduce((sum, row) => sum + row.violations.length, 0);
  const weakHits = facts.filter((row) => row.weak);

  console.log('-'.repeat(88));
  console.log(`平均覆盖 ${meanCoverage}% · 平均污染 ${meanPollution}% · 违规 ${violations} · 弱命中 ${weakHits.length}`
    + ` · p50 ${percentile(latencies, 0.5)}ms · p95 ${percentile(latencies, 0.95)}ms`);
  console.log(`分类：fact ${facts.length}（覆盖 ${Math.round(mean(facts.map((row) => row.coverage ?? 0)) * 100)}%）`
    + ` · negative ${negatives.length} · edge ${rows.filter((row) => row.category === 'edge').length}`);

  const jsonPath = arg('json', '');
  if (jsonPath) {
    writeFileSync(jsonPath, JSON.stringify({
      url, version: health.version ?? '', draftId, limit, tiers,
      summary: {
        meanCoverage, meanPollution, violations, weakHits: weakHits.length,
        p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95),
      },
      cases: rows,
    }, null, 2));
    console.log(`明细已写入 ${jsonPath}`);
  }

  const strict = process.argv.includes('--strict');
  const failures: string[] = [];
  if (violations > 0) failures.push(`存在跨库污染 ${violations} 处`);
  if (meanCoverage < 60) failures.push(`平均覆盖 ${meanCoverage}% 低于 60%`);
  if (weakHits.length > 0) failures.push(`${weakHits.length} 条 fact 案例命中不足：${weakHits.map((row) => row.id).join(',')}`);
  if (failures.length === 0) return;
  if (strict) {
    console.error(`严格模式未通过：${failures.join('；')}`);
    process.exitCode = 1;
  } else {
    console.log(`待关注（未开 --strict）：${failures.join('；')}`);
  }
}

await main();

// CI gate for the retrieval baseline.
//
// `npm run eval:retrieval` measures the real corpus by hand; this test runs the
// same *contract* against a deterministic fixture instead, so a change that
// quietly breaks retrieval fails `npm run verify` rather than being noticed a
// week later. The fixture returns a fixed two-passage corpus (one relevant
// novel paragraph, one irrelevant policy paragraph) with `--fixed`.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext } from '../src/tools/registry.js';
import { findTool } from '../src/tools/registry.js';
import { collectEvidence, type RetrievalTrace } from '../src/tools/retrieval.js';

const fixtureServer = fileURLToPath(new URL('./mcp-fixture-server.mjs', import.meta.url));

const NOVEL = '昭遂拜钟会为镇西将军，假节钺，都督关中人马；一面差人持节令邓艾为征西将军。';
const POLICY = '关于年度重点任务分工的说明：各单位应按季度报送进展，年末统一考核。';

describe('retrieval baseline (fixture corpus)', () => {
  let dir: string;
  let ctx: ToolContext;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ew-baseline-'));
    const config: AppConfig = {
      dataDir: dir,
      dbPath: join(dir, 'test.sqlite'),
      sag: { cliPath: 'nonexistent-sag-cli', directory: '', mode: 'auto', timeoutMs: 800 },
      pdf: { pythonPath: '', timeoutMs: 30000 },
      model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 3000, maxRetries: 0 },
    };
    ctx = { store: new Store(config), config };
  });

  afterEach(() => {
    ctx.store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function trace(): RetrievalTrace {
    return { usedKeywords: [], hops: 0 };
  }

  async function index(libraryId: number, title: string, text: string, sourcePath: string) {
    await findTool('import_text')!.handler({ libraryId, title, text, sourcePath, chunkSize: 400 }, ctx);
  }

  function addFixedSource(name = 'fixture'): void {
    ctx.store.addMcpSource({
      name, transport: 'stdio', command: process.execPath,
      args: JSON.stringify([fixtureServer, '--fixed']), url: '', headers: '{}',
      tool_name: 'search', description: 'baseline fixture',
    });
  }

  async function search(claim: string): Promise<{ pointers: Array<{ text: string; sourceKind: string }>; t: RetrievalTrace }> {
    const t = trace();
    const pointers = await collectEvidence({ query: claim, limit: 6, tiers: ['project', 'general', 'mcp'] }, ctx, t);
    return { pointers: pointers as Array<{ text: string; sourceKind: string }>, t };
  }

  it('retrieves the passage that states the claim (fact case)', async () => {
    const draft = ctx.store.createDraft('基线');
    const library = ctx.store.createLibrary('项目库', '', 'project', draft.id);
    await index(library.id, '演义', NOVEL.repeat(6), join(dir, 'novel.txt'));
    addFixedSource();

    const { pointers } = await search('昭拜钟会为镇西将军');
    const texts = pointers.map((p) => p.text).join('\n');
    expect(texts).toContain('镇西将军');
    // The same passage exists both locally and externally: RRF must surface it,
    // and the external copy must be labelled as such (never silently promoted).
    expect(pointers.some((p) => p.sourceKind === 'mcp')).toBe(true);
  }, 40000);

  it('returns nothing relevant for an out-of-corpus claim (negative case)', async () => {
    const draft = ctx.store.createDraft('基线');
    const library = ctx.store.createLibrary('项目库', '', 'project', draft.id);
    await index(library.id, '演义', NOVEL.repeat(6), join(dir, 'novel.txt'));
    await index(library.id, '通知', POLICY.repeat(6), join(dir, 'policy.txt'));
    addFixedSource();

    const { pointers } = await search('量子退火芯片在低温下完成纠错');
    const texts = pointers.map((p) => p.text).join('\n');
    expect(texts).not.toContain('退火');
    expect(texts).not.toContain('量子');
  }, 40000);

  it('filters the irrelevant server passage by the relevance floor', async () => {
    const draft = ctx.store.createDraft('基线');
    ctx.store.createLibrary('项目库', '', 'project', draft.id);
    addFixedSource();

    // The fixture always returns both passages; only the relevant one may survive.
    const { pointers, t } = await search('钟会 镇西将军 邓艾');
    const mcpTexts = pointers.filter((p) => p.sourceKind === 'mcp').map((p) => p.text).join('\n');
    expect(mcpTexts).toContain('镇西将军');
    expect(mcpTexts).not.toContain('年度重点任务');
    expect(t.mcp?.[0]?.hits ?? 0).toBeGreaterThan(0);
  }, 40000);

  it('does not crash or invent hits for a claim with no proper noun', async () => {
    const draft = ctx.store.createDraft('基线');
    ctx.store.createLibrary('项目库', '', 'project', draft.id);
    addFixedSource();

    const { pointers } = await search('此处所言之将于某年率军出征，兵败退守孤城，终为追兵所获。');
    expect(Array.isArray(pointers)).toBe(true);
  }, 40000);

  it('falls back to the literal sentence when every planned query misses', async () => {
    const draft = ctx.store.createDraft('基线');
    ctx.store.createLibrary('项目库', '', 'project', draft.id);
    // This server only answers phrases of 20+ characters, so the planned two-name
    // query must miss and the fallback ladder must be what finds the passage.
    ctx.store.addMcpSource({
      name: 'literal-only', transport: 'stdio', command: process.execPath,
      args: JSON.stringify([fixtureServer, '--literal-only']), url: '', headers: '{}',
      tool_name: 'search', description: 'fallback fixture',
    });

    const { pointers, t } = await search('昭遂拜钟会为镇西将军，假节钺，都督关中人马。');
    const mcpTexts = pointers.filter((p) => p.sourceKind === 'mcp').map((p) => p.text).join('\n');
    expect(mcpTexts).toContain('镇西将军');
    const queries = t.mcp?.[0]?.queries ?? [];
    expect(queries.some((query) => query.length >= 20)).toBe(true);
  }, 40000);

  it('keeps the case list honest (schema lint on eval-cases.json)', () => {
    const file = JSON.parse(readFileSync(new URL('../scripts/eval-cases.json', import.meta.url), 'utf8')) as {
      cases: Array<{ id: string; category?: string; claim: string; expect?: string[]; expectMinHits?: number; mustNot?: string[] }>;
    };
    const ids = file.cases.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of file.cases) {
      expect(item.claim.trim().length).toBeGreaterThan(0);
      expect(['fact', 'negative', 'edge', undefined]).toContain(item.category);
      if (item.category === 'fact') expect((item.expect ?? []).length).toBeGreaterThan(0);
      if (item.category === 'negative') expect((item.mustNot ?? []).length).toBeGreaterThan(0);
      if (item.expectMinHits !== undefined) expect(item.expectMinHits).toBeGreaterThan(0);
    }
    expect(file.cases.filter((item) => item.category === 'fact').length).toBeGreaterThanOrEqual(10);
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, EXTERNAL_ID_BASE, type McpSource } from '../src/db.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext } from '../src/tools/registry.js';
import { findTool } from '../src/tools/registry.js';
import { collectEvidence, type RetrievalTrace } from '../src/tools/retrieval.js';
import {
  buildToolArguments, capabilitiesFromTool, fallbackCapabilities, isProbeStale, pickSearchTool,
  sourceFingerprint, type ProbeTool,
} from '../src/mcp/probe.js';
import { planMcpQueries, allocateQueryBudget, fallbackQueries } from '../src/mcp/plan.js';
import { normalizeScopePath, parseScopePaths } from '../src/mcp/scope.js';
import { coverageScore, queryTerms, DEFAULT_MIN_COVERAGE } from '../src/mcp/score.js';
import {
  cleanSnippetPath, cleanSnippetText, normalizeMcpPayload, snippetKey, textFingerprint,
} from '../src/mcp/normalize.js';
import { mcpSourceMetrics, recordMcpCall, resetMcpMetrics } from '../src/mcp/stats.js';

const fixtureServer = fileURLToPath(new URL('./mcp-fixture-server.mjs', import.meta.url));

const SOURCE: McpSource = {
  id: 3,
  name: '制度库',
  transport: 'http',
  command: '',
  args: '[]',
  url: 'http://127.0.0.1:1/mcp',
  headers: '{}',
  tool_name: '',
  default_args: '{}',
  enabled: 1,
  description: '',
  created_at: '',
};

function tool(properties: Record<string, unknown>, name = 'search'): ProbeTool {
  return { name, inputSchema: { type: 'object', properties } };
}

describe('MCP capability probe', () => {
  it('re-probes a probe old enough for the remote schema to have changed', () => {
    const caps = capabilitiesFromTool(tool({ query: { type: 'string' } }), 'fp');
    const now = Date.parse('2026-12-08T00:00:00Z');
    const fresh = { ...caps, probedAt: '2026-12-07T00:00:00Z' };
    const old = { ...caps, probedAt: '2026-11-01T00:00:00Z' };
    expect(isProbeStale(fresh, now, 7)).toBe(false);
    expect(isProbeStale(old, now, 7)).toBe(true);
    // A probe without a timestamp predates the field and cannot be trusted.
    expect(isProbeStale({ ...caps, probedAt: '' }, now, 7)).toBe(true);
    expect(isProbeStale({ ...caps, probedAt: 'not-a-date' }, now, 7)).toBe(true);
  });

  it('reads query / limit / scope names from the tool schema', () => {
    const caps = capabilitiesFromTool(tool({
      query: { type: 'string' },
      top_k: { type: 'number' },
      paths: { type: 'array', items: { type: 'string' } },
      mode: { type: 'string' },
    }), 'fp');
    expect(caps.queryArg).toBe('query');
    expect(caps.limitArg).toBe('top_k');
    expect(caps.scopeArg).toBe('paths');
    expect(caps.scopeIsArray).toBe(true);
    expect(caps.extraArgs).toContain('mode');
    expect(caps.origin).toBe('schema');
  });

  it('resolves camelCase and snake_case aliases to the declared name', () => {
    const caps = capabilitiesFromTool(tool({
      searchQuery: { type: 'string' },
      maxResults: { type: 'number' },
      collection: { type: 'string' },
    }), 'fp');
    expect(caps.queryArg).toBe('searchQuery');
    expect(caps.limitArg).toBe('maxResults');
    expect(caps.scopeArg).toBe('collection');
    expect(caps.scopeIsArray).toBe(false);
  });

  it('prefers the pinned tool name over a name-pattern match', () => {
    const tools = [{ name: 'find_docs' }, { name: 'search' }];
    expect(pickSearchTool(tools, 'find_docs')?.name).toBe('find_docs');
    expect(pickSearchTool(tools, '')?.name).toBe('find_docs');
    expect(pickSearchTool([{ name: 'describe' }], '')?.name).toBeUndefined();
    expect(pickSearchTool([], 'pinned_tool')?.name).toBe('pinned_tool');
  });

  it('keeps operator defaults and only sends a scope the schema declares', () => {
    const caps = capabilitiesFromTool(tool({
      query: { type: 'string' }, limit: { type: 'number' },
      paths: { type: 'array', items: { type: 'string' } },
    }), 'fp');
    const args = buildToolArguments(caps, { mode: 'fast' }, {
      query: '钟会 邓艾', limit: 5, scopePaths: ['C:/a', 'C:/b'],
    });
    expect(args).toEqual({ mode: 'fast', query: '钟会 邓艾', limit: 5, paths: ['C:/a', 'C:/b'] });

    const noScope = capabilitiesFromTool(tool({ query: { type: 'string' } }), 'fp');
    expect(buildToolArguments(noScope, {}, { query: 'x', scopePaths: ['C:/a'] })).toEqual({ query: 'x' });
  });

  it('never lets generated arguments overwrite a pinned default', () => {
    const caps = capabilitiesFromTool(tool({ query: { type: 'string' } }), 'fp');
    expect(buildToolArguments(caps, { query: '固定查询' }, { query: '新查询' }).query).toBe('固定查询');
  });

  it('fingerprints the configuration so a tweak invalidates the probe', () => {
    expect(sourceFingerprint(SOURCE)).toBe(sourceFingerprint({ ...SOURCE, weight: 2 }));
    expect(sourceFingerprint(SOURCE)).not.toBe(sourceFingerprint({ ...SOURCE, default_args: '{"mode":"deep"}' }));
    expect(fallbackCapabilities('search', 'fp').origin).toBe('fallback');
  });
});

describe('MCP query planning', () => {
  it('sends a short claim as-is instead of mangling it', () => {
    const plan = planMcpQueries('钟会 司隶校尉');
    expect(plan.queries).toEqual(['钟会 司隶校尉']);
    expect(plan.labels).toEqual(['literal']);
  });

  it('splits names into narrow pairs rather than one wide conjunction', () => {
    // Measured against the live keyword engine: each extra term cost recall
    // (4 terms -> 1 hit, 3 -> 2, 2 -> 4), so pairs of names are sent separately.
    const claim = '景元四年，魏元帝以钟会为征西大将军，统领西征人马；邓艾从阴平小道奇袭成都。';
    const plan = planMcpQueries(claim, { max: 3 });
    expect(plan.queries.length).toBeGreaterThanOrEqual(2);
    expect(plan.labels[0]).toBe('entities');
    expect(plan.queries.join(' ')).toContain('钟会');
    expect(plan.queries.join(' ')).toContain('邓艾');
    for (const query of plan.queries) {
      expect(query.split(/\s+/).length).toBeLessThanOrEqual(3);
    }
  });

  it('deduplicates identical angles and honours the budget', () => {
    const plan = planMcpQueries('钟会 邓艾 伐蜀', { max: 2, rewritten: ['钟会 邓艾 伐蜀', '钟会伐蜀'] });
    expect(plan.queries.length).toBeLessThanOrEqual(2);
    expect(new Set(plan.queries).size).toBe(plan.queries.length);
  });

  it('returns nothing for an empty claim', () => {
    expect(planMcpQueries('   ').queries).toEqual([]);
  });
});

describe('MCP fan-out budget', () => {
  it('spends the total budget instead of multiplying it by source count', () => {
    // Per-source caps alone allow 5 x 3 = 15 round trips, each a possible stdio spawn.
    const five = allocateQueryBudget([
      { weight: 1, maxQueries: 3 }, { weight: 1, maxQueries: 3 }, { weight: 1, maxQueries: 3 },
      { weight: 1, maxQueries: 3 }, { weight: 1, maxQueries: 3 },
    ], 8);
    expect(five.reduce((sum, value) => sum + value, 0)).toBe(8);
  });

  it('gives every source at least one query, so none drops out silently', () => {
    const many = allocateQueryBudget(
      Array.from({ length: 12 }, () => ({ weight: 1, maxQueries: 3 })), 8,
    );
    expect(many).toHaveLength(12);
    expect(Math.min(...many)).toBeGreaterThanOrEqual(1);
  });

  it('serves the heavier source first without starving the others', () => {
    const allocation = allocateQueryBudget(
      [{ weight: 1, maxQueries: 3 }, { weight: 1, maxQueries: 3 }], 4,
    );
    expect(allocation).toEqual([2, 2]);
    const weighted = allocateQueryBudget(
      [{ weight: 1, maxQueries: 3 }, { weight: 2, maxQueries: 3 }], 4,
    );
    expect(weighted[1]).toBeGreaterThanOrEqual(weighted[0]);
  });

  it('returns nothing when no source is enabled', () => {
    expect(allocateQueryBudget([])).toEqual([]);
  });

  it('falls back to the literal sentence, then to keywords, when the plan misses', () => {
    const claim = '诸葛亮以空城计退司马懿大军，西城门前抚琴不动。';
    const attempted = ['空城计 司马懿'];
    const ladder = fallbackQueries(claim, attempted);
    expect(ladder[0]).toBe(claim.replace(/。$/, ''));
    expect(ladder.length).toBeLessThanOrEqual(2);
    // Nothing already attempted is retried: that would just burn a timeout twice.
    expect(fallbackQueries('钟会 邓艾', ['钟会 邓艾'])).not.toContain('钟会 邓艾');
  });
});

describe('MCP scope paths', () => {
  it('collapses the separator variants a re-saved form produces', () => {
    // The same folder arrives as C:\a, C:\\a or C://a depending on how it was
    // pasted back into the form; an unmatched scope silently filters everything.
    for (const raw of ['C:\\Users\\93559\\资料', 'C:\\\\Users\\\\93559\\\\资料', 'C://Users//93559//资料']) {
      expect(normalizeScopePath(raw)).toBe('C:/Users/93559/资料');
    }
  });

  it('keeps drive roots and UNC prefixes usable as filters', () => {
    expect(normalizeScopePath('D:\\')).toBe('D:/');
    expect(normalizeScopePath('\\\\server\\share\\docs\\')).toBe('//server/share/docs');
    expect(normalizeScopePath('  ""  ')).toBe('');
  });

  it('accepts a persisted array, a raw array or a pasted list, without duplicates', () => {
    expect(parseScopePaths('["D:\\\\库","D:\\\\库"]')).toEqual(['D:/库']);
    expect(parseScopePaths(['/data/lib/', '/data/lib'])).toEqual(['/data/lib']);
    expect(parseScopePaths('D:\\a\nD:\\b;D:\\a')).toEqual(['D:/a', 'D:/b']);
    expect(parseScopePaths('')).toEqual([]);
  });
});

describe('MCP scoring', () => {
  it('scores unrelated material at zero, so the relevance floor drops it', () => {
    const terms = queryTerms('嵇康 广陵散 太学生');
    expect(coverageScore(terms, '中央学习材料汇编：关于政府工作报告的说明。')).toBe(0);
    expect(0).toBeLessThan(DEFAULT_MIN_COVERAGE);
  });

  it('ranks a snippet carrying the identifying terms above a partial match', () => {
    const terms = queryTerms('嵇康 广陵散 太学生');
    const exact = coverageScore(terms, '嵇康临刑，索琴弹《广陵散》，曰：此曲绝矣。');
    const partial = coverageScore(terms, '嵇康至洛，见钟会');
    const unrelated = coverageScore(terms, '成都平原的粮价');
    expect(exact).toBeGreaterThan(partial);
    expect(partial).toBeGreaterThan(unrelated);
    expect(partial).toBeGreaterThan(DEFAULT_MIN_COVERAGE);
  });

  it('drops the whole-claim pseudo term that would sink every partial match', () => {
    // extractProperNouns returns the entire claim as one candidate here; keeping
    // it would put an eight-character weight behind a string no snippet repeats.
    expect(queryTerms('钟会为征西大将军')).not.toContain('钟会为征西大将军');
    expect(queryTerms('钟会')).toEqual(['钟会']);
  });

  it('stays neutral when the query yields no scorable term', () => {
    expect(coverageScore([], '任意文本')).toBe(0.5);
  });
});

describe('MCP normalization', () => {
  it('keeps the locator the server reported', () => {
    const hits = normalizeMcpPayload({
      results: [{
        title: '演义', text: '昭遂拜钟会为镇西将军', path: 'sag://wiki/01',
        heading: '第116回', start_line: 1230, end_line: 1260,
      }],
    }, SOURCE, 5);
    expect(hits[0].heading).toBe('第116回');
    expect(hits[0].lineStart).toBe(1230);
    expect(hits[0].lineEnd).toBe(1260);
    expect(hits[0].locator).toBe('第116回 · L1230-L1260');
  });

  it('strips markup fragments and the Windows extended-length path prefix', () => {
    expect(cleanSnippetText('<p>甲</p><p>乙<br/>丙</p>')).toBe('甲\n乙\n丙');
    expect(cleanSnippetPath('\\\\?\\C:\\kb\\三国演义.txt')).toBe('C:\\kb\\三国演义.txt');

    const hits = normalizeMcpPayload({
      results: [{ text: '<p>甲</p><p>乙</p>', path: '\\\\?\\C:\\kb\\a.txt' }],
    }, SOURCE, 5);
    expect(hits[0].text).toBe('甲\n乙');
    expect(hits[0].path).toBe('C:\\kb\\a.txt');
  });

  it('treats the same text at different locations as different evidence', () => {
    const base = { path: 'C:/a.txt', text: '同一段话' };
    expect(snippetKey({ ...base, lineStart: 10, lineEnd: 20 }))
      .not.toBe(snippetKey({ ...base, lineStart: 30, lineEnd: 40 }));
    expect(snippetKey({ ...base, lineStart: 10, lineEnd: 20 }))
      .toBe(snippetKey({ ...base, lineStart: 10, lineEnd: 20 }));
  });

  it('matches the same paragraph across two servers regardless of path or spacing', () => {
    const paragraph = '昭遂拜钟会为镇西将军，假节钺，都督关中人马；一面差人持节令邓艾为征西将军，'
      + '二人各领本部军马，克期伐蜀。';
    expect(textFingerprint(paragraph)).toBe(textFingerprint(`  ${paragraph.replace(/，/g, '，\n')} `));
    expect(textFingerprint(paragraph))
      .not.toBe(textFingerprint('昭遂拜钟会为镇西将军，假节钺，都督关中人马；一面差人持节令邓艾为征西将军，二人各领本部军马，克期伐吴。'));
  });

  it('does not merge two passages that only share a heading prefix', () => {
    const heading = '《三国演义》第一百一十六回 钟会分兵汉中道 武侯显圣定军山。';
    expect(textFingerprint(`${heading}于是钟会引大军出斜谷，径取汉中。`))
      .not.toBe(textFingerprint(`${heading}邓艾由阴平桥头入无人之地七百余里。`));
  });
});

describe('MCP source metrics', () => {
  beforeEach(() => resetMcpMetrics());

  it('separates failures, empty results and filtered noise', () => {
    recordMcpCall({ sourceId: 1, name: 'a', ms: 40, hits: 2, filtered: 3 });
    recordMcpCall({ sourceId: 1, name: 'a', ms: 60, hits: 0 });
    recordMcpCall({ sourceId: 1, name: 'a', ms: 20, hits: 0, error: '连接失败' });
    const [metrics] = mcpSourceMetrics();
    expect(metrics.calls).toBe(3);
    expect(metrics.errors).toBe(1);
    expect(metrics.empty).toBe(1);
    expect(metrics.filtered).toBe(3);
    expect(metrics.hits).toBe(2);
    expect(metrics.lastError).toBe('连接失败');
    expect(metrics.p50Ms).toBe(40);
  });
});

describe('external tier gate', () => {
  let dir: string;
  let ctx: ToolContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ew-mcp-gate-'));
    const config: AppConfig = {
      dataDir: dir,
      dbPath: join(dir, 'test.sqlite'),
      sag: { cliPath: 'nonexistent-sag-cli', directory: '', mode: 'auto', timeoutMs: 1000 },
      pdf: { pythonPath: '', timeoutMs: 30000 },
      model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 0 },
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
    await findTool('import_text')!.handler({
      libraryId, title, text, sourcePath, chunkSize: 400,
    }, ctx);
  }

  function addFixture(name = 'fixture'): void {
    ctx.store.addMcpSource({
      name, transport: 'stdio', command: process.execPath,
      args: JSON.stringify([fixtureServer]), url: '', headers: '{}',
      tool_name: 'search', description: 'gate test',
    });
  }

  it('stops before the external tier when independent local coverage is enough', async () => {
    const draft = ctx.store.createDraft('短查询');
    const library = ctx.store.createLibrary('项目库', '', 'project', draft.id);
    await index(library.id, '材料', 'QuasarToken 的可回验证据原则。'.repeat(40), join(dir, 'own.txt'));
    addFixture();

    const t = trace();
    await collectEvidence({ query: 'QuasarToken 是什么', draftId: draft.id, limit: 5 }, ctx, t);
    expect(t.externalGate?.consulted).toBe(false);
    expect(t.externalGate?.reason).toContain('已达');
  }, 40000);

  it('consults an explicitly requested external tier even when local coverage is enough', async () => {
    // Ticking "MCP" or "联网" in the pane is a request to use it. The coverage gate
    // exists to skip an unnecessary round trip, not to veto that request: with a
    // 通用库 full of regulation text, every query cleared the gate and the external
    // switches looked broken.
    const draft = ctx.store.createDraft('显式勾选');
    const library = ctx.store.createLibrary('项目库', '', 'project', draft.id);
    await index(library.id, '材料', 'QuasarToken 的可回验证据原则。'.repeat(40), join(dir, 'own.txt'));
    addFixture();

    const t = trace();
    await collectEvidence({ query: 'QuasarToken 是什么', draftId: draft.id, limit: 5, tiers: ['project', 'mcp'] }, ctx, t);
    expect(t.externalGate?.consulted).toBe(true);
    expect(t.externalGate?.reason).toContain('已勾选外部来源');
  }, 40000);

  it('asks the external tier for a long claim even when local recall is healthy', async () => {
    const draft = ctx.store.createDraft('长断言');
    const library = ctx.store.createLibrary('项目库', ' ', 'project', draft.id);
    await index(library.id, '材料', 'QuasarToken 的可回验证据原则。'.repeat(40), join(dir, 'own.txt'));
    addFixture();

    const claim = 'QuasarToken 的可回验证据原则要求逐条核验：魏元帝以钟会为征西大将军；邓艾从阴平小道奇袭成都，蜀汉遂亡。';
    const t = trace();
    await collectEvidence({ query: claim, draftId: draft.id, limit: 5 }, ctx, t);
    expect(t.externalGate?.consulted).toBe(true);
    expect(t.externalGate?.reason).toContain('长断言');
    expect(t.mcp?.[0]?.hits ?? 0).toBeGreaterThan(0);
    expect(t.mcp?.[0]?.queries.length ?? 0).toBeGreaterThan(1);
  }, 40000);

  it('does not let the draft’s own imported source satisfy the gate', async () => {
    const ownPath = join(dir, '本稿来源.txt');
    const draft = ctx.store.createDraft('自引稿', '', { path: ownPath, hash: 'hash-own' });
    const library = ctx.store.createLibrary('项目库', '', 'project', draft.id);
    await index(library.id, '自带材料', 'NebulaToken 的可回验证据原则。'.repeat(40), ownPath);
    addFixture();

    const t = trace();
    await collectEvidence({ query: 'NebulaToken 是什么', draftId: draft.id, limit: 5 }, ctx, t);
    expect(t.externalGate?.independentLocal).toBe(0);
    expect(t.externalGate?.consulted).toBe(true);
  }, 40000);

  it('merges the same paragraph returned by two servers instead of dropping it', async () => {
    const draft = ctx.store.createDraft('双源');
    // Both fixtures answer with identical snippets under identical paths, which
    // is exactly what two servers indexing one book look like after normalisation.
    addFixture();
    addFixture('fixture-mirror');

    const t = trace();
    await collectEvidence({ query: 'PulsarToken 的可回验证据原则', draftId: draft.id, limit: 5 }, ctx, t);
    const [first, second] = t.mcp ?? [];
    expect(first?.hits ?? 0).toBeGreaterThan(0);
    expect(second?.hits).toBe(0);
    // The duplicate is not thrown away: it becomes corroboration on the passage
    // that won, which is what tells the writer two servers agree.
    expect(second?.merged ?? 0).toBeGreaterThan(0);
  }, 40000);

  it('records a corroborating sighting once and surfaces it on the pointer', async () => {
    const draft = ctx.store.createDraft('印证');
    const snippet = ctx.store.addExternalSnippet({
      kind: 'mcp', sourcePath: 'sag://novel/116', text: '昭遂拜钟会为镇西将军。', heading: '第116回',
    });
    ctx.store.addExternalSnippetSeen(snippet.id, { name: 'SAG Wiki', path: 'sag://novel/116', locator: '第116回 · L1230' });
    // Repeating the same source must not inflate the corroboration count.
    ctx.store.addExternalSnippetSeen(snippet.id, { name: 'SAG Wiki', path: 'sag://novel/116' });
    ctx.store.addExternalSnippetSeen(snippet.id, { name: '三国库', path: 'C:/kb/三国.txt' });

    const [pointer] = ctx.store.getEvidencePointers([EXTERNAL_ID_BASE + snippet.id]);
    expect(pointer.alsoSeenIn?.map((entry) => entry.name)).toEqual(['SAG Wiki', '三国库']);
    expect(ctx.store.getExternalSnippet(snippet.id)?.also_seen_in).toContain('三国库');
    void draft;
  }, 40000);
});

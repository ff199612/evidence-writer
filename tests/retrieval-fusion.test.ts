import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { findTool } from '../src/tools/registry.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';
import type { AppConfig } from '../src/config.js';
import { reciprocalRankFusion, rrfScores, RRF_K } from '../src/fusion.js';
import { passageEmbedText, queryPrefixFor, embeddingModelKey, resolveEmbeddingRuntime } from '../src/embedding.js';
import { startMockModel, completion } from './mock-model.js';

let mock: Awaited<ReturnType<typeof startMockModel>> | null = null;
let dir = '';
let ctx: Ctx;

function setup(): AppConfig {
  dir = mkdtempSync(join(tmpdir(), 'ew-fusion-'));
  const config: AppConfig = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'nonexistent-sag-cli', directory: '', mode: 'auto', timeoutMs: 1000, mcpOnly: true },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 0 },
  };
  ctx = { store: new Store(config), config };
  return config;
}

afterEach(async () => {
  if (mock) { await mock.close(); mock = null; }
  if (ctx?.store) ctx.store.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('reciprocal rank fusion', () => {
  it('ranks a candidate found by several channels above one found by a single channel', () => {
    const fused = reciprocalRankFusion([
      { ids: [1, 2, 3] },
      { ids: [4, 2, 5] },
    ]);
    // 2 is 2nd in both lists, so it must beat 1 (1st in one list only).
    expect(fused[0]).toBe(2);
    expect(fused).toContain(4);
  });

  it('counts a repeated id inside one list only once', () => {
    const scores = rrfScores([{ ids: [7, 7, 7] }]);
    expect(scores.get(7)).toBeCloseTo(1 / (RRF_K + 1), 10);
  });

  it('honours channel weights', () => {
    const semanticFirst = reciprocalRankFusion([
      { ids: [1], weight: 0.5 },
      { ids: [2], weight: 1.5 },
    ]);
    expect(semanticFirst[0]).toBe(2);
  });

  it('is deterministic for equal scores', () => {
    const a = reciprocalRankFusion([{ ids: [5] }, { ids: [3] }]);
    const b = reciprocalRankFusion([{ ids: [3] }, { ids: [5] }]);
    expect(a).toEqual(b);
  });
});

describe('embedding text preparation', () => {
  it('prefixes BGE v1.5 queries with the retrieval instruction but not m3', () => {
    expect(queryPrefixFor('Xenova/bge-small-zh-v1.5')).toContain('为这个句子生成表示');
    expect(queryPrefixFor('Xenova/bge-base-zh-v1.5')).toContain('为这个句子生成表示');
    expect(queryPrefixFor('bge-m3')).toBe('');
  });

  it('embeds a passage together with its document and section context', () => {
    const text = passageEmbedText('示范银行章程', '第三章 注册资本', '注册资本为人民币二百一十四亿元。');
    expect(text.startsWith('示范银行章程 · 第三章 注册资本\n')).toBe(true);
    expect(text).toContain('注册资本为人民币');
  });

  it('falls back to the bare body when there is no context', () => {
    expect(passageEmbedText('', '', '  正文内容  ')).toBe('正文内容');
  });

  it('keys vectors by provider, model and text format so a switch forces a re-index', () => {
    const config = setup();
    const local = embeddingModelKey(config);
    config.semantic = { enabled: true, model: 'Xenova/bge-small-zh-v1.5' };
    expect(embeddingModelKey(config)).toBe(local);
    config.semantic = {
      enabled: true,
      model: 'Xenova/bge-small-zh-v1.5',
      provider: 'remote',
      baseUrl: 'http://127.0.0.1:11434',
      remoteModel: 'bge-m3',
    };
    const remote = embeddingModelKey(config);
    expect(remote).not.toBe(local);
    expect(remote).toContain('bge-m3');
  });

  it('reads many embeddings in one batched query', () => {
    setup();
    const lib = ctx.store.createLibrary('l');
    const doc = ctx.store.db.prepare('INSERT INTO documents(library_id,title,path,file_hash) VALUES(?,?,?,?)')
      .run(lib.id, 'd', 'x.txt', 'hash') as { lastInsertRowid: bigint };
    const insert = ctx.store.db.prepare(
      'INSERT INTO passages(document_id,chunk_index,offset_start,offset_end,text) VALUES(?,?,?,?,?)',
    );
    insert.run(Number(doc.lastInsertRowid), 0, 0, 4, 'aaaa');
    insert.run(Number(doc.lastInsertRowid), 1, 4, 8, 'bbbb');
    const ids = (ctx.store.db.prepare('SELECT id FROM passages ORDER BY id').all() as Array<{ id: number }>).map((r) => r.id);
    ctx.store.writeEmbedding(ids[0], 'm', [1, 0]);
    ctx.store.writeEmbedding(ids[1], 'm', [0, 1]);
    const map = ctx.store.readEmbeddings(ids, 'm');
    expect(map.get(ids[0])).toEqual([1, 0]);
    expect(map.get(ids[1])).toEqual([0, 1]);
    expect(ctx.store.embeddingDim('m')).toBe(2);
    expect(ctx.store.readEmbeddings(ids, 'other')).toEqual(new Map());
  });
});

describe('local enhancement channels are no longer gated by the early stop', () => {
  it('recalls a sub-clause-only passage even when the project tier already matched enough', async () => {
    mock = await startMockModel(() => completion(JSON.stringify({
      verdict: 'unclear', reason: 'no citation offered', confidence: 0.2, evidence: [],
    })));
    const config = setup();
    config.model = { baseUrl: mock.baseUrl, apiKey: 'test', model: 'mock', timeoutMs: 5000, maxRetries: 0 };

    const draft = ctx.store.createDraft('fusion test');
    const projectLib = ctx.store.createLibrary('project-notes', '', 'project', draft.id);
    const generalLib = ctx.store.createLibrary('general-notes', '', 'general');
    const importTool = findTool('import_text')!;

    // Project library answers the loudest names of the claim many times over, which
    // used to satisfy `enough` and skip every enhancement channel.
    const projectText = Array.from({ length: 10 }, (_, i) => (
      `第${i + 1}段：钟会少时尝至于太学，曾与嵇康、山涛、阮籍等名士同游，时人称其才名显著。`
      + '当时太学之中名士云集，钟会与嵇康、山涛、阮籍等人皆有往来，世人多称其才名。'
    )).join('\n\n');
    await importTool.handler({
      libraryId: projectLib.id, title: 'P', text: projectText,
      sourcePath: join(dir, 'p.txt'), chunkSize: 200,
    }, ctx);

    // The only passage that speaks to the second proposition lives in the general library.
    await importTool.handler({
      libraryId: generalLib.id, title: 'G',
      text: '朝廷望其网罗天下贤才，以备日后共谋国家大事。',
      sourcePath: join(dir, 'g.txt'), chunkSize: 200,
    }, ctx);

    const result = await findTool('verify_claim')!.handler({
      claim: '司马昭亦念及钟会少时尝至于太学，曾与嵇康、山涛、阮籍等名士同游；望其网罗天下贤才，以备日后共谋国家大事。',
      tiers: ['project', 'general'],
      includeWeb: false,
      draftId: draft.id,
    }, ctx) as { ok: boolean; passagesConsidered: Array<{ passageId: number }> };

    expect(result.ok).toBe(true);
    const texts = result.passagesConsidered
      .map((p) => ctx.store.readPassage(p.passageId)?.text ?? '');
    // Precondition: the loudest clause alone already satisfies `enough`, which is
    // exactly the state in which the old code skipped every enhancement channel.
    expect(texts.filter((text) => text.includes('钟会少时尝至于太学')).length).toBeGreaterThanOrEqual(3);
    // The secondary proposition must still be recalled.
    expect(texts.join('\n')).toContain('网罗天下贤才');
  });
});

describe('chunk overlap', () => {
  it('lets a chunk borrow leading context from the previous one while keeping valid offsets', async () => {
    setup();
    const lib = ctx.store.createLibrary('overlap');
    const paragraphs = Array.from({ length: 6 }, (_, i) => (
      `第${i + 1}段：${'证据核查需要逐字回验。'.repeat(6)}`
    )).join('\n\n');
    await findTool('import_text')!.handler({
      libraryId: lib.id, title: 'O', text: paragraphs,
      sourcePath: join(dir, 'o.txt'), chunkSize: 200,
    }, ctx);

    const rows = ctx.store.db.prepare(
      'SELECT offset_start, offset_end, text FROM passages ORDER BY chunk_index',
    ).all() as Array<{ offset_start: number; offset_end: number; text: string }>;
    expect(rows.length).toBeGreaterThan(1);
    for (let i = 1; i < rows.length; i += 1) {
      // Offsets stay monotonic and inside the source.
      expect(rows[i].offset_start).toBeGreaterThan(rows[i - 1].offset_start);
      expect(rows[i].offset_end).toBeGreaterThan(rows[i].offset_start);
      // Overlap: this chunk starts before the previous one ended.
      expect(rows[i].offset_start).toBeLessThan(rows[i - 1].offset_end);
      // The stored text is exactly the source slice for those offsets.
      expect(paragraphs.slice(rows[i].offset_start, rows[i].offset_end).replace(/\s+/g, ''))
        .toContain(rows[i].text.replace(/\s+/g, '').slice(0, 12));
    }
  });
});

describe('library scoping', () => {
  it('never leaks project passages into a general-only search', async () => {
    setup();
    const draft = ctx.store.createDraft('scope test');
    const projectLib = ctx.store.createLibrary('project-notes', '', 'project', draft.id);
    const generalLib = ctx.store.createLibrary('general-notes', '', 'general');
    const importTool = findTool('import_text')!;
    const body = '钟会少时尝至于太学，曾与嵇康、山涛、阮籍等名士同游。';
    await importTool.handler({
      libraryId: projectLib.id, title: 'P', text: body,
      sourcePath: join(dir, 'p.txt'), chunkSize: 200,
    }, ctx);
    await importTool.handler({
      libraryId: generalLib.id, title: 'G', text: `${body}此段仅存于通用库。`,
      sourcePath: join(dir, 'g.txt'), chunkSize: 200,
    }, ctx);

    // Multi-term CJK query exercises the LIKE fallback, where an unparenthesised
    // `a OR b AND scope` used to drop the scope filter for all but the last term.
    const rows = ctx.store.searchPassages('钟会 太学 嵇康', 20, { libraryIds: [generalLib.id] });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.library_id === generalLib.id)).toBe(true);
  });
});

describe('vector service degradation', () => {
  it('falls back to the in-process model and its own vector key when the service is unreachable', async () => {
    const config = setup();
    config.semantic = {
      enabled: true,
      model: 'Xenova/bge-small-zh-v1.5',
      provider: 'remote',
      baseUrl: 'http://127.0.0.1:9',
      remoteModel: 'bge-m3',
    };
    const runtime = await resolveEmbeddingRuntime(config);
    expect(runtime.provider).toBe('local');
    expect(runtime.key).toContain('local:Xenova/bge-small-zh-v1.5');
    // A remote index must never be scored with local vectors.
    expect(runtime.key).not.toBe(embeddingModelKey(config));
  });
});

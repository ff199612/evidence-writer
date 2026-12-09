import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, rankPassagesByCoverage } from '../src/db.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext } from '../src/tools/registry.js';
import { findTool } from '../src/tools/registry.js';
import { extractKeywords, expandKeywords } from '../src/evidence.js';

let dir: string;
let ctx: ToolContext;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-index-enh-'));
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

async function indexText(libraryId: number, title: string, text: string) {
  await findTool('import_text')!.handler({
    libraryId, title, text, sourcePath: `local://${title}.txt`, chunkSize: 600,
  }, ctx);
}

describe('SAG2-style BM25 coverage ranking', () => {
  it('ranks a passage covering more query terms above one covering fewer, at equal bm25 rank', () => {
    const rows = [
      { heading: '', text: '只提到董卓', rank: 5 },
      { heading: '董卓入洛阳', text: '董卓率兵进入洛阳并废少帝', rank: 5 },
    ];
    const ranked = rankPassagesByCoverage(rows, ['董卓', '洛阳', '废少帝']);
    expect(ranked[0].text).toContain('洛阳');
    expect(ranked[0].text).toContain('废少帝');
  });

  it('lets a passage covering every query term outrank a short one-term match', () => {
    // This used to assert the opposite, and that rule was the bug: bm25 divides by
    // length, so a 372-character page of chart captions outranked the passage holding
    // all three query terms (银行 + 金融 + 科技金融) and the verifier's real evidence
    // fell below its noise.
    const rows = [
      { heading: '董卓洛阳废少帝', text: '董卓 洛阳 废少帝', rank: 9 },
      { heading: '', text: '董卓', rank: 1 },
    ];
    const ranked = rankPassagesByCoverage(rows, ['董卓', '洛阳', '废少帝']);
    expect(ranked[0].rank).toBe(9);
  });

  it('still prefers a much better bm25 rank at equal coverage', () => {
    // The bm25 bonus has to keep working, or ranking collapses to raw coverage alone
    // and a page that merely contains the words ties with one that states them
    // sharply. Both rows cover 洛阳 only; the better bm25 wins.
    const rows = [
      { heading: '', text: '附录 提到洛阳 一次', rank: 40 },
      { heading: '', text: '洛阳', rank: 1 },
    ];
    const ranked = rankPassagesByCoverage(rows, ['洛阳']);
    expect(ranked[0].rank).toBe(1);
  });
});

describe('literature-Skill-style bilingual keyword expansion', () => {
  it('expands a Chinese term into English synonyms', () => {
    const kw = extractKeywords('大语言模型合规', 6);
    const expanded = expandKeywords(kw, 10);
    expect(expanded).toContain('LLM');
    expect(expanded).toContain('large language model');
    expect(expanded).toContain('compliance');
  });

  it('expands RAG and knowledge-base terms', () => {
    const expanded = expandKeywords(extractKeywords('检索增强生成知识库', 6), 12);
    expect(expanded).toContain('RAG');
    expect(expanded).toContain('知识库');
    expect(expanded).toContain('retrieval augmented');
  });

  it('leaves unrelated historical terms untouched', () => {
    const expanded = expandKeywords(extractKeywords('中平六年董卓入洛阳', 6), 10);
    expect(expanded.some((term) => /LLM|RAG|compliance/i.test(term))).toBe(false);
  });
});

describe('SAG2-style multi-hop local recall', () => {
  it('surfaces a second passage reachable only through a keyword in the first hit', async () => {
    const general = ctx.store.createLibrary('多跳库', '', 'general');
    // First passage links 陈留王刘协 with 汉献帝 alias. Second passage only mentions 汉献帝.
    await indexText(general.id, '第一段', '中平六年董卓废汉少帝，立陈留王刘协为帝，刘协即后来的汉献帝。');
    await indexText(general.id, '第二段', '汉献帝在位期间挟天子以令诸侯，迁都许昌。');

    // Direct query for 刘协 hits only the first passage (the second never mentions 刘协).
    // Multi-hop should extract 汉献帝 from the first hit and pull in the second passage.
    const direct = ctx.store.searchPassages('"刘协"', 10, { libraryIds: [general.id] });
    expect(direct.length).toBe(1);
    expect(direct[0].text).not.toContain('许昌');

    const chain = findTool('suggest_evidence')!;
    const result = await chain.handler({ text: '刘协', limit: 10 }, ctx) as {
      suggestions?: Array<{ passageId: number; text: string }>;
    };
    const collected = result.suggestions ?? [];
    const hitTexts = collected.map((item) => item.text);
    expect(hitTexts.some((text) => text.includes('汉献帝') && text.includes('许昌'))).toBe(true);
  });
});

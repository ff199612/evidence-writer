import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { findKeywordRanges, paragraphMarksFromBatch } from '../web/src/decoration-data.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { extractKeywords, parseBibliography } from '../src/evidence.js';
import { findTool, type ToolContext } from '../src/tools/registry.js';
import { createWebApp } from '../src/web/api.js';
import type { AppConfig } from '../src/config.js';
import {
  startMockModel, completion, userContent, firstPassageId, firstQuote, type MockModel,
} from './mock-model.js';

let dir: string;
let ctx: ToolContext;
let mock: MockModel;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ew-flowing-'));
  mock = await startMockModel((req) => {
    const content = userContent(req);
    const passageId = firstPassageId(content);
    const quote = firstQuote(content);
    const messages = req.body.messages as Array<{ role: string; content: string }>;
    const system = messages.find((message) => message.role === 'system')?.content ?? '';

    if (system.includes('research assistant answering')) {
      return completion(JSON.stringify({
        answer: '根据证据，该论断得到支持。',
        evidence: [{ passageId, quote }],
      }));
    }
    if (system.includes('academic writing editor')) {
      return completion(JSON.stringify({
        polished: '该论断经证据校准后表达更清晰。',
        evidence: [{ passageId, quote }],
        note: '改善论证衔接',
      }));
    }
    if (system.includes('inline academic autocomplete')) {
      return completion(JSON.stringify({
        suggestion: '因此需要保留可回验的来源指针。',
        evidence: [{ passageId, quote }],
      }));
    }
    if (system.includes('academic co-writer')) {
      return completion(JSON.stringify({
        text: '进一步看，证据链应覆盖生成与核验两个环节。',
        evidence: [{ passageId, quote }],
      }));
    }
    if (system.includes('evidence verifier')) {
      return completion(JSON.stringify({
        verdict: 'support', reason: '支持', confidence: 0.9,
        evidence: [{ passageId, quote }],
      }));
    }
    return completion(JSON.stringify({
      paragraphs: [{ text: '证据写作需要可回验来源。', evidence: [{ passageId, quote }] }],
    }));
  });

  const config: AppConfig = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'nonexistent-sag-cli', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: {
      baseUrl: mock.baseUrl,
      apiKey: 'sk-test',
      model: 'mock-model',
      timeoutMs: 5000,
      maxRetries: 0,
    },
    usage: { monthlyTokenQuota: 0 },
  };
  ctx = { store: new Store(config), config };
  const library = ctx.store.createLibrary('flowing');
  ctx.store.upsertDocument(library.id, '/data/evidence.txt', 'Evidence paper', `
Evidence-grounded writing keeps every claim traceable to a source passage.
Stable source pointers and verbatim quotes make automated verification possible.
Retrieval augmented systems should preserve offsets and page numbers for citation.
`.repeat(8));
  ctx.store.insertPassages(1, [
    {
      chunk_index: 0,
      offset_start: 0,
      offset_end: 120,
      text: 'Evidence-grounded writing keeps every claim traceable to a source passage.',
      heading: 'Evidence paper',
      page: 1,
    },
    {
      chunk_index: 1,
      offset_start: 121,
      offset_end: 260,
      text: 'Stable source pointers and verbatim quotes make automated verification possible.',
      heading: 'Evidence paper',
      page: 2,
    },
  ]);
});

afterEach(async () => {
  ctx.store.close();
  await mock.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (name: string, args: Record<string, unknown>) => {
  const tool = findTool(name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool.handler(args, ctx) as Promise<Record<string, any>>;
};

describe('Flowing-parity helpers', () => {
  it('extracts deterministic keywords from Chinese and English context', () => {
    const keywords = extractKeywords('Evidence-grounded writing 需要可回验的来源指针。来源指针必须稳定。', 6);
    expect(keywords.length).toBeGreaterThan(0);
    expect(keywords.join(' ')).toMatch(/evidence|来源|指针/i);
  });

  it('parses numbered and bibitem references', () => {
    const entries = parseBibliography(`正文段落。\n\nReferences\n[1] Smith J. Evidence writing. Journal, 2024.\n\\bibitem{lee2023} Lee A. Stable pointers. 2023.`);
    expect(entries).toHaveLength(2);
    expect(entries[0].label).toBe('1');
    expect(entries[1].key).toBe('lee2023');
    expect(entries[0].year).toBe('2024');
  });
});

describe('P5-1 editor decorations', () => {
  it('derives paragraph gutter marks from a verification result', () => {
    const marks = paragraphMarksFromBatch({
      ok: true,
      total: 2,
      distribution: { support: 1, contradict: 1, qualify: 0, unclear: 0 },
      paragraphs: [
        {
          index: 1, text: '第一段', verdict: 'support', reason: 'ok',
          evidenceCards: [], rejected: [], skipped: false,
        },
        {
          index: 2, text: '第二段', verdict: 'contradict', reason: 'conflict',
          evidenceCards: [], rejected: [], skipped: false,
        },
      ],
      problemParagraphs: [],
      conflicts: [],
    });
    expect(marks).toEqual([
      { index: 1, verdict: 'support', count: 0 },
      { index: 2, verdict: 'contradict', count: 0 },
    ]);
    expect(paragraphMarksFromBatch(null)).toEqual([]);
  });

  it('finds keyword ranges and keeps the longer overlapping term', () => {
    const ranges = findKeywordRanges('来源指针必须稳定，来源可以回验。Source pointers matter.', ['来源', '来源指针', 'source', '的']);
    expect(ranges.map((range) => range.keyword)).toContain('来源指针');
    // the short term at index 0 is covered by 来源指针; the standalone one survives
    expect(ranges.some((range) => range.keyword === '来源' && range.start === 0)).toBe(false);
    expect(ranges.some((range) => range.keyword === '来源' && range.start === 9)).toBe(true);
    expect(ranges.some((range) => range.keyword.toLowerCase() === 'source')).toBe(true);
    expect(ranges.every((range) => range.start < range.end)).toBe(true);
  });
});

describe('Flowing-parity MCP tools', () => {
  it('suggest_evidence recalls passages from manuscript context without a model call', async () => {
    const before = mock.requests.length;
    const result = await call('suggest_evidence', {
      text: 'Evidence-grounded writing needs stable source pointers.',
      maxKeywords: 8,
      limit: 8,
      source: 'local',
    });
    expect(result.ok).toBe(true);
    expect(result.keywords.length).toBeGreaterThan(0);
    expect(result.suggestions.length).toBeGreaterThan(0);
    expect(result.suggestions[0]).toHaveProperty('passageId');
    expect(mock.requests.length).toBe(before);
  });

  it('ask_with_context answers with verified citations and records usage', async () => {
    const result = await call('ask_with_context', {
      question: '来源指针有什么作用？',
      query: 'stable source pointers',
      limit: 4,
    });
    expect(result.answer).toContain('证据');
    expect(result.evidenceCards.length).toBeGreaterThan(0);
    expect(result.model.usage.totalTokens).toBe(15);

    const usage = await call('get_usage', {});
    expect(usage.summary.totalTokens).toBe(15);
    expect(usage.summary.byTool[0].name).toBe('ask_with_context');
  });

  it('ask_with_context recalls from selected text and flags it as context-only', async () => {
    const before = mock.requests.length;
    const result = await call('ask_with_context', {
      question: '这段选文有证据支持吗？',
      selectionText: 'Stable source pointers and verbatim quotes',
      limit: 4,
    });
    expect(result.evidenceCards.length).toBeGreaterThan(0);
    expect(mock.requests.length).toBe(before + 1);
    const sent = userContent(mock.requests[before]);
    expect(sent).toContain('SELECTED TEXT (context only');
    expect(sent).toContain('Stable source pointers and verbatim quotes');
    expect(sent).toContain('EVIDENCE PASSAGES:');
  });

  it('polish_with_evidence returns a reviewable result instead of overwriting text', async () => {
    const result = await call('polish_with_evidence', {
      text: '证据写作应当可回溯到原文。',
      query: 'traceable source passage',
      limit: 4,
    });
    expect(result.applied).toBe(true);
    expect(result.polished).not.toBe('证据写作应当可回溯到原文。');
    expect(result.evidenceCards.length).toBeGreaterThan(0);
  });

  it('autocomplete returns a short evidence-backed suggestion', async () => {
    const result = await call('autocomplete', {
      prefix: '因此需要保留',
      query: 'stable source pointers',
      limit: 4,
      maxTokens: 180,
    });
    expect(result.evidenceBacked).toBe(true);
    expect(result.suggestion).toContain('来源指针');
  });

  it('continue_writing returns server-generated citation markers', async () => {
    const result = await call('continue_writing', {
      contextBefore: '证据链应覆盖生成环节。',
      query: 'automated verification possible',
      limit: 4,
      maxTokens: 600,
    });
    expect(result.applied).toBe(true);
    expect(result.text).toContain('[E1]');
    expect(result.markerMap['[E1]']).toBeGreaterThan(0);
    expect(result.evidenceCards.length).toBeGreaterThan(0);
  });

  it('parse_references filters entries for the @ picker', async () => {
    const result = await call('parse_references', {
      text: 'References\n[1] Smith J. Evidence writing. Journal, 2024.\n[2] Lee A. Stable pointers. 2023.',
      query: 'lee',
    });
    expect(result.total).toBe(2);
    expect(result.count).toBe(1);
    expect(result.entries[0].key).toBe('2');
  });

  it('resolve_conflict writes review status back and reopen_conflict restores it', async () => {
    const draft = ctx.store.createDraft('冲突裁定测试');
    const base = {
      draft_id: draft.id,
      claim: '证据写作必须保留来源指针',
      source_document_id: 1,
      source_path: '/data/evidence.txt',
      source_file_hash: 'hash',
      offset_start: 0,
      offset_end: 20,
      page: 1,
      quote: 'keeps every claim traceable to a source passage',
      confidence: 0.9,
      source_kind: 'local' as const,
    };
    ctx.store.addEvidenceCard({ ...base, verdict: 'support' });
    ctx.store.addEvidenceCard({ ...base, quote: 'does not keep claims traceable', verdict: 'contradict' });

    const before = await call('detect_conflicts', { draftId: draft.id });
    expect(before.conflictCount).toBe(1);
    expect(before.conflicts[0].cards).toHaveLength(2);

    const resolved = await call('resolve_conflict', {
      draftId: draft.id,
      key: before.conflicts[0].key,
      action: 'accept_support',
      note: '支持方引文逐字回验通过',
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.affectedCards).toHaveLength(2);
    const statuses = ctx.store.listEvidenceCards(draft.id).map((card) => card.review_status).sort();
    expect(statuses).toEqual(['accepted', 'superseded']);

    const after = await call('detect_conflicts', { draftId: draft.id });
    expect(after.conflictCount).toBe(0);
    expect(after.resolvedCount).toBe(1);
    expect(after.decisions[0].note).toBe('支持方引文逐字回验通过');

    const reopened = await call('reopen_conflict', { draftId: draft.id, key: before.conflicts[0].key });
    expect(reopened.reopened).toBe(true);
    expect(ctx.store.listEvidenceCards(draft.id).every((card) => card.review_status === 'pending')).toBe(true);
    expect((await call('detect_conflicts', { draftId: draft.id })).conflictCount).toBe(1);
  });

  it('get_usage enforces a local monthly quota', async () => {
    ctx.config.usage = { monthlyTokenQuota: 10 };
    await call('ask_with_context', {
      question: '问题',
      query: 'stable source pointers',
      limit: 4,
    });
    await expect(call('autocomplete', {
      prefix: '继续',
      query: 'stable source pointers',
      limit: 4,
      maxTokens: 180,
    })).rejects.toThrow(/额度已用尽/);
  });
});

describe('Flowing-parity Web API', () => {
  it('exposes the new workflow endpoints', async () => {
    const app = createWebApp(ctx.store, ctx.config);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as { port: number }).port;
    const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then((response) => response.json()) as Promise<Record<string, any>>;

    try {
      const recall = await post('/api/recall', {
        text: 'stable source pointers', source: 'local', limit: 4, maxKeywords: 6,
      });
      expect(recall.suggestions.length).toBeGreaterThan(0);
      const ask = await post('/api/ask', {
        question: '问题', query: 'stable source pointers', limit: 4,
      });
      expect(ask.evidenceCards.length).toBeGreaterThan(0);
      const usage = await fetch(`http://127.0.0.1:${port}/api/usage`).then((response) => response.json()) as Record<string, any>;
      expect(usage.account.mode).toBe('local');
      expect(usage.summary.calls).toBeGreaterThan(0);

      const draft = ctx.store.createDraft('API 裁定测试');
      const base = {
        draft_id: draft.id, claim: 'API 冲突', source_document_id: 1,
        source_path: '/data/evidence.txt', source_file_hash: 'hash',
        offset_start: 0, offset_end: 10, page: 1, confidence: 0.8,
        source_kind: 'local' as const,
      };
      ctx.store.addEvidenceCard({ ...base, verdict: 'support', quote: 'traceable source' });
      ctx.store.addEvidenceCard({ ...base, verdict: 'contradict', quote: 'not traceable' });
      const conflicts = await fetch(`http://127.0.0.1:${port}/api/conflicts?draftId=${draft.id}`)
        .then((response) => response.json()) as Record<string, any>;
      expect(conflicts.conflicts).toHaveLength(1);
      const resolved = await post('/api/conflicts/resolve', {
        draftId: draft.id, key: conflicts.conflicts[0].key, action: 'keep_both', note: '双方均保留',
      });
      expect(resolved.decision.action).toBe('keep_both');
      const reopened = await post('/api/conflicts/reopen', {
        draftId: draft.id, key: conflicts.conflicts[0].key,
      });
      expect(reopened.reopened).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

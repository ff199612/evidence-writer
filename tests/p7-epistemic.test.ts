import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { findTool, classifyEpistemicStatus } from '../src/tools/registry.js';
import { buildDocx } from '../src/export.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';
import type { ValidatedCitation } from '../src/evidence.js';
import { startMockModel, completion } from './mock-model.js';
import { unzipSync, strFromU8 } from 'fflate';

let dir: string;
let ctx: Ctx;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-p7-'));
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

function citation(overrides: Partial<ValidatedCitation> = {}): ValidatedCitation {
  const pointer = {
    passageId: 1, documentId: 1, path: '/data/source.txt', fileHash: 'hash',
    title: 'Source', heading: '', page: 1, offsetStart: 0, offsetEnd: 80,
    lineStart: 0, lineEnd: 0, text: 'Evidence based writing requires verifiable citations.',
    sourceKind: 'local' as const,
  };
  return { passageId: 1, pointer, quote: 'verifiable citations', quoteExact: true, ...overrides };
}

describe('P7-1 epistemic status', () => {
  it('classifies independent local support as a verified fact', () => {
    expect(classifyEpistemicStatus('support', [citation()], [])).toBe('verified_fact');
  });

  it('never promotes self-referential, low-relevance, external or weak evidence to fact', () => {
    expect(classifyEpistemicStatus('support', [citation({
      pointer: { ...citation().pointer, selfReference: true },
    })], [])).toBe('working_hypothesis');
    expect(classifyEpistemicStatus('support', [citation({ lowRelevance: true })], [])).toBe('working_hypothesis');
    expect(classifyEpistemicStatus('support', [citation({
      pointer: { ...citation().pointer, sourceKind: 'web' },
    })], [])).toBe('working_hypothesis');
    expect(classifyEpistemicStatus('qualify', [citation()], [])).toBe('working_hypothesis');
  });

  it('marks rejected and contested claims explicitly', () => {
    expect(classifyEpistemicStatus('contradict', [citation()], [])).toBe('rejected');
    expect(classifyEpistemicStatus('unclear', [], [{ reason: 'no matching passage' }])).toBe('rejected');
    expect(classifyEpistemicStatus('support', [citation()], [], true)).toBe('contested');
  });

  it('verify_claim persists epistemic status and applicability conditions', async () => {
    const lib = ctx.store.createLibrary('p7');
    await findTool('import_text')!.handler({
      libraryId: lib.id,
      title: 'P7 doc',
      text: 'Evidence based writing requires verifiable citations and stable source pointers. '.repeat(10),
      sourcePath: '/data/p7.txt',
    }, ctx);
    const found = await findTool('search_evidence')!.handler({
      query: 'verifiable citations', limit: 1, source: 'local',
    }, ctx) as { results: Array<{ passageId: number }> };
    const passageId = found.results[0].passageId;

    const mock = await startMockModel(() => completion(JSON.stringify({
      verdict: 'support',
      reason: '原文直接支持该论断。',
      confidence: 0.9,
      conditions: '仅适用于本地一手证据。',
      evidence: [{ passageId, quote: 'verifiable citations' }],
    })));
    ctx.config.model = { baseUrl: mock.baseUrl, apiKey: 'sk-test', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 };
    try {
      const result = await findTool('verify_claim')!.handler({
        claim: 'Evidence based writing requires verifiable citations.',
        query: 'verifiable citations',
      }, ctx) as Record<string, any>;
      expect(result.epistemicStatus).toBe('verified_fact');
      expect(result.conditions).toContain('仅适用于本地一手证据');
      expect(result.evidenceCards[0].epistemicStatus).toBe('verified_fact');
      expect(ctx.store.listEvidenceCards()[0].epistemic_status).toBe('verified_fact');
    } finally {
      await mock.close();
    }
  });

  it('downgrades a model claim that cites no real passage to rejected', async () => {
    const lib = ctx.store.createLibrary('p7-reject');
    await findTool('import_text')!.handler({
      libraryId: lib.id, title: 'Reject doc',
      text: 'Evidence based writing requires verifiable citations. '.repeat(10),
      sourcePath: '/data/reject.txt',
    }, ctx);
    const mock = await startMockModel(() => completion(JSON.stringify({
      verdict: 'support', reason: '推测支持', confidence: 0.9,
      evidence: [{ passageId: 999999, quote: 'not in any passage' }],
    })));
    ctx.config.model = { baseUrl: mock.baseUrl, apiKey: 'sk-test', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 };
    try {
      const result = await findTool('verify_claim')!.handler({
        claim: 'Evidence based writing requires verifiable citations.',
        query: 'verifiable citations',
      }, ctx) as Record<string, any>;
      expect(result.verdict).toBe('unclear');
      expect(result.epistemicStatus).toBe('rejected');
    } finally {
      await mock.close();
    }
  });

  it('marks disagreeing cards contested and exports the status in the DOCX appendix', async () => {
    const lib = ctx.store.createLibrary('p7-conflict');
    const sourcePath = join(dir, 'conflict.txt');
    const text = 'Evidence based writing requires verifiable citations. '.repeat(10);
    writeFileSync(sourcePath, text);
    const imported = await findTool('import_text')!.handler({
      libraryId: lib.id, title: 'Conflict doc', text, sourcePath,
    }, ctx) as { fileHash: string; documentId: number };
    const cardA = ctx.store.addEvidenceCard({
      draft_id: null, claim: '同一论断', verdict: 'support', source_document_id: imported.documentId,
      source_path: sourcePath, source_file_hash: imported.fileHash,
      offset_start: 0, offset_end: 10, page: 1, quote: 'verifiable citations', confidence: 0.9,
      source_kind: 'local', epistemic_status: 'verified_fact',
    });
    ctx.store.addEvidenceCard({
      draft_id: null, claim: '同一论断', verdict: 'contradict', source_document_id: imported.documentId,
      source_path: sourcePath, source_file_hash: imported.fileHash,
      offset_start: 0, offset_end: 10, page: 1, quote: 'verifiable citations', confidence: 0.9,
      source_kind: 'local', epistemic_status: 'rejected',
    });
    await findTool('detect_conflicts')!.handler({}, ctx);
    expect(ctx.store.getEvidenceCard(cardA.id)!.epistemic_status).toBe('contested');

    const draft = ctx.store.createDraft('P7 draft', '<p>Evidence based writing.</p>');
    const docx = await buildDocx(
      draft,
      ctx.store.listEvidenceCardsWithStatus(),
      { includeEvidence: true }
    );
    const xml = strFromU8(unzipSync(new Uint8Array(docx))['word/document.xml']);
    expect(xml).toContain('证据冲突');
    expect(xml.length).toBeGreaterThan(3000);
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { findTool } from '../src/tools/registry.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';

let dir: string;
let ctx: Ctx;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-p7bundle-'));
  const config: AppConfig = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'nonexistent-sag-cli', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: 'super-secret', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 },
  };
  ctx = { store: new Store(config), config };
});

afterEach(() => {
  ctx.store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function seed() {
  const lib = ctx.store.createLibrary('bundle-source');
  const text = 'Evidence based writing requires verifiable citations and stable source pointers. '.repeat(5);
  const result = await findTool('import_text')!.handler({
    libraryId: lib.id, title: 'Bundle source', text, sourcePath: join(dir, 'source.txt'),
  }, ctx) as { documentId: number };
  const passage = ctx.store.db.prepare(
    'SELECT id FROM passages WHERE document_id = ? ORDER BY id LIMIT 1'
  ).get(result.documentId) as { id: number };
  const draft = ctx.store.createDraft('Bundle draft', '<p>Evidence based writing.</p>');
  const card = ctx.store.addEvidenceCard({
    draft_id: draft.id, claim: 'Evidence based writing requires verifiable citations.',
    verdict: 'support', source_document_id: result.documentId,
    source_path: join(dir, 'source.txt'), source_file_hash: ctx.store.getDocument(result.documentId)!.file_hash,
    offset_start: 0, offset_end: 60, page: 1, quote: 'verifiable citations', confidence: 0.9,
    source_kind: 'local', epistemic_status: 'verified_fact', conditions: '仅本地一手证据',
  });
  return { passageId: passage.id, draft, card };
}

describe('P7-2 verification bundle', () => {
  it('exports embedded source text and historical cards without leaking the API key', async () => {
    const { passageId, card } = await seed();
    const exported = await findTool('export_verification_bundle')!.handler({
      passageIds: [passageId], claim: 'Evidence based writing requires verifiable citations.',
      draftId: card.draft_id!,
    }, ctx) as Record<string, any>;

    expect(exported.ok).toBe(true);
    expect(exported.bundle.format).toBe('evidence-writer/verification-bundle');
    expect(exported.bundle.evidence[0].text).toContain('verifiable citations');
    expect(exported.bundle.historicalCards[0].passageId).toBe(passageId);
    expect(exported.bundle.trusted.verdict).toBe(false);
    expect(exported.json).not.toContain('super-secret');
  });

  it('replays a bundle from source text and refuses to trust a forged verdict', async () => {
    const { passageId, draft } = await seed();
    const exported = await findTool('export_verification_bundle')!.handler({
      passageIds: [passageId], claim: 'Evidence based writing requires verifiable citations.',
    }, ctx) as Record<string, any>;
    const bundle = JSON.parse(exported.json);
    bundle.historicalCards = [{
      passageId,
      claim: 'Evidence based writing requires verifiable citations.',
      quote: 'verifiable citations',
      verdict: 'support',
      epistemicStatus: 'verified_fact',
    }];

    const replayed = await findTool('import_verification_bundle')!.handler({
      bundle: JSON.stringify(bundle), draftId: draft.id,
    }, ctx) as Record<string, any>;
    expect(replayed.ok).toBe(true);
    expect(replayed.rebuiltPassages).toBe(1);
    expect(replayed.results[0].reVerifiedVerdict).toBe('support');
    expect(replayed.note).toContain('不采信');
    expect(ctx.store.listEvidenceCards(draft.id).length).toBe(2);
  });

  it('makes the bundle self-contained so cards from other passages replay with a real source', async () => {
    const lib = ctx.store.createLibrary('bundle-self-contained');
    const first = await findTool('import_text')!.handler({
      libraryId: lib.id, title: 'First source', text: 'Alpha source paragraph. '.repeat(20),
      sourcePath: join(dir, 'first.txt'),
    }, ctx) as { documentId: number };
    const secondText = 'Beta source paragraph with verifiable citations. '.repeat(20);
    writeFileSync(join(dir, 'second.txt'), secondText);
    const second = await findTool('import_text')!.handler({
      libraryId: lib.id, title: 'Second source', text: secondText,
      sourcePath: join(dir, 'second.txt'),
    }, ctx) as { documentId: number };
    const firstPassage = ctx.store.db.prepare('SELECT id FROM passages WHERE document_id = ? ORDER BY id LIMIT 1')
      .get(first.documentId) as { id: number };
    const secondPassage = ctx.store.db.prepare('SELECT id FROM passages WHERE document_id = ? ORDER BY id LIMIT 1')
      .get(second.documentId) as { id: number };
    const draft = ctx.store.createDraft('Self-contained bundle draft');
    ctx.store.addEvidenceCard({
      draft_id: draft.id, claim: 'Evidence based writing requires verifiable citations.',
      verdict: 'support', source_document_id: second.documentId,
      source_path: join(dir, 'second.txt'), source_file_hash: ctx.store.getDocument(second.documentId)!.file_hash,
      offset_start: 0, offset_end: 60, page: 1, quote: 'verifiable citations', confidence: 0.9,
      source_kind: 'local', epistemic_status: 'verified_fact', conditions: '仅本地一手证据',
    });

    // Caller exports only the first passage; the card lives in the second one.
    const exported = await findTool('export_verification_bundle')!.handler({
      passageIds: [firstPassage.id], claim: 'Evidence based writing requires verifiable citations.',
      draftId: draft.id,
    }, ctx) as Record<string, any>;
    expect(exported.bundle.evidence.some((item: any) => item.passageId === secondPassage.id)).toBe(true);
    expect(exported.bundle.historicalCards[0].passageId).toBe(secondPassage.id);

    const replayed = await findTool('import_verification_bundle')!.handler({
      bundle: exported.json, draftId: draft.id,
    }, ctx) as Record<string, any>;
    expect(replayed.results[0].sourceMissing).toBe(false);
    expect(replayed.cards[0].path).not.toBe('bundle://missing');

    const audit = await findTool('audit_library')!.handler({ draftId: draft.id }, ctx) as Record<string, any>;
    expect(audit.issues.unsourced).toHaveLength(0);
  });

  it('rejects a quote that does not exist in the embedded source text', async () => {
    const { passageId } = await seed();
    const exported = await findTool('export_verification_bundle')!.handler({
      passageIds: [passageId], claim: 'Evidence based writing requires verifiable citations.',
    }, ctx) as Record<string, any>;
    const bundle = JSON.parse(exported.json);
    bundle.historicalCards = [{
      passageId, claim: '该论断与原文无关', quote: '完全没有出现过的文字',
      verdict: 'support', epistemicStatus: 'verified_fact',
    }];

    const replayed = await findTool('import_verification_bundle')!.handler({
      bundle: JSON.stringify(bundle),
    }, ctx) as Record<string, any>;
    expect(replayed.results[0].reVerifiedVerdict).toBe('unclear');
    expect(replayed.results[0].reVerifiedStatus).toBe('rejected');
    expect(replayed.results[0].changed).toBe(true);
  });
});

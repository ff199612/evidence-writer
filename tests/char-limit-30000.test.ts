import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { findTool } from '../src/tools/registry.js';
import { startMockModel, completion, userContent, firstPassageId, firstQuote } from './mock-model.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';
import type { MockModel } from './mock-model.js';

let dir: string;
let ctx: Ctx;
let mock: MockModel | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-charlimit-'));
  const config: AppConfig = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'nonexistent-sag-cli', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: 'super-secret', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 },
  };
  ctx = { store: new Store(config), config };
});

afterEach(async () => {
  await mock?.close();
  mock = undefined;
  ctx.store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function startWith(handler: Parameters<typeof startMockModel>[0]) {
  mock = await startMockModel(handler);
  ctx.config.model.baseUrl = mock.baseUrl;
}

async function seed() {
  const lib = ctx.store.createLibrary('charlimit-source');
  const text = 'Evidence based writing requires verifiable citations and stable source pointers. '.repeat(4);
  const sourcePath = join(dir, 'source.txt');
  await findTool('import_text')!.handler({ libraryId: lib.id, title: 'source', text, sourcePath }, ctx);
  const passage = ctx.store.db.prepare(
    'SELECT id FROM passages WHERE document_id = ? ORDER BY id LIMIT 1'
  ).get(lib.id) as { id: number } | undefined;
  // Fall back to a direct lookup if the library id is not the document id.
  const row = passage ?? ctx.store.db.prepare('SELECT id FROM passages ORDER BY id LIMIT 1').get() as { id: number };
  return { passageId: row.id };
}

describe('30000-char input limits on both selected-text paths', () => {
  it('verify_claim accepts a 20000-char selection (old cap was 12000/30000 boundary)', async () => {
    const { passageId } = await seed();
    await startWith((req) => {
      const quote = firstQuote(userContent(req));
      return completion(JSON.stringify({
        verdict: 'support',
        reason: '长选区仍可核验',
        epistemicStatus: 'fact',
        evidence: [{ passageId, quote }],
        conditions: '',
      }));
    });
    // 20000 chars: above the old 12000 cowrite cap and within the new 30000 cap.
    const longClaim = '董卓率兵进入洛阳，废汉少帝，立陈留王刘协为帝。'.repeat(900).slice(0, 20000);
    const result = await findTool('verify_claim')!.handler({
      claim: longClaim,
      passageIds: [passageId],
      includeWeb: false,
    }, ctx) as { verdict?: string };
    expect(result.verdict).toBe('support');
  });

  it('cowrite accepts 20000-char selection + 20000-char context (old caps were 12000/12000/4000)', async () => {
    const { passageId } = await seed();
    await startWith((req) => {
      const quote = firstQuote(userContent(req));
      return completion(JSON.stringify({
        text: '压缩后的证据文本',
        evidence: [{ passageId, quote }],
        conditions: '',
        note: '',
      }));
    });
    const draft = ctx.store.createDraft('draft', '<p>old</p>');
    const long = '钟会少时尝至于太学，与嵇康山涛阮籍同游。'.repeat(1000).slice(0, 20000);
    const result = await findTool('cowrite')!.handler({
      instruction: '压缩成一句',
      selection: long,
      contextBefore: long,
      contextAfter: long,
      draftId: draft.id,
      mode: 'replace',
      passageIds: [passageId],
      includeWeb: false,
    }, ctx) as { applied?: boolean };
    // Model may or may not apply based on quote validation; the key assertion is
    // that zod accepts the 20000-char fields instead of throwing a cap error.
    expect(result).toHaveProperty('applied');
  });
});

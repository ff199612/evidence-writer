import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import type { AppConfig } from '../src/config.js';

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-p7flow-'));
  const config: AppConfig = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'nonexistent-sag-cli', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 0 },
  };
  store = new Store(config);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('P7-4 project workflow progress', () => {
  it('derives all six steps from local data', () => {
    const draft = store.createDraft('工作流项目', `<p>${'证据锚定写作需要可回验。'.repeat(12)}</p>`);
    const lib = store.ensureProjectLibrary(draft.id);
    const doc = store.upsertDocument(lib.id, join(dir, 'ref.txt'), '参考资料', '可回验的原文片段。');
    store.insertPassages(doc.id, [{
      chunk_index: 0, offset_start: 0, offset_end: 10, text: '可回验的原文片段。', heading: '', page: 1,
    }]);
    store.addEvidenceCard({
      draft_id: draft.id, claim: '论断', verdict: 'support', source_document_id: doc.id,
      source_path: join(dir, 'ref.txt'), source_file_hash: doc.file_hash,
      offset_start: 0, offset_end: 10, page: 1, quote: '可回验', confidence: 0.9,
      source_kind: 'local', epistemic_status: 'verified_fact',
    });

    const project = store.getProject(draft.id)!;
    expect(project.cardCount).toBe(1);
    expect(project.verifiedCount).toBe(1);
    expect(project.passageCount).toBeGreaterThan(0);
    expect(project.contentLength).toBeGreaterThan(80);
    expect(project.exportedAt).toBe('');

    expect(store.markDraftExported(draft.id)!.exported_at).not.toBe('');
    expect(store.listProjects()[0].exportedAt).not.toBe('');
  });
});

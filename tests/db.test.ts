import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, fileHash } from '../src/db.js';
import type { AppConfig } from '../src/config.js';

let dir: string;
let store: Store;
let config: AppConfig;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-test-'));
  config = { dataDir: dir, dbPath: join(dir, 'test.sqlite'), sag: { cliPath: 'none', directory: '', mode: 'auto', timeoutMs: 1000 }, pdf: { pythonPath: 'python', timeoutMs: 30000 }, model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 0 } };
  store = new Store(config);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('Store', () => {
  it('creates and lists libraries', () => {
    const lib = store.createLibrary('test-lib', 'desc');
    expect(lib.name).toBe('test-lib');
    expect(store.listLibraries()).toHaveLength(1);
  });

  it('produces stable file hashes', () => {
    expect(fileHash('abc')).toBe(fileHash('abc'));
    expect(fileHash('abc')).not.toBe(fileHash('abd'));
  });

  it('indexes text chunks with FTS5 and returns source pointers', () => {
    const lib = store.createLibrary('papers');
    const text = 'Evidence grounding requires verifiable source passages. '.repeat(40);
    const doc = store.upsertDocument(lib.id, '/data/paper.pdf', 'Paper', text);
    const chunks = [];
    for (let offset = 0; offset < text.length; offset += 800) {
      chunks.push({
        chunk_index: chunks.length,
        offset_start: offset,
        offset_end: Math.min(offset + 800, text.length),
        text: text.slice(offset, offset + 800),
        heading: 'Paper',
      });
    }
    store.insertPassages(doc.id, chunks);

    const results = store.searchPassages('"verifiable"', 5);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]).toHaveProperty('document_path', '/data/paper.pdf');
    expect(results[0]).toHaveProperty('file_hash', doc.file_hash);
    expect(results[0].offset_start).toBeGreaterThanOrEqual(0);
  });

  it('reindexes on content change but not on identical content', () => {
    const lib = store.createLibrary('papers');
    const doc1 = store.upsertDocument(lib.id, '/data/a.txt', 'A', 'hello world');
    const doc2 = store.upsertDocument(lib.id, '/data/a.txt', 'A', 'hello world');
    expect(doc2.id).toBe(doc1.id);
    const doc3 = store.upsertDocument(lib.id, '/data/a.txt', 'A', 'hello changed world');
    expect(doc3.id).toBe(doc1.id);
    expect(doc3.file_hash).not.toBe(doc1.file_hash);
  });

  it('stores evidence cards with verdicts', () => {
    const lib = store.createLibrary('papers');
    const doc = store.upsertDocument(lib.id, '/data/a.txt', 'A', 'some evidence');
    const card = store.addEvidenceCard({
      draft_id: null,
      claim: 'test claim',
      verdict: 'support',
      source_document_id: doc.id,
      source_path: doc.path,
      source_file_hash: doc.file_hash,
      offset_start: 0,
      offset_end: 12,
      page: 1,
      quote: 'some evidence',
      confidence: 0.9,
      source_kind: 'local',
    });
    expect(card.verdict).toBe('support');
    expect(store.listEvidenceCards()).toHaveLength(1);
  });
});

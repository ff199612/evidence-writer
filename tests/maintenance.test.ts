import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import type { AppConfig } from '../src/config.js';

let dir: string;
let store: Store;
let config: AppConfig;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-maint-'));
  config = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'none', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 0 },
  } as AppConfig;
  store = new Store(config);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('cache aging', () => {
  it('drops only the entries older than the configured windows', () => {
    const lib = store.createLibrary('m');
    const doc = store.upsertDocument(lib.id, '/data/m.txt', 'M', 'text');
    store.db.prepare(`
      INSERT INTO external_snippets (kind, source_path, title, url, text, file_hash, fetched_at)
      VALUES ('web','https://old','old','https://old','body','h1', datetime('now','-60 days'))
    `).run();
    store.db.prepare(`
      INSERT INTO external_snippets (kind, source_path, title, url, text, file_hash, fetched_at)
      VALUES ('web','https://new','new','https://new','body','h2', datetime('now','-1 days'))
    `).run();
    store.db.prepare(`
      INSERT INTO verification_cache (cache_key, tool, payload, last_used_at)
      VALUES ('k-old','verify_claim','{}', datetime('now','-30 days'))
    `).run();
    store.db.prepare(`
      INSERT INTO verification_cache (cache_key, tool, payload, last_used_at)
      VALUES ('k-new','verify_claim','{}', datetime('now'))
    `).run();
    store.db.prepare(`
      INSERT INTO usage_events (draft_id, tool, created_at) VALUES (NULL,'verify_claim', datetime('now','-500 days'))
    `).run();

    const result = store.pruneStale();
    expect(result.snippets).toBe(1);
    expect(result.cache).toBe(1);
    expect(result.usage).toBe(1);

    const snippets = store.db.prepare('SELECT source_path FROM external_snippets').all() as Array<{ source_path: string }>;
    expect(snippets.map((row) => row.source_path)).toEqual(['https://new']);
    const keys = store.db.prepare('SELECT cache_key FROM verification_cache').all() as Array<{ cache_key: string }>;
    expect(keys.map((row) => row.cache_key)).toEqual(['k-new']);
    expect(store.getDocument(doc.id)?.id).toBe(doc.id);
  });
});

describe('vector reads', () => {
  it('skips vectors whose dimension no longer matches the query', () => {
    const lib = store.createLibrary('v');
    const doc = store.upsertDocument(lib.id, '/data/v.txt', 'V', 'passage body text');
    store.insertPassages(doc.id, [{
      chunk_index: 0, offset_start: 0, offset_end: 17, text: 'passage body text', heading: '', page: 1,
    }]);
    const id = (store.db.prepare('SELECT id FROM passages LIMIT 1').get() as { id: number }).id;
    store.writeEmbedding(id, 'k', [0.1, 0.2]);
    // 2-dim read finds it, 3-dim read must not (mixing widths silently scores garbage).
    expect(store.readEmbeddings([id], 'k', 2).get(id)).toHaveLength(2);
    expect(store.readEmbeddings([id], 'k', 3).size).toBe(0);
  });

  it('bumps the generation on writes so decoded-vector caches invalidate', () => {
    const lib = store.createLibrary('gen');
    const doc = store.upsertDocument(lib.id, '/data/g.txt', 'G', 'text body here');
    store.insertPassages(doc.id, [{
      chunk_index: 0, offset_start: 0, offset_end: 14, text: 'text body here', heading: '', page: 1,
    }]);
    const id = (store.db.prepare('SELECT id FROM passages LIMIT 1').get() as { id: number }).id;
    const before = store.embeddingGeneration();
    store.writeEmbedding(id, 'k', [1, 0]);
    expect(store.embeddingGeneration()).toBeGreaterThan(before);
  });
});

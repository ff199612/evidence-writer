import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import {
  cosineSimilarity,
  embeddingStatus,
  EMBEDDING_DIM,
} from '../src/embedding.js';
import {
  isComplexQuery,
} from '../src/query-rewrite.js';
import type { AppConfig } from '../src/config.js';

let dir: string;
let config: AppConfig;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-semantic-'));
  config = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'nonexistent', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: 'k', model: 'm', timeoutMs: 5000, maxRetries: 0 },
    semantic: { enabled: false, model: 'Xenova/bge-small-zh-v1.5' },
  };
  store = new Store(config);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('semantic retrieval primitives', () => {
  it('cosineSimilarity returns 1 for identical vectors, 0 for orthogonal', () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1, 5);
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0, 5);
    expect(cosineSimilarity([1, 0, 0], [-1, 0, 0])).toBeCloseTo(-1, 5);
  });

  it('cosineSimilarity handles zero vectors safely', () => {
    expect(cosineSimilarity([0, 0, 0], [1, 2, 3])).toBe(0);
  });

  it('embedding round-trips through SQLite BLOB at full float precision', () => {
    const vec = Array.from({ length: EMBEDDING_DIM }, (_, i) => (i % 7) / 7);
    const lib = store.createLibrary('l');
    const doc = store.db.prepare('INSERT INTO documents(library_id,title,path,file_hash) VALUES(?,?,?,?)')
      .run(lib.id, 'd', 'x.txt', 'hash') as { lastInsertRowid: bigint };
    store.db.prepare('INSERT INTO passages(document_id,chunk_index,offset_start,offset_end,text) VALUES(?,?,?,?,?)')
      .run(Number(doc.lastInsertRowid), 0, 0, 10, 'sample text');
    const pid = (store.db.prepare('SELECT id FROM passages LIMIT 1').get() as { id: number }).id;
    expect(store.readEmbedding(pid, 'm')).toBeUndefined();
    store.writeEmbedding(pid, 'm', vec);
    const back = store.readEmbedding(pid, 'm')!;
    expect(back.length).toBe(EMBEDDING_DIM);
    for (let i = 0; i < EMBEDDING_DIM; i += 13) expect(back[i]).toBeCloseTo(vec[i], 5);
    expect(store.indexedEmbeddingIds('m')).toContain(pid);
    expect(store.embeddingStats('m')).toEqual({ indexed: 1, total: 1 });
  });

  it('embeddingStatus reflects the opt-in default', () => {
    const status = embeddingStatus(config);
    expect(status.enabled).toBe(false);
    expect(status.loaded).toBe(false);
    expect(status.model).toBe('Xenova/bge-small-zh-v1.5');
    config.semantic!.enabled = true;
    expect(embeddingStatus(config).enabled).toBe(true);
  });

  it('isComplexQuery detects multi-clause / long claims and rejects short ones', () => {
    expect(isComplexQuery('今天天气很好')).toBe(false);
    expect(isComplexQuery('司马昭亦念及钟会少时尝至于太学，曾与嵇康、山涛、阮籍等名士同游；望其网罗天下贤才。')).toBe(true);
    expect(isComplexQuery('董卓率兵进入洛阳，废汉少帝，立陈留王刘协为帝。'.repeat(3))).toBe(true);
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { collapseCjkSpacing, normalizeOcrText, looksCjkSpaced } from '../src/text-normalize.js';
import type { AppConfig } from '../src/config.js';

let dir: string;
let store: Store;
let config: AppConfig;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-ocr-'));
  config = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'none', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: 'python', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 0 },
  } as AppConfig;
  store = new Store(config);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('CJK spacing normalization', () => {
  it('collapses spacing between CJK characters only', () => {
    expect(collapseCjkSpacing('小 米 集 團 2025 年 度 報 告')).toBe('小米集團 2025 年度報告');
    expect(collapseCjkSpacing('Bank of Beijing 北京 银 行')).toBe('Bank of Beijing 北京银行');
    expect(collapseCjkSpacing('plain english words stay apart')).toBe('plain english words stay apart');
  });

  it('keeps newlines while collapsing intra-line spacing', () => {
    expect(collapseCjkSpacing('小 米\n集 團')).toBe('小米\n集團');
  });

  it('detects spaced OCR output', () => {
    expect(looksCjkSpaced('小 米 集 團')).toBe(true);
    expect(looksCjkSpaced('小米集团')).toBe(false);
  });

  it('drops page-number noise lines from OCR text', () => {
    const raw = '小 米 集 團\n\n12\n....\n2025 年 度 報 告';
    expect(normalizeOcrText(raw)).toBe('小米集團\n2025 年度報告');
  });
});

describe('retrieval over spaced OCR text', () => {
  it('finds a spaced-out OCR passage by an ordinary Chinese query', () => {
    const lib = store.createLibrary('ocr');
    const text = '小 米 集 團 2025 年 度 報 告\n\n本 集 團 實 現 收 入 3 6 5 9 億 元。';
    const doc = store.upsertDocument(lib.id, '/data/xiaomi.pdf', 'Xiaomi 2025 AR', text);
    store.insertPassages(doc.id, [{
      chunk_index: 0,
      offset_start: 0,
      offset_end: text.length,
      text,
      heading: '',
      page: 1,
      previewOnly: true,
    }]);

    const rows = store.searchPassages('小米', 5, { libraryId: lib.id });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].id).toBeGreaterThan(0);
  });

  it('matches a simplified query against traditional OCR text', () => {
    const lib = store.createLibrary('ocr2');
    const text = '小 米 集 團 2025 年 度 報 告';
    const doc = store.upsertDocument(lib.id, '/data/xiaomi3.pdf', 'Xiaomi', text);
    store.insertPassages(doc.id, [{
      chunk_index: 0, offset_start: 0, offset_end: text.length, text, heading: '', page: 1,
    }]);
    expect(store.searchPassages('集团', 5, { libraryId: lib.id }).length).toBeGreaterThan(0);
    expect(store.searchPassages('集團', 5, { libraryId: lib.id }).length).toBeGreaterThan(0);
  });

  it('keeps the raw text byte-exact for citation offsets', () => {
    const lib = store.createLibrary('ocr');
    const text = '小 米 集 團 2025 年 度 報 告';
    const doc = store.upsertDocument(lib.id, '/data/xiaomi2.pdf', 'Xiaomi', text);
    store.insertPassages(doc.id, [{
      chunk_index: 0,
      offset_start: 0,
      offset_end: text.length,
      text,
      heading: '',
      page: 1,
    }]);
    const row = store.readPassage(1)!;
    expect(row.text).toBe(text);
    expect(row.index_text).toBe('小米集团 2025 年度报告');
  });
});

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { extractPdf } from '../src/pdf.js';
import { detectOcrLanguage, ocrLanguageAvailable } from '../src/ocr.js';
import type { AppConfig } from '../src/config.js';

let dir: string;
let config: AppConfig;
let pdfPath: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-pdf-'));
  pdfPath = join(dir, 'fixture.pdf');
  const script = join(process.cwd(), 'scripts', 'python', 'make_fixture.py');
  execFileSync('python', [script, pdfPath], { stdio: 'pipe' });
  config = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'none', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: 'python', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 0 },
  };
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('extractPdf', () => {
  it('extracts text with page numbers from a real PDF', async () => {
    const result = await extractPdf(config, pdfPath);
    expect(result.ok).toBe(true);
    expect(result.pageCount).toBe(2);
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0].text).toContain('Evidence grounding');
    expect(result.pages[1].text).toContain('Chapter 2');
    expect(result.charCount).toBeGreaterThan(100);
  });

  it('returns error for missing file', async () => {
    const result = await extractPdf(config, join(dir, 'missing.pdf'));
    expect(result.ok).toBe(false);
    expect(result.error).toContain('not found');
  });
});

describe('offline OCR language selection', () => {
  it('ships all three local traineddata packages and detects the right language', () => {
    expect(ocrLanguageAvailable('chi_sim')).toBe(true);
    expect(ocrLanguageAvailable('chi_tra')).toBe(true);
    expect(ocrLanguageAvailable('eng')).toBe(true);
    expect(detectOcrLanguage('股份代號：1810（港幣櫃台）及人民幣櫃台')).toBe('chi_tra');
    expect(detectOcrLanguage('Xiaomi Corporation 2025 Annual Report revenue increased')).toBe('eng');
    expect(detectOcrLanguage('本行注册资本为人民币一百亿元')).toBe('chi_sim');
  });
});

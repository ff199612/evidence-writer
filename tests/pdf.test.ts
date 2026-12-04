import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { extractPdf } from '../src/pdf.js';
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

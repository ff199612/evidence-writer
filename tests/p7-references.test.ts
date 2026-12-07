import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { findTool } from '../src/tools/registry.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';

let dir: string;
let ctx: Ctx;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-p7refs-'));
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

const text = [
  '证据写作要求可回溯的引文[1]，也有研究给出不同结论[3]。',
  '张三（2020）认为标注应自动化。',
  '',
  '参考文献',
  '[1] 李四. 证据锚定写作研究[J]. 《中文核心期刊》, 2021, 15卷 3期: 12-18. DOI:10.1234/ew.2021.001',
  '[2] 王五. 方法综述[J]. 《学术评论》, 2020, 9卷 2期: 33-40.',
].join('\n');

describe('P7-3 reference metadata consistency', () => {
  it('extracts DOI, journal, volume, issue and pages offline', async () => {
    const result = await findTool('parse_references')!.handler({ text }, ctx) as Record<string, any>;
    expect(result.ok).toBe(true);
    expect(result.total).toBe(2);
    const first = result.entries[0].metadata;
    expect(first.doi).toBe('10.1234/ew.2021.001');
    expect(first.journal).toBe('中文核心期刊');
    expect(first.volume).toBe('15');
    expect(first.issue).toBe('3');
    expect(first.pages).toContain('12-18');
  });

  it('flags in-text markers missing from the bibliography and unused entries', async () => {
    const result = await findTool('parse_references')!.handler({ text }, ctx) as Record<string, any>;
    const check = result.citationCheck;
    expect(check.available).toBe(true);
    expect(check.inconsistencies.some((item: any) => item.marker === '[3]')).toBe(true);
    expect(check.bibliographyOnly.some((item: any) => item.label === '2')).toBe(true);
  });

  it('never resolves DOI metadata unless the web tier is explicitly enabled', async () => {
    const result = await findTool('parse_references')!.handler({ text, resolveDoi: true }, ctx) as Record<string, any>;
    expect(result.doiResolution).not.toBeNull();
    expect(result.doiResolution.enabled).toBe(false);
    expect(result.doiResolution.reason).toContain('正文未外发');
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { findTool } from '../src/tools/registry.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';
import { startMockModel, completion, firstPassageId, firstQuote, userContent } from './mock-model.js';

let dir: string;
let ctx: Ctx;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-verifylimit-'));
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

/** A mock that cites the first supplied passage verbatim, so citations validate. */
async function citingMock() {
  return startMockModel((req) => {
    const content = userContent(req);
    const passageId = firstPassageId(content);
    const quote = firstQuote(content);
    return completion(JSON.stringify({
      verdict: 'qualify', reason: 'independent check needed', confidence: 0.5,
      evidence: passageId > 0 && quote
        ? [{ passageId, quote, verdict: 'support' }]
        : [],
    }));
  });
}

describe('verify claim limits and long-text retrieval', () => {
  it('accepts a claim up to 30,000 chars (formerly rejected above 4,000)', async () => {
    const phrase = '证据锚定写作要求论断可以逐字回溯到原文。';
    const longClaim = phrase.repeat(Math.ceil(30_000 / phrase.length)).slice(0, 30_000);
    expect(longClaim.length).toBe(30_000);
    const lib = ctx.store.createLibrary('long-source');
    await findTool('import_text')!.handler({
      libraryId: lib.id, title: 'source', text: phrase.repeat(20),
      sourcePath: join(dir, 'source.md'), chunkSize: 700,
    }, ctx);
    const mock = await citingMock();
    try {
      ctx.config.model = {
        baseUrl: mock.baseUrl, apiKey: 'test', model: 'mock',
        timeoutMs: 5000, maxRetries: 0,
      };
      const result = await findTool('verify_claim')!.handler({
        claim: longClaim, tiers: ['project'], includeWeb: false,
      }, ctx) as { ok: boolean; verdict?: string };
      expect(result.ok).toBe(true);
      expect(result.verdict).toBeTruthy();
    } finally {
      await mock.close();
    }
  });

  it('rejects a claim over 30,000 chars', async () => {
    const mock = await citingMock();
    try {
      ctx.config.model = {
        baseUrl: mock.baseUrl, apiKey: 'test', model: 'mock',
        timeoutMs: 5000, maxRetries: 0,
      };
      let rejected = false;
      try {
        await findTool('verify_claim')!.handler({
          claim: 'x'.repeat(30_001), includeWeb: false,
        }, ctx);
      } catch { rejected = true; }
      expect(rejected).toBe(true);
    } finally {
      await mock.close();
    }
  });

  it('retrieves with extracted keywords for a long claim instead of one giant FTS token', async () => {
    const lib = ctx.store.createLibrary('keyword-source');
    const seed = '合同解除后违约金的计算应当以实际损失为基础。';
    await findTool('import_text')!.handler({
      libraryId: lib.id, title: 'civil law notes', text: seed.repeat(20),
      sourcePath: join(dir, 'notes.md'), chunkSize: 700,
    }, ctx);
    const longClaim = seed.repeat(120) + '这是一段用于把整段文本撑到两千字符以上的补充说明。'.repeat(40);
    expect(longClaim.length).toBeGreaterThan(2000);
    const mock = await citingMock();
    try {
      ctx.config.model = {
        baseUrl: mock.baseUrl, apiKey: 'test', model: 'mock',
        timeoutMs: 5000, maxRetries: 0,
      };
      const result = await findTool('verify_claim')!.handler({
        claim: longClaim, libraryIds: [lib.id], includeWeb: false,
      }, ctx) as { passagesConsidered?: unknown[] };
      expect(result.passagesConsidered?.length ?? 0).toBeGreaterThan(0);
    } finally {
      await mock.close();
    }
  });
});

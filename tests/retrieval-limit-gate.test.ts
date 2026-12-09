// Regression guards for two retrieval bugs that together made the external tiers
// (MCP / live web) unreachable and reported "no independent evidence" on a library
// that was full of it.
//
// 1. `enough` was computed from `input.limit` without a fallback. collectEvidence
//    is called directly (not only through a schema that defaults `limit`), so
//    `Math.min(undefined, 6)` produced NaN. Every comparison against NaN is false,
//    so the coverage gate never opened.
// 2. A whole Chinese sentence was fed to FTS as one quoted phrase, which only
//    matches a document containing it verbatim. The gate then counted zero
//    independent local hits even though the corpus matched on keywords.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext } from '../src/tools/registry.js';
import { findTool } from '../src/tools/registry.js';
import { collectEvidence, type RetrievalTrace } from '../src/tools/retrieval.js';

const CAPITAL = '商业银行应当按照资本管理办法计算资本充足率';
const CAPITAL_BODY = [
  '第十九条 商业银行资本充足率计算公式为：资本充足率＝（总资本－对应资本扣除项）／风险加权资产×100%。',
  '商业银行应当按照《商业银行资本管理办法》的要求计量并披露资本充足率，未达到监管要求的应限期整改。',
  '第一百七十三条 国家金融监督管理总局有权对资本充足率未达到监管要求的商业银行采取监管措施。',
].join('\n\n');

describe('retrieval treats a missing limit as a default, not NaN', () => {
  let dir: string;
  let ctx: ToolContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ew-limit-'));
    const config: AppConfig = {
      dataDir: dir,
      dbPath: join(dir, 'test.sqlite'),
      sag: { cliPath: 'nonexistent-sag-cli', directory: '', mode: 'auto', timeoutMs: 800 },
      pdf: { pythonPath: '', timeoutMs: 30000 },
      model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 3000, maxRetries: 0 },
    };
    ctx = { store: new Store(config), config };
  });

  afterEach(() => {
    ctx.store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Seed one general library through the real import path so FTS is populated. */
  async function seed(): Promise<void> {
    const library = ctx.store.createLibrary('法规库', '测试', 'general', null);
    await findTool('import_text')!.handler({
      libraryId: library.id,
      title: '资本管理办法',
      text: CAPITAL_BODY,
      sourcePath: 'D:\\corpus\\资本管理办法.md',
      chunkSize: 400,
    }, ctx);
  }

  function newTrace(): RetrievalTrace {
    return { usedKeywords: [], hops: 0 };
  }

  it('opens the external gate instead of comparing against NaN', async () => {
    await seed();

    const trace = newTrace();
    // No `limit`: this is the shape that produced NaN and silently skipped every
    // external tier.
    const pointers = await collectEvidence({ claim: CAPITAL, query: CAPITAL, enhanceRetrieval: false }, ctx, trace);

    expect(pointers.length).toBeGreaterThan(0);
    expect(trace.externalGate).toBeDefined();
    // The reason string is the observable symptom: NaN used to appear there.
    expect(trace.externalGate?.reason).not.toContain('NaN');
    expect(Number.isFinite(trace.externalGate?.independentLocal)).toBe(true);
  });

  it('finds a CJK sentence by keyword rather than as one FTS phrase', async () => {
    await seed();

    const trace = newTrace();
    await collectEvidence({ claim: CAPITAL, query: CAPITAL, enhanceRetrieval: false }, ctx, trace);

    // Before the fix this was 0: the quoted sentence matched nothing, so the gate
    // believed the library had no independent material at all.
    expect(trace.externalGate?.independentLocal).toBeGreaterThan(0);
    expect(trace.usedKeywords.length).toBeGreaterThan(0);
  });
});

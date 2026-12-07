import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, EXTERNAL_ID_BASE } from '../src/db.js';
import { findTool } from '../src/tools/registry.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';
import {
  DEFAULT_TIER_ORDER, normalizeTierOrder, tierOrderDescription,
} from '../src/retrieval.js';
import { saveRuntimeRetrieval, publicRetrievalConfig } from '../src/config.js';
import { startMockModel, completion, firstPassageId, firstQuote, userContent } from './mock-model.js';

let mock: Awaited<ReturnType<typeof startMockModel>> | null = null;
let dir = '';
let ctx: Ctx;

function setup(tierOrder: Array<'project' | 'general' | 'mcp' | 'web'>) {
  dir = mkdtempSync(join(tmpdir(), 'ew-tierorder-'));
  const config: AppConfig = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'nonexistent-sag-cli', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 0 },
    retrieval: { tierOrder },
  };
  ctx = { store: new Store(config), config };
  return config;
}

async function citingMock() {
  return startMockModel((req) => {
    const passageId = firstPassageId(userContent(req));
    const quote = firstQuote(userContent(req));
    return completion(JSON.stringify({
      verdict: 'qualify', reason: 'independent check needed', confidence: 0.5,
      evidence: passageId > 0 && quote ? [{ passageId, quote, verdict: 'support' }] : [],
    }));
  });
}

afterEach(async () => {
  if (mock) { await mock.close(); mock = null; }
  if (ctx?.store) ctx.store.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('Configurable evidence-tier order', () => {
  it('defaults to project > general > mcp > web', () => {
    expect(DEFAULT_TIER_ORDER).toEqual(['project', 'general', 'mcp', 'web']);
  });

  it('normalizes duplicate/invalid tiers and always fills missing ones', () => {
    expect(normalizeTierOrder(['general', 'general', 'bogus', 'web']))
      .toEqual(['general', 'web', 'project', 'mcp']);
    expect(normalizeTierOrder(null)).toEqual(DEFAULT_TIER_ORDER);
    expect(normalizeTierOrder(undefined)).toEqual(DEFAULT_TIER_ORDER);
    expect(normalizeTierOrder([])).toEqual(DEFAULT_TIER_ORDER);
  });

  it('describes the order in Chinese labels', () => {
    expect(tierOrderDescription(DEFAULT_TIER_ORDER))
      .toBe('项目知识库 ＞ 通用知识库 ＞ 外部 MCP 知识库 ＞ 联网核查');
  });

  it('persists a custom order and reports it without a secret', () => {
    const config = setup(DEFAULT_TIER_ORDER);
    const saved = saveRuntimeRetrieval(config, ['web', 'mcp', 'general', 'project']);
    expect(saved).toEqual(['web', 'mcp', 'general', 'project']);
    const pub = publicRetrievalConfig(config);
    expect(pub.tierOrder).toEqual(['web', 'mcp', 'general', 'project']);
    expect(pub.configuredInUi).toBe(true);
    expect(JSON.stringify(pub)).not.toContain('apiKey');
  });

  it('puts the FIRST configured local tier first in retrieved passages', async () => {
    // Arrange two local libraries with distinct, non-overlapping content.
    mock = await citingMock();
    const config = setup(['general', 'project', 'mcp', 'web']);
    config.model = { baseUrl: mock.baseUrl, apiKey: 'test', model: 'mock', timeoutMs: 5000, maxRetries: 0 };

    const draft = ctx.store.createDraft('tier order test');
    const generalLib = ctx.store.createLibrary('general-notes', '', 'general');
    const projectLib = ctx.store.createLibrary('project-notes', '', 'project', draft.id);
    const term = 'ZephyrUniqueToken';
    const importTool = findTool('import_text')!;
    await importTool.handler({ libraryId: generalLib.id, title: 'G', text: `${term} general library marker. `.repeat(50), sourcePath: join(dir, 'g.txt'), chunkSize: 500 }, ctx);
    await importTool.handler({ libraryId: projectLib.id, title: 'P', text: `${term} project library marker. `.repeat(50), sourcePath: join(dir, 'p.txt'), chunkSize: 500 }, ctx);

    const result = await findTool('verify_claim')!.handler({
      claim: `${term} is documented`,
      tiers: ['project', 'general'],
      includeWeb: false,
      draftId: draft.id,
    }, ctx) as { ok: boolean; evidenceCards: Array<{ passageId: number; libraryId?: number }> };

    expect(result.ok).toBe(true);
    const firstId = result.evidenceCards[0]?.passageId ?? -1;
    // With general first, the first cited passage must come from the general library.
    const generalRows = ctx.store.searchPassages(term, 10, { libraryIds: [generalLib.id] });
    expect(generalRows.some((row) => row.id === firstId)).toBe(true);
    expect(firstId).toBeLessThan(EXTERNAL_ID_BASE);
  });

  it('honors the opposite order: project first', async () => {
    mock = await citingMock();
    const config = setup(['project', 'general', 'mcp', 'web']);
    config.model = { baseUrl: mock.baseUrl, apiKey: 'test', model: 'mock', timeoutMs: 5000, maxRetries: 0 };

    const draft = ctx.store.createDraft('tier order test 2');
    const generalLib = ctx.store.createLibrary('general-notes', '', 'general');
    const projectLib = ctx.store.createLibrary('project-notes', '', 'project', draft.id);
    const term = 'QuasarUniqueToken';
    const importTool = findTool('import_text')!;
    await importTool.handler({ libraryId: generalLib.id, title: 'G', text: `${term} general library marker. `.repeat(50), sourcePath: join(dir, 'g.txt'), chunkSize: 500 }, ctx);
    await importTool.handler({ libraryId: projectLib.id, title: 'P', text: `${term} project library marker. `.repeat(50), sourcePath: join(dir, 'p.txt'), chunkSize: 500 }, ctx);

    const result = await findTool('verify_claim')!.handler({
      claim: `${term} is documented`,
      tiers: ['project', 'general'],
      includeWeb: false,
      draftId: draft.id,
    }, ctx) as { ok: boolean; evidenceCards: Array<{ passageId: number }> };

    expect(result.ok).toBe(true);
    const firstId = result.evidenceCards[0]?.passageId ?? -1;
    const projectRows = ctx.store.searchPassages(term, 10, { libraryIds: [projectLib.id] });
    expect(projectRows.some((row) => row.id === firstId)).toBe(true);
  });
});

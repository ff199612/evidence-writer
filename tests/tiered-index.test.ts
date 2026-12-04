import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext } from '../src/tools/registry.js';
import { findTool } from '../src/tools/registry.js';
import {
  MCP_ID_BASE, extractMcpItems, normalizeMcpPayload, queryMcpSource,
} from '../src/mcp-bridge.js';

let dir: string;
let ctx: ToolContext;

const fixtureServer = fileURLToPath(new URL('./mcp-fixture-server.mjs', import.meta.url));
void dirname;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-tier-'));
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

async function indexText(libraryId: number, title: string, text: string) {
  await findTool('import_text')!.handler({
    libraryId, title, text, sourcePath: `local://${title}.txt`, chunkSize: 600,
  }, ctx);
}

describe('tiered index · local tiers', () => {
  it('creates one project library per draft and keeps it distinct from general libraries', () => {
    const draft = ctx.store.createDraft('文章 A');
    const project = ctx.store.ensureProjectLibrary(draft.id);
    const general = ctx.store.createLibrary('通用制度库', '', 'general');

    expect(project.scope).toBe('project');
    expect(project.draft_id).toBe(draft.id);
    expect(ctx.store.ensureProjectLibrary(draft.id).id).toBe(project.id);
    expect(general.scope).toBe('general');
    expect(ctx.store.listLibraries('project')).toHaveLength(1);
    expect(ctx.store.listLibraries('general')).toHaveLength(1);
  });

  it('searchPassages honours libraryId filtering', async () => {
    const draft = ctx.store.createDraft('文章 B');
    const project = ctx.store.ensureProjectLibrary(draft.id);
    const general = ctx.store.createLibrary('共享库', '', 'general');
    await indexText(project.id, '项目材料', 'projectonlytoken verifiable project evidence. '.repeat(20));
    await indexText(general.id, '通用材料', 'generalonlytoken verifiable general evidence. '.repeat(20));

    const projectRows = ctx.store.searchPassages('projectonlytoken', 10, { libraryId: project.id });
    const generalRows = ctx.store.searchPassages('projectonlytoken', 10, { libraryId: general.id });
    expect(projectRows.length).toBeGreaterThan(0);
    expect(projectRows.every((row) => row.library_id === project.id)).toBe(true);
    expect(generalRows).toHaveLength(0);
  });

  it('falls back to substring matching for Chinese queries', async () => {
    const draft = ctx.store.createDraft('文章 E');
    const project = ctx.store.ensureProjectLibrary(draft.id);
    await indexText(project.id, '中文材料', '项目专属证据锚定材料，说明本文论断需要可回验证据。');
    const rows = ctx.store.searchPassages('"证据锚定"', 10, { libraryId: project.id });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].text).toContain('证据锚定');
    expect(rows[0].library_id).toBe(project.id);
  });

  it('search_tiered returns project and general hits in separate groups', async () => {
    const draft = ctx.store.createDraft('文章 C');
    const project = ctx.store.ensureProjectLibrary(draft.id);
    const general = ctx.store.createLibrary('共享库 C', '', 'general');
    await indexText(project.id, '项目材料 C', 'verifiable project claim'.repeat(30));
    await indexText(general.id, '通用材料 C', 'verifiable general claim'.repeat(30));

    const result = await findTool('search_tiered')!.handler({
      query: 'verifiable', draftId: draft.id, limit: 5, includeSag: false,
    }, ctx) as {
      counts: Record<string, number>;
      tiers: Record<string, Array<{ tier: string; libraryId?: number; passageId?: number }>>;
    };

    expect(result.tiers.project.length).toBeGreaterThan(0);
    expect(result.tiers.general.length).toBeGreaterThan(0);
    expect(result.tiers.mcp).toHaveLength(0);
    expect(result.tiers.sag).toHaveLength(0);
    expect(result.tiers.project.every((hit) => hit.tier === 'project' && hit.libraryId === project.id)).toBe(true);
    expect(result.tiers.general.every((hit) => hit.tier === 'general' && hit.libraryId === general.id)).toBe(true);
    expect(result.counts.project + result.counts.general).toBe(
      result.tiers.project.length + result.tiers.general.length,
    );
  });
});

describe('tiered index · MCP bridge', () => {
  const source = {
    id: 7,
    name: '测试制度库',
    transport: 'stdio' as const,
    command: 'node',
    args: '[]',
    url: '',
    headers: '{}',
    tool_name: '',
    enabled: 1,
    description: '',
    created_at: '',
  };

  it('extracts common MCP payload shapes', () => {
    expect(extractMcpItems([{ type: 'text', text: '{"results":[{"text":"a"}]}' }])).toHaveLength(1);
    expect(extractMcpItems({ structuredContent: { hits: [{ content: 'b' }] } })).toHaveLength(1);
    expect(extractMcpItems({ content: [{ type: 'text', text: 'plain text' }] })).toEqual(['plain text']);
  });

  it('normalizes hits without inventing local offsets and excludes them from citation ids', () => {
    const hits = normalizeMcpPayload({
      results: [{ title: '制度 A', text: '外部片段', path: 'mcp://a/1', score: 0.8 }],
    }, source, 5);
    expect(hits).toHaveLength(1);
    expect(hits[0].source).toBe('mcp');
    expect(hits[0].tier).toBe('mcp');
    expect(hits[0].mcpSourceId).toBe(7);
    expect(hits[0].passageId).toBeGreaterThanOrEqual(MCP_ID_BASE);
    expect('offsetStart' in hits[0]).toBe(false);
    expect('page' in hits[0]).toBe(false);
    expect(hits[0].warning).toContain('不可作为可回验引用');
  });

  it('queries a real stdio MCP server end to end', async () => {
    const realSource = ctx.store.addMcpSource({
      name: 'fixture',
      transport: 'stdio',
      command: process.execPath,
      args: JSON.stringify([fixtureServer]),
      url: '',
      headers: '{}',
      tool_name: 'search',
      description: 'unit fixture',
    });
    expect(ctx.store.listMcpSources(true)).toHaveLength(1);
    expect(ctx.store.setMcpSourceEnabled(realSource.id, false)).toBe(true);
    expect(ctx.store.listMcpSources(true)).toHaveLength(0);
    expect(ctx.store.setMcpSourceEnabled(realSource.id, true)).toBe(true);

    const hits = await queryMcpSource(realSource, '证据锚定', 3, 20000);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].text).toContain('证据锚定');
    expect(hits[0].mcpSourceName).toBe('fixture');
    expect(ctx.store.removeMcpSource(realSource.id)).toBe(true);
    expect(ctx.store.listMcpSources()).toHaveLength(0);
  }, 40000);

  it('search_tiered includes MCP hits but never selects them as citable passages', async () => {
    const draft = ctx.store.createDraft('文章 D');
    ctx.store.addMcpSource({
      name: 'fixture-2',
      transport: 'stdio',
      command: process.execPath,
      args: JSON.stringify([fixtureServer]),
      url: '',
      headers: '{}',
      tool_name: 'search',
      description: '',
    });
    const result = await findTool('search_tiered')!.handler({
      query: '锚定', draftId: draft.id, limit: 3, includeSag: false,
    }, ctx) as { tiers: Record<string, Array<{ tier: string; passageId?: number }>> };
    expect(result.tiers.mcp.length).toBeGreaterThan(0);
    expect(result.tiers.mcp.every((hit) => hit.tier === 'mcp' && (hit.passageId ?? 0) >= MCP_ID_BASE)).toBe(true);
  }, 40000);
});

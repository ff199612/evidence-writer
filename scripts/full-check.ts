#!/usr/bin/env tsx
/**
 * Full functional sweep for evidence-writer.
 * - exercises every MCP tool through a real stdio client
 * - exercises every HTTP API route through a real local server
 * - checks static Web / Word add-in assets
 * Everything runs offline against a mock OpenAI-compatible model and temporary data dirs.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.js';
import { tools } from '../src/tools/registry.js';
import { createWebApp } from '../src/web/api.js';
import { closeOcr } from '../src/ocr.js';
import {
  completion, firstPassageId, firstQuote, makeConfig, startMockModel, userContent,
} from '../tests/mock-model.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixtureServer = fileURLToPath(new URL('../tests/mcp-fixture-server.mjs', import.meta.url));
const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
let failures = 0;

function check(name: string, ok: unknown, detail = ''): void {
  const passed = Boolean(ok);
  if (!passed) failures += 1;
  checks.push({ name, ok: passed, detail });
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function requireJson<T>(value: unknown, label: string): T {
  if (typeof value !== 'string') throw new Error(`${label}: expected text block, got ${typeof value}`);
  return JSON.parse(value) as T;
}

async function main(): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'ew-full-http-'));
  const pdfPath = join(dataDir, 'full-check.pdf');
  execFileSync('python', [join(root, 'scripts', 'python', 'make_fixture.py'), pdfPath], { stdio: 'pipe' });
  const pngPath = join(dataDir, 'full-check.png');
  execFileSync('python', ['-c', [
    'import pymupdf as f',
    'd=f.open(); p=d.new_page(width=400,height=120)',
    "p.insert_text((20,60),'EVIDENCE 2026',fontsize=28)",
    `p.get_pixmap().save('${pngPath.replace(/\\/g, '/')}')`,
  ].join('; ')], { stdio: 'pipe' });

  const mock = await startMockModel((req) => {
    const content = userContent(req);
    const passageId = firstPassageId(content);
    const quote = firstQuote(content);
    const system = (req.body.messages as Array<{ role: string; content: string }> | undefined)
      ?.find((message) => message.role === 'system')?.content ?? '';
    const citation = quote ? [{ passageId, quote }] : [];
    if (system.includes('research assistant answering')) {
      return completion(JSON.stringify({ answer: '回答需挂可回验证据。', evidence: citation }));
    }
    if (system.includes('academic writing editor')) {
      return completion(JSON.stringify({ polished: '证据写作应能回溯原文。', evidence: citation, note: 'full-check' }));
    }
    if (system.includes('inline academic autocomplete')) {
      return completion(JSON.stringify({ suggestion: '因此需要稳定的来源指针。', evidence: citation }));
    }
    if (system.includes('academic co-writer') || system.includes('inline co-writer')) {
      return completion(JSON.stringify({ text: '核验环节应覆盖每条引用。', evidence: citation }));
    }
    if (system.includes('evidence verifier')) {
      const verdict = content.includes('CONFLICT_FULL') ? 'contradict' : 'support';
      return completion(JSON.stringify({
        verdict, reason: 'full-check 判定', confidence: 0.85, evidence: citation,
        suggestion: '请逐字核对原文表述。',
      }));
    }
    return completion(JSON.stringify({
      paragraphs: [{ text: '证据写作应当可回溯到原文。', evidence: citation }],
      notes: 'full-check draft',
    }));
  });

  const config = makeConfig({
    dataDir, dbPath: join(dataDir, 'test.sqlite'),
    model: { baseUrl: mock.baseUrl, apiKey: 'sk-full-check', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 },
    web: { enabled: false, provider: 'duckduckgo', apiKey: '', timeoutMs: 1000, maxResults: 3 },
  } as any);
  const store = new Store(config);
  const app = createWebApp(store, config, {
    staticDir: existsSync(join(root, 'web-dist', 'index.html')) ? join(root, 'web-dist') : undefined,
    addinDir: existsSync(join(root, 'word-addin-dist', 'taskpane.html')) ? join(root, 'word-addin-dist') : undefined,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function api(path: string, init?: RequestInit): Promise<{ status: number; body: any; text: string }> {
    const response = await fetch(`${base}${path}`, init);
    const text = await response.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body, text };
  }
  const post = (path: string, body: unknown): RequestInit => ({
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const put = (path: string, body: unknown): RequestInit => ({
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const patch = (path: string, body: unknown): RequestInit => ({
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const okRoute = async (name: string, path: string, init?: RequestInit) => {
    const result = await api(path, init);
    check(name, result.status >= 200 && result.status < 300,
      result.status >= 400 ? `${result.status} ${String(JSON.stringify(result.body)).slice(0, 180)}` : `HTTP ${result.status}`);
    return result;
  };

  try {
    // --- health / status / libraries -------------------------------------------------
    await okRoute('GET /api/health', '/api/health');
    await okRoute('GET /api/status', '/api/status');
    const created = await okRoute('POST /api/libraries', '/api/libraries', post('/api/libraries', {
      name: 'full-check', description: 'sweep', scope: 'general',
    }));
    const libraryId = Number(created.body.id);
    check('library created', libraryId > 0, `id=${libraryId}`);
    await okRoute('GET /api/libraries', '/api/libraries');
    // Checked again after the draft exists; an invalid draftId is correctly rejected.
    await okRoute('PATCH /api/libraries/:id', `/api/libraries/${libraryId}`, patch(`/api/libraries/${libraryId}`, { description: 'sweep-2' }));

    // --- import ----------------------------------------------------------------------
    const text = 'Evidence writing needs stable source pointers and verifiable citations. '.repeat(30);
    await okRoute('POST /api/import/text', '/api/import/text', post('/api/import/text', {
      libraryId, title: 'full-check.txt', sourcePath: join(dataDir, 'full-check.txt'), text,
    }));
    const pdfImport = await okRoute('POST /api/import/pdf', '/api/import/pdf', post('/api/import/pdf', {
      libraryId, path: pdfPath, title: 'full-check.pdf',
    }));
    const documentId = Number(pdfImport.body.documentId ?? pdfImport.body.doc?.id ?? 0);
    check('PDF indexed', documentId > 0, `documentId=${documentId}`);
    const tinyFile = { name: 'upload.txt', dataBase64: Buffer.from('uploaded evidence text').toString('base64') };
    const uploaded = await okRoute('POST /api/import/upload', '/api/import/upload', post('/api/import/upload', { files: [tinyFile] }));
    const uploadedPath = String(uploaded.body.paths?.[0] ?? '');
    check('upload persisted file', existsSync(uploadedPath), uploadedPath);
    await okRoute('POST /api/import/scan', '/api/import/scan', post('/api/import/scan', { paths: [uploadedPath] }));
    const batch = await okRoute('POST /api/import/batch', '/api/import/batch', post('/api/import/batch', {
      paths: [uploadedPath], libraryId, mode: 'evidence',
    }));
    const jobId = String(batch.body.jobId ?? '');
    for (let attempt = 0; attempt < 30 && jobId; attempt += 1) {
      const job = await api(`/api/import/jobs/${jobId}`);
      if (job.body?.job?.status === 'done' || job.body?.job?.status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await okRoute('GET /api/import/jobs', '/api/import/jobs');
    await okRoute('GET /api/import/jobs/:id', `/api/import/jobs/${jobId}`);

    // --- search / read ----------------------------------------------------------------
    const search = await okRoute('GET /api/search', '/api/search?q=verifiable%20citations&limit=5');
    const passageId = Number(search.body.results?.find((item: any) => item.passageId)?.passageId ?? 0);
    check('search returned citable passage', passageId > 0, `passageId=${passageId}`);
    await okRoute('GET /api/search/tiered', '/api/search/tiered?q=verifiable&limit=3&includeSag=false&tiers=project,general,mcp');
    await okRoute('GET /api/passage/:id', `/api/passage/${passageId}`);

    // --- verification / cards / conflicts ---------------------------------------------
    await okRoute('POST /api/verify', '/api/verify', post('/api/verify', {
      claim: '证据写作需要可验证的引用。', passageIds: [passageId],
    }));
    const draft = await okRoute('POST /api/drafts', '/api/drafts', post('/api/drafts', { title: 'full-check draft' }));
    const draftId = Number(draft.body.draft?.id ?? 0);
    check('draft created', draftId > 0, `draftId=${draftId}`);
    await okRoute('GET /api/libraries/project', `/api/libraries/project?draftId=${draftId}`);
    await okRoute('POST /api/verify-document', '/api/verify-document', post('/api/verify-document', {
      text: 'Verifiable citations are required.\n\nStable pointers support evidence writing.',
      passageIds: [passageId], draftId,
    }));
    // Build a real conflict: the same claim backed by opposing model verdicts.
    await okRoute('POST /api/import/text', '/api/import/text', post('/api/import/text', {
      libraryId, title: 'conflict.txt', sourcePath: join(dataDir, 'conflict.txt'),
      text: 'CONFLICT_FULL 稳定来源指针可以逐字回验。', chunkSize: 200,
    }));
    const conflictSearch = await okRoute('GET /api/search', '/api/search?q=CONFLICT_FULL&limit=3');
    const conflictPassageId = Number(conflictSearch.body.results?.find((item: any) => item.passageId)?.passageId ?? 0);
    check('conflict passage indexed', conflictPassageId > 0, `passageId=${conflictPassageId}`);
    for (const id of [passageId, conflictPassageId]) {
      await okRoute('POST /api/verify', '/api/verify', post('/api/verify', {
        claim: '同一论断：来源指针必须稳定', passageIds: [id], draftId,
      }));
    }
    const conflicts = await okRoute('GET /api/conflicts', `/api/conflicts?draftId=${draftId}`);
    const conflictKey = String(conflicts.body.conflicts?.[0]?.key ?? '');
    check('conflict group detected', Boolean(conflictKey), `conflicts=${conflicts.body.conflictCount ?? 0}`);
    const invalidAction = await api('/api/conflicts/resolve', post('/api/conflicts/resolve', {
      draftId, key: conflictKey || 'unknown', action: 'reviewed',
    }));
    check('invalid conflict action rejected', invalidAction.status === 400, `HTTP ${invalidAction.status}`);
    if (conflictKey) {
      await okRoute('POST /api/conflicts/resolve', '/api/conflicts/resolve', post('/api/conflicts/resolve', {
        draftId, key: conflictKey, action: 'accept_support', note: 'full-check',
      }));
      await okRoute('POST /api/conflicts/reopen', '/api/conflicts/reopen', post('/api/conflicts/reopen', {
        draftId, key: conflictKey,
      }));
    }
    await okRoute('GET /api/citations', `/api/citations?draftId=${draftId}`);
    const cards = await okRoute('GET /api/cards', `/api/cards?draftId=${draftId}`);
    const cardId = Number(cards.body.cards?.[0]?.id ?? 0);
    await okRoute('POST /api/cards/:id/suggestion', `/api/cards/${cardId}/suggestion`, post(`/api/cards/${cardId}/suggestion`, { status: 'pending' }));
    await okRoute('PUT /api/drafts/:id', `/api/drafts/${draftId}`, put(`/api/drafts/${draftId}`, {
      title: 'full-check draft edited', html: '<p>Evidence writing needs stable pointers.</p>',
    }));
    await okRoute('GET /api/drafts', '/api/drafts');
    await okRoute('GET /api/drafts/:id', `/api/drafts/${draftId}`);

    // --- governance -------------------------------------------------------------------
    await okRoute('POST /api/library/audit', '/api/library/audit', post('/api/library/audit', {}));
    const bundle = await okRoute('POST /api/verification-bundle/export', '/api/verification-bundle/export', post('/api/verification-bundle/export', {
      passageIds: [passageId], draftId, claim: '证据写作需要可验证的引用。',
    }));
    check('bundle is replayable JSON', typeof bundle.body.json === 'string' && bundle.body.json.includes('verification-bundle'),
      `passages=${bundle.body.passageCount}`);
    await okRoute('POST /api/verification-bundle/import', '/api/verification-bundle/import', post('/api/verification-bundle/import', {
      bundle: bundle.body.json, draftId,
    }));

    // --- workflow tools ----------------------------------------------------------------
    await okRoute('POST /api/draft', '/api/draft', post('/api/draft', {
      topic: '证据写作', instruction: '简洁', passageIds: [passageId],
    }));
    await okRoute('POST /api/recall', '/api/recall', post('/api/recall', { text: 'verifiable citations and stable pointers' }));
    await okRoute('POST /api/ask', '/api/ask', post('/api/ask', { question: '为什么需要稳定来源指针？', passageIds: [passageId] }));
    await okRoute('POST /api/polish', '/api/polish', post('/api/polish', { text: 'Evidence writing should be traceable.', passageIds: [passageId] }));
    await okRoute('POST /api/autocomplete', '/api/autocomplete', post('/api/autocomplete', { prefix: 'Evidence writing requires ', passageIds: [passageId] }));
    await okRoute('POST /api/continue', '/api/continue', post('/api/continue', { contextBefore: 'Evidence writing requires traceable sources.', passageIds: [passageId] }));
    const cowrite = await okRoute('POST /api/cowrite', '/api/cowrite', post('/api/cowrite', {
      instruction: '压缩成一句', mode: 'replace', selection: '证据写作应当可回溯到原文。',
      passageIds: [passageId], draftId,
    }));
    check('cowrite returned text', typeof cowrite.body.text === 'string' && cowrite.body.text.length > 0,
      `status=${cowrite.body.epistemicStatus ?? 'n/a'}`);
    await okRoute('GET /api/cowrite/log', `/api/cowrite/log?draftId=${draftId}`);
    await okRoute('POST /api/references', '/api/references', post('/api/references', {
      text: 'Body.\n\nReferences\n[1] Smith J. Evidence writing. 2024.',
    }));
    await okRoute('GET /api/usage', '/api/usage');
    await okRoute('GET /api/cache', '/api/cache');
    await okRoute('DELETE /api/cache', '/api/cache');

    // --- projects ---------------------------------------------------------------------
    const project = await okRoute('POST /api/projects', '/api/projects', post('/api/projects', { title: 'full-check project' }));
    const projectId = Number(project.body.project?.id ?? 0);
    await okRoute('GET /api/projects', '/api/projects');
    await okRoute('GET /api/projects/:id', `/api/projects/${projectId}`);
    await okRoute('PATCH /api/projects/:id', `/api/projects/${projectId}`, patch(`/api/projects/${projectId}`, { title: 'full-check project 2' }));
    await okRoute('POST /api/projects/import', '/api/projects/import', post('/api/projects/import', {
      files: [{ name: 'imported.txt', dataBase64: Buffer.from('project evidence').toString('base64') }], indexSource: true,
    }));

    // --- PDF / image / OCR -------------------------------------------------------------
    await okRoute('GET /api/pdf/:docId', `/api/pdf/${documentId}`);
    await okRoute('GET /api/pdf-map/:docId', `/api/pdf-map/${documentId}`);
    const pngBase64 = readFileSync(pngPath).toString('base64');
    const image = await okRoute('POST /api/image/upload', '/api/image/upload', post('/api/image/upload', {
      dataUrl: `data:image/png;base64,${pngBase64}`, name: 'full-check.png',
    }));
    const imageId = String(image.body.url ?? '').split('/').pop() ?? '';
    await okRoute('GET /api/image/:id', `/api/image/${imageId}`);
    const ocr = await okRoute('POST /api/ocr', '/api/ocr', post('/api/ocr', {
      image: `data:image/png;base64,${pngBase64}`,
    }));
    check('OCR extracted text', String(ocr.body.text ?? '').includes('EVIDENCE'), String(ocr.body.text ?? '').slice(0, 40));

    // --- export -----------------------------------------------------------------------
    const docx = await api('/api/export/docx', post('/api/export/docx', {
      draftId, redact: true, redactTerms: ['张三'], includeEvidence: true,
    }));
    check('POST /api/export/docx', docx.status === 200 && docx.text.length > 1000,
      `${docx.status}, ${docx.text.length} chars`);

    // --- settings / MCP bridge ---------------------------------------------------------
    await okRoute('GET /api/web-search', '/api/web-search');
    await okRoute('PUT /api/web-search', '/api/web-search', put('/api/web-search', {
      enabled: false, provider: 'bing', maxResults: 3, timeoutMs: 1000,
    }));
    await okRoute('POST /api/web-search/test', '/api/web-search/test', post('/api/web-search/test', {
      query: 'evidence', enabled: false,
    }));
    await okRoute('GET /api/model', '/api/model');
    await okRoute('PUT /api/model', '/api/model', put('/api/model', {
      baseUrl: mock.baseUrl, apiKey: 'sk-full-check', model: 'mock-model', timeoutMs: 5000, maxRetries: 0,
    }));
    const source = await okRoute('POST /api/mcp-sources', '/api/mcp-sources', post('/api/mcp-sources', {
      name: 'full-check fixture', transport: 'stdio', command: process.execPath,
      args: [fixtureServer], toolName: 'search', description: 'full sweep',
    }));
    const sourceId = Number(source.body.source?.id ?? 0);
    const mcpTest = await okRoute('POST /api/mcp-sources/test', '/api/mcp-sources/test', post('/api/mcp-sources/test', {
      id: sourceId,
    }));
    check('MCP source returned hits', Array.isArray(mcpTest.body.hits) && mcpTest.body.hits.length > 0,
      `hits=${mcpTest.body.hits?.length ?? 0}`);
    await okRoute('GET /api/mcp-sources', '/api/mcp-sources');
    await okRoute('POST /api/mcp-sources/:id/toggle', `/api/mcp-sources/${sourceId}/toggle`, post(`/api/mcp-sources/${sourceId}/toggle`, { enabled: false }));
    await okRoute('DELETE /api/mcp-sources/:id', `/api/mcp-sources/${sourceId}`, { method: 'DELETE' });
    await okRoute('DELETE /api/libraries/:id', `/api/libraries/${libraryId}`, { method: 'DELETE' });
    await okRoute('DELETE /api/projects/:id', `/api/projects/${projectId}`, { method: 'DELETE' });

    // --- static assets -----------------------------------------------------------------
    if (existsSync(join(root, 'web-dist', 'index.html'))) {
      await okRoute('GET / (web UI)', '/');
      const html = readFileSync(join(root, 'web-dist', 'index.html'), 'utf8');
      const entry = html.match(/src="([^"]+\.js)"/)?.[1];
      if (entry) await okRoute('GET /assets entry', entry);
      else check('GET /assets entry', false, 'no script src in index.html');
    }
    if (existsSync(join(root, 'word-addin-dist', 'taskpane.html'))) {
      await okRoute('GET /word-addin/taskpane.html', '/word-addin/taskpane.html');
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await closeOcr().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }

  // --- every MCP tool over stdio --------------------------------------------------------
  const mcpDir = mkdtempSync(join(tmpdir(), 'ew-full-mcp-'));
  const mcpPdf = join(mcpDir, 'mcp.pdf');
  execFileSync('python', [join(root, 'scripts', 'python', 'make_fixture.py'), mcpPdf], { stdio: 'pipe' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'src/index.ts', 'serve'],
    cwd: root,
    stderr: 'pipe',
    env: {
      ...process.env,
      OPENAI_BASE_URL: mock.baseUrl,
      OPENAI_API_KEY: 'sk-full-check',
      OPENAI_MODEL: 'mock-model',
      EVIDENCE_WRITER_DATA: mcpDir,
    } as Record<string, string>,
  });
  const client = new Client({ name: 'full-check', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    for (const tool of tools) check(`MCP tool registered: ${tool.name}`, names.includes(tool.name));
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      check(`MCP call ${name}`, !result.isError,
        result.isError ? JSON.stringify(result.content).slice(0, 200) : '');
      return requireJson<Record<string, any>>(result.content[0]?.text, name);
    };
    const lib = await call('create_library', { name: 'full-check mcp', description: 'sweep' });
    await call('list_libraries', {});
    await call('import_text', {
      libraryId: lib.id, title: 'mcp.txt', sourcePath: join(mcpDir, 'mcp.txt'),
      text: 'Evidence based writing requires verifiable citations. '.repeat(30),
    });
    await call('import_pdf', { libraryId: lib.id, path: mcpPdf, title: 'mcp.pdf' });
    const found = await call('search_evidence', { query: 'verifiable citations', limit: 4, source: 'local' });
    const pid = Number(found.results?.find((hit: any) => hit.passageId)?.passageId ?? 0);
    check('MCP search found passage', pid > 0, `passageId=${pid}`);
    await call('search_tiered', { query: 'verifiable citations', limit: 3, includeSag: false });
    await call('read_passage', { passageId: pid, contextChars: 100 });
    await call('verify_claim', { claim: '写作需要可验证的引用。', passageIds: [pid] });
    const drafted = await call('draft_with_evidence', { topic: '证据写作', instruction: '简洁', passageIds: [pid] });
    const did = Number(drafted.draftId ?? 0);
    await call('verify_document', { text: 'Verifiable citations are required.', passageIds: [pid], draftId: did });
    await call('detect_conflicts', { draftId: did });
    await call('check_citations', { draftId: did });
    // Create a real conflict so resolve/reopen are exercised, not merely called.
    await call('import_text', {
      libraryId: lib.id, title: 'conflict.txt', sourcePath: join(mcpDir, 'conflict.txt'),
      text: 'CONFLICT_FULL 稳定来源指针可以逐字回验。', chunkSize: 200,
    });
    const marked = await call('search_evidence', { query: 'CONFLICT_FULL', source: 'local', limit: 2 });
    const pid2 = Number(marked.results?.find((hit: any) => hit.passageId)?.passageId ?? 0);
    await call('verify_claim', { claim: '同一论断：来源指针必须稳定', passageIds: [pid], draftId: did });
    await call('verify_claim', { claim: '同一论断：来源指针必须稳定', passageIds: [pid2], draftId: did });
    const conflicts = await call('detect_conflicts', { draftId: did });
    const key = String(conflicts.conflicts?.[0]?.key ?? '');
    if (key) {
      await call('resolve_conflict', { draftId: did, key, action: 'accept_support', note: 'full-check' });
      await call('reopen_conflict', { draftId: did, key });
    } else {
      check('MCP conflict group created', false, 'no conflict key');
    }
    await call('suggest_evidence', { text: 'verifiable citations and stable source pointers' });
    await call('ask_with_context', { question: '为什么需要稳定来源指针？', passageIds: [pid] });
    await call('polish_with_evidence', { text: 'Evidence writing should be traceable.', passageIds: [pid] });
    await call('autocomplete', { prefix: 'Evidence writing requires ', passageIds: [pid] });
    await call('continue_writing', { contextBefore: 'Evidence writing requires traceable sources.', passageIds: [pid] });
    await call('parse_references', { text: 'Body.\n\nReferences\n[1] Smith J. Evidence writing. 2024.' });
    await call('get_usage', {});
    await call('audit_library', {});
    const bundle = await call('export_verification_bundle', { passageIds: [pid], draftId: did, claim: '写作需要可验证的引用。' });
    await call('import_verification_bundle', { bundle: String(bundle.json ?? ''), draftId: did });
    await call('cowrite', {
      instruction: '压缩成一句', mode: 'replace', selection: 'Evidence based writing',
      passageIds: [pid], draftId: did,
    });
    await call('list_cowrite_log', { draftId: did });
  } finally {
    await client.close().catch(() => undefined);
    rmSync(mcpDir, { recursive: true, force: true });
  }

  await mock.close();

  const passed = checks.filter((item) => item.ok).length;
  console.log(`\nFULL CHECK: ${passed}/${checks.length} passed, ${failures} failed`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

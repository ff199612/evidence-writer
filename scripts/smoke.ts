import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockModel, completion, userContent, firstPassageId, firstQuote } from '../tests/mock-model.js';

const smokeDataDir = mkdtempSync(join(tmpdir(), 'ew-smoke-data-'));
const mockModel = await startMockModel((req) => {
  const content = userContent(req);
  const passageId = firstPassageId(content);
  const quote = firstQuote(content);
  const messages = req.body.messages as Array<{ role: string; content: string }>;
  const system = messages.find((m) => m.role === 'system')?.content ?? '';
  if (system.includes('research assistant answering')) {
    return completion(JSON.stringify({ answer: 'smoke 回答：证据支持该论断。', evidence: [{ passageId, quote }] }));
  }
  if (system.includes('academic writing editor')) {
    return completion(JSON.stringify({ polished: '证据写作应当能够回溯到可验证的原文。', evidence: [{ passageId, quote }], note: 'smoke polish' }));
  }
  if (system.includes('inline academic autocomplete')) {
    return completion(JSON.stringify({ suggestion: '因此需要保留稳定的来源指针。', evidence: [{ passageId, quote }] }));
  }
  if (system.includes('academic co-writer') || system.includes('inline co-writer')) {
    return completion(JSON.stringify({ text: '进一步看，核验环节应覆盖每条引用。', evidence: [{ passageId, quote }] }));
  }
  if (system.includes('evidence verifier')) {
    if (content.includes('CONFLICT_SMOKE')) {
      return completion(JSON.stringify({
        verdict: 'contradict',
        reason: 'smoke 判定：制造一组可裁定的冲突。',
        confidence: 0.8,
        evidence: [{ passageId, quote }],
      }));
    }
    return completion(JSON.stringify({
      verdict: 'support',
      reason: 'smoke 判定：原文支持该论断。',
      confidence: 0.85,
      evidence: [{ passageId, quote }],
    }));
  }
  return completion(JSON.stringify({
    paragraphs: [{ text: '证据写作应当可回溯到原文。', evidence: [{ passageId, quote }] }],
    notes: 'smoke draft',
  }));
});

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['--import', 'tsx', 'src/index.ts', 'serve'],
  cwd: process.cwd(),
  stderr: 'pipe',
  env: {
    ...process.env,
    OPENAI_BASE_URL: mockModel.baseUrl,
    OPENAI_MODEL: 'mock-model',
    OPENAI_API_KEY: 'sk-smoke',
    EVIDENCE_WRITER_DATA: smokeDataDir,
  } as Record<string, string>,
});

const client = new Client({ name: 'smoke-client', version: '1.0.0' }, { capabilities: {} });

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`SMOKE FAIL: ${message}`);
}

async function main(): Promise<void> {
  await client.connect(transport);
  console.log('[smoke] connected to MCP server');

  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name);
  console.log(`[smoke] tools: ${names.join(', ')}`);
  for (const required of [
    'create_library', 'list_libraries', 'import_text', 'import_pdf',
    'search_evidence', 'search_tiered', 'read_passage', 'verify_claim', 'draft_with_evidence',
    'verify_document', 'detect_conflicts', 'check_citations',
    'suggest_evidence', 'ask_with_context', 'polish_with_evidence',
    'autocomplete', 'continue_writing', 'parse_references', 'get_usage',
    'resolve_conflict', 'reopen_conflict',
  ]) {
    assert(names.includes(required), `${required} tool missing`);
  }

  const created = await client.callTool({
    name: 'create_library',
    arguments: { name: `smoke-${Date.now()}`, description: 'smoke test library' },
  });
  assert(!created.isError, 'create_library returned error');
  const lib = JSON.parse((created.content[0] as { text: string }).text) as { id: number };
  console.log(`[smoke] created library id=${lib.id}`);

  const imported = await client.callTool({
    name: 'import_text',
    arguments: {
      libraryId: lib.id,
      title: 'smoke-doc',
      text: 'Evidence based writing requires verifiable citations and stable source pointers. '.repeat(20),
      sourcePath: '/tmp/smoke.txt',
    },
  });
  assert(!imported.isError, 'import_text returned error');
  console.log('[smoke] import_text ->', JSON.stringify(imported).slice(0, 200));

  const search = await client.callTool({
    name: 'search_evidence',
    arguments: { query: 'verifiable citations', limit: 3, source: 'local' },
  });
  assert(!search.isError, 'search_evidence returned error');
  const searchText = (search.content[0] as { text: string }).text;
  assert(searchText.includes('fileHash'), 'search result missing fileHash citation');
  const normalPassageId = (JSON.parse(searchText) as { results: Array<{ passageId?: number }> })
    .results.find((hit) => hit.passageId)?.passageId;
  console.log('[smoke] search_evidence ->', searchText.slice(0, 300));

  const tiered = await client.callTool({
    name: 'search_tiered',
    arguments: { query: 'verifiable citations', limit: 3, includeSag: false },
  });
  assert(!tiered.isError, 'search_tiered returned error');
  const tiers = JSON.parse((tiered.content[0] as { text: string }).text) as {
    counts: Record<string, number>;
    tiers: Record<string, unknown[]>;
  };
  assert(Array.isArray(tiers.tiers.project) && Array.isArray(tiers.tiers.general)
    && Array.isArray(tiers.tiers.mcp), 'search_tiered missing tier groups');
  console.log('[smoke] search_tiered ->', JSON.stringify(tiers.counts));

  const read = await client.callTool({
    name: 'read_passage',
    arguments: { passageId: 1, contextChars: 100 },
  });
  assert(!read.isError, 'read_passage returned error');

  // Generate a real 2-page PDF and import it through MCP
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const tmp = mkdtempSync(join(tmpdir(), 'ew-smoke-'));
  const pdfPath = join(tmp, 'fixture.pdf');
  execFileSync('python', [join(process.cwd(), 'scripts', 'python', 'make_fixture.py'), pdfPath], { stdio: 'pipe' });

  const pdfImport = await client.callTool({
    name: 'import_pdf',
    arguments: { libraryId: lib.id, path: pdfPath },
  });
  assert(!pdfImport.isError, 'import_pdf returned error');
  const pdfResult = JSON.parse((pdfImport.content[0] as { text: string }).text) as {
    pageCount: number;
    chunks: number;
    fileHash: string;
  };
  assert(pdfResult.pageCount === 2, `expected 2 pages, got ${pdfResult.pageCount}`);
  console.log(`[smoke] import_pdf -> pages=${pdfResult.pageCount} chunks=${pdfResult.chunks}`);

  const pdfSearch = await client.callTool({
    name: 'search_evidence',
    arguments: { query: 'verifiable source passages', limit: 3, source: 'local' },
  });
  const pdfSearchText = (pdfSearch.content[0] as { text: string }).text;
  assert(pdfSearchText.includes('"page"'), 'PDF search result missing page number');
  console.log('[smoke] PDF page-aware search OK');

  // --- P2: verify_claim through MCP with a local mock OpenAI-compatible server ---
  const verified = await client.callTool({
    name: 'verify_claim',
    arguments: { claim: '写作需要可验证的引用。', query: 'verifiable citations' },
  });
  assert(!verified.isError, 'verify_claim returned error');
  const verdict = JSON.parse((verified.content[0] as { text: string }).text) as {
    verdict: string;
    evidenceCards: Array<{ fileHash: string; path: string; page: number }>;
  };
  assert(verdict.verdict === 'support', `expected support verdict, got ${verdict.verdict}`);
  assert(verdict.evidenceCards.length > 0, 'verify_claim produced no evidence card');
  assert(Boolean(verdict.evidenceCards[0].fileHash), 'evidence card missing fileHash');
  console.log(`[smoke] verify_claim -> ${verdict.verdict}, cards=${verdict.evidenceCards.length}`);

  const drafted = await client.callTool({
    name: 'draft_with_evidence',
    arguments: { topic: '证据写作规范', instruction: '简洁', query: 'verifiable citations' },
  });
  assert(!drafted.isError, 'draft_with_evidence returned error');
  const draft = JSON.parse((drafted.content[0] as { text: string }).text) as {
    draftId: number;
    content: string;
    paragraphCount: number;
    cards: unknown[];
  };
  assert(draft.draftId > 0, 'draft_with_evidence did not save a draft');
  assert(draft.content.includes('[E'), 'draft content missing citation markers');
  assert(draft.cards.length > 0, 'draft_with_evidence produced no evidence cards');
  console.log(`[smoke] draft_with_evidence -> draftId=${draft.draftId} paragraphs=${draft.paragraphCount} cards=${draft.cards.length}`);

  const batch = await client.callTool({
    name: 'verify_document',
    arguments: {
      text: 'Verifiable citations are required.\n\nStable source pointers support evidence writing.',
      maxParagraphs: 4,
      draftId: draft.draftId,
    },
  });
  assert(!batch.isError, 'verify_document returned error');
  const batchResult = JSON.parse((batch.content[0] as { text: string }).text) as {
    total: number;
    distribution: Record<string, number>;
    problemParagraphs: unknown[];
  };
  assert(batchResult.total === 2, `verify_document expected 2 paragraphs, got ${batchResult.total}`);
  console.log(`[smoke] verify_document -> total=${batchResult.total} distribution=${JSON.stringify(batchResult.distribution)}`);

  const conflicts = await client.callTool({ name: 'detect_conflicts', arguments: { draftId: draft.draftId } });
  assert(!conflicts.isError, 'detect_conflicts returned error');
  const citations = await client.callTool({ name: 'check_citations', arguments: { draftId: draft.draftId } });
  assert(!citations.isError, 'check_citations returned error');
  console.log('[smoke] detect_conflicts + check_citations OK');

  const parseResult = (result: { content: unknown[] }) => JSON.parse((result.content[0] as { text: string }).text) as Record<string, any>;

  // Build a real conflict: identical claim, two passages, mock returns support vs contradict.
  await client.callTool({
    name: 'import_text',
    arguments: {
      libraryId: lib.id,
      title: 'conflict-smoke',
      text: 'CONFLICT_SMOKE 稳定来源指针可以逐字回验。',
      sourcePath: '/tmp/conflict-smoke.txt',
      chunkSize: 200,
    },
  });
  const markerSearch = parseResult(await client.callTool({
    name: 'search_evidence',
    arguments: { query: 'CONFLICT_SMOKE', source: 'local', limit: 2 },
  }));
  const markerPassageId = markerSearch.results.find((hit: { passageId?: number }) => hit.passageId)?.passageId;
  assert(normalPassageId && markerPassageId, 'conflict smoke could not find both passages');
  const conflictClaim = '同一论断：来源指针应稳定';
  await client.callTool({
    name: 'verify_claim',
    arguments: { claim: conflictClaim, passageIds: [normalPassageId], draftId: draft.draftId },
  });
  await client.callTool({
    name: 'verify_claim',
    arguments: { claim: conflictClaim, passageIds: [markerPassageId], draftId: draft.draftId },
  });
  const conflictList = parseResult(await client.callTool({
    name: 'detect_conflicts', arguments: { draftId: draft.draftId },
  }));
  assert(conflictList.conflictCount >= 1, 'conflict smoke found no conflict group');
  const conflictKey = String(conflictList.conflicts[0].key);
  const decision = parseResult(await client.callTool({
    name: 'resolve_conflict',
    arguments: { draftId: draft.draftId, key: conflictKey, action: 'accept_support', note: 'smoke ruling' },
  }));
  assert(decision.affectedCards.length >= 2, 'resolve_conflict did not update cards');
  const afterResolve = parseResult(await client.callTool({
    name: 'detect_conflicts', arguments: { draftId: draft.draftId },
  }));
  assert(afterResolve.resolvedCount >= 1, 'resolved decision was not persisted');
  await client.callTool({
    name: 'reopen_conflict', arguments: { draftId: draft.draftId, key: conflictKey },
  });
  console.log('[smoke] resolve_conflict + reopen_conflict OK');

  const recall = parseResult(await client.callTool({
    name: 'suggest_evidence',
    arguments: { text: 'verifiable citations and stable source pointers', source: 'local', limit: 5 },
  }));
  assert(recall.suggestions.length > 0, 'suggest_evidence returned no recall candidates');
  console.log(`[smoke] suggest_evidence -> keywords=${recall.keywords.join('|')} candidates=${recall.count}`);

  const ask = parseResult(await client.callTool({
    name: 'ask_with_context',
    arguments: { question: '为什么需要稳定来源指针？', query: 'stable source pointers', limit: 4 },
  }));
  assert(ask.evidenceCards.length > 0, 'ask_with_context produced no verified evidence');
  console.log(`[smoke] ask_with_context -> cards=${ask.evidenceCards.length}`);

  const polish = parseResult(await client.callTool({
    name: 'polish_with_evidence',
    arguments: { text: 'Evidence writing should be traceable.', query: 'verifiable citations', limit: 4 },
  }));
  assert(polish.applied && polish.polished, 'polish_with_evidence did not return a reviewable result');
  console.log('[smoke] polish_with_evidence OK');

  const autocomplete = parseResult(await client.callTool({
    name: 'autocomplete',
    arguments: { prefix: 'Evidence writing requires ', query: 'verifiable citations', limit: 4 },
  }));
  assert(autocomplete.evidenceBacked && autocomplete.suggestion, 'autocomplete was not evidence-backed');
  console.log(`[smoke] autocomplete -> ${autocomplete.suggestion}`);

  const continuation = parseResult(await client.callTool({
    name: 'continue_writing',
    arguments: { contextBefore: 'Evidence writing requires traceable sources.', query: 'verifiable citations', limit: 4 },
  }));
  assert(continuation.applied && continuation.text.includes('[E1]'), 'continue_writing missing markers');
  console.log('[smoke] continue_writing OK');

  const references = parseResult(await client.callTool({
    name: 'parse_references',
    arguments: { text: 'Body text.\n\nReferences\n[1] Smith J. Evidence writing. 2024.' },
  }));
  assert(references.count === 1, `parse_references expected 1 entry, got ${references.count}`);
  console.log('[smoke] parse_references OK');

  const usage = parseResult(await client.callTool({ name: 'get_usage', arguments: {} }));
  assert(usage.summary.calls >= 5, `get_usage expected at least 5 calls, got ${usage.summary.calls}`);
  assert(usage.account.mode === 'local', 'get_usage account mode should be local');
  console.log(`[smoke] get_usage -> calls=${usage.summary.calls} tokens=${usage.summary.totalTokens}`);

  console.log('[smoke] PASS');
  await client.close();
  await mockModel.close();
}

main().catch(async (error) => {
  console.error(error);
  try { await client.close(); } catch { /* ignore */ }
  try { await mockModel.close(); } catch { /* ignore */ }
  process.exit(1);
});

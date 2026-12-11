import express, { type Request, type Response, type NextFunction } from 'express';
import { ZodError } from 'zod';
import { appendFile, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileHash, parseSightings, type Store, type EvidenceCardStatus, type McpSource } from '../db.js';
import { evidenceStrength } from '../evidence.js';
import { DraftShrinkError } from '../draft-guard.js';
import { diffTexts, diffStats } from '../snapshot-diff.js';
import { learnFromDraft, learnFromDiffs, buildStyleBrief, type StyleCategory } from '../style-memory.js';
import type { AppConfig } from '../config.js';
import {
  runtimeModelPath, saveRuntimeModel, publicWebConfig, saveRuntimeWeb,
  publicRetrievalConfig, saveRuntimeRetrieval,
  publicExportLayout, saveRuntimeExportLayout,
  publicSemanticConfig, saveRuntimeSemantic,
} from '../config.js';
import { embeddingStatus, EMBEDDING_DIM } from '../embedding.js';
import { rerankStatus } from '../rerank.js';
import { findTool } from '../tools/registry.js';
import { checkModelConfig, probeModels } from '../model.js';
import { checkSagAvailable } from '../sag.js';
import { defaultWebSearchConfig, normalizeProvider, searchWeb, type WebSearchConfig } from '../web-search.js';
import { checkPdfExtractor } from '../pdf.js';
import { getPageLayout } from '../pdf-cache.js';
import { backfillDocumentContent } from '../document-text.js';
import { rebuildDocumentIndex, rebuildLegacyDocuments } from '../rebuild.js';
import type { PdfBlock } from '../pdf.js';
import { buildDocx } from '../export.js';
import { buildFidelityDocx } from '../fidelity-export.js';
import {
  planImport, startImportJob, getImportJob, listImportJobs, parseDocument,
  type ImportOne, type ImportOneResult,
} from '../importer.js';
import { queryMcpSource } from '../mcp-bridge.js';
import { parseScopePaths } from '../mcp/scope.js';
import type { McpCapabilities } from '../mcp/probe.js';
import type { McpQueryPlan } from '../mcp/plan.js';
import { mcpSourceMetrics } from '../mcp/stats.js';
import { recognizeImage, type OcrRect } from '../ocr.js';
import { readImage, saveImage } from '../image-store.js';
import { assertImportPathAllowed, hostGuard, HttpError, loadSecuritySettings, tokenGuard } from './security.js';

/** Version from package.json so it can never drift from the released build. */
const SERVICE_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname ?? '.', '..', '..', 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

type AsyncHandler = (req: Request, res: Response) => Promise<void>;

function wrap(handler: AsyncHandler) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}

/** Database rows are snake_case; the UI and MCP tools use camelCase. */
function cardView(card: EvidenceCardStatus) {
  return {
    id: card.id,
    draftId: card.draft_id,
    documentId: card.source_document_id,
    claim: card.claim,
    verdict: card.verdict,
    path: card.source_path,
    fileHash: card.source_file_hash,
    offsetStart: card.offset_start,
    offsetEnd: card.offset_end,
    page: card.page,
    sourceKind: card.source_kind,
    selfReference: Boolean(card.self_reference),
    sourceHeading: card.source_heading,
    epistemicStatus: card.epistemic_status,
    conditions: card.conditions,
    tier: card.tier,
    libraryId: card.libraryId,
    libraryName: card.libraryName,
    lineStart: card.line_start,
    lineEnd: card.line_end,
    quote: card.quote,
    quoteExact: true,
    // Raw model self-report is kept for audit, but the UI must not present it
    // as a reliability score: it has no calibration rule behind it.
    confidenceModel: card.confidence,
    strength: evidenceStrength({
      stale: card.stale,
      citationInvalid: Boolean(card.citation_invalid),
      selfReference: Boolean(card.self_reference),
      lowRelevance: Boolean(card.low_relevance),
      relevance: card.relevance ?? 0,
      sightings: parseSightings(card.also_seen_in).length,
      sourceKind: card.source_kind,
    }),
    stale: card.stale,
    staleReason: card.staleReason,
    reviewStatus: card.review_status,
    decisionId: card.decision_id,
    suggestion: card.suggestion,
    suggestionSource: card.suggestion_source,
    suggestionTarget: card.suggestion_target,
    suggestionStatus: card.suggestion_status,
    alsoSeenIn: parseSightings(card.also_seen_in),
    relevance: card.relevance ?? 0,
    lowRelevance: Boolean(card.low_relevance),
    stanceNote: card.stance_note ?? '',
  };
}

function mcpSourceView(source: McpSource) {
  const parse = <T,>(raw: string | undefined, fallback: T): T => {
    try { return JSON.parse(raw || '') as T; } catch { return fallback; }
  };
  const capabilities = parse<Record<string, unknown> | null>(source.capabilities, null);
  // An empty object is the column default, not a probe result.
  const probed = capabilities && typeof capabilities === 'object' && Object.keys(capabilities).length > 0
    ? capabilities
    : null;
  return {
    id: source.id,
    name: source.name,
    transport: source.transport,
    command: source.command,
    args: parse<string[]>(source.args, []),
    url: source.url,
    headers: parse<Record<string, string>>(source.headers, {}),
    toolName: source.tool_name,
    defaultArgs: parse<Record<string, unknown>>(source.default_args, {}),
    paths: parseScopePaths(source.paths),
    weight: source.weight ?? 1,
    maxQueries: source.max_queries ?? 3,
    minCoverage: source.min_coverage ?? 0.2,
    capabilities: probed,
    enabled: Boolean(source.enabled),
    description: source.description,
  };
}

function parseMcpBody(body: Record<string, unknown>): Omit<McpSource, 'id' | 'created_at'> {
  const name = String(body.name ?? '').trim();
  if (!name) throw new Error('请填写 MCP 源名称');
  const transport = body.transport === 'http' ? 'http' : 'stdio';
  if (transport === 'stdio' && !String(body.command ?? '').trim()) {
    throw new Error('stdio 模式需要填写启动命令');
  }
  if (transport === 'http' && !String(body.url ?? '').trim()) {
    throw new Error('HTTP 模式需要填写 URL');
  }
  const rawArgs = body.args;
  const args = Array.isArray(rawArgs)
    ? rawArgs.map(String)
    : String(rawArgs ?? '').trim().split(/\s+/).filter(Boolean);
  const rawHeaders = body.headers;
  const headers = rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)
    ? rawHeaders as Record<string, string>
    : {};
  const rawDefaultArgs = body.defaultArgs ?? body.default_args;
  const defaultArgs = rawDefaultArgs && typeof rawDefaultArgs === 'object' && !Array.isArray(rawDefaultArgs)
    ? rawDefaultArgs as Record<string, unknown>
    : (() => { try { return JSON.parse(String(rawDefaultArgs ?? '{}')) as Record<string, unknown>; } catch { return {}; } })();
  const rawPaths = body.paths;
  const paths = parseScopePaths(rawPaths);
  const weight = Number(body.weight);
  const maxQueries = Number(body.maxQueries ?? body.max_queries);
  const minCoverage = Number(body.minCoverage ?? body.min_coverage);
  return {
    name,
    transport,
    command: String(body.command ?? ''),
    args: JSON.stringify(args),
    url: String(body.url ?? ''),
    headers: JSON.stringify(headers),
    tool_name: String(body.toolName ?? body.tool_name ?? ''),
    default_args: JSON.stringify(defaultArgs),
    paths: JSON.stringify(paths),
    weight: Number.isFinite(weight) && weight > 0 ? weight : 1,
    max_queries: Number.isFinite(maxQueries) ? Math.max(1, Math.min(3, Math.round(maxQueries))) : 3,
    min_coverage: Number.isFinite(minCoverage) ? Math.max(0, Math.min(1, minCoverage)) : 0.2,
    enabled: body.enabled === false ? 0 : 1,
    description: String(body.description ?? ''),
  };
}

export function createWebApp(
  store: Store,
  config: AppConfig,
  options: { staticDir?: string; addinDir?: string } = {}
) {
  const app = express();
  app.disable('x-powered-by');
  // Request trace for the add-in: when a pane renders blank there is otherwise no
  // way to tell "Word never asked for the page" from "the page loaded and failed".
  // Only paths under /word-addin are logged, so API chatter stays out of the file.
  const addinTraceLog = process.env.EVIDENCE_WRITER_ADDIN_LOG;
  if (addinTraceLog) {
    app.use((req, res, next) => {
      if (!req.path.startsWith('/word-addin')) { next(); return; }
      const stamp = new Date().toISOString();
      appendFile(addinTraceLog, `${stamp} ${req.method} ${req.originalUrl} host=${req.headers.host ?? '-'} ua=${(req.headers['user-agent'] ?? '-').slice(0, 80)}\n`, () => undefined);
      next();
    });
  }
  // Hardening comes first: a rejected Host/token must not reach any handler.
  const security = loadSecuritySettings();
  app.use(hostGuard(security));
  // The Word add-in loads from its own origin during development. Allow only
  // loopback origins so no remote page can talk to the local evidence store.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
  // Base64 file uploads expand by ~33%; batch import needs more headroom than plain JSON.
  app.use(express.json({ limit: '96mb' }));
  app.use(tokenGuard(security));

  // Self-referential cards restate the manuscript itself and can never
  // independently support a claim. Strip them from every UI-facing response;
  // verdicts, reasons and counters are computed before this point and stay intact.
  // Work on shallow copies so the verification cache (which holds the original
  // object graph) is never mutated.
  const stripSelfRef = (value: unknown): unknown => {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((item) => stripSelfRef(item));
    const record = value as Record<string, unknown>;
    const next: Record<string, unknown> = { ...record };
    if (Array.isArray(record.evidenceCards)) {
      next.evidenceCards = record.evidenceCards
        .filter((card) => !(card && typeof card === 'object'
          && (card as Record<string, unknown>).selfReference === true))
        .map((card) => stripSelfRef(card));
    }
    if (Array.isArray(record.paragraphs)) {
      next.paragraphs = record.paragraphs.map((p) => stripSelfRef(p));
    }
    if (Array.isArray(record.conflicts)) {
      next.conflicts = record.conflicts.map((group) => {
        if (!group || typeof group !== 'object') return group;
        const g = group as Record<string, unknown>;
        if (!Array.isArray(g.cards)) return g;
        return {
          ...g,
          cards: (g.cards as unknown[]).filter((card) => !(card && typeof card === 'object'
            && (card as Record<string, unknown>).selfReference === true)),
        };
      });
    }
    return next;
  };

  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = findTool(name);
    if (!tool) throw new HttpError(404, `Unknown tool: ${name}`);
    const parsed = tool.schema.parse(args);
    try {
      // Style is read from the ORIGINAL args, not `parsed`: docType is a
      // cross-cutting concern and is deliberately absent from individual tool
      // schemas so one selector governs every writing/proofreading tool.
      const docType = typeof args.docType === 'string' ? args.docType.trim() : '';
      const styleCtx = docType ? (() => {
        const entries = store.listStyleMemories(docType);
        const brief = buildStyleBrief(entries);
        if (brief.empty) return undefined;
        return {
          docType, text: brief.text,
          terms: brief.terms.map((t) => ({ from: t.from, to: t.to })),
          banned: brief.banned,
        };
      })() : undefined;
      const result = await tool.handler(parsed, { store, config, ...(styleCtx ? { styleBrief: styleCtx } : {}) });
      return stripSelfRef(result);
    } catch (error) {
      // Tool messages are written for humans (missing library, unreadable PDF, …):
      // they are client-actionable, so keep the text and map to 400 rather than
      // turning every input mistake into an opaque 500.
      throw new HttpError(400, (error as Error).message || String(error));
    }
  };

  const importOne: ImportOne = async (libraryId, kind, path, title, text) => {
    if (kind === 'pdf') {
      return await call('import_pdf', { libraryId, path, title }) as ImportOneResult;
    }
    return await call('import_text', {
      libraryId, title, text: text ?? '', sourcePath: path,
    }) as ImportOneResult;
  };

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'evidence-writer', version: SERVICE_VERSION });
  });

  app.get('/api/status', wrap(async (_req, res) => {
    const model = checkModelConfig(config);
    const probe = model.available ? await probeModels(config) : null;
    res.json({
      ok: true,
      dataDir: config.dataDir,
      model: {
        ...model,
        apiKeySet: Boolean(config.model.apiKey),
        configuredInUi: existsSync(runtimeModelPath(config)),
      },
      modelProbe: probe,
      sag: checkSagAvailable(config),
      pdf: checkPdfExtractor(config),
      web: publicWebConfig(config),
      retrieval: publicRetrievalConfig(config),
      semantic: {
        ...publicSemanticConfig(config),
        ...embeddingStatus(config),
        dim: store.embeddingDim(embeddingStatus(config).key) ?? EMBEDDING_DIM,
        rerankStatus: rerankStatus(config),
      },
      exportLayout: publicExportLayout(config),
    });
  }));

  app.get('/api/libraries', wrap(async (_req, res) => {
    const result = await call('list_libraries', {}) as {
      libraries: Array<Record<string, unknown> & { id: number }>;
      [key: string]: unknown;
    };
    const stats = store.getLibraryStats();
    res.json({
      ...result,
      libraries: result.libraries.map((library) => {
        const { draft_id, ...rest } = library;
        return {
          ...rest,
          draftId: draft_id ?? null,
          documentCount: stats[library.id]?.documents ?? 0,
          passageCount: stats[library.id]?.passages ?? 0,
        };
      }),
    });
  }));

  app.post('/api/libraries', wrap(async (req, res) => {
    res.json(await call('create_library', req.body ?? {}));
  }));

  app.patch('/api/libraries/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    const existing = store.getLibrary(id);
    if (!existing) {
      res.status(404).json({ ok: false, error: `Library ${id} not found` });
      return;
    }
    // Partial update: omitting a field keeps its current value. Only an explicit
    // empty name is rejected so callers cannot accidentally create unnamed libraries.
    const name = req.body?.name === undefined ? existing.name : String(req.body.name).trim();
    const description = req.body?.description === undefined
      ? existing.description ?? ''
      : String(req.body.description).trim();
    if (!name) {
      res.status(400).json({ ok: false, error: '库名不能为空' });
      return;
    }
    const library = store.updateLibrary(id, name, description);
    if (!library) {
      res.status(404).json({ ok: false, error: `Library ${id} not found` });
      return;
    }
    res.json({ ok: true, library });
  }));

  app.delete('/api/libraries/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!store.deleteLibrary(id)) {
      res.status(404).json({ ok: false, error: `Library ${id} not found` });
      return;
    }
    res.json({ ok: true });
  }));

  /** Each draft gets exactly one project-scoped library, created lazily. */
  app.get('/api/libraries/project', wrap(async (req, res) => {
    const draftId = Number(req.query.draftId);
    if (!Number.isInteger(draftId) || !store.getDraft(draftId)) {
      res.status(400).json({ ok: false, error: '需要有效的 draftId' });
      return;
    }
    res.json({ ok: true, library: store.ensureProjectLibrary(draftId) });
  }));

  app.get('/api/mcp-sources', wrap(async (_req, res) => {
    res.json({ ok: true, sources: store.listMcpSources().map(mcpSourceView) });
  }));

  /** Per-source call counts, latency percentiles and last error. */
  app.get('/api/mcp-sources/health', wrap(async (_req, res) => {
    // In-memory metrics cover this process; the daily rollup covers the days
    // before it. Both are needed: after a restart the memory half is empty, and
    // "no data" must not read as "healthy".
    const live = mcpSourceMetrics();
    const seen = new Set(live.map((entry) => entry.sourceId));
    const sources = live.map((entry) => ({
      ...entry,
      trend: store.mcpSourceTrend(entry.sourceId, 7),
    }));
    for (const source of store.listMcpSources(false)) {
      if (seen.has(source.id)) continue;
      const trend = store.mcpSourceTrend(source.id, 7);
      if (trend.length === 0) continue;
      const totals = trend.reduce((sum, row) => ({
        calls: sum.calls + row.calls, errors: sum.errors + row.errors,
        empty: sum.empty + row.empty, filtered: sum.filtered + row.filtered,
        hits: sum.hits + row.hits,
      }), { calls: 0, errors: 0, empty: 0, filtered: 0, hits: 0 });
      sources.push({
        sourceId: source.id,
        name: source.name,
        ...totals,
        lastMs: trend[trend.length - 1].avgMs,
        p50Ms: 0,
        p95Ms: 0,
        lastError: [...trend].reverse().find((row) => row.lastError)?.lastError ?? '',
        lastAt: trend[trend.length - 1].day,
        trend,
      });
    }
    res.json({ ok: true, sources });
  }));

  app.post('/api/mcp-sources', wrap(async (req, res) => {
    const source = store.addMcpSource(parseMcpBody(req.body ?? {}));
    res.json({ ok: true, source: mcpSourceView(source) });
  }));

  app.post('/api/mcp-sources/test', wrap(async (req, res) => {
    // An existing source can be retested by id alone; unsaved candidates still need a name.
    const id = Number(req.body?.id ?? 0);
    const saved = Number.isInteger(id) && id > 0 ? store.getMcpSource(id) : undefined;
    const source: McpSource = saved
      ? saved
      : { ...parseMcpBody(req.body ?? {}), id: 0, created_at: '' };
    const query = String(req.body?.query ?? 'evidence');
    const started = Date.now();
    let capabilities: McpCapabilities | null = null;
    let plan: McpQueryPlan | null = null;
    const hits = await queryMcpSource(source, query, Number(req.body?.limit ?? 3), 20000, {
      // A saved source keeps the probe so the next verification skips the round trip.
      onProbed: (caps) => {
        capabilities = caps;
        if (saved) store.setMcpCapabilities(saved.id, JSON.stringify(caps));
      },
      onPlan: (value) => { plan = value; },
    });
    res.json({ ok: true, hits, capabilities, plan, ms: Date.now() - started });
  }));

  /** Retrieval policy: which folders this source may search, its fusion weight, query budget. */
  app.patch('/api/mcp-sources/:id/policy', wrap(async (req, res) => {
    const id = Number(req.params.id);
    const body = req.body ?? {};
    // An explicit array (even empty) replaces the scope; anything else leaves it untouched.
    const hasPaths = Array.isArray(body.paths);
    const updated = store.updateMcpSourcePolicy(id, {
      ...(hasPaths ? { paths: JSON.stringify(parseScopePaths(body.paths)) } : {}),
      ...(Number.isFinite(Number(body.weight)) ? { weight: Math.max(0.1, Math.min(3, Number(body.weight))) } : {}),
      ...(Number.isFinite(Number(body.maxQueries))
        ? { maxQueries: Math.max(1, Math.min(3, Math.round(Number(body.maxQueries)))) } : {}),
      ...(Number.isFinite(Number(body.minCoverage))
        ? { minCoverage: Math.max(0, Math.min(1, Number(body.minCoverage))) } : {}),
    });
    if (!updated) {
      res.status(404).json({ ok: false, error: `MCP source ${id} not found` });
      return;
    }
    res.json({ ok: true, source: mcpSourceView(updated) });
  }));

  app.post('/api/mcp-sources/:id/toggle', wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!store.setMcpSourceEnabled(id, req.body?.enabled !== false)) {
      res.status(404).json({ ok: false, error: `MCP source ${id} not found` });
      return;
    }
    res.json({ ok: true, source: mcpSourceView(store.getMcpSource(id)!) });
  }));

  app.delete('/api/mcp-sources/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!store.removeMcpSource(id)) {
      res.status(404).json({ ok: false, error: `MCP source ${id} not found` });
      return;
    }
    res.json({ ok: true });
  }));

  app.post('/api/import/text', wrap(async (req, res) => {
    res.json(await call('import_text', req.body ?? {}));
  }));

  app.post('/api/import/pdf', wrap(async (req, res) => {
    const body = req.body ?? {};
    if (typeof body.path === 'string') assertImportPathAllowed(security, body.path);
    if (typeof body.path === 'string' && !existsSync(body.path)) {
      res.status(400).json({ ok: false, error: `File not found: ${body.path}` });
      return;
    }
    res.json(await call('import_pdf', body));
  }));

  /** Browser-side file picker: uploaded copies are kept under dataDir/imports for repeat imports. */
  const saveUploadedFiles = (rawFiles: unknown): { directory: string; paths: string[]; names: string[] } => {
    const files = Array.isArray(rawFiles) ? rawFiles : [];
    if (files.length === 0) throw new Error('没有上传文件');
    if (files.length > 500) throw new Error('单次最多上传 500 个文件');
    const directory = join(
      config.dataDir, 'imports',
      `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`
    );
    mkdirSync(directory, { recursive: true });
    const paths: string[] = [];
    const names: string[] = [];
    let total = 0;
    for (const file of files) {
      const rawName = String((file as { name?: unknown } | null)?.name ?? '');
      const originalName = basename(rawName);
      // Only the on-disk copy needs a conservative name; the displayed title keeps 「」《》 etc.
      const name = originalName.replace(/[^a-zA-Z0-9._\- \u4e00-\u9fa5\u3001-\u303f\uff00-\uffef]/g, '_');
      if (!name || name === '.' || name === '..') continue;
      const data = String((file as { dataBase64?: unknown } | null)?.dataBase64 ?? '');
      const buffer = Buffer.from(data, 'base64');
      if (buffer.length === 0 || buffer.length > 60 * 1024 * 1024) {
        throw new Error(`文件 ${name} 为空或超过 60 MB`);
      }
      total += buffer.length;
      if (total > 80 * 1024 * 1024) throw new Error('单次上传总量超过 80 MB');
      const path = join(directory, name);
      writeFileSync(path, buffer);
      paths.push(path);
      names.push(originalName);
    }
    if (paths.length === 0) throw new Error('上传文件名均无效');
    return { directory, paths, names };
  };

  app.post('/api/import/upload', wrap(async (req, res) => {
    const saved = saveUploadedFiles(req.body?.files);
    res.json({ ok: true, ...saved });
  }));

  app.post('/api/import/scan', wrap(async (req, res) => {
    const raw = req.body?.paths;
    const paths = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[\r\n,]+/))
      .map((path: unknown) => String(path).trim()).filter(Boolean);
    for (const path of paths) assertImportPathAllowed(security, path);
    const files = planImport(paths, req.body?.recursive !== false);
    res.json({
      ok: true,
      files,
      supported: files.filter((file) => file.type !== 'unsupported' && file.type !== 'missing' && !file.reason).length,
    });
  }));

  app.post('/api/import/batch', wrap(async (req, res) => {
    const body = req.body ?? {};
    const mode: 'evidence' | 'draft' = body.mode === 'draft' ? 'draft' : 'evidence';
    const raw = body.paths;
    const paths = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[\r\n,]+/))
      .map((path: unknown) => String(path).trim()).filter(Boolean);
    if (paths.length === 0) {
      res.status(400).json({ ok: false, error: '请先选择文件或输入路径' });
      return;
    }
    for (const path of paths) assertImportPathAllowed(security, path);
    const libraries = store.listLibraries();
    const libraryId = Number(body.libraryId ?? libraries[0]?.id ?? 0);
    if ((mode === 'evidence' || body.alsoImport === true) && !store.getLibrary(libraryId)) {
      res.status(400).json({ ok: false, error: '证据库不存在，请先创建证据库' });
      return;
    }
    const job = startImportJob({
      paths,
      mode,
      recursive: body.recursive !== false,
      alsoImport: body.alsoImport === true,
      indexOnly: body.indexOnly === true,
      libraryId: store.getLibrary(libraryId) ? libraryId : undefined,
      store, config, importOne,
    });
    res.json({ ok: true, jobId: job.id, total: job.total });
  }));

  app.get('/api/import/jobs', wrap(async (_req, res) => {
    res.json({ ok: true, jobs: listImportJobs() });
  }));

  app.get('/api/import/jobs/:id', wrap(async (req, res) => {
    const job = getImportJob(String(req.params.id));
    if (!job) {
      res.status(404).json({ ok: false, error: `Import job ${req.params.id} not found` });
      return;
    }
    res.json({ ok: true, job });
  }));

  app.get('/api/search', wrap(async (req, res) => {
    const q = String(req.query.q ?? '');
    const source = String(req.query.source ?? 'both');
    const limit = Number(req.query.limit ?? 10);
    res.json(await call('search_evidence', { query: q, source, limit }));
  }));

  app.get('/api/search/tiered', wrap(async (req, res) => {
    const args: Record<string, unknown> = {
      query: String(req.query.q ?? ''),
      limit: Number(req.query.limit ?? 8),
    };
    if (req.query.draftId) args.draftId = Number(req.query.draftId);
    if (req.query.includeSag !== undefined) args.includeSag = req.query.includeSag !== 'false';
    if (req.query.tiers) {
      const tiers = String(req.query.tiers).split(',').map((value) => value.trim())
        .filter((value): value is 'project' | 'general' | 'mcp' | 'sag' | 'web' =>
          value === 'project' || value === 'general' || value === 'mcp' || value === 'sag' || value === 'web');
      if (tiers.length > 0) args.tiers = tiers;
    }
    if (req.query.includeWeb !== undefined) args.includeWeb = req.query.includeWeb !== 'false';
    res.json(await call('search_tiered', args));
  }));

  app.get('/api/passage/:id', wrap(async (req, res) => {
    res.json(await call('read_passage', {
      passageId: Number(req.params.id),
      contextChars: Number(req.query.context ?? 800),
    }));
  }));

  app.post('/api/verify', wrap(async (req, res) => {
    res.json(await call('verify_claim', req.body ?? {}));
  }));

  app.post('/api/library/audit', wrap(async (req, res) => {
    res.json(await call('audit_library', req.body ?? {}));
  }));

  app.post('/api/verification-bundle/export', wrap(async (req, res) => {
    res.json(await call('export_verification_bundle', req.body ?? {}));
  }));

  app.post('/api/verification-bundle/import', wrap(async (req, res) => {
    res.json(await call('import_verification_bundle', req.body ?? {}));
  }));

  app.post('/api/draft', wrap(async (req, res) => {
    res.json(await call('draft_with_evidence', req.body ?? {}));
  }));

  app.post('/api/verify-document', wrap(async (req, res) => {
    res.json(await call('verify_document', req.body ?? {}));
  }));

  app.post('/api/proofread', wrap(async (req, res) => {
    res.json(await call('proofread_text', req.body ?? {}));
  }));

  app.post('/api/proofread-document', wrap(async (req, res) => {
    res.json(await call('proofread_document', req.body ?? {}));
  }));

  app.get('/api/conflicts', wrap(async (req, res) => {
    const draftId = req.query.draftId ? Number(req.query.draftId) : undefined;
    res.json(await call('detect_conflicts', draftId ? { draftId } : {}));
  }));

  app.post('/api/conflicts/resolve', wrap(async (req, res) => {
    res.json(await call('resolve_conflict', req.body ?? {}));
  }));

  app.post('/api/conflicts/reopen', wrap(async (req, res) => {
    res.json(await call('reopen_conflict', req.body ?? {}));
  }));

  app.get('/api/citations', wrap(async (req, res) => {
    const draftId = req.query.draftId ? Number(req.query.draftId) : undefined;
    res.json(await call('check_citations', draftId ? { draftId } : {}));
  }));

  app.post('/api/recall', wrap(async (req, res) => {
    res.json(await call('suggest_evidence', req.body ?? {}));
  }));

  app.post('/api/ask', wrap(async (req, res) => {
    res.json(await call('ask_with_context', req.body ?? {}));
  }));

  app.post('/api/polish', wrap(async (req, res) => {
    res.json(await call('polish_with_evidence', req.body ?? {}));
  }));

  app.post('/api/autocomplete', wrap(async (req, res) => {
    res.json(await call('autocomplete', req.body ?? {}));
  }));

  app.post('/api/continue', wrap(async (req, res) => {
    res.json(await call('continue_writing', req.body ?? {}));
  }));

  app.post('/api/cowrite', wrap(async (req, res) => {
    res.json(await call('cowrite', req.body ?? {}));
  }));

  app.get('/api/cowrite/log', wrap(async (req, res) => {
    const draftId = req.query.draftId ? Number(req.query.draftId) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    res.json(await call('list_cowrite_log', {
      ...(draftId ? { draftId } : {}),
      limit: Number.isFinite(limit) ? limit : 50,
    }));
  }));

  app.post('/api/references', wrap(async (req, res) => {
    res.json(await call('parse_references', req.body ?? {}));
  }));

  app.get('/api/usage', wrap(async (req, res) => {
    res.json(await call('get_usage', req.query.since ? { since: String(req.query.since) } : {}));
  }));

  app.get('/api/cache', wrap(async (_req, res) => {
    res.json({ ok: true, cache: store.verificationCacheStats() });
  }));

  app.delete('/api/cache', wrap(async (req, res) => {
    const tool = req.query.tool ? String(req.query.tool) : undefined;
    res.json({ ok: true, cleared: store.clearVerificationCache(tool) });
  }));

  app.get('/api/drafts', wrap(async (_req, res) => {
    res.json({ ok: true, drafts: store.listDrafts() });
  }));

  app.post('/api/drafts', wrap(async (req, res) => {
    const draft = store.createDraft(
      String(req.body?.title ?? '未命名草稿'),
      String(req.body?.content ?? '')
    );
    res.json({ ok: true, draft });
  }));

  app.get('/api/drafts/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    const draft = store.getDraft(id);
    if (!draft) {
      res.status(404).json({ ok: false, error: `Draft ${id} not found` });
      return;
    }
    res.json({ ok: true, draft, cards: store.listEvidenceCardsWithStatus(id).map(cardView) });
  }));

  app.put('/api/drafts/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!store.getDraft(id)) {
      res.status(404).json({ ok: false, error: `Draft ${id} not found` });
      return;
    }
    // `force` is the only way past the shrink guard, and it must be an explicit
    // field — never inferred from a retry or a missing body.
    const force = req.body?.force === true;
    try {
      const draft = store.updateDraft(id, String(req.body.content ?? ''), req.body.title, { force });
      res.json({ ok: true, draft });
    } catch (error) {
      if (error instanceof DraftShrinkError) {
        // 409, not 400: the request is well-formed, it just needs a decision that
        // only the user can make. The client keeps the content queued meanwhile.
        res.status(409).json({
          ok: false,
          code: 'DRAFT_SHRINK_GUARD',
          error: error.message,
          previousChars: error.previousChars,
          nextChars: error.nextChars,
        });
        return;
      }
      throw error;
    }
  }));

  /** Projects are editable drafts; each one owns exactly one project-scoped evidence library. */
  /**
   * Receive a diagnostic line from the add-in's WebView.
   *
   * When the task pane shows nothing there is no way to read its console, so the
   * page posts what it saw here and the same file the request trace uses records
   * it. Deliberately tiny and unauthenticated-but-loopback-only: it carries no
   * user content, only host/version/error strings.
   */
  /* ---------------------------------------------------------------- *
   * Document version snapshots: attribute each edit to AI or to the
   * author's own hand. The add-in brackets every AI write with a pre-ai
   * snapshot and an ai snapshot; everything else is a human baseline.
   * ---------------------------------------------------------------- */

  app.post('/api/snapshots', wrap(async (req, res) => {
    const docKey = String(req.body?.docKey ?? '').trim();
    if (!docKey) {
      res.status(400).json({ ok: false, error: 'docKey is required' });
      return;
    }
    const origin = req.body?.origin;
    if (origin !== 'ai' && origin !== 'human' && origin !== 'pre-ai') {
      res.status(400).json({ ok: false, error: 'origin must be ai | human | pre-ai' });
      return;
    }
    const snapshot = store.addDocSnapshot({
      docKey,
      title: String(req.body?.title ?? ''),
      content: String(req.body?.content ?? ''),
      origin,
      reason: String(req.body?.reason ?? ''),
      draftId: req.body?.draftId != null ? Number(req.body.draftId) : null,
    });
    // A duplicate content write is a normal no-op, not an error.
    res.json({ ok: true, snapshot, recorded: snapshot != null });
  }));

  app.get('/api/snapshots', wrap(async (req, res) => {
    const docKey = String(req.query.docKey ?? '').trim();
    if (!docKey) {
      res.status(400).json({ ok: false, error: 'docKey is required' });
      return;
    }
    const limit = Number(req.query.limit ?? 80);
    const snapshots = store.listDocSnapshots(docKey, Number.isFinite(limit) ? limit : 80);
    res.json({ ok: true, snapshots: snapshots.map((s) => ({
      id: s.id, hash: s.hash, origin: s.origin, reason: s.reason,
      title: s.title, created_at: s.created_at, chars: Array.from(s.content).length,
    })) });
  }));

  app.post('/api/snapshots/diff', wrap(async (req, res) => {
    const docKey = String(req.body?.docKey ?? '').trim();
    if (!docKey) {
      res.status(400).json({ ok: false, error: 'docKey is required' });
      return;
    }
    const fromId = req.body?.fromId != null ? Number(req.body.fromId) : undefined;
    const toId = req.body?.toId != null ? Number(req.body.toId) : undefined;
    const from = fromId != null ? store.getDocSnapshot(fromId) : undefined;
    const to = toId != null ? store.getDocSnapshot(toId) : undefined;
    if (!from || !to || from.doc_key !== docKey || to.doc_key !== docKey) {
      res.status(404).json({ ok: false, error: 'snapshot not found for this document' });
      return;
    }
    const segments = diffTexts(from.content, to.content);
    res.json({
      ok: true,
      segments,
      stats: diffStats(segments),
      from: { id: from.id, origin: from.origin, reason: from.reason, created_at: from.created_at },
      to: { id: to.id, origin: to.origin, reason: to.reason, created_at: to.created_at },
      by: to.origin === 'ai' ? 'ai' : 'human',
    });
  }));

  /**
   * Full attribution timeline. Pairs adjacent snapshots and diffs each hop; the
   * later snapshot's origin decides who made that change. A `pre-ai` snapshot is
   * the author's hand between two AI writes, so its hop is attributed to human.
   * If `currentText` is given and differs from the newest snapshot, the final hop
   * is the author's uncommitted hand (red in the UI).
   */
  app.post('/api/snapshots/timeline', wrap(async (req, res) => {
    const docKey = String(req.body?.docKey ?? '').trim();
    if (!docKey) {
      res.status(400).json({ ok: false, error: 'docKey is required' });
      return;
    }
    const all = store.listDocSnapshots(docKey, 500).slice().reverse(); // oldest first
    const currentText = req.body?.currentText != null ? String(req.body.currentText) : undefined;
    const changes: Array<Record<string, unknown>> = [];
    for (let i = 1; i < all.length; i++) {
      const from = all[i - 1];
      const to = all[i];
      if (from.hash === to.hash) continue;
      const segments = diffTexts(from.content, to.content);
      const by = to.origin === 'ai' ? 'ai' : 'human';
      changes.push({
        fromId: from.id, toId: to.id, by,
        reason: to.reason,
        created_at: to.created_at,
        segments,
        stats: diffStats(segments),
      });
    }
    if (currentText != null && all.length) {
      const last = all[all.length - 1];
      if (fileHash(currentText) !== last.hash) {
        const segments = diffTexts(last.content, currentText);
        changes.push({
          fromId: last.id, toId: null, by: 'human',
          reason: 'live',
          created_at: '',
          segments,
          stats: diffStats(segments),
        });
      }
    }
    res.json({
      ok: true,
      changes: changes.slice(-40),
      baselineId: all[0]?.id ?? null,
      snapshotCount: all.length,
    });
  }));

  // ── Style memory ──────────────────────────────────────────────────────────
  // Documents the author's wording habits per document type. Kept out of the
  // evidence/libraries tables on purpose (see style_memories schema comment).
  const STYLE_CATEGORIES: StyleCategory[] = ['term', 'banned', 'sentence', 'example'];

  app.get('/api/style-memories', wrap(async (req, res) => {
    const docType = typeof req.query.docType === 'string' ? req.query.docType : undefined;
    const categoryRaw = typeof req.query.category === 'string' ? req.query.category : undefined;
    const category = STYLE_CATEGORIES.find((c) => c === categoryRaw);
    res.json({
      ok: true,
      types: store.listStyleDocTypes(),
      entries: store.listStyleMemories(docType, category),
    });
  }));

  /** Learn rules from one approved manuscript, folded into a document type. */
  app.post('/api/style-memories/learn', wrap(async (req, res) => {
    const docType = String(req.body?.docType ?? '').trim();
    if (!docType) throw new HttpError(400, '缺少 docType（文稿类型）');
    const text = String(req.body?.text ?? '');
    if (text.trim().length < 120) throw new HttpError(400, '成稿太短，至少需要 120 字才能提取风格');
    const label = String(req.body?.label ?? '').slice(0, 120);
    const learned = learnFromDraft(text, label);
    let written = 0;
    for (const entry of learned) {
      if (store.upsertStyleMemory({
        docType, category: entry.category, surface: entry.surface, value: entry.value,
        source: entry.source, sourceLabel: entry.sourceLabel, weight: entry.weight,
      })) written++;
    }
    res.json({ ok: true, docType, learned: learned.length, written, sample: learned.slice(0, 8) });
  }));

  /** Learn from the author's own edits (P0-2 timeline hops where by === 'human'). */
  app.post('/api/style-memories/learn-edits', wrap(async (req, res) => {
    const docType = String(req.body?.docType ?? '').trim();
    if (!docType) throw new HttpError(400, '缺少 docType（文稿类型）');
    const changes = Array.isArray(req.body?.changes) ? req.body.changes : [];
    const label = String(req.body?.label ?? '').slice(0, 120);
    const learned = learnFromDiffs(changes, label);
    let written = 0;
    for (const entry of learned) {
      if (store.upsertStyleMemory({
        docType, category: entry.category, surface: entry.surface, value: entry.value,
        source: entry.source, sourceLabel: entry.sourceLabel, weight: entry.weight,
      })) written++;
    }
    res.json({ ok: true, docType, learned: learned.length, written, sample: learned.slice(0, 8) });
  }));

  /** Hand-enter or correct one rule. Manual rules outrank auto-learned ones. */
  app.post('/api/style-memories', wrap(async (req, res) => {
    const docType = String(req.body?.docType ?? '').trim();
    const category = STYLE_CATEGORIES.find((c) => c === req.body?.category);
    const surface = String(req.body?.surface ?? '').trim();
    if (!docType || !category || !surface) {
      throw new HttpError(400, '需要 docType、category（term/banned/sentence/example）与 surface');
    }
    const entry = store.upsertStyleMemory({
      docType, category, surface,
      value: String(req.body?.value ?? ''),
      source: 'manual',
      sourceLabel: String(req.body?.label ?? '手工维护').slice(0, 120),
      weight: 5,
    });
    if (!entry) throw new HttpError(400, '无法保存该词条');
    res.json({ ok: true, entry });
  }));

  app.delete('/api/style-memories/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, '无效的 id');
    res.json({ ok: true, deleted: store.deleteStyleMemory(id) });
  }));

  /** Compact brief for injection. Advisory by contract — never an instruction to rewrite. */
  app.post('/api/style-memories/brief', wrap(async (req, res) => {
    const docType = String(req.body?.docType ?? '').trim();
    if (!docType) { res.json({ ok: true, docType: '', brief: { text: '', empty: true }, entries: 0 }); return; }
    const entries = store.listStyleMemories(docType);
    const brief = buildStyleBrief(entries);
    res.json({ ok: true, docType, brief, entries: entries.length });
  }));

  app.post('/api/client-log', wrap(async (req, res) => {
    const target = process.env.EVIDENCE_WRITER_ADDIN_LOG;
    if (target) {
      const entry = JSON.stringify({
        at: new Date().toISOString(),
        kind: String(req.body?.kind ?? 'info').slice(0, 40),
        message: String(req.body?.message ?? '').slice(0, 2000),
        detail: typeof req.body?.detail === 'string' ? req.body.detail.slice(0, 4000) : undefined,
      });
      appendFile(target, `${entry}\n`, () => undefined);
    }
    res.json({ ok: true });
  }));

  app.get('/api/projects', wrap(async (_req, res) => {
    res.json({ ok: true, projects: store.listProjects() });
  }));

  app.post('/api/projects', wrap(async (req, res) => {
    const title = String(req.body?.title ?? '').trim() || '未命名项目';
    const draft = store.createDraft(title, String(req.body?.content ?? ''));
    const project = store.getProject(draft.id)!;
    res.json({ ok: true, project });
  }));

  /**
   * Resolve the project bound to a Word document.
   *
   * The add-in knows only the open file's name and path — never a draft id. With
   * `create=false` this is a pure lookup so the pane can show "已关联 / 未关联"
   * without silently creating empty projects just because someone opened Word.
   */
  app.post('/api/projects/resolve', wrap(async (req, res) => {
    const sourcePath = String(req.body?.sourcePath ?? '').trim();
    const title = String(req.body?.title ?? '').trim();
    const create = req.body?.create === true;
    if (!sourcePath && !title) {
      res.status(400).json({ ok: false, error: '请提供文档路径或标题' });
      return;
    }

    if (sourcePath) {
      const bound = (store.listProjects(500)).find((project) => project.sourcePath === sourcePath);
      if (bound) { res.json({ ok: true, project: bound, created: false }); return; }
      // A path that is not bound means the document is not part of any project.
      // Falling through to a title match here would re-attach a document the user
      // just detached, so a pure lookup stops at the bound-path test.
      if (!create) { res.json({ ok: true, project: null, created: false }); return; }
    } else if (!create) {
      // No path and no willingness to create: the most a lookup can do is report
      // a same-titled project so the pane can offer it.
      const byTitleOnly = title ? store.findProjectByTitle(title) : undefined;
      res.json({ ok: true, project: byTitleOnly ?? null, created: false });
      return;
    }

    const byTitle = title ? store.findProjectByTitle(title) : undefined;
    if (byTitle) {
      // Adopt the document into an existing same-named project instead of
      // creating a duplicate: the user already made it in the web UI.
      if (sourcePath && !byTitle.sourcePath) {
        store.attachProjectSource(byTitle.id, sourcePath);
        res.json({ ok: true, project: store.getProject(byTitle.id)!, created: false });
        return;
      }
      res.json({ ok: true, project: byTitle, created: false });
      return;
    }

    const project = store.findOrCreateProjectForSource(sourcePath, title || '未命名项目');
    res.json({ ok: true, project, created: true });
  }));

  /** Detach the open document. The project and its uploaded materials stay in the web UI. */
  app.post('/api/projects/detach', wrap(async (req, res) => {
    const draftId = Number(req.body?.draftId ?? 0);
    if (!store.getProject(draftId)) {
      res.status(404).json({ ok: false, error: '项目不存在' });
      return;
    }
    store.detachProjectSource(draftId);
    res.json({ ok: true, project: store.getProject(draftId) });
  }));

  /** Uploaded documents become projects, with the source indexed into their bound library. */
  app.post('/api/projects/import', wrap(async (req, res) => {
    const saved = saveUploadedFiles(req.body?.files);
    const indexSource = req.body?.indexSource !== false;
    const items: Array<Record<string, unknown>> = [];
    for (let i = 0; i < saved.paths.length; i += 1) {
      const path = saved.paths[i];
      try {
        const parsed = await parseDocument(config, path);
        // Keep the user-facing name intact (「」《》 etc.); only the disk copy was sanitized.
        const originalName = saved.names[i] ?? parsed.title;
        const title = originalName.replace(/\.(pdf|docx|md|markdown|txt)$/i, '');
        const sourceHash = fileHash(parsed.text);
        const draft = store.createDraft(title, parsed.bodyHtml, { path, hash: sourceHash });
        const library = store.ensureProjectLibrary(draft.id);
        let indexed = false;
        let warning = '';
        if (indexSource) {
          try {
            await importOne(
              library.id,
              parsed.kind === 'pdf' ? 'pdf' : 'text',
              parsed.path,
              parsed.title,
              parsed.text,
            );
            indexed = true;
          } catch (error) {
            warning = `已创建项目，但原文索引失败：${error instanceof Error ? error.message : String(error)}`;
          }
        }
        items.push({ ok: true, project: store.getProject(draft.id)!, indexed, warning });
      } catch (error) {
        items.push({ ok: false, name: path.split(/[\\/]/).pop() ?? path, error: error instanceof Error ? error.message : String(error) });
      }
    }
    res.json({
      ok: items.some((item) => item.ok),
      directory: saved.directory,
      items,
      created: items.filter((item) => item.ok).length,
    });
  }));

  app.get('/api/projects/:id', wrap(async (req, res) => {
    const project = store.getProject(Number(req.params.id));
    if (!project) {
      res.status(404).json({ ok: false, error: `Project ${req.params.id} not found` });
      return;
    }
    res.json({ ok: true, project });
  }));

  app.patch('/api/projects/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    const title = String(req.body?.title ?? '').trim();
    if (!title) {
      res.status(400).json({ ok: false, error: '项目名不能为空' });
      return;
    }
    const draft = store.getDraft(id);
    if (!draft) {
      res.status(404).json({ ok: false, error: `Project ${id} not found` });
      return;
    }
    store.updateDraft(id, draft.content, title);
    res.json({ ok: true, project: store.getProject(id)! });
  }));

  app.delete('/api/projects/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!store.deleteDraft(id)) {
      res.status(404).json({ ok: false, error: `Project ${id} not found` });
      return;
    }
    res.json({ ok: true });
  }));

  app.get('/api/cards', wrap(async (req, res) => {
    const draftId = req.query.draftId ? Number(req.query.draftId) : undefined;
    // Return every located card, including self-referential ones: whether a
    // passage can be trusted is the author's call, not the server's. The UI
    // marks self-citations and sorts them last instead of hiding them.
    // Ordered strongest-first so a reload keeps the same reading order.
    const cards = store.listEvidenceCardsWithStatus(draftId)
      .map(cardView)
      .sort((a, b) => (b.relevance ?? 0) - (a.relevance ?? 0)
        || Number(Boolean(a.lowRelevance)) - Number(Boolean(b.lowRelevance))
        || Number(Boolean(a.selfReference)) - Number(Boolean(b.selfReference)));
    res.json({ ok: true, cards });
  }));

  app.post('/api/cards/:id/suggestion', wrap(async (req, res) => {
    const cardId = Number(req.params.id);
    const status = String(req.body?.status ?? '');
    const card = store.getEvidenceCard(cardId);
    if (!card) {
      res.status(404).json({ ok: false, error: `Evidence card ${req.params.id} not found` });
      return;
    }
    if (status !== 'accepted' && status !== 'dismissed' && status !== 'pending') {
      res.status(400).json({ ok: false, error: 'status must be accepted, dismissed or pending' });
      return;
    }
    const updated = store.setSuggestionStatus(cardId, status);
    const withStatus = updated
      ? store.listEvidenceCardsWithStatus().find((item) => item.id === cardId)
      : undefined;
    res.json({ ok: true, card: withStatus ? cardView(withStatus) : null });
  }));

  app.post('/api/export/docx', wrap(async (req, res) => {
    const draftId = Number(req.body?.draftId);
    const draft = Number.isInteger(draftId) ? store.getDraft(draftId) : undefined;
    if (!draft) {
      res.status(404).json({ ok: false, error: `Draft ${req.body?.draftId ?? ''} not found` });
      return;
    }
    const redact = req.body?.redact === true;
    const redactTerms: string[] = Array.isArray(req.body?.redactTerms)
      ? req.body.redactTerms.filter((term: unknown) => typeof term === 'string').slice(0, 100)
      : [];
    const mode = req.body?.mode === 'rebuild' ? 'rebuild' : 'fidelity';

    // Fidelity mode reuses the uploaded DOCX as the template so the original
    // fonts/tables/headers/sections survive; only paragraph wording is rewritten.
    const fidelity = mode === 'fidelity'
      ? buildFidelityDocx(draft, { redact, redactTerms })
      : null;

    let buffer: Buffer;
    if (fidelity) {
      buffer = fidelity.buffer;
      res.setHeader('X-Evidence-Writer-Fidelity', encodeURIComponent(JSON.stringify(fidelity.report)));
    } else {
      buffer = await buildDocx(draft, store.listEvidenceCardsWithStatus(draft.id), {
        includeEvidence: req.body?.includeEvidence !== false,
        redact,
        redactTerms,
        title: typeof req.body?.title === 'string' ? req.body.title : draft.title,
        layout: config.exportLayout,
        imageResolver: (src: string) => {
          const match = /^\/api\/image\/([A-Za-z0-9._-]+)$/.exec(src);
          if (!match) return null;
          const image = readImage(config, match[1]);
          if (!image) return null;
          const type = image.mime.replace('image/', '').replace('jpeg', 'jpg');
          return { data: new Uint8Array(image.buffer), type };
        },
      });
      res.setHeader('X-Evidence-Writer-Fidelity', encodeURIComponent(JSON.stringify({
        mode: 'rebuild',
        reason: mode === 'fidelity'
          ? '原 DOCX 不可用，已按导出版式设置重建'
          : '用户选择重建模式',
      })));
    }
    store.markDraftExported(draft.id);
    const filename = encodeURIComponent(`${draft.title || 'draft'}.docx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
    res.send(buffer);
  }));

  /** Evidence cards as a stand-alone DOCX, so fidelity exports keep the body layout pristine. */
  app.post('/api/export/evidence-docx', wrap(async (req, res) => {
    const draftId = Number(req.body?.draftId);
    const draft = Number.isInteger(draftId) ? store.getDraft(draftId) : undefined;
    if (!draft) {
      res.status(404).json({ ok: false, error: `Draft ${req.body?.draftId ?? ''} not found` });
      return;
    }
    const redact = req.body?.redact === true;
    const redactTerms: string[] = Array.isArray(req.body?.redactTerms)
      ? req.body.redactTerms.filter((term: unknown) => typeof term === 'string').slice(0, 100)
      : [];
    const buffer = await buildDocx(draft, store.listEvidenceCardsWithStatus(draft.id), {
      includeEvidence: true,
      evidenceOnly: true,
      redact,
      redactTerms,
      layout: config.exportLayout,
    });
    const filename = encodeURIComponent(`${draft.title || 'draft'}-证据清单.docx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
    res.send(buffer);
  }));

  app.get('/api/export-layout', wrap(async (_req, res) => {
    res.json({ ok: true, ...publicExportLayout(config) });
  }));

  app.put('/api/export-layout', wrap(async (req, res) => {
    const layout = saveRuntimeExportLayout(config, req.body?.layout ?? req.body);
    res.json({ ok: true, layout, configuredInUi: true });
  }));

  app.get('/api/web-search', wrap(async (_req, res) => {
    res.json({ ok: true, ...publicWebConfig(config) });
  }));

  app.put('/api/web-search', wrap(async (req, res) => {
    const patch: Partial<WebSearchConfig> = {};
    if (typeof req.body?.enabled === 'boolean') patch.enabled = req.body.enabled;
    if (req.body?.provider !== undefined) patch.provider = normalizeProvider(req.body.provider);
    if (typeof req.body?.apiKey === 'string') patch.apiKey = req.body.apiKey;
    if (req.body?.timeoutMs !== undefined) patch.timeoutMs = Number(req.body.timeoutMs);
    if (req.body?.maxResults !== undefined) patch.maxResults = Number(req.body.maxResults);
    saveRuntimeWeb(config, patch);
    res.json({ ok: true, ...publicWebConfig(config), message: '已保存，无需重启' });
  }));

  app.get('/api/retrieval', wrap(async (_req, res) => {
    res.json({ ok: true, ...publicRetrievalConfig(config) });
  }));

  app.put('/api/retrieval', wrap(async (req, res) => {
    const tierOrder = saveRuntimeRetrieval(config, req.body?.tierOrder);
    res.json({ ok: true, tierOrder, message: '核查顺序已保存，无需重启' });
  }));

  app.get('/api/semantic', wrap(async (_req, res) => {
    const pub = publicSemanticConfig(config);
    const status = embeddingStatus(config);
    const rerank = rerankStatus(config);
    const stats = store.embeddingStats(status.key);
    res.json({
      ok: true,
      ...pub,
      ...status,
      ...stats,
      stats,
      dim: store.embeddingDim(status.key) ?? EMBEDDING_DIM,
      rerankStatus: rerank,
      /** Parallel index copies left over from earlier models; surfaced so they can be cleaned. */
      keys: store.embeddingKeys(),
    });
  }));

  app.put('/api/semantic', wrap(async (req, res) => {
    const patch = (req.body ?? {}) as Record<string, unknown>;
    const next = saveRuntimeSemantic(config, patch);
    const status = embeddingStatus(config);
    res.json({
      ok: true,
      ...next,
      key: status.key,
      message: !next.enabled
        ? '语义检索已关闭，核查仍使用字面检索'
        : status.provider === 'remote'
          ? `语义检索已启用，向量由本机服务 ${status.baseUrl}（${status.remoteModel || 'bge-m3'}）计算；索引需重新构建`
          : '语义检索已启用；首次使用会下载量化中文模型（经 hf-mirror），请稍候',
    });
  }));

  // Build/backfill the vector index on demand so the first verification is fast.
  app.post('/api/semantic/index', wrap(async (_req, res) => {
    if (config.semantic?.enabled !== true) {
      res.status(400).json({ ok: false, error: '请先启用语义检索' });
      return;
    }
    const { resolveEmbeddingRuntime, passageEmbedText, embedTexts } = await import('../embedding.js');
    // Build with the same runtime retrieval will use, so a degraded service does
    // not leave the index keyed to a model that is no longer serving queries.
    const runtime = await resolveEmbeddingRuntime(config);
    if (!runtime) {
      res.status(503).json({
        ok: false,
        error: '向量服务不可用，且当前配置禁止进程内模型回退（内网低内存模式）。请启动向量服务后重试。',
      });
      return;
    }
    const key = runtime.key;
    try {
      const rows = store.db.prepare(`
        SELECT p.id, d.title, p.heading, p.text FROM passages p
        JOIN documents d ON d.id = p.document_id
        WHERE length(trim(p.text)) >= 8
      `).all() as Array<{ id: number; title: string; heading: string; text: string }>;
      const indexed = new Set(store.indexedEmbeddingIds(key));
      const missing = rows.filter((row) => !indexed.has(row.id));
      const BATCH = 32;
      let done = 0;
      for (let i = 0; i < missing.length; i += BATCH) {
        const chunk = missing.slice(i, i + BATCH);
        const vectors = await embedTexts(
          chunk.map((row) => passageEmbedText(row.title, row.heading, row.text)),
          config,
          'passage',
          runtime,
        );
        for (let j = 0; j < chunk.length; j += 1) {
          if (vectors[j]) { store.writeEmbedding(chunk[j].id, key, vectors[j]!); done += 1; }
        }
      }
      // Only the active key can ever be queried again; other keys are dead weight
      // left behind by model/version switches.
      const pruned = store.pruneEmbeddings(key);
      const stats = store.embeddingStats(key);
      res.json({
        ok: true,
        built: done,
        pruned,
        key,
        ...stats,
        message: `向量索引已更新，新增 ${done} 条${pruned ? `，清理失效向量 ${pruned} 条` : ''}`,
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: `索引构建失败：${String(error)}（本地模型需能访问 hf-mirror.com；远端服务需已启动）` });
    }
  }));

  app.post('/api/web-search/test', wrap(async (req, res) => {
    const query = String(req.body?.query ?? '').trim() || '证据核查 测试';
    const base = config.web ?? defaultWebSearchConfig();
    // Apply UI choices for the duration of the test only; never persist them.
    // This lets the user preview a provider/key before saving it.
    const probe: WebSearchConfig = {
      ...base,
      enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : base.enabled,
      provider: req.body?.provider !== undefined ? normalizeProvider(req.body.provider) : base.provider,
      maxResults: Number.isFinite(req.body?.maxResults) ? Number(req.body.maxResults) : base.maxResults,
      apiKey: typeof req.body?.apiKey === 'string' && req.body.apiKey.trim()
        ? req.body.apiKey.trim()
        : base.apiKey,
    };
    const result = await searchWeb(probe, query, 3);
    res.json({ ok: true, hits: result.hits, warning: result.warning ?? '' });
  }));

  app.get('/api/model', wrap(async (_req, res) => {
    const status = checkModelConfig(config);
    const probe = status.available ? await probeModels(config) : null;
    res.json({
      ok: true,
      baseUrl: status.endpoint,
      model: status.model,
      apiKeySet: Boolean(config.model.apiKey),
      configuredInUi: existsSync(runtimeModelPath(config)),
      probe,
    });
  }));

  app.put('/api/model', wrap(async (req, res) => {
    const patch: Partial<AppConfig['model']> = {};
    for (const key of ['baseUrl', 'apiKey', 'model', 'timeoutMs', 'maxRetries'] as const) {
      if (req.body?.[key] !== undefined) {
        (patch as Record<string, unknown>)[key] = req.body[key];
      }
    }
    const model = saveRuntimeModel(config, patch);
    res.json({
      ok: true,
      baseUrl: model.baseUrl,
      model: model.model,
      apiKeySet: Boolean(model.apiKey),
      message: 'Saved. Restart is not required.',
    });
  }));

  app.get('/api/pdf/:docId', wrap(async (req, res) => {
    const doc = store.getDocument(Number(req.params.docId));
    if (!doc) {
      res.status(404).json({ ok: false, error: 'Document not found' });
      return;
    }
    if (!existsSync(doc.path)) {
      res.status(404).json({ ok: false, error: `PDF no longer exists: ${doc.path}` });
      return;
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(doc.title)}.pdf"`);
    res.sendFile(doc.path);
  }));

  /**
   * Rebuild one document's index with the current chunker and re-point its cards.
   * Needed for documents imported before the offset basis was stored: their passages
   * carry offsets that no stored string reproduces.
   */
  app.post('/api/documents/:docId/rebuild', wrap(async (req, res) => {
    const doc = store.getDocument(Number(req.params.docId));
    if (!doc) {
      res.status(404).json({ ok: false, error: 'Document not found' });
      return;
    }
    const result = await rebuildDocumentIndex(config, store, doc.id);
    if ('error' in result) {
      res.status(409).json({ ok: false, error: result.error });
      return;
    }
    res.json({ ok: true, ...result, message: `已重建 ${result.chunks} 个段落，重定位 ${result.relocated} 条引文` });
  }));

  app.post('/api/documents/rebuild-legacy', wrap(async (_req, res) => {
    const results = await rebuildLegacyDocuments(config, store);
    res.json({
      ok: true,
      documents: results,
      message: results.length ? `已重建 ${results.length} 个旧版文档` : '没有需要重建的文档',
    });
  }));

  /** Age out caches that otherwise only ever grow. Safe to call at any time. */
  app.post('/api/maintenance/prune', wrap(async (req, res) => {
    const days = req.body?.days ?? {};
    const result = store.pruneStale({
      snippets: Number.isFinite(days.snippets) ? Number(days.snippets) : 30,
      cache: Number.isFinite(days.cache) ? Number(days.cache) : 14,
      usage: Number.isFinite(days.usage) ? Number(days.usage) : 400,
    });
    res.json({
      ok: true,
      ...result,
      message: `已清理联网片段 ${result.snippets} 条、核验缓存 ${result.cache} 条、用量记录 ${result.usage} 条`,
    });
  }));

  app.get('/api/pdf-map/:docId', wrap(async (req, res) => {
    const doc = store.getDocument(Number(req.params.docId));
    if (!doc) {
      res.status(404).json({ ok: false, error: 'Document not found' });
      return;
    }
    // Baseline is the stored content_text, i.e. exactly the string passage offsets
    // were measured against. Re-extracting the PDF here used to produce offsets from
    // RAW page text, so every normalized/OCR'd document drifted and the highlight
    // needle derived from those offsets was garbage.
    let content = store.getDocumentContent(doc.id);
    if (!content || !content.text) {
      content = await backfillDocumentContent(config, store, doc);
    }
    if (!content) {
      res.status(409).json({
        ok: false,
        error: `该文档建立于旧版本、缺少索引全文，且无法重新解析：${doc.path}。请重新导入后再查看原文。`,
      });
      return;
    }

    // Blocks are only needed for drawing highlight boxes; they come from a bounded
    // cache so opening five cards in a row does not re-run PyMuPDF five times.
    let layout: { pageCount: number; blocks: Map<number, PdfBlock[]> } | null = null;
    if (existsSync(doc.path)) {
      layout = await getPageLayout(config, doc.id, doc.path, doc.file_hash);
    }

    const pages = content.pageMap.map((span) => ({
      page: span.page,
      offsetStart: span.offsetStart,
      offsetEnd: span.offsetEnd,
      text: content.text.slice(span.offsetStart, span.offsetEnd),
      blocks: layout?.blocks.get(span.page) ?? [],
    }));
    res.json({
      ok: true,
      docId: doc.id,
      pageCount: layout?.pageCount ?? content.pageMap.length,
      pages,
    });
  }));

  app.post('/api/image/upload', wrap(async (req, res) => {
    const dataUrl = typeof req.body?.dataUrl === 'string' ? req.body.dataUrl : '';
    if (!dataUrl) {
      res.status(400).json({ ok: false, error: 'Missing dataUrl' });
      return;
    }
    try {
      const result = saveImage(config, dataUrl, typeof req.body?.name === 'string' ? req.body.name : undefined);
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({ ok: false, error: (error as Error).message });
    }
  }));

  app.get('/api/image/:id', (req, res) => {
    const image = readImage(config, String(req.params.id));
    if (!image) {
      res.status(404).json({ ok: false, error: 'Image not found' });
      return;
    }
    res.setHeader('Content-Type', image.mime);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(image.buffer);
  });

  app.post('/api/ocr', wrap(async (req, res) => {
    const image = typeof req.body?.image === 'string' ? req.body.image : '';
    if (!image) {
      res.status(400).json({ ok: false, error: 'Missing image' });
      return;
    }
    const raw = req.body?.rect as Record<string, unknown> | undefined;
    const rect: OcrRect | undefined = raw
      && Number.isFinite(raw.x) && Number.isFinite(raw.y)
      && Number.isFinite(raw.w) && Number.isFinite(raw.h)
      ? { x: Number(raw.x), y: Number(raw.y), w: Number(raw.w), h: Number(raw.h) }
      : undefined;
    try {
      const result = await recognizeImage(image, rect);
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({ ok: false, error: (error as Error).message });
    }
  }));

  if (options.addinDir) {
    app.use('/word-addin', express.static(options.addinDir));
    // The add-in is a first-class client, not a sub-page of the management UI.
    // When only the add-in is built, `/` has nothing to serve: send the user to
    // the pane instead of failing with ENOENT.
    if (!options.staticDir) {
      app.get('/', (_req, res) => res.redirect('/word-addin/taskpane.html'));
    }
  }

  if (options.staticDir) {
    app.use(express.static(options.staticDir));
    app.use((req, res, next) => {
      if (req.method === 'GET' && !req.path.startsWith('/api/') && !req.path.includes('.')) {
        res.sendFile(join(options.staticDir!, 'index.html'));
        return;
      }
      next();
    });
  }

  app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const status = (error as HttpError).status;
    if (typeof status === 'number' && status >= 400 && status < 600) {
      res.status(status).json({ ok: false, error: error.message });
      return;
    }
    // Invalid arguments are the caller's fault, not a server fault. Reporting them as
    // 500 buried the real reason ("query 不能为空") under a generic message.
    if (error instanceof ZodError) {
      const detail = error.issues
        .map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`)
        .join('；');
      res.status(400).json({ ok: false, error: `参数不合法（${detail}）` });
      return;
    }
    // Anything unclassified is a server-side fault: log the detail, return nothing
    // that exposes local paths, stack frames or upstream credentials to the caller.
    console.error('[api] unhandled error:', error);
    res.status(500).json({ ok: false, error: '服务端处理失败，请查看服务日志后重试' });
  });

  return app;
}

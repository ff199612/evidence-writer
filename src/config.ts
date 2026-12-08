import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  defaultWebSearchConfig,
  normalizeProvider,
  type WebSearchConfig,
} from './web-search.js';
import {
  DEFAULT_TIER_ORDER,
  normalizeTierOrder,
  type RetrievalTier,
} from './retrieval.js';
import {
  defaultExportLayout,
  normalizeLayout,
  type ExportLayout,
} from './export-layout.js';

export interface AppConfig {
  dataDir: string;
  dbPath: string;
  sag: {
    cliPath: string;
    directory: string;
    mode: 'auto' | 'semantic' | 'literal';
    timeoutMs: number;
    /** When true (default), SAG is reached only through its MCP source; the standalone CLI tier is disabled. */
    mcpOnly: boolean;
  };
  pdf: {
    pythonPath: string;
    timeoutMs: number;
  };
  model: {
    baseUrl: string;
    apiKey: string;
    model: string;
    timeoutMs: number;
    maxRetries: number;
    /** Reasoning effort for providers that expose it (e.g. DeepSeek-V4); omitted for others. */
    reasoningEffort?: 'low' | 'medium' | 'high' | 'max';
  };
  /** 0 means unlimited. Local quota replaces Flowing's paid-capacity shell without billing. */
  usage?: {
    monthlyTokenQuota: number;
  };
  /** Lowest-priority evidence tier. Off by default so no manuscript text leaves the machine silently. */
  web: WebSearchConfig;
  /** User-configurable evidence-tier priority order. SAG stays an independent dimension. Optional for backward compatibility. */
  retrieval?: { tierOrder: RetrievalTier[] };
  /** Semantic (vector) retrieval. Off by default; no model download until enabled. */
  semantic?: SemanticConfig;
  /** DOCX export layout used when no original file is available. Optional for backward compatibility. */
  exportLayout?: ExportLayout;
}

export function runtimeExportLayoutPath(config: AppConfig): string {
  return join(config.dataDir, 'export-layout.json');
}

/** UI-saved export layout overrides the built-in preset; invalid fields are repaired. */
export function loadRuntimeExportLayout(config: AppConfig): void {
  const path = runtimeExportLayoutPath(config);
  if (!existsSync(path)) return;
  try {
    config.exportLayout = normalizeLayout(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    // A broken config file must never prevent the server from starting.
  }
}

export function saveRuntimeExportLayout(config: AppConfig, value: unknown): ExportLayout {
  const next = normalizeLayout(value);
  writePrivateJson(runtimeExportLayoutPath(config), next);
  config.exportLayout = next;
  return next;
}

export function publicExportLayout(config: AppConfig): { layout: ExportLayout; configuredInUi: boolean } {
  return {
    layout: config.exportLayout ?? defaultExportLayout(),
    configuredInUi: existsSync(runtimeExportLayoutPath(config)),
  };
}

export function runtimeRetrievalPath(config: AppConfig): string {
  return join(config.dataDir, 'retrieval.json');
}

/** UI-saved tier order overrides the default; invalid/duplicate tiers are repaired. */
export function loadRuntimeRetrieval(config: AppConfig): void {
  const path = runtimeRetrievalPath(config);
  if (!existsSync(path)) return;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8')) as { tierOrder?: unknown };
    config.retrieval = { tierOrder: normalizeTierOrder(saved.tierOrder) };
  } catch {
    // A broken config file must never prevent the server from starting.
  }
}

export function saveRuntimeRetrieval(config: AppConfig, tierOrder: unknown): RetrievalTier[] {
  const next = normalizeTierOrder(tierOrder);
  writePrivateJson(runtimeRetrievalPath(config), { tierOrder: next });
  config.retrieval = { tierOrder: next };
  return next;
}

export function publicRetrievalConfig(config: AppConfig): { tierOrder: RetrievalTier[]; configuredInUi: boolean } {
  return {
    tierOrder: [...(config.retrieval?.tierOrder ?? DEFAULT_TIER_ORDER)],
    configuredInUi: existsSync(runtimeRetrievalPath(config)),
  };
}

/** Kept here (not imported from embedding.ts) to avoid a config→embedding cycle. */
const DEFAULT_SEMANTIC_MODEL = 'Xenova/bge-small-zh-v1.5';

export type SemanticProviderKind = 'local' | 'remote';

export interface SemanticRerankConfig {
  enabled: boolean;
  /** local = in-process cross-encoder, remote = TEI-compatible POST /rerank. */
  provider?: SemanticProviderKind;
  model?: string;
  baseUrl?: string;
  remoteModel?: string;
  apiKey?: string;
}

export interface SemanticConfig {
  enabled: boolean;
  /** transformers.js model id used by the in-process provider. */
  model: string;
  /** local = in-process model, remote = OpenAI-compatible service on this machine. */
  provider?: SemanticProviderKind;
  /** e.g. http://127.0.0.1:11434 — only used when provider=remote. */
  baseUrl?: string;
  /** Model name the remote service knows, e.g. bge-m3. */
  remoteModel?: string;
  apiKey?: string;
  rerank?: SemanticRerankConfig;
  /**
   * When the remote vector service is down, fall back to the in-process model.
   * Set to false on memory-constrained machines (8 GB intranet boxes): the fallback
   * loads a 300–500 MB model into Node and needs HuggingFace access, which an
   * air-gapped host usually has neither of. Semantic recall then degrades to
   * keyword + clause + rewritten queries instead of silently eating the RAM.
   * Defaults to true.
   */
  allowLocalFallback?: boolean;
}

/** Timestamp/config files may hold provider keys: keep them private to the account. */
function writePrivateJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  // Windows ignores the mode on create; chmod is a no-op there but correct on POSIX
  // and also tightens an existing file that was written with default permissions.
  try {
    chmodSync(path, 0o600);
  } catch {
    // best effort
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseRerank(value: unknown): SemanticRerankConfig | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  return {
    enabled: raw.enabled === true,
    provider: raw.provider === 'remote' ? 'remote' : 'local',
    model: optionalString(raw.model),
    baseUrl: optionalString(raw.baseUrl),
    remoteModel: optionalString(raw.remoteModel),
    apiKey: optionalString(raw.apiKey),
  };
}

export function runtimeSemanticPath(config: AppConfig): string {
  return join(config.dataDir, 'semantic.json');
}

/** Semantic retrieval is opt-in; a broken config file never blocks startup. */
export function loadRuntimeSemantic(config: AppConfig): void {
  const path = runtimeSemanticPath(config);
  if (!existsSync(path)) return;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    // An explicit environment setting always wins over the saved file, so an
    // intranet host can be locked down without editing its data directory.
    const envForced = process.env.EMBED_ALLOW_LOCAL_FALLBACK !== undefined
      ? process.env.EMBED_ALLOW_LOCAL_FALLBACK.toLowerCase() !== 'false'
      : (process.env.EVIDENCE_WRITER_PROFILE ?? '').toLowerCase() === 'intranet'
        ? false
        : undefined;
    config.semantic = {
      enabled: saved.enabled === true,
      model: typeof saved.model === 'string' && saved.model.trim() ? saved.model.trim() : DEFAULT_SEMANTIC_MODEL,
      provider: saved.provider === 'remote' ? 'remote' : 'local',
      baseUrl: optionalString(saved.baseUrl),
      remoteModel: optionalString(saved.remoteModel),
      apiKey: optionalString(saved.apiKey),
      rerank: parseRerank(saved.rerank),
      allowLocalFallback: envForced ?? (saved.allowLocalFallback === false ? false : true),
    };
  } catch {
    // ignore malformed config
  }
}

/** Merge a partial patch into the persisted semantic config. Unknown keys are ignored. */
export function saveRuntimeSemantic(config: AppConfig, patch: Record<string, unknown>): SemanticConfig {
  const current = config.semantic ?? { enabled: false, model: DEFAULT_SEMANTIC_MODEL };
  const next: SemanticConfig = {
    enabled: patch.enabled === undefined ? current.enabled : patch.enabled === true,
    model: optionalString(patch.model) ?? current.model,
    provider: patch.provider === 'remote' ? 'remote' : (patch.provider === 'local' ? 'local' : (current.provider ?? 'local')),
    baseUrl: patch.baseUrl === undefined ? current.baseUrl : optionalString(patch.baseUrl),
    remoteModel: patch.remoteModel === undefined ? current.remoteModel : optionalString(patch.remoteModel),
    apiKey: patch.apiKey === undefined ? current.apiKey : optionalString(patch.apiKey),
    rerank: patch.rerank === undefined ? current.rerank : parseRerank(patch.rerank),
    allowLocalFallback: patch.allowLocalFallback === undefined
      ? (current.allowLocalFallback ?? true)
      : patch.allowLocalFallback !== false,
  };
  writePrivateJson(runtimeSemanticPath(config), next);
  config.semantic = next;
  return next;
}

export function publicSemanticConfig(config: AppConfig): {
  enabled: boolean;
  model: string;
  provider: SemanticProviderKind;
  baseUrl: string;
  remoteModel: string;
  apiKeySet: boolean;
  rerank: { enabled: boolean; provider: SemanticProviderKind; model: string; baseUrl: string; remoteModel: string; apiKeySet: boolean };
  allowLocalFallback: boolean;
  configuredInUi: boolean;
} {
  const semantic = config.semantic;
  const rerank = semantic?.rerank;
  return {
    enabled: semantic?.enabled === true,
    model: semantic?.model || DEFAULT_SEMANTIC_MODEL,
    provider: semantic?.provider === 'remote' ? 'remote' : 'local',
    baseUrl: semantic?.baseUrl ?? '',
    remoteModel: semantic?.remoteModel ?? '',
    apiKeySet: Boolean(semantic?.apiKey),
    rerank: {
      enabled: rerank?.enabled === true,
      provider: rerank?.provider === 'remote' ? 'remote' : 'local',
      model: rerank?.model ?? '',
      baseUrl: rerank?.baseUrl ?? '',
      remoteModel: rerank?.remoteModel ?? '',
      apiKeySet: Boolean(rerank?.apiKey),
    },
    allowLocalFallback: semantic?.allowLocalFallback !== false,
    configuredInUi: existsSync(runtimeSemanticPath(config)),
  };
}

function defaultDataDir(): string {
  const base = process.env.APPDATA ?? join(homedir(), '.config');
  return process.env.EVIDENCE_WRITER_DATA ?? join(base, 'evidence-writer');
}

export function runtimeModelPath(config: AppConfig): string {
  return join(config.dataDir, 'model.json');
}

export function runtimeWebPath(config: AppConfig): string {
  return join(config.dataDir, 'web-search.json');
}

/** UI-saved web search settings override environment variables. */
export function loadRuntimeWeb(config: AppConfig): void {
  const path = runtimeWebPath(config);
  if (!existsSync(path)) return;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8')) as Partial<WebSearchConfig>;
    if (typeof saved.enabled === 'boolean') config.web.enabled = saved.enabled;
    if (saved.provider !== undefined) config.web.provider = normalizeProvider(saved.provider);
    if (typeof saved.apiKey === 'string') config.web.apiKey = saved.apiKey;
    if (Number.isFinite(saved.timeoutMs)) config.web.timeoutMs = Number(saved.timeoutMs);
    if (Number.isFinite(saved.maxResults)) config.web.maxResults = Number(saved.maxResults);
  } catch {
    // A broken config file must never prevent the server from starting.
  }
}

/** Never return the API key to the UI; only whether one is configured. */
export function publicWebConfig(config: AppConfig): Omit<WebSearchConfig, 'apiKey'> & { apiKeySet: boolean; configuredInUi: boolean } {
  const { apiKey, ...rest } = config.web ?? defaultWebSearchConfig();
  // The Zhihu Open Platform secret is read from the environment and must never
  // be echoed back; only report whether one is available.
  const envZhihuKey = (process.env.ZHIHU_ACCESS_SECRET ?? '').trim();
  return {
    ...rest,
    apiKeySet: Boolean(apiKey) || Boolean(envZhihuKey),
    configuredInUi: existsSync(runtimeWebPath(config)),
  };
}

export function saveRuntimeWeb(config: AppConfig, patch: Partial<WebSearchConfig>): WebSearchConfig {
  const path = runtimeWebPath(config);
  let existing: Partial<WebSearchConfig> = {};
  if (existsSync(path)) {
    try { existing = JSON.parse(readFileSync(path, 'utf8')) as Partial<WebSearchConfig>; } catch { /* ignore */ }
  }
  const next = { ...(config.web ?? defaultWebSearchConfig()), ...existing, ...patch };
  next.provider = normalizeProvider(next.provider);
  next.timeoutMs = Math.max(2000, Math.min(Number(next.timeoutMs) || 12_000, 60_000));
  next.maxResults = Math.max(1, Math.min(Number(next.maxResults) || 6, 20));
  writePrivateJson(path, next);
  config.web = next;
  loadRuntimeWeb(config);
  return config.web;
}

/** UI-saved model settings override environment variables. */
export function loadRuntimeModel(config: AppConfig): void {
  const path = runtimeModelPath(config);
  if (!existsSync(path)) return;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8')) as Partial<AppConfig['model']>;
    for (const key of ['baseUrl', 'apiKey', 'model', 'timeoutMs', 'maxRetries', 'reasoningEffort'] as const) {
      const value = saved[key];
      if (value !== undefined && value !== null) {
        (config.model[key] as string | number) = value as string | number;
      }
    }
  } catch {
    // A broken config file must never prevent the server from starting.
  }
}

export function saveRuntimeModel(config: AppConfig, patch: Partial<AppConfig['model']>): AppConfig['model'] {
  const path = runtimeModelPath(config);
  let existing: Partial<AppConfig['model']> = {};
  if (existsSync(path)) {
    try { existing = JSON.parse(readFileSync(path, 'utf8')) as Partial<AppConfig['model']>; } catch { /* ignore */ }
  }
  const next = { ...config.model, ...existing, ...patch };
  writePrivateJson(path, next);
  loadRuntimeModel(config);
  return config.model;
}

export function loadConfig(): AppConfig {
  const dataDir = defaultDataDir();
  mkdirSync(dataDir, { recursive: true });

  const isWindows = platform() === 'win32';
  const defaultSag = isWindows
    ? join(homedir(), '.local', 'bin', 'sag.exe')
    : join(homedir(), '.local', 'bin', 'sag');

  const config: AppConfig = {
    dataDir,
    dbPath: join(dataDir, 'evidence.sqlite'),
    sag: {
      cliPath: process.env.SAG_CLI_PATH ?? defaultSag,
      // Empty = auto-detect the first ready directory from `sag list --json`.
      directory: process.env.SAG_DIRECTORY ?? '',
      mode: (['auto', 'semantic', 'literal'].includes(process.env.SAG_SEARCH_MODE ?? '')
        ? process.env.SAG_SEARCH_MODE
        : 'auto') as AppConfig['sag']['mode'],
      timeoutMs: Number(process.env.SAG_TIMEOUT_MS ?? 60_000),
      mcpOnly: (process.env.SAG_MCP_ONLY ?? 'true') !== 'false',
    },
    pdf: {
      pythonPath: process.env.PYTHON_PATH ?? '',
      timeoutMs: Number(process.env.PDF_TIMEOUT_MS ?? 120_000),
    },
    model: {
      baseUrl: process.env.OPENAI_BASE_URL ?? '',
      apiKey: process.env.OPENAI_API_KEY ?? '',
      model: process.env.OPENAI_MODEL ?? '',
      timeoutMs: Number(process.env.MODEL_TIMEOUT_MS ?? 120_000),
      maxRetries: Number(process.env.MODEL_MAX_RETRIES ?? 2),
      reasoningEffort: (['low', 'medium', 'high', 'max'].includes(process.env.MODEL_REASONING_EFFORT ?? '')
        ? process.env.MODEL_REASONING_EFFORT
        : undefined) as AppConfig['model']['reasoningEffort'],
    },
    usage: {
      monthlyTokenQuota: Number(process.env.EVIDENCE_WRITER_MONTHLY_TOKEN_QUOTA ?? 0),
    },
    web: {
      ...defaultWebSearchConfig(),
      enabled: (process.env.EVIDENCE_WRITER_WEB_SEARCH ?? '').toLowerCase() === '1'
        || (process.env.EVIDENCE_WRITER_WEB_SEARCH ?? '').toLowerCase() === 'true',
      provider: normalizeProvider(process.env.WEB_SEARCH_PROVIDER),
      apiKey: process.env.WEB_SEARCH_API_KEY ?? '',
      timeoutMs: Number(process.env.WEB_SEARCH_TIMEOUT_MS ?? 12_000),
      maxResults: Number(process.env.WEB_SEARCH_MAX_RESULTS ?? 6),
    },
    retrieval: {
      tierOrder: normalizeTierOrder(process.env.RETRIEVAL_TIER_ORDER
        ? process.env.RETRIEVAL_TIER_ORDER.split(',')
        : DEFAULT_TIER_ORDER),
    },
    semantic: {
      enabled: (process.env.EVIDENCE_WRITER_SEMANTIC ?? '').toLowerCase() === '1'
        || (process.env.EVIDENCE_WRITER_SEMANTIC ?? '').toLowerCase() === 'true',
      model: process.env.EMBED_MODEL?.trim() || DEFAULT_SEMANTIC_MODEL,
      provider: process.env.EMBED_PROVIDER === 'remote' ? 'remote' : 'local',
      baseUrl: process.env.EMBED_BASE_URL?.trim() || undefined,
      remoteModel: process.env.EMBED_REMOTE_MODEL?.trim() || undefined,
      rerank: {
        enabled: (process.env.RERANK_ENABLED ?? '').toLowerCase() === '1'
          || (process.env.RERANK_ENABLED ?? '').toLowerCase() === 'true',
        provider: process.env.RERANK_PROVIDER === 'remote' ? 'remote' : 'local',
        model: process.env.RERANK_MODEL?.trim() || undefined,
        baseUrl: process.env.RERANK_BASE_URL?.trim() || undefined,
        remoteModel: process.env.RERANK_REMOTE_MODEL?.trim() || undefined,
      },
      // Intranet / low-memory hosts set EVIDENCE_WRITER_PROFILE=intranet, which
      // refuses to load the in-process fallback model when the vector service is down.
      allowLocalFallback: process.env.EMBED_ALLOW_LOCAL_FALLBACK !== undefined
        ? process.env.EMBED_ALLOW_LOCAL_FALLBACK.toLowerCase() !== 'false'
        : (process.env.EVIDENCE_WRITER_PROFILE ?? '').toLowerCase() !== 'intranet',
    },
  };
  loadRuntimeModel(config);
  loadRuntimeWeb(config);
  loadRuntimeRetrieval(config);
  loadRuntimeSemantic(config);
  loadRuntimeExportLayout(config);
  return config;
}

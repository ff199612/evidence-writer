import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  /** Local semantic (vector) retrieval. Off by default; no model download until enabled. */
  semantic?: { enabled: boolean; model: string };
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
  writeFileSync(runtimeExportLayoutPath(config), JSON.stringify(next, null, 2), 'utf8');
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
  writeFileSync(runtimeRetrievalPath(config), JSON.stringify({ tierOrder: next }, null, 2), 'utf8');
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

export function runtimeSemanticPath(config: AppConfig): string {
  return join(config.dataDir, 'semantic.json');
}

/** Semantic retrieval is opt-in; a broken config file never blocks startup. */
export function loadRuntimeSemantic(config: AppConfig): void {
  const path = runtimeSemanticPath(config);
  if (!existsSync(path)) return;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8')) as { enabled?: unknown; model?: unknown };
    config.semantic = {
      enabled: saved.enabled === true,
      model: typeof saved.model === 'string' && saved.model.trim() ? saved.model.trim() : DEFAULT_SEMANTIC_MODEL,
    };
  } catch {
    // ignore malformed config
  }
}

export function saveRuntimeSemantic(config: AppConfig, enabled: unknown, model?: unknown): { enabled: boolean; model: string } {
  const next = {
    enabled: enabled === true,
    model: typeof model === 'string' && model.trim() ? model.trim() : (config.semantic?.model || DEFAULT_SEMANTIC_MODEL),
  };
  writeFileSync(runtimeSemanticPath(config), JSON.stringify(next, null, 2), 'utf8');
  config.semantic = next;
  return next;
}

export function publicSemanticConfig(config: AppConfig): { enabled: boolean; model: string; configuredInUi: boolean } {
  return {
    enabled: config.semantic?.enabled === true,
    model: config.semantic?.model || DEFAULT_SEMANTIC_MODEL,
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
  writeFileSync(path, JSON.stringify(next, null, 2), 'utf8');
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
  writeFileSync(path, JSON.stringify(next, null, 2), 'utf8');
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
    },
  };
  loadRuntimeModel(config);
  loadRuntimeWeb(config);
  loadRuntimeRetrieval(config);
  loadRuntimeSemantic(config);
  loadRuntimeExportLayout(config);
  return config;
}

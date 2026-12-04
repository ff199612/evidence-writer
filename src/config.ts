import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

export interface AppConfig {
  dataDir: string;
  dbPath: string;
  sag: {
    cliPath: string;
    directory: string;
    mode: 'auto' | 'semantic' | 'literal';
    timeoutMs: number;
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
  };
  /** 0 means unlimited. Local quota replaces Flowing's paid-capacity shell without billing. */
  usage?: {
    monthlyTokenQuota: number;
  };
}

function defaultDataDir(): string {
  const base = process.env.APPDATA ?? join(homedir(), '.config');
  return process.env.EVIDENCE_WRITER_DATA ?? join(base, 'evidence-writer');
}

export function runtimeModelPath(config: AppConfig): string {
  return join(config.dataDir, 'model.json');
}

/** UI-saved model settings override environment variables. */
export function loadRuntimeModel(config: AppConfig): void {
  const path = runtimeModelPath(config);
  if (!existsSync(path)) return;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8')) as Partial<AppConfig['model']>;
    for (const key of ['baseUrl', 'apiKey', 'model', 'timeoutMs', 'maxRetries'] as const) {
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
    },
    usage: {
      monthlyTokenQuota: Number(process.env.EVIDENCE_WRITER_MONTHLY_TOKEN_QUOTA ?? 0),
    },
  };
  loadRuntimeModel(config);
  return config;
}

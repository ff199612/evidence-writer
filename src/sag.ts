import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { AppConfig } from './config.js';

export interface SagHit {
  path: string;
  heading: string;
  content: string;
  startLine: number;
  endLine: number;
  raw: unknown;
}

export interface SagResult {
  ok: boolean;
  hits: SagHit[];
  warning?: string;
  rawOutput: string;
}

interface RawHit {
  path?: string;
  absolute_path?: string;
  source?: string;
  heading?: string;
  content?: string;
  text?: string;
  start_line?: number;
  end_line?: number;
  line?: number;
  [key: string]: unknown;
}

interface CommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Strip Windows extended-length prefix so paths display and open normally. */
export function cleanSagPath(path: string): string {
  return path.replace(/^\\\\\?\\/, '');
}

/** Extract the first JSON object/array from CLI output that may contain banner lines. */
export function extractJson(text: string): unknown {
  const starts: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{' || text[i] === '[') starts.push(i);
  }
  for (const start of starts) {
    for (let end = text.length; end > start; end--) {
      const chunk = text.slice(start, end).trim();
      if (!chunk) continue;
      try {
        return JSON.parse(chunk);
      } catch {
        // keep trying shorter suffixes
      }
    }
  }
  return null;
}

export function normalizeSagHit(raw: RawHit): SagHit | null {
  const rawPath = raw.absolute_path ?? raw.path ?? (raw.source as string | undefined);
  if (typeof rawPath !== 'string' || !rawPath) return null;
  const content = raw.content ?? raw.text ?? '';
  const text = typeof content === 'string' ? content : String(content ?? '');
  const startLine = Number(raw.start_line ?? raw.line ?? 1);
  const heading = typeof raw.heading === 'string' && raw.heading
    ? raw.heading
    : (/^\s*#{1,6}\s+/.test(text) ? text.replace(/^\s*#{1,6}\s+/, '').split('\n')[0].trim() : '');
  return {
    path: cleanSagPath(rawPath),
    heading,
    content: text,
    startLine: Number.isFinite(startLine) ? startLine : 1,
    endLine: Number(raw.end_line ?? raw.start_line ?? raw.line ?? startLine) || startLine,
    raw,
  };
}

export function collectSagHits(parsed: unknown): SagHit[] {
  if (!parsed) return [];
  const candidates: unknown[] = [];
  if (Array.isArray(parsed)) candidates.push(...parsed);
  if (typeof parsed === 'object' && parsed !== null) {
    const obj = parsed as Record<string, unknown>;
    for (const key of ['results', 'sources', 'hits', 'matches', 'locations']) {
      const value = obj[key];
      if (Array.isArray(value)) candidates.push(...value);
    }
  }
  const seen = new Set<string>();
  const hits: SagHit[] = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null) continue;
    const hit = normalizeSagHit(candidate as RawHit);
    if (!hit) continue;
    const key = `${hit.path}:${hit.startLine}:${hit.content.slice(0, 40)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push(hit);
  }
  return hits;
}

/** Local regex patterns for a query, used when JEV semantic search is unavailable. */
export function buildLiteralPatterns(query: string): string[] {
  return literalTerms(query).map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

/** Raw search terms in priority order: exact phrase first, then shorter n-grams. */
export function literalTerms(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const terms = [trimmed];
  const cjk = Array.from(trimmed).filter((ch) => /[\u3400-\u9fff]/.test(ch)).join('');
  if (cjk.length >= 2) {
    for (const size of [4, 3, 2]) {
      for (let i = 0; i + size <= cjk.length; i++) {
        terms.push(cjk.slice(i, i + size));
      }
    }
  } else {
    terms.push(...trimmed.split(/[\s,，。;；:：]+/).filter(Boolean));
  }
  return [...new Set(terms)].slice(0, 30);
}

/** Priority-ordered batches: exact phrase first, then progressively shorter n-grams. */
export function buildLiteralBatches(query: string): string[][] {
  const terms = literalTerms(query);
  if (!terms.length) return [];
  const batches: string[][] = [[terms[0]!]];
  const cjk = Array.from(query).filter((ch) => /[\u3400-\u9fff]/.test(ch)).join('');
  if (cjk.length >= 2) {
    for (const size of [4, 3, 2]) {
      const grams = terms.filter((term) => Array.from(term).length === size);
      if (grams.length) batches.push(grams);
    }
  } else if (terms.length > 1) {
    batches.push(terms.slice(1));
  }
  return batches;
}

/** Re-rank SAG's file-traversal results so the longest matched term comes first. */
export function rankSagHits(hits: SagHit[], query: string): SagHit[] {
  const terms = literalTerms(query);
  const score = (hit: SagHit) => {
    const text = `${hit.heading}\n${hit.content}`;
    const index = terms.findIndex((term) => text.includes(term));
    return index < 0 ? terms.length : index;
  };
  return [...hits].sort((a, b) => score(a) - score(b));
}

function runCommand(config: AppConfig, args: string[], timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(config.sag.cliPath, args, { windowsHide: true, shell: false });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ stdout, stderr: `${stderr}\nSAG command timed out after ${timeoutMs}ms`, code: null });
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timer);
      finish({ stdout, stderr: `${stderr}\nSAG spawn error: ${error.message}`, code: null });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({ stdout, stderr, code });
    });
  });
}

let cachedDirectory: string | null = null;

/** Resolve the index directory: explicit config first, then the first ready SAG root. */
export async function resolveSagDirectory(config: AppConfig): Promise<string> {
  if (config.sag.directory) return config.sag.directory;
  if (cachedDirectory !== null) return cachedDirectory;
  let roots: unknown[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await runCommand(config, ['list', '--json'], Math.min(config.sag.timeoutMs, 15_000));
    const parsed = extractJson(result.stdout);
    if (Array.isArray(parsed)) { roots = parsed; break; }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const withFiles = roots.filter((root) => {
    if (!root || typeof root !== 'object') return false;
    const item = root as Record<string, unknown>;
    return Number(item.count ?? 0) > 0 && typeof item.path === 'string';
  }) as Array<Record<string, unknown>>;
  // Status can briefly flip to "pending" during background reindexing; an
  // already-populated index is still usable.
  const ready = withFiles.find((item) => item.status === 'ready') ?? withFiles[0];
  if (!ready) return ''; // Do not cache a transient failure.
  cachedDirectory = cleanSagPath(String(ready.path));
  return cachedDirectory;
}

export function checkSagAvailable(config: AppConfig): { available: boolean; message: string } {
  if (!existsSync(config.sag.cliPath)) {
    return { available: false, message: `SAG CLI not found: ${config.sag.cliPath}` };
  }
  const dir = config.sag.directory || (cachedDirectory ?? '');
  if (dir && !existsSync(dir)) {
    return { available: false, message: `SAG index directory not found: ${dir}` };
  }
  return {
    available: true,
    message: dir ? `SAG CLI ready · index: ${dir}` : `SAG CLI found: ${config.sag.cliPath}`,
  };
}

function searchArgs(
  query: string,
  limit: number,
  directory: string,
  semantic: boolean,
  patterns: string[] = []
): string[] {
  const base = semantic
    ? [query, '--json', '-c', '-m', String(limit)]
    : ['-E', '--json', '-c', '-m', String(limit)];
  if (!semantic) {
    for (const pattern of patterns) base.push('-e', pattern);
  }
  if (directory) base.push('--path', directory);
  return base;
}

export async function sagSearch(
  config: AppConfig,
  query: string,
  limit = 10,
  timeoutMs = config.sag.timeoutMs
): Promise<SagResult> {
  const availability = checkSagAvailable(config);
  if (!availability.available) {
    return { ok: false, hits: [], warning: availability.message, rawOutput: '' };
  }

  const directory = await resolveSagDirectory(config);
  if (!directory) {
    return {
      ok: false,
      hits: [],
      warning: 'No ready SAG index directory. Run `sag add <dir>` first.',
      rawOutput: '',
    };
  }

  let combined = '';

  if (config.sag.mode !== 'literal') {
    const result = await runCommand(
      config,
      searchArgs(query, limit, directory, true),
      timeoutMs
    );
    const output = `${result.stdout}\n${result.stderr}`;
    combined = output.trim();
    const parsed = extractJson(result.stdout);
    const hits = collectSagHits(parsed);
    if (hits.length > 0) return { ok: true, hits, rawOutput: combined };
    const needsJev = /JEV\s*未配置|JEV not configured|sag config/i.test(output);
    if (config.sag.mode === 'semantic') {
      return {
        ok: false,
        hits: [],
        warning: needsJev
          ? 'SAG semantic search needs JEV config; set SAG_SEARCH_MODE=literal for offline regex search.'
          : 'SAG semantic search returned no hits.',
        rawOutput: combined,
      };
    }
    if (!needsJev && parsed !== null) {
      // Semantic search worked but genuinely returned nothing; no need for fallback.
      return { ok: true, hits: [], rawOutput: combined };
    }
  }

  // SAG returns file-traversal order, so query in priority batches: exact phrase
  // first, then shorter n-grams. A short pause avoids its single-instance lock.
  const pause = () => new Promise((resolve) => setTimeout(resolve, 350));
  for (const [batchIndex, patterns] of buildLiteralBatches(query).entries()) {
    if (batchIndex > 0) await pause();
    for (let retry = 0; retry < 3; retry++) {
      const result = await runCommand(
        config,
        searchArgs(query, limit, directory, false, patterns),
        timeoutMs
      );
      const output = `${result.stdout}\n${result.stderr}`;
      combined = `${combined}\n${output}`.trim();
      const parsed = extractJson(result.stdout);
      const hits = rankSagHits(collectSagHits(parsed), query);
      if (hits.length > 0) {
        return { ok: true, hits: hits.slice(0, limit), rawOutput: combined };
      }
      if (parsed !== null) break; // Real empty result, not a busy/locked spawn.
      await pause();
    }
  }

  const notIndexed = /没有已索引目录|等待索引|索引未就绪|no indexed|please run sag add/i.test(combined);
  return {
    ok: false,
    hits: [],
    warning: notIndexed
      ? 'SAG index is not ready. Run `sag add <dir>` and check `sag check <dir>`.'
      : 'SAG returned no parseable hits.',
    rawOutput: combined,
  };
}

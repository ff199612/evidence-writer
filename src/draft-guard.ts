/**
 * Server-side defence for draft bodies.
 *
 * On 2026-12-08 a rename-only save path shipped the placeholder `'<p></p>'`
 * instead of the manuscript and overwrote a 9,597-character draft with 54
 * characters. The write was a perfectly legal `PUT /api/drafts/3`; nothing
 * between the browser and SQLite had an opinion about a 99% shrink. The only
 * reason the text came back is that WAL still had 58 uncheckpointed frames.
 *
 * Fixing the caller is necessary but not sufficient: every future caller (a new
 * tool, a retry, a bad merge) inherits the same hole. So the last line of
 * defence lives here, next to the write:
 *
 * - A write that would drop a substantial body to a fraction of its length is
 *   refused unless the caller says `force: true` — an explicit, reviewable act.
 * - Before any body replacement, the outgoing version is copied to disk. Rolling
 *   back then becomes `cp` instead of forensic WAL replay.
 *
 * Character counts are measured on visible text, never on markup: `'<p></p>'` is
 * zero characters, so an empty placeholder can never look like real content.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ShrinkGuardRules {
  /** Bodies shorter than this are disposable; protecting them is only noise. */
  minGuardedChars: number;
  /** A replacement must retain at least this fraction of the outgoing body. */
  minRetainedRatio: number;
}

export const DEFAULT_SHRINK_RULES: ShrinkGuardRules = {
  minGuardedChars: 800,
  minRetainedRatio: 0.15,
};

export interface OverwriteVerdict {
  blocked: boolean;
  previousChars: number;
  nextChars: number;
  /** `nextChars / previousChars`; 1 when there is nothing to compare against. */
  retainedRatio: number;
  /** `empty` when the incoming body has no visible text at all. */
  reason?: 'empty' | 'shrink';
}

const ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
};

/**
 * Visible text length of an HTML body. Both sides of the comparison go through
 * this function, so exact typographic fidelity does not matter — consistency does.
 */
export function plainTextLength(html: string): number {
  if (!html) return 0;
  const withoutBlocks = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const withoutTags = withoutBlocks.replace(/<[^>]*>/g, '');
  const decoded = withoutTags.replace(/&(?:nbsp|amp|lt|gt|quot|#39|apos);/g, (m) => ENTITIES[m] ?? m);
  return decoded.replace(/[\s\u200b\ufeff]/g, '').length;
}

/** Decide whether replacing `previous` with `next` needs an explicit override. */
export function assessOverwrite(
  previousContent: string,
  nextContent: string,
  rules: ShrinkGuardRules = DEFAULT_SHRINK_RULES
): OverwriteVerdict {
  const previousChars = plainTextLength(previousContent);
  const nextChars = plainTextLength(nextContent);
  const retainedRatio = previousChars === 0 ? 1 : nextChars / previousChars;

  if (previousChars < rules.minGuardedChars) {
    return { blocked: false, previousChars, nextChars, retainedRatio };
  }
  if (nextChars === 0) {
    return { blocked: true, previousChars, nextChars, retainedRatio: 0, reason: 'empty' };
  }
  if (retainedRatio < rules.minRetainedRatio) {
    return { blocked: true, previousChars, nextChars, retainedRatio, reason: 'shrink' };
  }
  return { blocked: false, previousChars, nextChars, retainedRatio };
}

/** Thrown by the store when a write is refused; the API turns it into a 409. */
export class DraftShrinkError extends Error {
  readonly draftId: number;
  readonly previousChars: number;
  readonly nextChars: number;

  constructor(draftId: number, verdict: OverwriteVerdict) {
    super(
      `保存已拦截：正文将从 ${verdict.previousChars} 字变成 ${verdict.nextChars} 字`
      + `（保留 ${Math.round(verdict.retainedRatio * 100)}%）。确认要覆盖请显式重试。`
    );
    this.name = 'DraftShrinkError';
    this.draftId = draftId;
    this.previousChars = verdict.previousChars;
    this.nextChars = verdict.nextChars;
  }
}

export const SNAPSHOT_DIR_NAME = 'draft-backups';
/** One periodic snapshot per draft per window; typing must not flush history out. */
export const SNAPSHOT_INTERVAL_MS = 15 * 60 * 1000;
export const SNAPSHOT_KEEP = 50;
/** A drop past this share is kept regardless of when the last snapshot happened. */
const SNAPSHOT_ON_SHRINK_RATIO = 0.6;

export interface SnapshotRequest {
  dataDir: string;
  draftId: number;
  /** Body the server holds right now; this is what gets archived. */
  previousContent: string;
  /** Body about to replace it, used only to judge whether the moment matters. */
  nextContent: string;
  title: string;
  now?: Date;
  intervalMs?: number;
  keep?: number;
}

export interface SnapshotEntry {
  path: string;
  /** Epoch milliseconds parsed from the file name. */
  at: number;
  chars: number;
  sha256: string;
}

function snapshotRoot(dataDir: string, draftId: number): string {
  return join(dataDir, SNAPSHOT_DIR_NAME, String(draftId));
}

function stamp(at: Date): string {
  // UTC on both sides: `listSnapshots` parses with `Date.UTC`, so local-time
  // components here would put every snapshot eight hours in the future.
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  return `${at.getUTCFullYear()}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}`
    + `-${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}`
    + `-${pad(at.getUTCMilliseconds(), 3)}`;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Existing snapshots for one draft, oldest first. */
export function listSnapshots(dataDir: string, draftId: number): SnapshotEntry[] {
  const dir = snapshotRoot(dataDir, draftId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.html'))
    .sort()
    .map((name) => {
      const base = name.slice(0, -'.html'.length);
      const [date, time] = base.split('-');
      const at = Date.UTC(
        Number(date.slice(0, 4)),
        Number(date.slice(4, 6)) - 1,
        Number(date.slice(6, 8)),
        Number(time.slice(0, 2)),
        Number(time.slice(2, 4)),
        Number(time.slice(4, 6)),
        Number(time.slice(6, 9))
      );
      const metaPath = join(dir, `${base}.json`);
      let chars = 0;
      let sha = '';
      if (existsSync(metaPath)) {
        try {
          const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { chars?: number; sha256?: string };
          chars = meta.chars ?? 0;
          sha = meta.sha256 ?? '';
        } catch {
          // A truncated meta file must not hide the snapshot itself.
        }
      }
      return { path: join(dir, name), at, chars, sha256: sha };
    });
}

export interface SnapshotDecision {
  write: boolean;
  reason?: 'first' | 'interval' | 'shrink' | 'identical';
}

/**
 * Whether this write is worth a snapshot. Untimed snapshots would keep the last
 * twenty *keystrokes*, which is exactly the history that is never needed.
 */
export function shouldSnapshot(
  previousContent: string,
  nextContent: string,
  history: SnapshotEntry[],
  now: Date,
  intervalMs: number = SNAPSHOT_INTERVAL_MS
): SnapshotDecision {
  const previousChars = plainTextLength(previousContent);
  const nextChars = plainTextLength(nextContent);
  const digest = sha256(previousContent);
  const last = history[history.length - 1];

  // Re-saving something we already hold verbatim adds nothing.
  if (last?.sha256 === digest) return { write: false, reason: 'identical' };
  if (!last) return { write: true, reason: 'first' };
  // A body losing 40% of its text is the shape of an accident, not of an edit.
  if (previousChars > 0 && nextChars / previousChars < SNAPSHOT_ON_SHRINK_RATIO) {
    return { write: true, reason: 'shrink' };
  }
  if (now.getTime() - last.at >= intervalMs) return { write: true, reason: 'interval' };
  return { write: false };
}

export interface SnapshotOutcome {
  written: SnapshotEntry | null;
  reason?: SnapshotDecision['reason'];
}

/**
 * Copy the outgoing body to `<dataDir>/draft-backups/<draftId>/` when the moment
 * is worth keeping.
 *
 * Never throws: a read-only or full disk must not turn a save into an error, so a
 * failed backup is reported as `written: null` for the caller to log.
 */
export function recordDraftSnapshot(request: SnapshotRequest): SnapshotOutcome {
  const { dataDir, draftId, previousContent, nextContent, title } = request;
  const now = request.now ?? new Date();
  const keep = request.keep ?? SNAPSHOT_KEEP;
  try {
    const history = listSnapshots(dataDir, draftId);
    const decision = shouldSnapshot(previousContent, nextContent, history, now, request.intervalMs);
    if (!decision.write) return { written: null, reason: decision.reason };

    const dir = snapshotRoot(dataDir, draftId);
    mkdirSync(dir, { recursive: true });
    let base = stamp(now);
    if (existsSync(join(dir, `${base}.html`))) base = `${base}-1`;
    const htmlPath = join(dir, `${base}.html`);
    writeFileSync(htmlPath, previousContent, 'utf8');
    const chars = plainTextLength(previousContent);
    const digest = sha256(previousContent);
    writeFileSync(
      join(dir, `${base}.json`),
      JSON.stringify({ draftId, title, chars, savedAt: now.toISOString(), sha256: digest }, null, 2),
      'utf8'
    );
    pruneSnapshots(dataDir, draftId, keep);
    return { written: { path: htmlPath, at: now.getTime(), chars, sha256: digest }, reason: decision.reason };
  } catch {
    return { written: null };
  }
}

/**
 * Keep the newest `keep` snapshots. Retired files are *moved into `.trash`*, not
 * deleted — the write path is exactly where an unexpected `unlink` becomes
 * somebody's missing manuscript.
 */
export function pruneSnapshots(dataDir: string, draftId: number, keep: number): number {
  const dir = snapshotRoot(dataDir, draftId);
  const names = readdirSync(dir).filter((name) => name.endsWith('.html')).sort();
  const excess = names.slice(0, Math.max(0, names.length - keep));
  if (excess.length === 0) return 0;
  const trash = join(dir, '.trash');
  mkdirSync(trash, { recursive: true });
  let moved = 0;
  for (const name of excess) {
    const base = name.slice(0, -'.html'.length);
    const target = join(trash, `${base}_${Date.now()}`);
    try {
      renameSync(join(dir, name), `${target}.html`);
      const meta = join(dir, `${base}.json`);
      if (existsSync(meta)) renameSync(meta, `${target}.json`);
      moved += 1;
    } catch {
      // A single un-moveable file is not worth failing the save over.
    }
  }
  return moved;
}

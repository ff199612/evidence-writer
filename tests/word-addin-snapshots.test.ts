// Version-snapshot UI contracts, asserted against source (the pane is an IIFE
// bundle, so there is no React tree to mount here). The behavioural end-to-end
// is covered by tests/snapshots.test.ts at the API layer.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const app = readFileSync(join(root, 'word-addin/src/App.tsx'), 'utf8');
const word = readFileSync(join(root, 'word-addin/src/word.ts'), 'utf8');
const api = readFileSync(join(root, 'word-addin/src/api.ts'), 'utf8');

describe('snapshot write hook (word.ts)', () => {
  it('brackets applyWrite with pre-ai and ai snapshots', () => {
    const fn = word.slice(word.indexOf('export async function applyWrite('));
    const body = fn.slice(0, fn.indexOf('async function applyWriteInner'));
    expect(body).toContain("signalWriteSnapshot('pre-ai'");
    expect(body).toContain("signalWriteSnapshot('ai'");
  });

  it('brackets replaceTextInDocument and records ai only on success', () => {
    const fn = word.slice(word.indexOf('export async function replaceTextInDocument('));
    const body = fn.slice(0, fn.indexOf('async function replaceTextInDocumentInner'));
    expect(body).toContain("signalWriteSnapshot('pre-ai'");
    expect(body).toContain('if (done)');
    expect(body).toContain("signalWriteSnapshot('ai'");
  });

  it('never lets a slow snapshot stall a write', () => {
    expect(word).toContain('SNAPSHOT_TIMEOUT_MS');
    expect(word).toContain('Promise.race');
    expect(word).toContain('if (!writeSnapshotHook) return;');
    expect(word).toContain('writeSnapshotHook(phase, reason)');
  });
});

describe('snapshot app wiring (App.tsx)', () => {
  it('lays down a human baseline when the document opens', () => {
    expect(app).toContain("writeSnapshot('human', 'open')");
  });

  it('uses path as the stable doc key, with a sandbox fallback', () => {
    expect(app).toContain('identity.path || `sandbox:');
  });

  it('registers and tears down the write hook', () => {
    expect(app).toContain('setWriteSnapshotHook((phase, reason) => writeSnapshot(phase, reason))');
    expect(app).toContain('return () => setWriteSnapshotHook(null)');
  });

  it('sends the live body to the timeline so uncommitted hand edits show', () => {
    expect(app).toContain('snapshotTimeline(docKey, currentText || undefined)');
  });

  it('renders distinct colors for AI writes and hand edits', () => {
    expect(app).toContain('className={`timeline-hop ${change.by}`}');
    expect(app).toContain("change.by === 'ai' ? 'AI 写入' : '你手改'");
  });
});

describe('snapshot API client (api.ts)', () => {
  it('exposes record, timeline and diff-facing types', () => {
    expect(api).toContain('export function recordSnapshot(');
    expect(api).toContain('export function snapshotTimeline(');
    expect(api).toContain("origin: SnapshotOrigin");
    expect(api).toContain("segments: DiffSegment[]");
  });
});

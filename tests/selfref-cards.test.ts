import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { createWebApp } from '../src/web/api.js';
import { makeConfig } from './mock-model.js';

describe('self-reference cards are removed at the data boundary', () => {
  let dir: string;
  let store: Store;
  let server: ReturnType<ReturnType<typeof createWebApp>['listen']>;
  let base: string;

  const card = (claim: string, selfReference: boolean, sourceKind: 'local' | 'web' = 'local') => ({
    draft_id: null as number | null,
    claim,
    verdict: 'qualify' as const,
    source_document_id: null,
    source_path: selfReference ? 'data/draft.md' : 'https://example.org/source',
    source_file_hash: selfReference ? 'hash-self' : 'hash-independent',
    offset_start: 0,
    offset_end: 20,
    page: 0,
    quote: claim,
    confidence: 0.5,
    source_kind: sourceKind,
    self_reference: selfReference,
  });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ew-selfref-'));
    const config = makeConfig({ dataDir: dir, dbPath: join(dir, 'test.sqlite') });
    store = new Store(config);
    store.addEvidenceCard(card('self claim', true));
    store.addEvidenceCard(card('independent claim', false, 'web'));
    const app = createWebApp(store, config);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('/api/cards keeps self-referential cards, marked and after independent ones', async () => {
    // The author decides what to trust. Hiding self-citations server-side made a
    // genuine counter-example look like "nothing was found"; now they are shown
    // with a badge and sorted last.
    const response = await fetch(`${base}/api/cards`);
    const body = await response.json() as { ok: boolean; cards: Array<{ selfReference: boolean; claim: string }> };
    expect(body.ok).toBe(true);
    expect(body.cards.length).toBe(2);
    expect(body.cards.map((c) => c.selfReference)).toEqual([false, true]);
    expect(body.cards[0].claim).toBe('independent claim');
  });

  it('does not mutate the underlying store rows', async () => {
    const all = store.listEvidenceCardsWithStatus();
    expect(all.length).toBe(2);
    expect(all.filter((c) => c.self_reference).length).toBe(1);
  });
});

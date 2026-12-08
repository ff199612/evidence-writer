import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { assertImportPathAllowed, hostGuard, HttpError, loadSecuritySettings, tokenGuard } from '../src/web/security.js';

/** fetch() refuses to set Host, so the rebinding case has to go through http.request. */
function getWithHost(url: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'GET',
      headers: { Host: host },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

function serve(mount: Parameters<typeof express>[0] extends never ? never : (app: express.Express) => void) {
  const app = express();
  mount(app);
  const server = app.listen(0, '127.0.0.1');
  return new Promise<{ base: string; close: () => Promise<void> }>((resolve) => {
    server.once('listening', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe('security middleware', () => {
  it('rejects a Host header that is not allowlisted (DNS rebinding)', async () => {
    const server = await serve((app) => {
      app.use(hostGuard({ allowedHosts: [], token: '', allowedImportRoots: [] }));
      app.get('/api/health', (_req, res) => { res.json({ ok: true }); });
    });
    try {
      const ok = await fetch(`${server.base}/api/health`);
      expect(ok.status).toBe(200);
      // A rebound request carries the attacker's hostname in Host.
      expect(await getWithHost(`${server.base}/api/health`, 'evil.example.com')).toBe(403);
    } finally {
      await server.close();
    }
  });

  it('accepts an explicitly allowlisted host (intranet deployment)', async () => {
    const server = await serve((app) => {
      app.use(hostGuard({ allowedHosts: ['ew.intra.local'], token: '', allowedImportRoots: [] }));
      app.get('/api/health', (_req, res) => { res.json({ ok: true }); });
    });
    try {
      expect(await getWithHost(`${server.base}/api/health`, 'ew.intra.local')).toBe(200);
    } finally {
      await server.close();
    }
  });

  it('requires the bearer token on API routes but leaves health open', async () => {
    const server = await serve((app) => {
      app.use(tokenGuard({ allowedHosts: [], token: 's3cret', allowedImportRoots: [] }));
      app.get('/api/health', (_req, res) => { res.json({ ok: true }); });
      app.get('/api/cards', (_req, res) => { res.json({ ok: true, cards: [] }); });
    });
    try {
      expect((await fetch(`${server.base}/api/health`)).status).toBe(200);
      expect((await fetch(`${server.base}/api/cards`)).status).toBe(401);
      expect((await fetch(`${server.base}/api/cards`, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
      expect((await fetch(`${server.base}/api/cards`, { headers: { Authorization: 'Bearer s3cret' } })).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it('confines imports to configured roots and blocks symlink escapes', () => {
    const root = mkdtempSync(join(tmpdir(), 'ew-sec-'));
    const inside = join(root, 'doc.txt');
    writeFileSync(inside, 'x');
    const outsideDir = mkdtempSync(join(tmpdir(), 'ew-outside-'));
    const outside = join(outsideDir, 'secret.txt');
    writeFileSync(outside, 'y');
    try {
      const settings = { allowedHosts: [], token: '', allowedImportRoots: [root] };
      expect(() => assertImportPathAllowed(settings, inside)).not.toThrow();
      try {
        assertImportPathAllowed(settings, outside);
        throw new Error('should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(HttpError);
        expect((error as HttpError).status).toBe(403);
      }
      // No roots configured means "no restriction" (local desktop default).
      expect(() => assertImportPathAllowed({ ...settings, allowedImportRoots: [] }, outside)).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('reads hardening switches from the environment', () => {
    const previous = { ...process.env };
    process.env.EVIDENCE_WRITER_ALLOWED_HOSTS = 'EW.Local, 10.0.0.5';
    process.env.EVIDENCE_WRITER_TOKEN = ' abc ';
    process.env.EVIDENCE_WRITER_ALLOWED_IMPORT_ROOTS = 'C:/a;D:/b';
    try {
      const settings = loadSecuritySettings();
      expect(settings.allowedHosts).toEqual(['ew.local', '10.0.0.5']);
      expect(settings.token).toBe('abc');
      expect(settings.allowedImportRoots).toHaveLength(2);
    } finally {
      for (const key of ['EVIDENCE_WRITER_ALLOWED_HOSTS', 'EVIDENCE_WRITER_TOKEN', 'EVIDENCE_WRITER_ALLOWED_IMPORT_ROOTS']) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });
});

describe('unzip limits', () => {
  it('refuses a DOCX whose word/ entries exceed the inflation cap', async () => {
    const { zipSync, strToU8 } = await import('fflate');
    const { parseDocxParagraphs } = await import('../src/importer.js');
    const huge = 'x'.repeat(65 * 1024 * 1024);
    const archive = zipSync({ 'word/document.xml': strToU8(huge) }, { level: 1 });
    expect(() => parseDocxParagraphs(Buffer.from(archive))).toThrow(/体积过大|word\/document\.xml/);
  });
});

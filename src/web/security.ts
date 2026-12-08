import { createHash, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { NextFunction, Request, Response } from 'express';

/** An error that carries the HTTP status it should surface as. */
export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface SecuritySettings {
  /** Hostnames accepted in the Host header; empty means "loopback only". */
  allowedHosts: string[];
  /** Shared secret required on /api/*; empty disables the check. */
  token: string;
  /** When non-empty, imported paths must resolve inside one of these roots. */
  allowedImportRoots: string[];
}

const LOOPBACK = ['127.0.0.1', 'localhost', '::1', '[::1]'];

function listFromEnv(name: string): string[] {
  return (process.env[name] ?? '')
    .split(/[,;]/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Read the hardening switches from the environment.
 *
 * Defaults are deliberately "safe on a laptop, explicit on a network": the Host check
 * accepts loopback only, no token is required, and imports may read any path the
 * process can reach (the local UI depends on it). Every relaxation is opt-in through
 * an env var, so an intranet deployment can lock the service down without code edits.
 */
export function loadSecuritySettings(): SecuritySettings {
  return {
    allowedHosts: listFromEnv('EVIDENCE_WRITER_ALLOWED_HOSTS'),
    token: (process.env.EVIDENCE_WRITER_TOKEN ?? '').trim(),
    allowedImportRoots: listFromEnv('EVIDENCE_WRITER_ALLOWED_IMPORT_ROOTS'),
  };
}

function hostnameOf(hostHeader: string): string {
  const value = hostHeader.trim().toLowerCase();
  if (value.startsWith('[')) return value.slice(0, value.indexOf(']') + 1);
  const colon = value.indexOf(':');
  return colon === -1 ? value : value.slice(0, colon);
}

/**
 * Reject requests whose Host header is not expected.
 *
 * Binding to 127.0.0.1 does NOT stop DNS rebinding: a malicious page can resolve its
 * own domain to 127.0.0.1 and then talk to this API from the browser, reading the
 * whole evidence store. Checking Host breaks that attack because the attacker cannot
 * make the browser send `Host: 127.0.0.1`.
 */
export function hostGuard(settings: SecuritySettings) {
  const allowed = new Set([...LOOPBACK, ...settings.allowedHosts]);
  return (req: Request, res: Response, next: NextFunction) => {
    const host = req.headers.host;
    // No Host header at all (HTTP/1.0 or internal test clients) is not rebinding.
    if (!host || allowed.has(hostnameOf(host))) {
      next();
      return;
    }
    res.status(403).json({
      ok: false,
      error: `Host ${host} 不被允许。内网访问请在 EVIDENCE_WRITER_ALLOWED_HOSTS 中加入该主机名。`,
    });
  };
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * Optional shared-secret check. Off by default; set EVIDENCE_WRITER_TOKEN to require
 * `Authorization: Bearer <token>` (or `?token=` for a browser navigation) on the API.
 */
export function tokenGuard(settings: SecuritySettings) {
  const expected = settings.token ? digest(settings.token) : null;
  return (req: Request, res: Response, next: NextFunction) => {
    if (!expected) {
      next();
      return;
    }
    // Health and static assets stay open so the UI can boot and show a token prompt.
    if (req.path === '/api/health' || !req.path.startsWith('/api/')) {
      next();
      return;
    }
    const header = req.headers.authorization ?? '';
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const query = typeof req.query.token === 'string' ? req.query.token : '';
    const presented = bearer || query;
    if (presented && timingSafeEqual(digest(presented), expected)) {
      next();
      return;
    }
    res.status(401).json({ ok: false, error: '需要访问口令：请设置 Authorization: Bearer <token>' });
  };
}

/**
 * Constrain filesystem imports to configured roots, when roots are configured.
 *
 * A path that escapes the roots (including through a symlink) is refused, so an
 * exposed instance cannot be used to read arbitrary files into the evidence store.
 */
export function assertImportPathAllowed(settings: SecuritySettings, path: string): void {
  if (settings.allowedImportRoots.length === 0) return;
  let real: string;
  try {
    real = realpathSync(resolve(path));
  } catch {
    throw new HttpError(400, `路径不存在：${path}`);
  }
  const lower = real.toLowerCase();
  const inside = settings.allowedImportRoots.some((root) => {
    let realRoot: string;
    try {
      realRoot = realpathSync(resolve(root)).toLowerCase();
    } catch {
      realRoot = resolve(root).toLowerCase();
    }
    return lower === realRoot || lower.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);
  });
  if (!inside) {
    throw new HttpError(403, `路径不在允许导入的目录范围内：${path}`);
  }
}

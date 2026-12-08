/**
 * Folder scopes for MCP sources.
 *
 * A scope can reach us through a JSON body, a textarea, or a form that was
 * re-saved after reading the value back out of the DB. The same Windows folder
 * therefore shows up as `C:\Users\a`, `C:\\Users\\a` or `C://Users//a`, and if
 * that dirty string is stored it is also what the remote tool receives as its
 * filter — which silently matches nothing. Normalise once, at every boundary.
 */

/** Collapse separators and trailing slashes while keeping drive roots and UNC. */
export function normalizeScopePath(value: unknown): string {
  let raw = String(value ?? '').trim();
  // Copy-pasted paths often carry the quotes of the surrounding string.
  raw = raw.replace(/^["']+|["']+$/g, '').trim();
  if (!raw) return '';
  const unc = /^[\\/]{2}/.test(raw);
  const body = raw.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  if (unc) return body ? `/${body}` : '//';
  if (!body) return '/';
  // `C:` alone is not a usable filter; keep the root separator.
  return /^[A-Za-z]:$/.test(body) ? `${body}/` : body;
}

/**
 * Parse a persisted JSON array, a raw array, or a plain-text list of folders.
 * Duplicates (after normalisation) are dropped so a repeated entry cannot
 * skew a source's query budget.
 */
export function parseScopePaths(raw: unknown): string[] {
  let entries: unknown[];
  if (Array.isArray(raw)) {
    entries = raw;
  } else {
    const text = String(raw ?? '').trim();
    if (!text) return [];
    try {
      const parsed = JSON.parse(text) as unknown;
      entries = Array.isArray(parsed) ? parsed : text.split(/[\n;,]/);
    } catch {
      entries = text.split(/[\n;,]/);
    }
  }
  const seen = new Set<string>();
  for (const entry of entries) {
    const path = normalizeScopePath(entry);
    if (path) seen.add(path);
  }
  return [...seen];
}

/**
 * Optional live web verification. This is the LOWEST-priority evidence tier:
 * local project library > general library > external MCP (live) > web.
 *
 * Privacy: nothing is sent until `enabled` is true. The claim/query is sent to
 * the configured search provider only when the user explicitly opts in.
 * Results are displayable excerpts, never treated as authoritative facts.
 */

export type WebSearchProvider = 'auto' | 'zhihu' | 'baidu' | 'bing' | 'duckduckgo' | 'tavily' | 'serper' | 'brave';

export interface WebSearchConfig {
  enabled: boolean;
  provider: WebSearchProvider;
  apiKey: string;
  timeoutMs: number;
  maxResults: number;
}

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
  engine: WebSearchProvider;
  fetchedAt: string;
}

export interface WebSearchResult {
  hits: WebSearchHit[];
  warning?: string;
}

const PROVIDERS: WebSearchProvider[] = ['auto', 'zhihu', 'baidu', 'bing', 'duckduckgo', 'tavily', 'serper', 'brave'];

export function normalizeProvider(value: unknown): WebSearchProvider {
  return PROVIDERS.includes(value as WebSearchProvider) ? value as WebSearchProvider : 'baidu';
}

export function defaultWebSearchConfig(): WebSearchConfig {
  return {
    enabled: false,
    provider: 'auto',
    apiKey: '',
    timeoutMs: 12_000,
    maxResults: 6,
  };
}

function decodeEntities(value: string): string {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeDdgUrl(raw: string): string {
  try {
    const url = new URL(raw.startsWith('//') ? `https:${raw}` : raw, 'https://duckduckgo.com');
    const encoded = url.searchParams.get('uddg');
    return encoded ? decodeURIComponent(encoded) : url.toString();
  } catch {
    return raw;
  }
}

function parseDuckDuckGo(html: string, limit: number): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  const blockPattern = /<div[^>]*class="[^"]*result[^"]*"[^>]*>([\s\S]*?)(?=<div[^>]*class="[^"]*result[^"]*"|$)/gi;
  const titlePattern = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i;
  const snippetPattern = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i;
  for (const match of html.matchAll(blockPattern)) {
    const titleMatch = titlePattern.exec(match[1]);
    if (!titleMatch) continue;
    const snippetMatch = snippetPattern.exec(match[1]);
    const url = decodeDdgUrl(titleMatch[1]);
    if (!/^https?:\/\//i.test(url)) continue;
    hits.push({
      title: decodeEntities(titleMatch[2]),
      url,
      snippet: decodeEntities(snippetMatch?.[1] ?? ''),
      engine: 'duckduckgo',
      fetchedAt: new Date().toISOString(),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** Bing HTML results; reachable from mainland networks where DuckDuckGo is blocked. */
function parseBing(html: string, limit: number): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  const blockPattern = /<li[^>]*class="[^"]*b_algo[^"]*"[^>]*>([\s\S]*?)(?=<li[^>]*class="[^"]*b_algo[^"]*"|<\/ol>|$)/gi;
  const titlePattern = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i;
  const snippetPattern = /<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i;
  const fallbackSnippet = /<p[^>]*>([\s\S]*?)<\/p>/i;
  for (const match of html.matchAll(blockPattern)) {
    const titleMatch = titlePattern.exec(match[1]);
    if (!titleMatch) continue;
    const rawUrl = titleMatch[1];
    const url = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
    if (!/^https?:\/\//i.test(url)) continue;
    const snippet = snippetPattern.exec(match[1])?.[1] ?? fallbackSnippet.exec(match[1])?.[1] ?? '';
    hits.push({
      title: decodeEntities(titleMatch[2]),
      url: url.slice(0, 2000),
      snippet: decodeEntities(snippet).slice(0, 3000),
      engine: 'bing',
      fetchedAt: new Date().toISOString(),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/**
 * Baidu HTML results. Mainland Bing degrades multi-term Chinese queries to a
 * single-character lookup (e.g. "中平六年 董卓" -> "中" dictionary pages), so
 * Baidu is the default engine for Chinese-language verification. Titles come
 * from <h3 class="t">; a real (non-redirect) URL is recovered from the result
 * block's embedded JSON when available, otherwise the baidu redirect is kept.
 */
function parseBaidu(html: string, limit: number): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  // Each natural result starts with an <h3 class="t..."> holding the title link.
  const titlePattern = /<h3[^>]*class="[^"]*\bt\b[^"]*"[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const seen = new Set<string>();
  for (const match of html.matchAll(titlePattern)) {
    const title = decodeEntities(match[2]);
    if (!title || seen.has(title)) continue;
    seen.add(title);
    const redirect = match[1].startsWith('//') ? `https:${match[1]}` : match[1];
    // Look ahead to the next result for an embedded real URL and abstract text.
    const window = html.slice(match.index, match.index + 6000);
    const realUrl = [...window.matchAll(/"url":"(https?:[^"]+)"/g)]
      .map((m) => m[1])
      .find((u) => !/baidu\.com\/link/i.test(u) && !u.includes('bdstatic'));
    const abstract = window.match(/class="[^"]*c-abstract[^"]*"[^>]*>([\s\S]*?)<\/span>/i)?.[1]
      ?? window.match(/class="[^"]*c-span-last[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1]
      ?? '';
    const url = realUrl ?? redirect;
    if (!/^https?:\/\//i.test(url)) continue;
    hits.push({
      title: title.slice(0, 300),
      url: url.slice(0, 2000),
      snippet: decodeEntities(abstract).slice(0, 3000),
      engine: 'baidu',
      fetchedAt: new Date().toISOString(),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/**
 * Zhihu Open Platform global search (real whole-web index, not zhihu.com-only):
 * GET /api/v1/content/global_search?Query=&Count=&Filter=&SearchDB=
 * Bearer auth via ZHIHU_ACCESS_SECRET. Results carry author and long content
 * excerpts, which verify far better against Chinese claims than HTML scraping.
 * The endpoint key is never persisted by evidence-writer: prefer the process
 * environment, then fall back to the in-memory config key supplied by the UI.
 */
const ZHIHU_ENDPOINT = 'https://developer.zhihu.com/api/v1/content/global_search';
const ZHIHU_COUNT_CAP = 20;

interface ZhihuHit {
  Title?: string;
  Url?: string;
  ContentText?: string;
  AuthorName?: string;
  EditTime?: number;
}

function parseZhihu(payload: unknown, limit: number): WebSearchHit[] {
  const root = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  const data = root.Data && typeof root.Data === 'object' ? root.Data as Record<string, unknown> : {};
  const items = Array.isArray(data.Items) ? data.Items as ZhihuHit[] : [];
  const hits: WebSearchHit[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const url = String(item.Url ?? '').trim();
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const title = String(item.Title ?? '').trim();
    const author = String(item.AuthorName ?? '').trim();
    let snippet = String(item.ContentText ?? '').trim();
    if (author) snippet = `作者：${author}\n${snippet}`;
    hits.push({
      title: title.slice(0, 240) || url,
      url: url.slice(0, 2000),
      snippet: decodeEntities(snippet).slice(0, 3000),
      engine: 'zhihu',
      fetchedAt: new Date().toISOString(),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    if (!response.ok) throw new Error(`搜索服务返回 ${response.status}`);
    return await response.json() as unknown;
  } finally {
    clearTimeout(timer);
  }
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    for (const key of ['results', 'organic', 'web', 'data']) {
      if (Array.isArray(object[key])) return object[key] as unknown[];
    }
  }
  return [];
}

function normalizeHit(item: unknown, engine: WebSearchProvider): WebSearchHit | null {
  if (!item || typeof item !== 'object') return null;
  const record = item as Record<string, unknown>;
  const nested = record.web && typeof record.web === 'object' ? record.web as Record<string, unknown> : record;
  const url = String(nested.url ?? nested.link ?? '').trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const title = String(nested.title ?? nested.name ?? '').trim();
  const snippet = String(nested.snippet ?? nested.content ?? nested.description ?? nested.text ?? '').trim();
  if (!title && !snippet) return null;
  return {
    title: title.slice(0, 240) || url,
    url: url.slice(0, 2000),
    snippet: snippet.slice(0, 3000),
    engine,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * === Automatic aggregation mode ===
 * No engine selection required. Tier 1 runs the whole-web Zhihu index (when a
 * secret is available) plus Baidu in parallel. If that yields fewer than the
 * requested number of hits, tier 2 adds Bing/DDG, and tier 3 tries paid APIs
 * when a key is configured. Results are de-duplicated by canonical URL and
 * ranked by source trust, excerpt richness and query-term coverage, so the
 * most citable sources surface first. Every engine failure is non-fatal.
 */
const SOURCE_WEIGHT: Record<WebSearchProvider, number> = {
  auto: 0, zhihu: 5, tavily: 4, serper: 4, brave: 4, baidu: 3, bing: 2, duckduckgo: 1.5,
};

function canonicalUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'spm', 'from']) {
      parsed.searchParams.delete(key);
    }
    return `${parsed.hostname.replace(/^www\./, '').toLowerCase()}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`;
  } catch {
    return url.toLowerCase();
  }
}

function queryTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const word of query.match(/[a-zA-Z][a-zA-Z0-9-]{1,}/g) ?? []) {
    if (word.length >= 2) terms.add(word.toLowerCase());
  }
  for (const block of query.match(/[\u4e00-\u9fa5]+/g) ?? []) {
    for (let index = 0; index + 2 <= block.length; index += 1) terms.add(block.slice(index, index + 2));
  }
  return [...terms].slice(0, 40);
}

function scoreHit(hit: WebSearchHit, terms: string[]): number {
  const text = `${hit.title} ${hit.snippet}`.toLowerCase();
  const matched = terms.reduce((count, term) => count + (text.includes(term) ? 1 : 0), 0);
  const coverage = terms.length ? matched / terms.length : 0;
  const excerptRichness = Math.min(hit.snippet.length / 300, 2);
  return SOURCE_WEIGHT[hit.engine] + coverage * 3 + excerptRichness;
}

/**
 * Call a single concrete engine through the public entry point (no recursion in auto).
 * `timeoutMs` is a hard ceiling: `searchWeb` clamps its own timeout from `config.timeoutMs`,
 * so without narrowing it here one dead engine could stall the whole tier for the full
 * global budget. The race fires slightly after the inner timeout so the inner (more
 * specific) warning normally wins.
 */
async function runEngine(config: WebSearchConfig, provider: WebSearchProvider, term: string, cap: number, timeoutMs: number): Promise<WebSearchResult> {
  const budget = Math.max(2000, Math.min(config.timeoutMs, timeoutMs));
  const scoped: WebSearchConfig = { ...config, provider, timeoutMs: budget };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expired = new Promise<WebSearchResult>((resolve) => {
      timer = setTimeout(() => resolve({ hits: [], warning: `${provider} 超时（>${budget}ms）` }), budget + 1500);
      timer.unref?.();
    });
    return await Promise.race([searchWeb(scoped, term, cap), expired]);
  } catch (error) {
    return { hits: [], warning: `${provider} 调用失败：${(error as Error).message}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function aggregateSearch(config: WebSearchConfig, term: string, cap: number, timeoutMs: number): Promise<WebSearchResult> {
  // Keep each engine fast so aggregation never stalls on a single dead endpoint.
  const engineTimeout = Math.min(timeoutMs, 10_000);
  const envZhihuKey = (process.env.ZHIHU_ACCESS_SECRET ?? '').trim();
  const warnings: string[] = [];

  const tier1: WebSearchProvider[] = [];
  if (envZhihuKey || config.apiKey.trim()) tier1.push('zhihu');
  tier1.push('baidu');
  const first = await Promise.all(tier1.map((provider) => runEngine(config, provider, term, cap, engineTimeout)));
  let hits = first.flatMap((result) => result.hits);
  warnings.push(...first.map((result) => result.warning).filter((warning): warning is string => Boolean(warning)));

  if (hits.length < cap) {
    const tier2 = await Promise.all(
      (['bing', 'duckduckgo'] as WebSearchProvider[]).map((provider) => runEngine(config, provider, term, cap, engineTimeout)),
    );
    hits = hits.concat(tier2.flatMap((result) => result.hits));
    warnings.push(...tier2.map((result) => result.warning).filter((warning): warning is string => Boolean(warning)));
  }

  // Paid engines only make sense when a UI key exists and it isn't the Zhihu secret.
  if (hits.length < cap && config.apiKey.trim() && !envZhihuKey) {
    const tier3 = await Promise.all(
      (['tavily', 'serper', 'brave'] as WebSearchProvider[]).map((provider) => runEngine(config, provider, term, cap, engineTimeout)),
    );
    hits = hits.concat(tier3.flatMap((result) => result.hits));
    warnings.push(...tier3.map((result) => result.warning).filter((warning): warning is string => Boolean(warning)));
  }

  const terms = queryTerms(term);
  const merged = new Map<string, { hit: WebSearchHit; score: number; engines: Set<string> }>();
  for (const hit of hits) {
    const key = canonicalUrl(hit.url);
    const existing = merged.get(key);
    if (existing) {
      existing.engines.add(hit.engine);
      if (hit.snippet.length > existing.hit.snippet.length) existing.hit = hit;
    } else {
      merged.set(key, { hit, score: scoreHit(hit, terms), engines: new Set([hit.engine]) });
    }
  }

  const ranked = [...merged.values()]
    .map((entry) => ({ ...entry, score: entry.score + (entry.engines.size - 1) * 1.5 }))
    .sort((a, b) => b.score - a.score)
    .slice(0, cap)
    .map((entry) => entry.hit);

  const warning = ranked.length === 0 && warnings.length
    ? `所有联网搜索均未返回结果：${warnings.join('；')}`
    : warnings.length
      ? `部分搜索引擎未返回结果：${warnings.join('；')}`
      : undefined;
  return { hits: ranked, warning };
}

/** Run one web search. Failures produce a warning and zero hits, never an exception. */
export async function searchWeb(
  config: WebSearchConfig,
  query: string,
  limit = config.maxResults,
): Promise<WebSearchResult> {
  if (!config.enabled) {
    return { hits: [], warning: '联网核查未启用（需在设置中打开）' };
  }
  const term = query.trim();
  if (!term) return { hits: [] };

  const cap = Math.max(1, Math.min(limit, config.maxResults));
  const timeoutMs = Math.max(2000, Math.min(config.timeoutMs, 60_000));
  if (config.provider === 'auto') {
    return aggregateSearch(config, term, cap, timeoutMs);
  }
  try {
    if (config.provider === 'duckduckgo') {
      if (config.apiKey) {
        return { hits: [], warning: 'DuckDuckGo 模式不需要 API Key，请清空后重试' };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(term)}`, {
          signal: controller.signal,
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; evidence-writer/1.0)' },
        });
        if (!response.ok) throw new Error(`搜索服务返回 ${response.status}`);
        return { hits: parseDuckDuckGo(await response.text(), cap) };
      } finally {
        clearTimeout(timer);
      }
    }

    if (config.provider === 'baidu') {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(
          `https://www.baidu.com/s?wd=${encodeURIComponent(term)}`,
          {
            signal: controller.signal,
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
              'Accept-Language': 'zh-CN,zh;q=0.9',
            },
          },
        );
        if (!response.ok) throw new Error(`搜索服务返回 ${response.status}`);
        return { hits: parseBaidu(await response.text(), cap) };
      } finally {
        clearTimeout(timer);
      }
    }

    if (config.provider === 'bing') {
      // No API key: query the public HTML endpoint and keep only displayable excerpts.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(
          `https://cn.bing.com/search?q=${encodeURIComponent(term)}&setlang=zh-CN`,
          {
            signal: controller.signal,
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; evidence-writer/1.0)' },
          },
        );
        if (!response.ok) throw new Error(`搜索服务返回 ${response.status}`);
        return { hits: parseBing(await response.text(), cap) };
      } finally {
        clearTimeout(timer);
      }
    }

    if (config.provider === 'zhihu') {
      // Key comes from the process environment first so it never has to be
      // typed into (or persisted by) the UI. The UI-supplied key is a fallback.
      const key = (process.env.ZHIHU_ACCESS_SECRET ?? '').trim() || config.apiKey.trim();
      if (!key) {
        return {
          hits: [],
          warning: '知乎全网搜索需要 Access Secret：设置环境变量 ZHIHU_ACCESS_SECRET，或在设置里填写 API Key',
        };
      }
      const params = new URLSearchParams({
        Query: term,
        Count: String(Math.min(cap, ZHIHU_COUNT_CAP)),
      });
      const override = (process.env.ZHIHU_GLOBAL_SEARCH_URL ?? '').trim();
      const endpoint = override || ZHIHU_ENDPOINT;
      const payload = await fetchJson(`${endpoint}?${params.toString()}`, {
        headers: {
          Authorization: `Bearer ${key}`,
          'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
        },
      }, timeoutMs);
      return { hits: parseZhihu(payload, cap) };
    }

    if (!config.apiKey.trim()) {
      return { hits: [], warning: `${config.provider} 需要配置 API Key` };
    }

    let payload: unknown;
    if (config.provider === 'tavily') {
      payload = await fetchJson('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: config.apiKey.trim(), query: term, max_results: cap, search_depth: 'basic' }),
      }, timeoutMs);
    } else if (config.provider === 'serper') {
      payload = await fetchJson('https://google.serper.dev/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': config.apiKey.trim() },
        body: JSON.stringify({ q: term, num: cap }),
      }, timeoutMs);
    } else {
      payload = await fetchJson(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(term)}&count=${cap}`, {
        headers: { Accept: 'application/json', 'X-Subscription-Token': config.apiKey.trim() },
      }, timeoutMs);
    }

    const hits = asArray(payload)
      .map((item) => normalizeHit(item, config.provider))
      .filter((hit): hit is WebSearchHit => hit !== null)
      .slice(0, cap);
    return { hits };
  } catch (error) {
    return { hits: [], warning: `联网核查失败：${(error as Error).message}` };
  }
}

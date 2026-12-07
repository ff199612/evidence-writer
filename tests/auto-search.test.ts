import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultWebSearchConfig, searchWeb, type WebSearchConfig } from '../src/web-search.js';

function textResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/html' } });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function autoConfig(overrides: Partial<WebSearchConfig> = {}): WebSearchConfig {
  return { ...defaultWebSearchConfig(), enabled: true, provider: 'auto', ...overrides };
}

const baiduHtml = (titles: string[]) => `<html>${titles.map((title, index) => `
  <div class="result c-container">
    <h3 class="t"><a href="https://baidu.example/r/${index}">${title}</a></h3>
    <span class="c-abstract">百度摘要 ${title} 内容</span>
  </div>`).join('')}</html>`;

const zhihuPayload = (items: Array<{ title: string; url: string; content: string }>) => ({
  Code: 0,
  Data: {
    Items: items.map((item) => ({ Title: item.title, Url: item.url, ContentText: item.content, AuthorName: '作者' })),
  },
});

describe('Automatic web-search aggregation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('is the default provider and requires explicit opt-in', async () => {
    expect(defaultWebSearchConfig().provider).toBe('auto');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = await searchWeb(defaultWebSearchConfig(), 'secret');
    expect(result.hits).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.warning).toContain('未启用');
  });

  it('merges Zhihu whole-web results with Baidu in tier 1 and ranks by trust', async () => {
    vi.stubEnv('ZHIHU_ACCESS_SECRET', 'env-secret');
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('developer.zhihu.com')) {
        return jsonResponse(zhihuPayload([
          { title: '董卓废立详考', url: 'https://history.example/zhu', content: '中平六年董卓入洛阳废少帝立刘协，逐字记载' },
        ]));
      }
      if (String(url).includes('baidu.com')) return textResponse(baiduHtml(['董卓入洛阳']));
      return textResponse('');
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await searchWeb(autoConfig({ maxResults: 6 }), '中平六年 董卓 废少帝 刘协', 6);

    expect(result.hits.length).toBeGreaterThanOrEqual(2);
    expect(result.hits[0].engine).toBe('zhihu');
    expect(result.hits[0].snippet).toContain('中平六年');
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes('developer.zhihu.com'))).toBe(true);
    expect(urls.some((url) => url.includes('baidu.com/s'))).toBe(true);
  });

  it('de-duplicates the same canonical URL found by multiple engines', async () => {
    vi.stubEnv('ZHIHU_ACCESS_SECRET', 'env-secret');
    const sharedUrl = 'https://example.org/shared?utm_source=zhihu';
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('developer.zhihu.com')) {
        return jsonResponse(zhihuPayload([{ title: '共享来源', url: sharedUrl, content: '一段较长的知乎全网搜索摘要内容' }]));
      }
      if (String(url).includes('baidu.com')) {
        return textResponse(`<div class="result"><h3 class="t"><a href="https://example.org/shared">共享来源</a></h3><span class="c-abstract">摘要</span></div>`);
      }
      return textResponse('');
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await searchWeb(autoConfig(), '共享来源', 6);

    expect(result.hits.filter((hit) => hit.url.includes('example.org/shared'))).toHaveLength(1);
  });

  it('falls through to Bing/DDG when tier 1 is thin, and never throws on engine failure', async () => {
    vi.stubEnv('ZHIHU_ACCESS_SECRET', '');
    const fetchMock = vi.fn(async (url: string) => {
      const target = String(url);
      if (target.includes('baidu.com')) return textResponse('');
      if (target.includes('bing.com')) return new Response('blocked', { status: 403 });
      if (target.includes('duckduckgo.com')) {
        return textResponse('<div class="result result__body"><a class="result__a" href="https://ddg.example/hit">DDG 命中</a><a class="result__snippet">摘要</a></div>');
      }
      return textResponse('');
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await searchWeb(autoConfig({ apiKey: '' }), '冷门查询', 6);

    expect(result.hits.length).toBeGreaterThanOrEqual(1);
    expect(result.hits.some((hit) => hit.engine === 'duckduckgo')).toBe(true);
    expect(result.warning ?? '').toContain('403');
  });

  it('returns a clear warning when every engine fails', async () => {
    vi.stubEnv('ZHIHU_ACCESS_SECRET', '');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));

    const result = await searchWeb(autoConfig({ apiKey: '' }), '任何查询', 6);

    expect(result.hits).toEqual([]);
    expect(result.warning ?? '').toContain('所有联网搜索均未返回结果');
  });

  it('does not send the Zhihu secret as a paid-API key', async () => {
    vi.stubEnv('ZHIHU_ACCESS_SECRET', 'env-secret');
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('developer.zhihu.com')) return jsonResponse(zhihuPayload([]));
      return textResponse('');
    });
    vi.stubGlobal('fetch', fetchMock);

    await searchWeb(autoConfig({ apiKey: '' }), '查询', 6);

    const paidCalls = fetchMock.mock.calls.filter((call) => {
      const url = String(call[0]);
      return url.includes('tavily') || url.includes('serper') || url.includes('brave');
    });
    expect(paidCalls).toHaveLength(0);
  });
});

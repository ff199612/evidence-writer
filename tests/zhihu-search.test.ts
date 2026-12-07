import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultWebSearchConfig, searchWeb, type WebSearchConfig } from '../src/web-search.js';

function zhihuPayload() {
  return {
    Code: 0,
    Message: 'success',
    Data: {
      Items: [
        {
          Title: '董卓入洛阳与废立之事',
          Url: 'https://example.org/zhu-records',
          ContentText: '中平六年，董卓率兵进入洛阳，废汉少帝，立陈留王刘协为帝。',
          AuthorName: '文史研究者',
          EditTime: 1_700_000_000,
        },
        {
          Title: 'No content hit',
          Url: 'https://example.org/empty',
          ContentText: '',
          AuthorName: '',
        },
        // Duplicate + invalid URL must be dropped.
        { Title: 'dup', Url: 'https://example.org/zhu-records', ContentText: 'dup' },
        { Title: 'bad', Url: 'javascript:alert(1)', ContentText: 'bad' },
      ],
    },
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

const zhihuConfig = (overrides: Partial<WebSearchConfig> = {}): WebSearchConfig => ({
  ...defaultWebSearchConfig(),
  enabled: true,
  provider: 'zhihu',
  ...overrides,
});

describe('Zhihu Open Platform global-search provider', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('queries the whole-web endpoint with Bearer env secret and maps Data.Items', async () => {
    vi.stubEnv('ZHIHU_ACCESS_SECRET', 'env-secret');
    const fetchMock = vi.fn(async () => jsonResponse(zhihuPayload()));
    vi.stubGlobal('fetch', fetchMock);

    const result = await searchWeb(zhihuConfig({ maxResults: 5 }), '董卓 废少帝 刘协', 5);

    expect(result.hits).toHaveLength(2);
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain('developer.zhihu.com/api/v1/content/global_search');
    expect(url).toContain('Query=');
    expect(url).toContain('Count=5');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer env-secret');
    expect(headers['X-Request-Timestamp']).toMatch(/^\d+$/);
    expect(result.hits[0]).toMatchObject({
      title: '董卓入洛阳与废立之事',
      url: 'https://example.org/zhu-records',
      engine: 'zhihu',
    });
    expect(result.hits[0].snippet).toContain('作者：文史研究者');
    expect(result.hits[0].snippet).toContain('中平六年');
  });

  it('falls back to the in-memory API key when the environment has none', async () => {
    vi.stubEnv('ZHIHU_ACCESS_SECRET', '');
    const fetchMock = vi.fn(async () => jsonResponse(zhihuPayload()));
    vi.stubGlobal('fetch', fetchMock);

    const result = await searchWeb(zhihuConfig({ apiKey: 'ui-key' }), 'query', 3);

    expect(result.hits).toHaveLength(2);
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer ui-key');
  });

  it('reports a clear warning when no key is available and never calls the network', async () => {
    vi.stubEnv('ZHIHU_ACCESS_SECRET', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await searchWeb(zhihuConfig(), 'query', 3);

    expect(result.hits).toEqual([]);
    expect(result.warning).toContain('ZHIHU_ACCESS_SECRET');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('degrades to a warning on HTTP failure instead of throwing', async () => {
    vi.stubEnv('ZHIHU_ACCESS_SECRET', 'env-secret');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Forbidden', { status: 403 })));

    const result = await searchWeb(zhihuConfig(), 'query', 3);

    expect(result.hits).toEqual([]);
    expect(result.warning).toContain('403');
  });

  it('honors a custom endpoint override for proxy/gateway deployments', async () => {
    vi.stubEnv('ZHIHU_ACCESS_SECRET', 'env-secret');
    vi.stubEnv('ZHIHU_GLOBAL_SEARCH_URL', 'https://proxy.example.com/zhihu/search');
    const fetchMock = vi.fn(async () => jsonResponse(zhihuPayload()));
    vi.stubGlobal('fetch', fetchMock);

    await searchWeb(zhihuConfig(), 'query', 3);

    expect(String(fetchMock.mock.calls[0][0])).toContain('proxy.example.com/zhihu/search');
  });
});

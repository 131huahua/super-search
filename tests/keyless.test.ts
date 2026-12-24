import { describe, expect, it } from 'vitest';
import { buildProviders, normalizeKeys } from '../src/layers/web/providers/registry.js';
import { DEFAULT_CONFIG, type Config } from '../src/config/types.js';
import { exa, parseExaMcpText } from '../src/layers/web/providers/exa.js';
import { tavily } from '../src/layers/web/providers/tavily.js';
import { firecrawl } from '../src/layers/web/providers/firecrawl.js';
import type { HttpFn, ProviderCtx, SearchQuery } from '../src/layers/web/providers/types.js';

/** 用默认配置造一个完整 Config，只改 integrations/providers 这些关心的段 */
function cfg(patch: Partial<Config> = {}): Config {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    ...patch,
  } as Config;
}

function runtimeOf(config: Config, id: string) {
  return buildProviders(config).find((r) => r.provider.id === id)!;
}

const QUERY: SearchQuery = { query: 'q', maxResults: 3 };

/**
 * 抓一次 provider 调用：记下 URL 与请求头，返回固定的响应体。
 * 输入：响应 JSON 与状态码；输出：ctx 和一个读取最后一次请求的闭包。
 */
function capture(body: unknown, status = 200) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const http: HttpFn = async (url, init) => {
    calls.push({
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: String(init?.body ?? ''),
    });
    return {
      ok: status < 400,
      status,
      headers: { get: () => null },
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
      json: async () => body,
    };
  };
  const ctx: ProviderCtx = { timeoutMs: 1000, config: {}, http };
  return { calls, ctx };
}

describe('keyless 档注册', () => {
  it('exa / tavily / firecrawl 没 key 也启用，且标记为 keyless', () => {
    const c = cfg();
    for (const id of ['exa', 'tavily', 'firecrawl']) {
      const rt = runtimeOf(c, id);
      expect(rt.enabled).toBe(true);
      expect(rt.keyMode).toBe('keyless');
      expect(rt.keys).toEqual([]);
    }
  });

  it('配了 key 就走 keyed', () => {
    const rt = runtimeOf(cfg({ providers: { tavily: { key: 'tvly-x' } } }), 'tavily');
    expect(rt.keyMode).toBe('keyed');
    expect(rt.keys).toEqual(['tvly-x']);
  });

  it('keyless=off 且没 key 时禁用', () => {
    const rt = runtimeOf(cfg({ providers: { exa: { keyless: 'off' } } }), 'exa');
    expect(rt.enabled).toBe(false);
    expect(rt.keyMode).toBe('keyed');
  });

  it('keyless=only 时即使有 key 也走匿名档', () => {
    const rt = runtimeOf(
      cfg({ providers: { tavily: { key: 'tvly-x', keyless: 'only' } } }),
      'tavily',
    );
    expect(rt.keyMode).toBe('keyless');
  });

  it('不支持 keyless 的引擎不会因为缺 key 被悄悄启用', () => {
    const rt = runtimeOf(cfg(), 'brave');
    expect(rt.enabled).toBe(false);
    expect(rt.keyMode).toBe('keyed');
  });
});

describe('FreeSearch 单引擎档（P3）', () => {
  it('聚合档默认启用，单引擎档默认关闭', () => {
    expect(runtimeOf(cfg(), 'freesearch-cn').enabled).toBe(true);
    const single = runtimeOf(cfg(), 'freesearch-cn-bing');
    expect(single).toBeDefined();
    expect(single.enabled).toBe(false);
  });

  it('显式 enabled:true 后单引擎档参与路由', () => {
    const rt = runtimeOf(
      cfg({ providers: { 'freesearch-cn-bing': { enabled: true } } }),
      'freesearch-cn-bing',
    );
    expect(rt.enabled).toBe(true);
  });
});

describe('多 key 解析', () => {
  it('逗号、分号、换行都能分隔，并去重', () => {
    expect(normalizeKeys('a,b;c\nd', ['b', ' e '])).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('单字符串 keys 也接受', () => {
    expect(normalizeKeys(undefined, 'k1,k2')).toEqual(['k1', 'k2']);
  });
});

describe('tavily keyless', () => {
  it('没 key 时发 keyless 头、不带 authorization', async () => {
    const { calls, ctx } = capture({ results: [] });
    await tavily.search(QUERY, ctx);
    expect(calls[0]!.headers['x-tavily-access-mode']).toBe('keyless');
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });

  it('有 key 时走 Bearer，且不再发 keyless 头', async () => {
    const { calls, ctx } = capture({ results: [] });
    await tavily.search(QUERY, { ...ctx, key: 'tvly-x' });
    expect(calls[0]!.headers.authorization).toBe('Bearer tvly-x');
    expect(calls[0]!.headers['x-tavily-access-mode']).toBeUndefined();
  });

  it('「最近 3 天」折成 week 档，「某日期之后」用 start_date 精确传', async () => {
    const a = capture({ results: [] });
    await tavily.search({ ...QUERY, days: 3 }, a.ctx);
    // 3 天落在「一天太紧、两周太松」之间，按 7 天档处理
    expect(JSON.parse(a.calls[0]!.body).time_range).toBe('week');

    const b = capture({ results: [] });
    await tavily.search({ ...QUERY, after: '2026-11-01' }, b.ctx);
    expect(JSON.parse(b.calls[0]!.body).start_date).toBe('2026-11-01');
  });
});

describe('firecrawl', () => {
  it('匿名档不带 authorization', async () => {
    const { calls, ctx } = capture({ success: true, data: { web: [] } });
    await firecrawl.search(QUERY, ctx);
    expect(calls[0]!.url).toContain('/v2/search');
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });

  it('解析 data.web 与旧版 data[] 两种形状', async () => {
    const v2 = capture({
      success: true,
      data: { web: [{ url: 'https://a.example', title: 'A', description: 'd' }] },
    });
    const r2 = await firecrawl.search(QUERY, v2.ctx);
    expect(r2[0]).toMatchObject({ url: 'https://a.example', title: 'A' });

    const v1 = capture({
      success: true,
      data: [{ url: 'https://b.example', title: 'B' }],
    });
    const r1 = await firecrawl.search(QUERY, v1.ctx);
    expect(r1[0]?.url).toBe('https://b.example');
  });

  it('绝对日期转成 Google cdr 语法', async () => {
    const { calls, ctx } = capture({ success: true, data: { web: [] } });
    await firecrawl.search({ ...QUERY, after: '2026-11-05' }, ctx);
    expect(JSON.parse(calls[0]!.body).tbs).toBe('cdr:1,cd_min:11/5/2026');
  });
});

describe('exa 匿名档解析', () => {
  it('从 Title/URL/Published/Highlights 文本里还原结果', () => {
    const text = [
      'Title: First result',
      'URL: https://a.example/x',
      'Published: 2026-01-02T00:00:00.000Z',
      'Author: N/A',
      'Highlights:',
      'some highlight text',
      '---',
      'Title: Second',
      'URL: https://b.example/y',
      'Published: N/A',
      'Highlights:',
      'other text',
    ].join('\n');

    const out = parseExaMcpText(text, 10);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      url: 'https://a.example/x',
      title: 'First result',
      publishedAt: '2026-01-02T00:00:00.000Z',
    });
    // N/A 不能被当成一个真日期
    expect(out[1]!.publishedAt).toBeNull();
  });

  it('SSE 响应能被解开并转成结果', async () => {
    const payload = {
      result: {
        content: [
          { type: 'text', text: 'Title: T\nURL: https://c.example\nPublished: N/A\nHighlights:\nh' },
        ],
      },
    };
    const { calls, ctx } = capture(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    const results = await exa.search(QUERY, ctx); // 无 key = 匿名档
    expect(calls[0]!.url).toContain('mcp.exa.ai');
    expect(results[0]?.url).toBe('https://c.example');
  });
});

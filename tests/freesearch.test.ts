import { beforeEach, describe, expect, it } from 'vitest';
import { searchFreeEngines, FREE_ENGINES, resetFreeEngineCooldowns, engineCooldownRemaining } from '../src/layers/web/freesearch/index.js';
import { resetStartpageTokenCache } from '../src/layers/web/freesearch/engines/startpage.js';
import { dedupeKey, parseGenericAnchors } from '../src/layers/web/freesearch/utils.js';
import { makeFreeSearch } from '../src/layers/web/providers/freesearch.js';
import type { HttpFn, HttpResponse, ProviderCtx } from '../src/layers/web/providers/types.js';

/** 构造一个按 URL 片段返回固定响应的假 http，记录调用。 */
function fakeHttp(routes: Array<[RegExp, Partial<HttpResponse> & { body: string }]>): { http: HttpFn; calls: string[] } {
  const calls: string[] = [];
  const http: HttpFn = async (url) => {
    calls.push(url);
    for (const [re, r] of routes) {
      if (re.test(url)) {
        return {
          ok: r.ok ?? true,
          status: r.status ?? 200,
          headers: r.headers ?? { get: () => null },
          text: async () => r.body,
          json: async () => JSON.parse(r.body),
        } as HttpResponse;
      }
    }
    return {
      ok: false,
      status: 404,
      headers: { get: () => null },
      text: async () => 'not found',
      json: async () => ({}),
    } as HttpResponse;
  };
  return { http, calls };
}

const H = { get: () => null } as unknown as HttpResponse['headers'];

beforeEach(() => {
  // 冷却表是进程级状态：每个用例从干净状态起跑，避免上一条失败让下一条被跳过
  resetFreeEngineCooldowns();
  resetStartpageTokenCache();
});

describe('FreeSearch 各引擎解析', () => {
  it('Bing：解析 b_algo、解码 /ck/a 跳转并跳过广告', async () => {
    const html = `<html><body><ol id="b_results">
      <li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&amp;&amp;u=a1aHR0cHM6Ly9vcGVuYWkuY29tLw&amp;ntb=1">OpenAI</a></h2><div class="b_caption"><p>官网</p></div></li>
      <li class="b_algo b_ad"><h2><a href="https://ad.example/">广告</a></h2></li>
    </ol></body></html>`;
    const { http } = fakeHttp([[/bing\.com\/search/, { body: html, headers: H }]]);
    const out = await searchFreeEngines(['bing'], { http, query: 'OpenAI', limit: 5, lang: 'en' });
    expect(out.failures).toEqual([]);
    expect(out.hits).toHaveLength(1);
    expect(out.hits[0]!.url).toBe('https://openai.com/');
    expect(out.hits[0]!.snippet).toBe('官网');
  });

  it('Bing：验证码页报 rate_limit', async () => {
    const html = '<html><title>验证码</title><body>请验证</body></html>';
    const { http } = fakeHttp([[/bing\.com\/search/, { body: html, headers: H }]]);
    const out = await searchFreeEngines(['bing'], { http, query: 'x', limit: 5 });
    expect(out.failures[0]?.code).toBe('rate_limit');
  });

  it('360：解析 res-list 与 data-mdurl', async () => {
    const html = `<ul class="result"><li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=x" data-mdurl="https://www.mi.com/xiaomi-13">小米13</a></h3><p class="res-desc">参考价格 3999</p></li></ul>`;
    const { http } = fakeHttp([[/so\.com\/s\?q=/, { body: html, headers: H }]]);
    const out = await searchFreeEngines(['so360'], { http, query: '小米13', limit: 5 });
    expect(out.hits[0]).toMatchObject({ title: '小米13', url: 'https://www.mi.com/xiaomi-13', snippet: '参考价格 3999' });
  });

  it('百度：安全验证页识别与正常结果解析', async () => {
    const challenge = '<html><title>百度安全验证</title><body>百度安全验证</body></html>';
    const f1 = fakeHttp([[/baidu\.com\/s/, { body: challenge, headers: H }]]);
    const r1 = await searchFreeEngines(['baidu'], { http: f1.http, query: 'x', limit: 5 });
    expect(r1.failures[0]?.code).toBe('rate_limit');

    const html = `<div id="content_left"><div><h3><a href="https://example.com/a">结果A</a></h3><div class="cos-row">摘要A</div></div></div>`;
    // 上一步失败让 baidu 进了冷却；这一条单独测正常解析，先清冷却
    resetFreeEngineCooldowns();
    const f2 = fakeHttp([[/baidu\.com\/s/, { body: html, headers: H }]]);
    const r2 = await searchFreeEngines(['baidu'], { http: f2.http, query: 'x', limit: 5 });
    expect(r2.hits[0]).toMatchObject({ title: '结果A', url: 'https://example.com/a', snippet: '摘要A' });
  });

  it('搜狗：解析 vrwrap 并还原 url 参数', async () => {
    const html = `<div id="main"><div class="vrwrap"><h3><a href="/link?url=https%3A%2F%2Fexample.com%2Fs">搜狗结果</a></h3><p class="str_info">摘要S</p></div></div>`;
    const { http } = fakeHttp([[/sogou\.com\/web/, { body: html, headers: H }]]);
    const out = await searchFreeEngines(['sogou'], { http, query: 'x', limit: 5 });
    expect(out.hits[0]).toMatchObject({ title: '搜狗结果', url: 'https://example.com/s', snippet: '摘要S' });
  });

  it('DuckDuckGo：lite 解析与重定向解码；被挑战时尝试 html 后报错', async () => {
    const lite = `<a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fopenai.com%2F">OpenAI</a><td class="result-snippet">官网</td>`;
    const { http } = fakeHttp([[/lite\.duckduckgo\.com/, { body: lite, headers: H }]]);
    const out = await searchFreeEngines(['duckduckgo'], { http, query: 'OpenAI', limit: 3 });
    expect(out.hits[0]).toMatchObject({ title: 'OpenAI', url: 'https://openai.com/', snippet: '官网' });

    const challenge = '<html><body>Unfortunately, bots use DuckDuckGo too. Please complete the following challenge</body></html>';
    const f2 = fakeHttp([
      [/lite\.duckduckgo\.com/, { body: challenge, headers: H }],
      [/html\.duckduckgo\.com/, { body: challenge, headers: H }],
    ]);
    const r2 = await searchFreeEngines(['duckduckgo'], { http: f2.http, query: 'x', limit: 3 });
    expect(r2.failures[0]?.code).toBe('rate_limit');
  });

  it('Hacker News：解析 Algolia JSON 与 publishedAt', async () => {
    const json = JSON.stringify({
      hits: [
        { objectID: '1', title: 'HN Story', url: 'https://example.com/hn', author: 'bob', points: 10, num_comments: 2, created_at: '2026-01-02T03:04:05.000Z' },
        { objectID: '2', title: 'Ask HN', author: 'amy', points: 3, num_comments: 0 },
      ],
    });
    const { http } = fakeHttp([[/hn\.algolia\.com/, { body: json, headers: H }]]);
    const out = await searchFreeEngines(['hackernews'], { http, query: 'x', limit: 5, lang: 'en' });
    expect(out.hits[0]).toMatchObject({ title: 'HN Story', url: 'https://example.com/hn', publishedAt: '2026-01-02T03:04:05.000Z' });
    expect(out.hits[0]!.snippet).toContain('By bob');
    expect(out.hits[1]!.url).toBe('https://news.ycombinator.com/item?id=2');
  });

  it('Startpage：取 sc token 后 POST 搜索并解析结果；验证页报 rate_limit', async () => {
    const home = `<form action="/sp/search"><input name="sc" value="tok-123"></form>`;
    const results = `<div><a class="result-title result-link" href="https://example.com/sp"><h2>Example SP</h2></a><p class="description">摘要SP</p></div>`;
    const seen: Array<{ url: string; body?: string }> = [];
    const http: HttpFn = async (url, init) => {
      seen.push({ url, ...(init?.body ? { body: init.body } : {}) });
      const body = /\/sp\/search/.test(url) ? results : home;
      return { ok: true, status: 200, headers: H, text: async () => body, json: async () => ({}) } as HttpResponse;
    };
    const out = await searchFreeEngines(['startpage'], { http, query: 'Example SP', limit: 5, lang: 'en' });
    expect(out.failures).toEqual([]);
    expect(out.hits[0]).toMatchObject({ title: 'Example SP', url: 'https://example.com/sp', snippet: '摘要SP' });
    expect(seen[1]!.body).toContain('sc=tok-123');

    resetStartpageTokenCache();
    const chHttp: HttpFn = async () => ({ ok: true, status: 200, headers: H, text: async () => '<title>Verifying your request... Anubis</title>', json: async () => ({}) } as HttpResponse);
    const r2 = await searchFreeEngines(['startpage'], { http: chHttp, query: 'x', limit: 5 });
    expect(r2.failures[0]?.code).toBe('rate_limit');
  });

  it('AnySearch：解析 JSON 结果并过滤 Google 加密跳转链', async () => {
    const json = JSON.stringify({
      code: 0,
      data: { results: [
        { title: 'DeepSeek Platform', url: 'https://platform.deepseek.com/', snippet: '官方', content: '官方内容' },
        { title: 'Goto', url: 'https://www.google.com/goto?url=CAESabc' },
        { title: 'Node.js', url: 'https://nodejs.org/en', snippet: '官网' },
      ] },
    });
    const { http } = fakeHttp([[/api\.anysearch\.com/, { body: json, headers: H }]]);
    const out = await searchFreeEngines(['anysearch'], { http, query: 'deepseek', limit: 5 });
    expect(out.failures).toEqual([]);
    expect(out.hits.map((h) => h.url)).toEqual(['https://platform.deepseek.com/', 'https://nodejs.org/en']);
    expect(out.hits[0]!.snippet).toBe('官方');
  });

  it('微信文章：解析搜狗微信卡片并保留相对 /link 链', async () => {
    const html = `<ul class="news-list"><li id="sogou_vr_11002601_box_0"><h3><a href="/link?url=signed1"><span>公众号文章</span></a></h3><p class="txt-info">摘要W</p></li></ul>`;
    const { http } = fakeHttp([[/wx\.sogou\.com\/weixin/, { body: html, headers: H }]]);
    const out = await searchFreeEngines(['wechat'], { http, query: '公众号', limit: 5, lang: 'zh' });
    expect(out.hits[0]).toMatchObject({ title: '公众号文章', url: 'https://weixin.sogou.com/link?url=signed1', snippet: '摘要W' });
  });

  it('今日头条：从 JSON 岛提取 article_url 与标题', async () => {
    const html = `<html><script>var data = {"title":"头条\u003cem\u003e测试\u003c/em\u003e文章","article_url":"https://toutiao.com/group/123456/"};</script></html>`;
    const { http } = fakeHttp([[/so\.toutiao\.com\/search/, { body: html, headers: H }]]);
    const out = await searchFreeEngines(['toutiao'], { http, query: '测试', limit: 5, lang: 'zh' });
    expect(out.hits[0]).toMatchObject({ title: '头条测试文章', url: 'https://www.toutiao.com/group/123456/' });
  });

  it('搜狗 /link 中间页：用 manual 跳转换回真实地址；解不出保留原链', async () => {
    const html = `<div id="main"><div class="vrwrap"><h3><a href="/link?url=abc">中间页结果</a></h3></div></div>`;
    const http: HttpFn = async (url, init) => {
      if (/sogou\.com\/web/.test(url)) return { ok: true, status: 200, headers: H, text: async () => html, json: async () => ({}) } as HttpResponse;
      // 中间页：必须带 redirect:'manual' 才会拿到 302，而不是被 makeHttp 跟随或报错
      expect(init?.redirect).toBe('manual');
      return { ok: false, status: 302, headers: { get: (n: string) => (n.toLowerCase() === 'location' ? 'https://example.com/real' : null) }, text: async () => '', json: async () => ({}) } as HttpResponse;
    };
    const out = await searchFreeEngines(['sogou'], { http, query: 'x', limit: 5 });
    expect(out.hits[0]!.url).toBe('https://example.com/real');
  });

  it('通用兜底解析：专用选择器失效时捞结果，并过滤导航与站点自身域名', () => {
    const html = `<a href="https://www.example.com/a?utm_source=x">Example A</a><a href="/login">登录</a><a href="https://www.so.com/x">站内</a>`;
    const hits = parseGenericAnchors(html, { ignoreHosts: ['so.com'], origin: 'https://www.so.com', limit: 5 });
    expect(hits.map((h) => h.title)).toEqual(['Example A']);
    expect(dedupeKey('https://example.com/a?utm_source=x')).toBe(dedupeKey('https://example.com/a/'));
  });

  it('时间过滤：Bing 带 qft、DuckDuckGo 带 df；Provider 把 freshness 传进子引擎', async () => {
    const calls: string[] = [];
    const http: HttpFn = async (url) => {
      calls.push(url);
      if (/bing\.com/.test(url)) {
        const h = `<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/b">B</a></h2></li></ol>`;
        return { ok: true, status: 200, headers: H, text: async () => h, json: async () => ({}) } as HttpResponse;
      }
      const h = `<a class="result-link" href="https://example.com/d">D</a><td class="result-snippet">s</td>`;
      return { ok: true, status: 200, headers: H, text: async () => h, json: async () => ({}) } as HttpResponse;
    };
    await searchFreeEngines(['bing'], { http, query: 'x', limit: 5, freshness: 'week' });
    expect(calls[0]).toContain('qft=+filterui:age-lt10080');
    calls.length = 0;
    await searchFreeEngines(['duckduckgo'], { http, query: 'x', limit: 5, freshness: 'month' });
    expect(calls[0]).toContain('df=m');

    const provider = makeFreeSearch({
      id: 'fs-fresh', label: 'f', lang: { zh: 'weak', en: 'strong' }, egress: 'global', priority: 6, trust: 0.65,
      engines: [{ id: 'bing', lang: 'both' }],
    });
    calls.length = 0;
    await provider.search({ query: 'x', maxResults: 3, freshness: 'day' }, { timeoutMs: 5000, config: {}, http });
    expect(calls[0]).toContain('age-lt1440');
  });

  it('子引擎冷却：失败后短时间内跳过不再发请求，冷却结束后恢复', async () => {
    let calls = 0;
    const http: HttpFn = async () => {
      calls += 1;
      return { ok: false, status: 503, headers: H, text: async () => 'down', json: async () => ({}) } as HttpResponse;
    };
    const first = await searchFreeEngines(['bing'], { http, query: 'x', limit: 3 });
    expect(first.failures[0]?.code).toBe('network');
    expect(engineCooldownRemaining('bing')).toBeGreaterThan(0);
    const second = await searchFreeEngines(['bing'], { http, query: 'x', limit: 3 });
    expect(second.failures[0]?.code).toBe('cooldown');
    expect(calls).toBe(1);
    resetFreeEngineCooldowns();
    await searchFreeEngines(['bing'], { http, query: 'x', limit: 3 });
    expect(calls).toBe(2);
  });

  it('CSDN 与掘金：解析 JSON 接口', async () => {
    const csdn = JSON.stringify({ result_vos: [{ title: '<em>小米</em>教程', url_location: 'https://blog.csdn.net/a', digest: '摘要C', nickname: '作者A' }] });
    const juejin = JSON.stringify({
      err_no: 0,
      data: [{
        title_highlight: '<em>小米</em>文章',
        content_highlight: '内容J',
        result_model: { article_id: '123', article_info: { article_id: '123', digg_count: 5, view_count: 100 }, author_user_info: { user_name: '作者B' }, category: { category_name: '前端' }, tags: [] },
      }],
    });
    const { http } = fakeHttp([
      [/so\.csdn\.net/, { body: csdn, headers: H }],
      [/api\.juejin\.cn/, { body: juejin, headers: H }],
    ]);
    const c = await searchFreeEngines(['csdn'], { http, query: '小米', limit: 3 });
    expect(c.hits[0]).toMatchObject({ title: '小米 教程', url: 'https://blog.csdn.net/a' });
    const j = await searchFreeEngines(['juejin'], { http, query: '小米', limit: 3 });
    expect(j.hits[0]).toMatchObject({ title: '小米 文章', url: 'https://juejin.cn/post/123' });
    expect(j.hits[0]!.snippet).toContain('作者B');
  });
});

describe('FreeSearch Provider 行为', () => {
  const ctxOf = (http: HttpFn, extra: Partial<ProviderCtx> = {}): ProviderCtx => ({
    timeoutMs: 5000,
    config: {},
    http,
    ...extra,
  });

  it('按查询语言过滤子引擎；单引擎档固定只打指定引擎', async () => {
    const calls: string[] = [];
    const http: HttpFn = async (url) => {
      calls.push(url);
      if (/hn\.algolia\.com/.test(url)) return { ok: true, status: 200, headers: H, text: async () => JSON.stringify({ hits: [] }), json: async () => ({}) } as HttpResponse;
      return { ok: true, status: 200, headers: H, text: async () => '<html></html>', json: async () => ({}) } as HttpResponse;
    };
    const agg = makeFreeSearch({
      id: 'freesearch-test', label: 't', lang: { zh: 'strong', en: 'medium' }, egress: 'cn', priority: 8, trust: 0.65,
      engines: [{ id: 'hackernews', lang: 'en' }, { id: 'so360', lang: 'zh' }],
    });
    await agg.search({ query: '小米', maxResults: 3, lang: 'zh' }, ctxOf(http));
    expect(calls.some((u) => /so\.com/.test(u))).toBe(true);
    expect(calls.some((u) => /hn\.algolia/.test(u))).toBe(false);

    const single = makeFreeSearch({
      id: 'freesearch-test-single', label: 't', lang: { zh: 'strong', en: 'weak' }, egress: 'cn', priority: 7, trust: 0.65,
      engines: [{ id: 'so360', lang: 'zh' }], fixedEngine: 'so360', defaultEnabled: false,
    });
    expect(single.defaultEnabled).toBe(false);
    const calls2: string[] = [];
    await single.search({ query: 'x', maxResults: 3 }, ctxOf(async (u) => { calls2.push(u); return { ok: true, status: 200, headers: H, text: async () => '<html></html>', json: async () => ({}) } as HttpResponse; }, { config: { engines: ['hackernews'] } }));
    expect(calls2.some((u) => /so\.com/.test(u))).toBe(true);
  });

  it('部分子引擎失败只写 warnings；全部失败才抛错', async () => {
    const html360 = `<ul class="result"><li class="res-list"><h3 class="res-title"><a data-mdurl="https://example.com/a">A</a></h3></li></ul>`;
    const http: HttpFn = async (url) => /so\.com/.test(url)
      ? { ok: true, status: 200, headers: H, text: async () => html360, json: async () => ({}) } as HttpResponse
      : { ok: false, status: 503, headers: H, text: async () => 'down', json: async () => ({}) } as HttpResponse;
    const warnings: string[] = [];
    const provider = makeFreeSearch({
      id: 'fs', label: 'fs', lang: { zh: 'strong', en: 'weak' }, egress: 'cn', priority: 8, trust: 0.65,
      engines: [{ id: 'so360', lang: 'zh' }, { id: 'bing', lang: 'both' }],
    });
    const res = await provider.search({ query: 'x', maxResults: 3, lang: 'zh' }, ctxOf(http, { warn: (m) => warnings.push(m) }));
    expect(res.length).toBe(1);
    expect(warnings.join(' ')).toContain('bing');

    const allFail = makeFreeSearch({
      id: 'fs2', label: 'fs2', lang: { zh: 'strong', en: 'weak' }, egress: 'cn', priority: 8, trust: 0.65,
      engines: [{ id: 'bing', lang: 'both' }],
    });
    await expect(allFail.search({ query: 'x', maxResults: 3 }, ctxOf(http))).rejects.toThrow(/所有子引擎失败/);
  });

  it('引擎表包含 12 个内置免费引擎', () => {
    expect(Object.keys(FREE_ENGINES).sort()).toEqual(['anysearch', 'baidu', 'bing', 'csdn', 'duckduckgo', 'hackernews', 'juejin', 'so360', 'sogou', 'startpage', 'toutiao', 'wechat']);
  });
});


describe('FreeSearch 质量门控与浏览器兜底', () => {
  it('垃圾域名过滤；整批与查询词无关时按空结果处理', async () => {
    const html = `<ul class="result">
      <li class="res-list"><h3 class="res-title"><a data-mdurl="https://casino1.com/x">小米14</a></h3></li>
      <li class="res-list"><h3 class="res-title"><a data-mdurl="https://www.mi.com/xiaomi-14">小米14 官方</a></h3></li>
    </ul>`;
    const { http } = fakeHttp([[/so\.com\/s\?q=/, { body: html, headers: H }]]);
    const out = await searchFreeEngines(['so360'], { http, query: '小米14', limit: 5 });
    expect(out.hits.map((h) => h.url)).toEqual(['https://www.mi.com/xiaomi-14']);

    const irrelevant = `<ul class="result"><li class="res-list"><h3 class="res-title"><a data-mdurl="https://example.com/weather">今日天气预报</a></h3></li></ul>`;
    const f2 = fakeHttp([[/so\.com\/s\?q=/, { body: irrelevant, headers: H }]]);
    const r2 = await searchFreeEngines(['so360'], { http, query: '量子计算 论文', limit: 5 });
    expect(r2.hits).toEqual([]);
  });

  it('微信引擎 HTTP 空正文时，若提供浏览器渲染则用渲染后的 HTML 解析', async () => {
    const cards = `<ul class="news-list"><li id="sogou_vr_11002601_box_0"><h3><a href="https://mp.weixin.qq.com/s/abc"><span>浏览器渲染文章</span></a></h3><p class="txt-info">摘要B</p></li></ul>`;
    const http: HttpFn = async () => ({ ok: true, status: 200, headers: H, text: async () => '', json: async () => ({}) } as HttpResponse);
    const browser = async (): Promise<string> => cards;
    const out = await searchFreeEngines(['wechat'], { http, query: '浏览器', limit: 5, lang: 'zh', browser });
    expect(out.failures).toEqual([]);
    expect(out.hits[0]).toMatchObject({ title: '浏览器渲染文章', url: 'https://mp.weixin.qq.com/s/abc' });
  });
});

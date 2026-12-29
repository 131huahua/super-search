import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  COMMUNITY_PLATFORMS,
  COMMUNITY_PYTHON_DEFAULT,
  COMMUNITY_SCRIPT_DEFAULT,
  COMMUNITY_TIMEOUT_MS,
  COMMUNITY_TRENDING_OUTPUT,
  COMMUNITY_TRENDING_TIMEOUT_MS,
  defaultCommunityRunner,
  runCommunitySearch,
  runCommunityTrending,
  type CommunitySearchResponse,
  type CommunityTrendingResponse,
} from '../src/layers/community/index.js';
import {
  COMMUNITY_INPUT,
  COMMUNITY_OUTPUT,
  formatCommunity,
  formatCommunityPreview,
  formatTrending,
} from '../src/mcp/server.js';
import { UNTRUSTED_CLOSE, UNTRUSTED_OPEN } from '../src/core/untrusted.js';

function fixture(overrides: Partial<CommunitySearchResponse> = {}): CommunitySearchResponse {
  return {
    query: '小米13',
    scope: ['enshan', 'wuaipojie'],
    fetched_at: '2026-12-17T22:30:00+08:00',
    platforms: {
      enshan: {
        id: 'enshan',
        name: '恩山无线论坛',
        kind: 'community',
        tier: 'first',
        category: '数码/手机/路由',
        search_via: 'web_search:site',
        ok: true,
        count: 1,
        error: null,
        results: [
          {
            title: '恩山帖子',
            url: 'https://www.right.com.cn/forum/thread-1-1.html',
            author: null,
            snippet: '摘要',
            read: {
              status: 'failed',
              via: null,
              chars: 0,
              title: '',
              excerpt: null,
              error: 'web_fetch 失败：被拦截；浏览器失败：滑动验证',
            },
          },
        ],
      },
      wuaipojie: {
        id: 'wuaipojie',
        name: '吾爱破解',
        kind: 'community',
        tier: 'first',
        category: '安全/逆向',
        search_via: 'web_search:site',
        ok: true,
        count: 1,
        error: null,
        results: [
          {
            title: '吾爱帖子',
            url: 'https://www.52pojie.cn/thread-1-1.html',
            author: '张三',
            snippet: '摘要',
            read: {
              status: 'ok',
              via: 'web_fetch',
              chars: 656,
              title: '吾爱帖子',
              excerpt: '正文节选',
              error: null,
            },
          },
        ],
      },
    },
    summary: {
      platforms_total: 2,
      platforms_with_results: 2,
      results_total: 2,
      read_ok: 1,
      read_failed: 1,
    },
    ...overrides,
  };
}

describe('runCommunitySearch 调用契约', () => {
  it('默认参数：选项在 query 前、以 -- 分隔，并带上默认超时', async () => {
    const calls: {
      cmd: string;
      args: string[];
      timeoutMs: number;
      env?: NodeJS.ProcessEnv;
      signal?: AbortSignal;
    }[] = [];
    const fake = async (
      cmd: string,
      args: string[],
      opts: { timeoutMs: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
    ) => {
      calls.push({ cmd, args, timeoutMs: opts.timeoutMs, env: opts.env, signal: opts.signal });
      return JSON.stringify(fixture());
    };
    const out = await runCommunitySearch({ query: '小米13' }, fake);
    expect(out.query).toBe('小米13');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe(COMMUNITY_PYTHON_DEFAULT);
    expect(calls[0]!.args).toEqual([
      COMMUNITY_SCRIPT_DEFAULT,
      '--json',
      '--limit',
      '10',
      '--read-top',
      '3',
      '--',
      '小米13',
    ]);
    expect(calls[0]!.timeoutMs).toBe(COMMUNITY_TIMEOUT_MS);
    expect(calls[0]!.env?.PYTHONUTF8).toBe('1');
    expect(calls[0]!.env?.PYTHONIOENCODING).toBe('utf-8');
  });

  it('传 platforms / limit / readTop / live / signal 时按顺序拼参数并透传', async () => {
    let seen: string[] = [];
    let seenSignal: AbortSignal | undefined;
    const ac = new AbortController();
    const fake = async (
      _cmd: string,
      args: string[],
      opts: { signal?: AbortSignal },
    ) => {
      seen = args;
      seenSignal = opts.signal;
      return JSON.stringify(fixture());
    };
    await runCommunitySearch(
      {
        query: '小米13',
        platforms: ['enshan', 'linuxdo'],
        limit: 5,
        readTop: 0,
        live: true,
        signal: ac.signal,
      },
      fake,
    );
    expect(seen).toEqual([
      COMMUNITY_SCRIPT_DEFAULT,
      '--json',
      '--limit',
      '5',
      '--read-top',
      '0',
      '--platforms',
      'enshan,linuxdo',
      '--live',
      '--',
      '小米13',
    ]);
    expect(seenSignal).toBe(ac.signal);
  });

  it('以 - 开头的 query 放在 -- 之后，不会被 argparse 当选项', async () => {
    let seen: string[] = [];
    await runCommunitySearch({ query: '-h' }, async (_c, args) => {
      seen = args;
      return JSON.stringify(fixture());
    });
    expect(seen.slice(-2)).toEqual(['--', '-h']);
  });

  it('环境变量可覆盖 python、脚本路径与超时', async () => {
    const oldPy = process.env.COMMUNITY_SEARCH_PYTHON;
    const oldScript = process.env.COMMUNITY_SEARCH_SCRIPT;
    const oldTimeout = process.env.COMMUNITY_SEARCH_TIMEOUT_MS;
    process.env.COMMUNITY_SEARCH_PYTHON = 'C:\\tmp\\py.exe';
    process.env.COMMUNITY_SEARCH_SCRIPT = 'C:\\tmp\\search.py';
    process.env.COMMUNITY_SEARCH_TIMEOUT_MS = '1234';
    try {
      let cmd = '';
      let args: string[] = [];
      let timeoutMs = 0;
      await runCommunitySearch({ query: 'x' }, async (c, a, o) => {
        cmd = c;
        args = a;
        timeoutMs = o.timeoutMs;
        return JSON.stringify(fixture());
      });
      expect(cmd).toBe('C:\\tmp\\py.exe');
      expect(args[0]).toBe('C:\\tmp\\search.py');
      expect(timeoutMs).toBe(1234);
    } finally {
      if (oldPy === undefined) delete process.env.COMMUNITY_SEARCH_PYTHON;
      else process.env.COMMUNITY_SEARCH_PYTHON = oldPy;
      if (oldScript === undefined) delete process.env.COMMUNITY_SEARCH_SCRIPT;
      else process.env.COMMUNITY_SEARCH_SCRIPT = oldScript;
      if (oldTimeout === undefined) delete process.env.COMMUNITY_SEARCH_TIMEOUT_MS;
      else process.env.COMMUNITY_SEARCH_TIMEOUT_MS = oldTimeout;
    }
  });

  it('平台 id 含逗号/空白/前导 - 时直接拒绝，不拼进子进程参数', async () => {
    let called = false;
    const fake = async (): Promise<string> => {
      called = true;
      return JSON.stringify(fixture());
    };
    await expect(
      runCommunitySearch({ query: 'x', platforms: ['enshan,douyin'] }, fake),
    ).rejects.toThrow(/非法平台 id（platforms）/);
    await expect(
      runCommunitySearch({ query: 'x', disabledPlatforms: ['weibo douyin'] }, fake),
    ).rejects.toThrow(/非法平台 id（disabledPlatforms）/);
    await expect(
      runCommunitySearch({ query: 'x', platforms: ['--live'] }, fake),
    ).rejects.toThrow(/非法平台 id（platforms）/);
    await expect(
      runCommunityTrending({ topic: 'AI', sources: ['v2ex,douyin'] }, fake),
    ).rejects.toThrow(/非法平台 id（sources）/);
    expect(called).toBe(false);
  });

  it('全部平台失败但 stdout 是合法完整 JSON → 照常返回结果', async () => {
    const failed = fixture();
    failed.platforms.enshan!.ok = false;
    failed.platforms.enshan!.error = 'AdapterError: 浏览器搜索失败';
    failed.platforms.enshan!.results = [];
    failed.platforms.wuaipojie!.ok = false;
    failed.platforms.wuaipojie!.results = [];
    const out = await runCommunitySearch({ query: 'x' }, async () => JSON.stringify(failed));
    expect(out.platforms.enshan!.ok).toBe(false);
  });

  it('子进程报错时抛「社区搜索脚本失败：」并带原因', async () => {
    await expect(
      runCommunitySearch({ query: 'x' }, async () => {
        throw new Error('spawn ENOENT');
      }),
    ).rejects.toThrow(/社区搜索脚本失败：.*ENOENT/);
  });

  it('输出不是合法 JSON 时抛错', async () => {
    await expect(runCommunitySearch({ query: 'x' }, async () => 'oops')).rejects.toThrow(
      /社区搜索脚本失败：.*oops/,
    );
  });

  it('嵌套结构缺字段会被校验拒绝', async () => {
    const broken = fixture() as unknown as Record<string, unknown>;
    const platforms = broken.platforms as Record<string, Record<string, unknown>>;
    delete platforms.enshan!.results;
    await expect(
      runCommunitySearch({ query: 'x' }, async () => JSON.stringify(broken)),
    ).rejects.toThrow(/输出结构不合法.*platforms\.enshan\.results/);

    const brokenSummary = fixture() as unknown as Record<string, unknown>;
    delete brokenSummary.summary;
    await expect(
      runCommunitySearch({ query: 'x' }, async () => JSON.stringify(brokenSummary)),
    ).rejects.toThrow(/输出结构不合法/);
  });

  it('多出的未声明字段会被 schema 剥掉（保护 strict 客户端）', async () => {
    const raw = fixture() as unknown as Record<string, unknown>;
    raw.extra_top = 'x';
    (raw.platforms as Record<string, Record<string, unknown>>).enshan!.extra_platform = 'y';
    const results = (raw.platforms as Record<string, Record<string, unknown>>).enshan!
      .results as Record<string, unknown>[];
    results[0]!.extra_item = 'z';
    const out = await runCommunitySearch({ query: 'x' }, async () => JSON.stringify(raw));
    expect((out as unknown as Record<string, unknown>).extra_top).toBeUndefined();
    expect(
      (out.platforms.enshan as unknown as Record<string, unknown>).extra_platform,
    ).toBeUndefined();
    expect(
      (out.platforms.enshan!.results[0] as unknown as Record<string, unknown>).extra_item,
    ).toBeUndefined();
    expect(z.object(COMMUNITY_OUTPUT).strict().safeParse(out).success).toBe(true);
  });
});

describe('defaultCommunityRunner 子进程行为', () => {
  it('非零退出码但 stdout 是完整 JSON 时仍返回 stdout', async () => {
    const out = await defaultCommunityRunner(
      process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify({ok:1}));process.exit(1)'],
      { timeoutMs: 5000 },
    );
    expect(JSON.parse(out)).toEqual({ ok: 1 });
  });

  it('超时优先报超时，不把半截 stdout 当正常输出', async () => {
    await expect(
      defaultCommunityRunner(
        process.execPath,
        ['-e', 'process.stdout.write("partial");setTimeout(()=>{},10000)'],
        { timeoutMs: 500 },
      ),
    ).rejects.toThrow(/超时/);
  });
});

describe('formatCommunity 文本块契约', () => {
  it('头部给范围与读取统计，结果体用 untrusted 边界包裹', () => {
    const text = formatCommunity(fixture());
    expect(text).toContain('# 社区搜索：小米13');
    expect(text).toContain('正文读到 1 条 / 失败 1 条');
    expect(text).toContain('- [enshan] 恩山无线论坛：1 条（via web_search:site）');
    expect(text).toContain('读到正文 656 字（web_fetch）');
    expect(text).toContain('未读到正文：web_fetch 失败：被拦截；浏览器失败：滑动验证');
    const openTag = UNTRUSTED_OPEN.replace('>', ' source="super_community_search">');
    expect(text).toContain(openTag);
    expect(text).toContain(UNTRUSTED_CLOSE);
    // 结果正文节选在边界内部
    const openIdx = text.indexOf(UNTRUSTED_OPEN.slice(0, -1));
    const closeIdx = text.indexOf(UNTRUSTED_CLOSE);
    const bodyIdx = text.indexOf('正文节选');
    expect(bodyIdx).toBeGreaterThan(openIdx);
    expect(bodyIdx).toBeLessThan(closeIdx);
  });

  it('全部平台搜索失败：只写失败原因，不混入「（没有结果）」也不产出空边界', () => {
    const r = fixture({
      scope: ['reddit'],
      platforms: {
        reddit: {
          id: 'reddit',
          name: 'Reddit',
          kind: 'community',
          tier: 'first',
          category: '开发者/技术综合',
          search_via: 'browser:ego',
          ok: false,
          count: 0,
          error: 'BrowserError: ego-browser 找不到',
          results: [],
        },
      },
      summary: {
        platforms_total: 1,
        platforms_with_results: 0,
        results_total: 0,
        read_ok: 0,
        read_failed: 0,
      },
    });
    const text = formatCommunity(r);
    expect(text).toContain('搜索失败（BrowserError: ego-browser 找不到）');
    expect(text).not.toContain('（没有结果）');
    expect(text).not.toContain(UNTRUSTED_OPEN.slice(0, -1));
  });

  it('搜索成功但 0 条结果：写「（没有结果）」且不产出只有标题的 untrusted 块', () => {
    const r = fixture({
      scope: ['level1techs'],
      platforms: {
        level1techs: {
          id: 'level1techs',
          name: 'Level1Techs Forum',
          kind: 'community',
          tier: 'first',
          category: '开发者/技术综合',
          search_via: 'api',
          ok: true,
          count: 0,
          error: null,
          results: [],
        },
      },
      summary: {
        platforms_total: 1,
        platforms_with_results: 0,
        results_total: 0,
        read_ok: 0,
        read_failed: 0,
      },
    });
    const text = formatCommunity(r);
    expect(text).toContain('（没有结果）');
    expect(text).not.toContain(UNTRUSTED_OPEN.slice(0, -1));
  });

  it('scope 里的平台在 platforms 中缺失时明确写出，不静默跳过', () => {
    const r = fixture({ scope: ['ghost'], platforms: {} });
    const text = formatCommunity(r);
    expect(text).toContain('[ghost] 未知平台：platforms 中缺少该平台的结果');
  });
});

describe('COMMUNITY_OUTPUT / COMMUNITY_INPUT 契约', () => {
  it('样例通过 strict 校验；缺字段会失败', () => {
    const ok = z.object(COMMUNITY_OUTPUT).strict().safeParse(fixture());
    expect(ok.success).toBe(true);

    const broken: Record<string, unknown> = { ...fixture() };
    delete broken.platforms;
    expect(z.object(COMMUNITY_OUTPUT).strict().safeParse(broken).success).toBe(false);
  });

  it('平台枚举与 platforms.json 的 55 个平台一致且无重复（含第二批国产社区与 GitHub/arXiv 等）', () => {
    const expected = [
      'coolapk', 'xiaohongshu', 'linuxdo', 'nodeseek', 'enshan', 'wuaipojie', 'pcbeta', 'kafan',
      'tampermonkey', 'v2ex', 'greasyfork', 'openuserjs', 'scriptcat', 'hackernews', 'lobsters',
      'stackoverflow', 'level1techs', 'reddit', 'xda', 'zhihu', 'weibo', 'douyin', 'bilibili',
      'twitter', 'juejin', 'hostloc', 'chiphell', 'lowendtalk', 'servethehome', 'kanxue',
      'tieba', 'douban', 'hupu', 'smzdm', 'sspai', 'xueqiu', 'nowcoder', 'csdn', 'cnblogs',
      'segmentfault', 'oschina', 'freebuf', 'xz', '36kr', 'ithome', 'wechat', 'toutiao',
      'kuaishou', 'youtube', 'tiktok', 'github', 'arxiv', 'polymarket', 'devto', 'bluesky',
    ];
    expect([...COMMUNITY_PLATFORMS].sort()).toEqual([...expected].sort());
    expect(new Set(COMMUNITY_PLATFORMS).size).toBe(expected.length);
  });

  it('新增平台 id 能通过 inputSchema 校验（第二批：贴吧/开发者/资讯/GitHub/arXiv），未知 id 被拒绝', () => {
    const ok = z
      .object(COMMUNITY_INPUT)
      .safeParse({ query: 'x', platforms: ['douyin', 'tieba', 'csdn', 'github', 'arxiv', 'ithome'] });
    expect(ok.success).toBe(true);
    // 对照断言：枚举必须真的收窄，不能退化成任意字符串
    const unknown = z
      .object(COMMUNITY_INPUT)
      .safeParse({ query: 'x', platforms: ['not-a-real-platform'] });
    expect(unknown.success).toBe(false);
  });

  it('runCommunityTrending：参数拼装、超时与结构化输出契约', async () => {
    const fixture: CommunityTrendingResponse = {
      fetched_at: '2026-12-21T20:00:00+08:00',
      query: 'AI',
      scope: ['v2ex', 'douyin'],
      sources: {
        v2ex: {
          id: 'v2ex', name: 'V2EX', kind: 'board', ok: true, count: 1, error: null, via: 'v2ex_hot',
          items: [{ rank: 1, title: 'AI 热帖', url: 'https://www.v2ex.com/t/1', hot_value: 50, label: '技术' }],
        },
        douyin: {
          id: 'douyin', name: '抖音', kind: 'board', ok: true, count: 1, error: null, via: 'douyin_hot',
          items: [{ rank: 1, title: 'AI 热榜', url: 'https://www.douyin.com/hot/1', hot_value: 888, label: '' }],
        },
      },
      topics: [
        {
          title: 'AI 热帖', url: 'https://www.v2ex.com/t/1', platform_count: 2, score: 1.5,
          mentions: [
            { platform: 'v2ex', label: 'V2EX', rank: 1, title: 'AI 热帖', url: 'https://www.v2ex.com/t/1', hot_value: 50 },
            { platform: 'douyin', label: '抖音', rank: 1, title: 'AI 热榜', url: 'https://www.douyin.com/hot/1', hot_value: 888 },
          ],
        },
      ],
      summary: { sources_total: 2, sources_with_items: 2, items_total: 2, topics_total: 1 },
    };
    let seen: string[] = [];
    let timeoutMs = 0;
    const out = await runCommunityTrending(
      { topic: 'AI', sources: ['v2ex', 'douyin'], limit: 5 },
      async (_cmd, args, opts) => {
        seen = args;
        timeoutMs = opts.timeoutMs;
        return JSON.stringify(fixture);
      },
    );
    expect(seen).toEqual([
      COMMUNITY_SCRIPT_DEFAULT,
      '--trending',
      '--json',
      '--limit',
      '5',
      '--platforms',
      'v2ex,douyin',
      '--',
      'AI',
    ]);
    expect(timeoutMs).toBe(COMMUNITY_TRENDING_TIMEOUT_MS);
    expect(z.object(COMMUNITY_TRENDING_OUTPUT).strict().safeParse(out).success).toBe(true);

    const text = formatTrending(out);
    expect(text).toContain('# 社区热榜：AI');
    expect(text).toContain('跨平台热点 1 组');
    expect(text).toContain('AI 热帖');
    expect(text).toContain(UNTRUSTED_OPEN.slice(0, -1));

    // 缺必填字段的输出被 schema 拒绝
    const broken = JSON.parse(JSON.stringify(fixture));
    delete broken.summary;
    await expect(
      runCommunityTrending({ topic: 'AI' }, async () => JSON.stringify(broken)),
    ).rejects.toThrow(/社区热榜脚本失败：输出结构不合法/);
  });

  it('platforms 显式传空数组会被 inputSchema 拒绝', () => {
    const empty = z.object(COMMUNITY_INPUT).safeParse({ query: 'x', platforms: [] });
    expect(empty.success).toBe(false);
    const ok = z.object(COMMUNITY_INPUT).safeParse({ query: 'x', platforms: ['enshan'] });
    expect(ok.success).toBe(true);
  });
});

describe('阶段 3：登录态/搜索方式/源开关参数与展示', () => {
  it('新参数按需拼进 CLI 参数（默认不传时保持旧参数形状）', async () => {
    let seen: string[] = [];
    await runCommunitySearch(
      {
        query: '评测',
        platforms: ['xiaohongshu'],
        login: 'yes',
        searchMethod: 'browser',
        disabledPlatforms: ['weibo', 'douyin'],
        proxyOff: true,
      },
      async (_cmd, args) => {
        seen = args;
        return JSON.stringify(fixture());
      },
    );
    expect(seen).toEqual([
      COMMUNITY_SCRIPT_DEFAULT,
      '--json',
      '--limit',
      '10',
      '--read-top',
      '3',
      '--platforms',
      'xiaohongshu',
      '--search-method',
      'browser',
      '--login',
      'yes',
      '--disabled-platforms',
      'weibo,douyin',
      '--no-proxy',
      '--',
      '评测',
    ]);
  });

  it('formatCommunity 标出登录态与回退原因', () => {
    const res = fixture();
    res.platforms.enshan = {
      ...res.platforms.enshan!,
      login_mode: 'optional',
      login_used: false,
      login_fallback: '登录态不可用，已回退匿名：小红书未登录',
    };
    const text = formatCommunity(res);
    expect(text).toContain('登录要求 不强制登录（登录更佳）');
    expect(text).toContain('登录态不可用，已回退匿名');
  });

  it('formatCommunityPreview 渲染社区速览并包 untrusted 边界', () => {
    const res = fixture();
    res.platforms.enshan = { ...res.platforms.enshan!, login_mode: 'optional', login_used: true };
    const text = formatCommunityPreview(res);
    expect(text).toContain('社区速览（按意图自动带');
    expect(text).toContain('登录态');
    expect(text).toContain(UNTRUSTED_OPEN.slice(0, -1));
    expect(text).toContain('恩山帖子');
    expect(text.endsWith(UNTRUSTED_CLOSE)).toBe(true);
  });
});

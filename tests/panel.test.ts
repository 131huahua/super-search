import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInThisContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';

/**
 * 面板没有任何框架，就是一个 IIFE。这里用 linkedom 把它真跑一遍：
 * fetch 换成固定数据，断言渲染结果里出现该有的东西。
 * 没有这层，面板的 JS 出错只能靠人打开浏览器才发现。
 */

const ROOT = join(import.meta.dirname, '..');

const STATUS = {
  network: { direct: true, proxy: true },
  networkMode: 'auto',
  policy: { mode: 'allow-paid', budget: { monthlyCny: 5, totalCny: 0, perSearchMaxProviders: 3, timeoutMs: 6000 } },
  spentToday: 0.12,
  spentMonth: 0.8,
  spentTotal: 1.25,
  budgetExhausted: false,
  config: { path: 'C:/Users/x/.websearch/config.json', exists: true },
  providers: [
    {
      id: 'exa',
      label: 'Exa',
      enabled: true,
      lang: { zh: 'weak', en: 'strong' },
      egress: 'global',
      quota: { used: 3, limit: 10, dayCalls: 3, daySpentCny: 0, monthSpentCny: 0, spentCny: 0 },
      quotaDef: { kind: 'monthly', limit: 10 },
      health: { id: 'exa', coolForMs: 0, failures: 0 },
      requiresKey: true,
      hasKey: true,
      signup: 'https://dashboard.exa.ai/api-keys',
      config: {},
    },
    {
      id: 'bocha',
      label: '博查',
      enabled: false,
      lang: { zh: 'strong', en: 'weak' },
      egress: 'cn',
      quota: { used: 0, dayCalls: 0, daySpentCny: 0, monthSpentCny: 0, spentCny: 0 },
      quotaDef: { kind: 'paid', unitPriceCny: 0.036 },
      health: { id: 'bocha', coolForMs: 0, failures: 0, lastError: { kind: 'bad_request', message: 'x', at: 0 } },
      requiresKey: true,
      hasKey: false,
      signup: 'https://open.bochaai.com',
      config: {},
    },
  ],
  life: [
    {
      id: 'life-train', service: 'train', label: '12306 火车票', enabled: true, egress: 'cn',
      quota: { dayCalls: 1, monthCalls: 2, totalCalls: 3, monthSpentCny: 0, spentCny: 0 },
      quotaDef: { kind: 'free' }, health: { coolForMs: 0, failures: 0 }, requiresKey: false, config: {},
      pricing: { officialSource: ['https://www.12306.cn/'], pricingNote: '12306 公开查询接口，免费' }, notes: '参数 from/to',
    },
    {
      id: 'life-nearby', service: 'nearby', label: '附近好玩 / 周边', enabled: true, egress: 'cn',
      quota: { dayCalls: 2, monthCalls: 5, totalCalls: 9, monthSpentCny: 0, spentCny: 0 },
      quotaDef: { kind: 'free', limitDaily: 100 }, health: { coolForMs: 0, failures: 0 }, requiresKey: true, config: {},
      key_provider: 'life-amap', hasKey: true,
      pricing: { freeDaily: 100, unitPriceCny: 0.003, officialSource: ['https://lbs.amap.com/upgrade'], pricingNote: '高德个人认证：周边搜索 100 次/日；超出 30 元/万次' }, notes: '高德周边',
    },
  ],
  instances: [{ name: 'cn', port: 3001, useProxy: false, healthy: true, managed: true }],
  endpoint: {
    url: 'http://127.0.0.1:8787/mcp',
    authRequired: false,
    stdioArgs: ['C:/x/dist/main.js', '--stdio'],
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
  },
};

const METRICS = {
  since: '2026-11-10T00:00:00.000Z',
  uptimeSec: 754,
  searches: { total: 12, degraded: 2, cached: 5, coalesced: 1 },
  skips: { not_selected: 7, cooldown: 2 },
  providers: {
    deepseek: {
      attempts: 4,
      ok: 4,
      failed: 0,
      latency: { samples: 4, p50: 360, p90: 400, p99: 410, max: 410, avg: 365 },
    },
    tavily: {
      attempts: 3,
      ok: 0,
      failed: 3,
      latency: { samples: 0, p50: 0, p90: 0, p99: 0, max: 0, avg: 0 },
    },
  },
};

const SOURCES = {
  summary: { total: 4, web: 1, community: 3 },
  warnings: [],
  sources: [
    {
      id: 'exa',
      name: 'Exa',
      kind: 'web',
      category: '搜索引擎',
      tier: 'core',
      domains: [],
      capabilities: ['search'],
      actions: { search: [{ method: 'provider', adapter: 'exa', role: null }] },
      auth: 'api_key',
      needs_login: false,
      default_enabled: true,
      enabled: true,
      source: 'web',
      notes: null,
    },
    {
      id: 'xiaohongshu',
      name: '小红书',
      kind: 'community',
      category: '数码/手机/路由',
      tier: 'first',
      domains: ['xiaohongshu.com'],
      capabilities: ['search', 'read'],
      actions: {
        search: [
          { method: 'site', adapter: null, role: null },
          { method: 'browser', adapter: 'xiaohongshu', role: 'fallback' },
        ],
        read: [
          { method: 'web_fetch', adapter: null, role: null },
          { method: 'browser', adapter: null, role: 'fallback' },
        ],
      },
      auth: 'browser_login',
      needs_login: true,
      default_enabled: true,
      enabled: true,
      source: 'community',
      categories: [{ name: '生活/消费', authority: 1 }, { name: '数码/硬件', authority: 0.6 }],
      login_mode: 'optional',
      region: 'cn',
      default_egress: 'cn',
      notes: '笔记正文 web_fetch 可读',
    },
    {
      id: 'douyin',
      name: '抖音',
      kind: 'video',
      category: '短视频',
      tier: 'experimental',
      domains: ['douyin.com'],
      capabilities: ['search', 'read'],
      actions: {
        search: [{ method: 'site', adapter: null, role: null }],
        read: [
          { method: 'web_fetch', adapter: null, role: null },
          { method: 'browser', adapter: null, role: 'fallback' },
        ],
      },
      auth: 'browser_login',
      needs_login: true,
      default_enabled: false,
      enabled: true,
      source: 'community',
      notes: '无公开关键词搜索 API，实验性',
    },
    {
      id: 'zhihu',
      name: '知乎',
      kind: 'qa',
      category: '问答/技术/综合',
      tier: 'optional',
      domains: ['zhihu.com'],
      capabilities: ['search', 'read'],
      actions: {
        search: [{ method: 'site', adapter: null, role: null }],
        read: [
          { method: 'web_fetch', adapter: null, role: null },
          { method: 'browser', adapter: null, role: 'fallback' },
        ],
      },
      auth: 'browser_login',
      needs_login: true,
      default_enabled: false,
      enabled: true,
      source: 'community',
      notes: '回答页常被登录墙拦',
    },
  ],
};

const COMMUNITY_RESULT = {
  query: '小米13',
  scope: ['douyin', 'zhihu'],
  fetched_at: '2026-12-21T18:00:00+08:00',
  platforms: {
    douyin: {
      id: 'douyin',
      name: '抖音',
      kind: 'video',
      tier: 'experimental',
      category: '短视频',
      search_via: 'web_search:site',
      ok: true,
      count: 1,
      error: null,
      results: [
        {
          title: '小米13 上手体验',
          url: 'https://www.douyin.com/video/1',
          author: '测试作者',
          snippet: '短视频摘要',
          read: { status: 'skipped', via: null, chars: 0, title: '', excerpt: null, error: '超出 read_top，未读正文' },
        },
      ],
    },
    zhihu: {
      id: 'zhihu',
      name: '知乎',
      kind: 'qa',
      tier: 'optional',
      category: '问答/技术/综合',
      search_via: 'web_search:site',
      ok: true,
      count: 1,
      error: null,
      results: [
        {
          title: '如何评价小米13？',
          url: 'https://www.zhihu.com/question/1',
          author: null,
          snippet: '知乎摘要',
          read: { status: 'ok', via: 'web_fetch', chars: 1234, title: '如何评价', excerpt: '正文节选内容', error: null },
        },
      ],
    },
  },
  summary: { platforms_total: 2, platforms_with_results: 2, results_total: 2, read_ok: 1, read_failed: 0 },
};

const TRENDING_RESULT = {
  fetched_at: '2026-12-21T21:00:00+08:00',
  query: 'AI',
  scope: ['v2ex', 'douyin'],
  sources: {
    v2ex: {
      id: 'v2ex', name: 'V2EX', kind: 'board', ok: true, count: 1, error: null, via: 'v2ex_hot',
      items: [{ rank: 1, title: 'AI 热帖', url: 'https://www.v2ex.com/t/1', hot_value: 50, label: '技术' }],
    },
    douyin: {
      id: 'douyin', name: '抖音', kind: 'board', ok: false, count: 0, error: 'AdapterError: timeout', via: 'douyin_hot',
      items: [],
    },
  },
  topics: [
    {
      title: 'AI 热帖', url: 'https://www.v2ex.com/t/1', platform_count: 2, score: 1.5,
      mentions: [
        { platform: 'v2ex', label: 'V2EX', rank: 1, title: 'AI 热帖', url: 'https://www.v2ex.com/t/1', hot_value: 50 },
        { platform: 'douyin', label: '抖音', rank: 1, title: 'AI 热榜', url: 'https://www.douyin.com/hot/1', hot_value: 88 },
      ],
    },
  ],
  summary: { sources_total: 2, sources_with_items: 1, items_total: 1, topics_total: 1 },
};

function bootPage(extraResponses: Record<string, unknown> = {}) {
  const html = readFileSync(join(ROOT, 'panel/index.html'), 'utf8');
  const { window, document } = parseHTML(html);

  const calls: string[] = [];
  const requests: Array<{ path: string; body: unknown }> = [];
  const responses: Record<string, unknown> = {
    '/api/status': STATUS,
    '/api/logs': { logs: [] },
    '/api/metrics': METRICS,
    ...extraResponses,
  };

  // Node 22 里 navigator / localStorage 是只读 getter，直接赋值会抛，
  // 必须用 defineProperty 覆盖
  const setGlobal = (key: string, value: unknown): void => {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };

  setGlobal('window', window);
  setGlobal('document', document);
  // 故意与服务端 endpoint.url 不同源：否则「URL 取自服务端」和
  // 「用 location.origin 自行拼接」两种实现无法区分
  setGlobal('location', { origin: 'http://127.0.0.1:9999' });
  setGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  setGlobal('navigator', { clipboard: { writeText: async () => {} } });
  // 只挡掉 5 秒轮询，别动 setTimeout——settle() 自己要用
  setGlobal('setInterval', () => 0);
  setGlobal('fetch', async (path: string, opts?: { body?: string }) => {
    calls.push(path);
    if (opts?.body) {
      try {
        requests.push({ path, body: JSON.parse(opts.body) });
      } catch {
        requests.push({ path, body: opts.body });
      }
    }
    const body = responses[path];
    if (body === undefined) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  });

  // 在本上下文执行面板脚本：先 i18n 词表层，再 app.js（测试环境没有 MutationObserver，切语言时显式 apply）
  runInThisContext(readFileSync(join(ROOT, 'panel/i18n.js'), 'utf8'), {
    filename: 'panel/i18n.js',
  });
  runInThisContext(readFileSync(join(ROOT, 'panel/app.js'), 'utf8'), {
    filename: 'panel/app.js',
  });

  return { document, calls, requests, window };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('面板渲染', () => {
  it('启动后拉取状态、日志与指标，且不报错', async () => {
    const { document, calls } = bootPage();
    await settle();

    expect(calls).toContain('/api/status');
    expect(calls).toContain('/api/metrics');
    // 标题声称拉取了日志：删掉 init 里的 refreshLogs() 后这条必须红
    expect(calls).toContain('/api/logs');
    // 顶部状态不该是错误提示
    expect(document.querySelector('#meta')?.textContent).toContain('引擎启用');
  });

  it('引擎矩阵按 providers 渲染出每一行', async () => {
    const { document } = bootPage();
    await settle();

    const rows = document.querySelectorAll('#matrix tbody tr');
    expect(rows.length).toBe(2);
    expect(document.querySelector('#matrix tbody')?.textContent).toContain('exa');
    expect(document.querySelector('#matrix tbody')?.textContent).toContain('未启用');
  });

  it('指标板块显示成功/失败与延迟，没有成功样本时显示 —', async () => {
    const { document } = bootPage();
    await settle();

    const summary = document.querySelector('#metrics-summary')?.textContent || '';
    expect(summary).toContain('搜索 12 次');
    expect(summary).toContain('缓存命中 5');

    const body = document.querySelector('#metrics tbody')?.textContent || '';
    expect(body).toContain('deepseek');
    expect(body).toContain('360ms');
    // tavily 三次全失败，成功样本为 0：延迟列显示 — 而不是 0ms
    expect(body).toContain('—');

    expect(document.querySelector('#metrics-skips')?.textContent).toContain('not_selected×7');
  });

  it('接入片段用服务端给的 node 绝对路径，CLI 参数与 URL 也对', async () => {
    const { document } = bootPage();
    await settle();

    const text = document.querySelector('#access-blocks')?.textContent || '';
    expect(text).toContain('claude mcp add --transport http --scope user super-search');
    expect(text).toContain('http://127.0.0.1:8787/mcp');
    // stdio 段的 command 必须是绝对路径，不能是裸的 "node"
    expect(text).toContain('node.exe');
    expect(text).toContain('--stdio');
  });

  it('搜索偏好区：预设下拉与权重/并发保存，矩阵显示调用次数', async () => {
    const { document, requests } = bootPage({ '/api/config': { ok: true, path: 'x', normalized: [] } });
    await settle();

    const preset = document.querySelector('#weight-preset');
    expect(preset).toBeTruthy();
    const options = [...preset.querySelectorAll('option')].map((o) => o.getAttribute('value'));
    expect(options).toContain('balanced');
    expect(options).toContain('authority');
    expect(options).toContain('fresh');
    expect(options).toContain('consensus');
    expect(options).toContain('custom');
    expect(document.querySelector('#prefer-engines')?.value).toBe('');
    expect(document.querySelector('#max-providers')?.value).toBe('3');
    // 设置页控件：梯子总开关、意图开关与禁用平台（社区搜索表单/方式已从面板撤掉）
    expect(document.querySelector('#proxy-master')).toBeTruthy();
    expect(document.querySelector('#intent-auto')).toBeTruthy();
    expect(document.querySelector('#disabled-platforms')).toBeTruthy();
    expect(document.querySelector('#community-method')).toBeNull();
    expect(document.querySelector('#community-login')).toBeNull();

    // 矩阵里显示次数（fixture 的 exa dayCalls=3，其余月/累计缺省按 0）
    expect(document.querySelector('#matrix tbody')?.textContent).toContain('日3');

    const btn = document.querySelector('#prefs-save');
    (btn as unknown as { click(): void }).click();
    await settle();
    const saved = requests.find((r) => r.path === '/api/config');
    expect(saved).toBeTruthy();
    expect(saved!.body).toMatchObject({
      routing: {
        weightPreset: 'balanced',
        mergeWeights: { rank: 0.55, consensus: 0.25, trust: 0.15, freshness: 0.05 },
        prefer: [],
      },
      policy: { budget: { perSearchMaxProviders: 3 } },
      community: { intentAuto: true, intentPlatforms: [], disabled: [] },
    });
  });

  it('总闸横幅在未断闸时保持隐藏', async () => {
    const { document } = bootPage();
    await settle();
    expect(document.querySelector('#budget-banner')?.hidden).toBe(true);
  });

  it('概览页显示本月花费与月限额，预算高级项默认折叠', async () => {
    const { document } = bootPage();
    await settle();

    const spent = document.querySelector('#spent')?.textContent || '';
    expect(spent).toContain('本月 ¥0.800 / ¥5');
    expect(spent).toContain('累计 ¥1.250');
    expect((document.querySelector('#monthly-cny') as unknown as { value: string }).value).toBe('5');
    // 累计总闸收进「更多预算设置」，默认不展开
    expect(document.querySelector('#total-cny')?.closest('details')?.hasAttribute('open')).toBe(false);
  });

  it('默认停在「首页」；总览 / 引擎 / 高级各自独立成页，点左侧标签切换', async () => {
    const { document } = bootPage();
    await settle();

    const panel = (name: string) =>
      document.querySelector(`[data-panel="${name}"]`) as unknown as { hidden: boolean };
    expect(panel('home').hidden).toBe(false);
    expect(panel('overview').hidden).toBe(true);
    expect(panel('engines').hidden).toBe(true);
    expect(panel('advanced').hidden).toBe(true);

    const overviewTab = document.querySelector('button.tab[data-tab="overview"]') as unknown as {
      click(): void;
      classList: { contains(name: string): boolean };
    };
    overviewTab.click();
    expect(panel('overview').hidden).toBe(false);
    expect(panel('home').hidden).toBe(true);
    expect(overviewTab.classList.contains('active')).toBe(true);

    const tab = document.querySelector('button.tab[data-tab="advanced"]') as unknown as {
      click(): void;
      classList: { contains(name: string): boolean };
    };
    tab.click();
    expect(panel('advanced').hidden).toBe(false);
    expect(panel('overview').hidden).toBe(true);
    expect(tab.classList.contains('active')).toBe(true);
  });

  it('引擎页：子引擎不单独占矩阵行；父行「全部启用」主开关 + 二级抽屉里单个禁用', async () => {
    const grouped = JSON.parse(JSON.stringify(STATUS));
    const baseProv = {
      enabled: false,
      lang: { zh: 'weak', en: 'strong' },
      egress: 'global',
      quota: { used: 0, dayCalls: 0, daySpentCny: 0, monthSpentCny: 0, spentCny: 0 },
      quotaDef: { kind: 'free' },
      requiresKey: false,
      hasKey: false,
      keyless: true,
      signup: null,
      config: {},
    };
    grouped.providers.push(
      {
        ...baseProv,
        id: 'openwebsearch-global',
        label: 'open-websearch (global)',
        enabled: true,
        health: { id: 'openwebsearch-global', coolForMs: 0, failures: 0 },
        details: [{ name: 'duckduckgo' }, { name: 'startpage' }],
      },
      {
        ...baseProv,
        id: 'openwebsearch-global-duckduckgo',
        label: 'duckduckgo (global)',
        health: { id: 'openwebsearch-global-duckduckgo', coolForMs: 0, failures: 0 },
        details: [{ name: 'duckduckgo' }],
      },
      {
        ...baseProv,
        id: 'openwebsearch-global-startpage',
        label: 'startpage (global)',
        health: { id: 'openwebsearch-global-startpage', coolForMs: 0, failures: 0 },
        details: [{ name: 'startpage' }],
      },
    );
    const { document, window, requests } = bootPage({
      '/api/status': grouped,
      '/api/config': { ok: true, normalized: [] },
    });
    await settle();

    const matrixText = document.querySelector('#matrix tbody')?.textContent || '';
    // 顶层 3 行（exa / bocha / openwebsearch-global），子引擎不再单独占行
    expect(document.querySelectorAll('#matrix tbody tr').length).toBe(3);
    expect(matrixText).toContain('openwebsearch-global');
    expect(matrixText).not.toContain('openwebsearch-global-duckduckgo');
    expect(matrixText).toContain('子引擎 2 · 管理');

    // 父行启用开关：初始父开子关 → indeterminate；勾上后父子全开
    const groupCheckbox = document.querySelector(
      '#matrix tbody tr input[aria-label^="全部启用 openwebsearch-global"]',
    ) as unknown as {
      checked: boolean;
      indeterminate: boolean;
      dispatchEvent(e: unknown): boolean;
    };
    expect(groupCheckbox.checked).toBe(false);
    groupCheckbox.checked = true;
    groupCheckbox.dispatchEvent(new window.Event('change', { bubbles: true }));

    // 打开二级抽屉：两个子引擎都被主开关带成启用
    (document.querySelector('#matrix tbody .engine-manage') as unknown as { click(): void }).click();
    expect((document.querySelector('#drawer') as unknown as { hidden: boolean }).hidden).toBe(false);
    expect(document.querySelector('#drawer-title')?.textContent).toContain('open-websearch');
    const childBoxes = () =>
      [
        ...document.querySelectorAll('#drawer .engine-child-row input[type="checkbox"]'),
      ] as unknown as Array<{ checked: boolean; dispatchEvent(e: unknown): boolean }>;
    expect(childBoxes().length).toBe(2);
    expect(childBoxes().every((b) => b.checked)).toBe(true);

    // 二级页面里单个禁用 duckduckgo
    childBoxes()[0]!.checked = false;
    childBoxes()[0]!.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(document.querySelector('#drawer .engine-child-row .badge')?.textContent).toBe('已禁用');
    const master = document.querySelector('#engine-master-toggle') as unknown as {
      checked: boolean;
    };
    expect(master.checked).toBe(false);
    // linkedom 不实现 indeterminate 属性，这里用主开关旁的计数摘要验证「部分启用」状态
    expect(document.querySelector('#drawer-body')?.textContent).toContain('已启用 2 / 3');

    // 保存：提交的 providers 补丁里 duckduckgo=false、startpage=true
    (document.querySelector('#engine-drawer-save') as unknown as { click(): void }).click();
    await settle();
    const configCall = requests.find((r) => r.path === '/api/config');
    expect(configCall).toBeTruthy();
    const body = configCall?.body as { providers?: Record<string, { enabled?: boolean }> };
    expect(body.providers?.['openwebsearch-global']?.enabled).toBe(true);
    expect(body.providers?.['openwebsearch-global-duckduckgo']?.enabled).toBe(false);
    expect(body.providers?.['openwebsearch-global-startpage']?.enabled).toBe(true);
  });

  it('源目录页渲染统一源并支持筛选与详情抽屉', async () => {
    const { document, window } = bootPage({ '/api/sources': SOURCES });
    await settle();

    const rows = document.querySelectorAll('#sources-list .source-row');
    expect(rows.length).toBe(4);
    expect(document.querySelector('#sources-list')?.textContent).toContain('抖音');
    expect(document.querySelector('#rail-source-count')?.textContent).toBe('4');
    expect(document.querySelector('#hero-sources')?.textContent).toBe('4');

    // 筛选：按关键词只留抖音（linkedom 的 select.value 只有 getter，这里用搜索框测筛选逻辑）
    const search = document.querySelector('#source-search') as unknown as {
      value: string;
      dispatchEvent(event: unknown): boolean;
    };
    search.value = '抖音';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(document.querySelectorAll('#sources-list .source-row').length).toBe(1);
    expect(document.querySelector('#sources-list')?.textContent).toContain('douyin');
    expect(document.querySelector('#sources-count')?.textContent).toContain('显示 1 / 4');

    // 点行打开详情抽屉，显示动作工具链与备注
    (document.querySelector('#sources-list .source-row') as unknown as { click(): void }).click();
    const drawer = document.querySelector('#drawer') as unknown as { hidden: boolean };
    expect(drawer.hidden).toBe(false);
    expect(document.querySelector('#drawer-title')?.textContent).toBe('抖音');
    expect(document.querySelector('#drawer-body')?.textContent).toContain('web_fetch');
    expect(document.querySelector('#drawer-body')?.textContent).toContain('实验性');

    // 关闭按钮把抽屉与遮罩都收起
    (document.querySelector('#drawer-close') as unknown as { click(): void }).click();
    expect(drawer.hidden).toBe(true);
    expect((document.querySelector('#drawer-scrim') as unknown as { hidden: boolean }).hidden).toBe(true);
  });

  it('社区页改成状态表：列出平台状态/层级/登录态，不再有搜索框与平台选择器', async () => {
    const { document } = bootPage({ '/api/sources': SOURCES });
    await settle();
    expect(document.querySelector('#community-form')).toBeNull();
    expect(document.querySelector('#community-platforms')).toBeNull();
    expect(document.querySelector('#trending-load')).toBeNull();
    const text = document.querySelector('#community-matrix tbody')?.textContent || '';
    expect(text).toContain('小红书');
    expect(text).toContain('抖音');
    expect(text).toContain('默认池');
    expect(text).toContain('可选');
    expect(document.querySelector('#community-summary')?.textContent).toContain('共 3 个平台');
    expect(document.querySelector('#community-summary')?.textContent).toContain('默认池(first) 1');
  });

  it('社区平台状态表可交互：启停写 community.disabled，分类/地区/出口写 overrides，登录弹浏览器接口', async () => {
    const { document, window, requests } = bootPage({
      '/api/sources': SOURCES,
      '/api/config': { ok: true, path: 'x', normalized: [] },
      '/api/community/login': { ok: true, platform: 'xiaohongshu', url: 'https://xiaohongshu.com/', via: 'ego' },
    });
    await settle();
    const rows = [...document.querySelectorAll('#community-matrix tbody tr')] as unknown as Array<{
      querySelectorAll(sel: string): ArrayLike<unknown>;
    }>;
    expect(rows.length).toBe(3);
    // 每行 3 个下拉：主分类 / 地区 / 出口
    expect(rows[0]!.querySelectorAll('select.inline-select').length).toBe(3);
    const toggles = document.querySelectorAll('#community-matrix .community-toggle');
    expect(toggles.length).toBe(3);
    const loginBtns = document.querySelectorAll('#community-matrix .community-login');
    expect(loginBtns.length).toBeGreaterThanOrEqual(1);

    // 点「已启用」→ 写 community.disabled 并禁用该平台
    const firstRow = rows[0] as unknown as { textContent: string };
    expect(firstRow.textContent).toContain('已启用');
    (toggles[0] as unknown as { click(): void }).click();
    await settle();
    const cfgCall = requests.filter((r) => r.path === '/api/config').at(-1);
    expect(cfgCall?.body).toMatchObject({ community: { disabled: expect.any(Array) } });
    const disabledBody = cfgCall?.body as { community: { disabled: string[] } };
    expect(disabledBody.community.disabled.length).toBeGreaterThan(0);

    // 改地区下拉 → 写 overrides[id].region
    const regionSel = rows[0]!.querySelectorAll('select.inline-select')[1] as unknown as {
      querySelectorAll(s: string): ArrayLike<{ getAttribute(n: string): string | null; setAttribute(n: string, v: string): void; removeAttribute(n: string): void }>;
      dispatchEvent(e: unknown): boolean;
    };
    for (const opt of Array.from(regionSel.querySelectorAll('option'))) {
      if (opt.getAttribute('value') === 'global') opt.setAttribute('selected', 'selected');
      else opt.removeAttribute('selected');
    }
    regionSel.dispatchEvent(new window.Event('change', { bubbles: true }));
    await settle();
    const ovCall = requests.filter((r) => r.path === '/api/config').at(-1);
    expect(ovCall?.body).toMatchObject({ community: { overrides: { [firstRow.textContent?.includes('xiaohongshu') ? 'xiaohongshu' : ''] : { region: 'global' } } } });

    // 点「去登录」→ 调 /api/community/login
    const firstLogin = loginBtns[0] as unknown as { click(): void };
    firstLogin.click();
    await settle();
    const loginCall = requests.find((r) => r.path === '/api/community/login');
    expect(loginCall?.body).toMatchObject({ platform: expect.any(String) });
    expect(document.querySelector('#community-state')?.textContent).toContain('登录页');

    // 官网链接（名称下方）与多类别权威度展示
    const official = document.querySelector('#community-matrix a.official-link') as unknown as { getAttribute(n: string): string | null } | null;
    expect(official).toBeTruthy();
    expect(official!.getAttribute('href')).toBe('https://xiaohongshu.com/');
    expect(document.querySelector('#community-matrix')?.textContent).toContain('生活/消费 1 · 数码/硬件 0.6');

    // 恢复默认按钮：overrides[id]=null
    const resetBtn = document.querySelector('#community-matrix .community-reset') as unknown as { click(): void };
    resetBtn.click();
    await settle();
    const resetCall = requests.filter((r) => r.path === '/api/config').at(-1);
    expect(resetCall?.body).toMatchObject({ community: { overrides: { xiaohongshu: null } } });
  });

  it('生活服务页改成状态矩阵：显示官网配额/单价/调用次数/限额，保存写 providers.life-*', async () => {
    const { document, window, requests } = bootPage({ '/api/config': { ok: true, path: 'x', normalized: [] } });
    await settle();
    expect(document.querySelector('#life-form')).toBeNull();
    const text = document.querySelector('#life-matrix tbody')?.textContent || '';
    expect(text).toContain('life-nearby');
    expect(text).toContain('免费 100/日');
    expect(text).toContain('¥0.003/次');
    expect(text).toContain('日2 · 月5 · 总9');
    const inputs = document.querySelectorAll('#life-matrix input.limit-cap');
    expect(inputs.length).toBeGreaterThanOrEqual(4);
    const daily = inputs[0] as unknown as { value: string; dispatchEvent(e: unknown): boolean };
    daily.value = '50';
    daily.dispatchEvent(new window.Event('input', { bubbles: true }));
    // KEY 列：有 key_provider 且已配置的行显示 password 输入；填新 key 后一起保存到 providers.life-amap.key
    const keyInput = document.querySelector('#life-matrix input.key') as unknown as { value: string; placeholder: string; dispatchEvent(e: unknown): boolean } | null;
    expect(keyInput).toBeTruthy();
    expect(keyInput!.placeholder).toContain('已配置');
    keyInput!.value = 'new-amap-key';
    keyInput!.dispatchEvent(new window.Event('input', { bubbles: true }));
    (document.querySelector('#life-save') as unknown as { click(): void }).click();
    await settle();
    const saved = requests.find((r) => r.path === '/api/config');
    expect(saved?.body).toMatchObject({ providers: { 'life-train': { limitDaily: 50 }, 'life-amap': { key: 'new-amap-key' } } });
    expect(document.querySelector('#life-save-state')?.textContent).toBe('已保存并生效');
  });

  it('源目录不可用时，源目录与社区状态表显示明确原因而不是空白', async () => {
    const { document } = bootPage();
    await settle();
    expect(document.querySelector('#sources-list')?.textContent).toContain('源目录读取失败');
    expect(document.querySelector('#community-matrix tbody')?.textContent).toContain('源目录读取失败');
  });

  it('外部结果里的非 http(s) 链接（javascript:/data:）不会进入 href，只按纯文本展示', async () => {
    const badSearch = {
      query: 'xss',
      lang: { primary: 'zh', weights: { zh: 1, en: 0 } },
      network: { direct: true, proxy: true },
      providers_used: ['deepseek'],
      providers_skipped: [],
      degraded: false,
      degraded_reasons: [],
      warnings: [],
      cost_cny: 0,
      cached: false,
      results: [
        {
          title: '危险结果',
          url: 'javascript:alert(1)',
          snippet: 's',
          score: 1,
          sources: [{ provider: 'deepseek', rank: 0 }],
        },
      ],
    };
    const badCommunity = {
      ...COMMUNITY_RESULT,
      scope: ['douyin'],
      platforms: {
        douyin: {
          ...COMMUNITY_RESULT.platforms.douyin,
          results: [
            {
              title: '危险社区帖',
              url: 'javascript:alert(2)',
              author: null,
              snippet: 's',
              read: { status: 'skipped', via: null, chars: 0, title: '', excerpt: null, error: '未读' },
            },
          ],
        },
      },
      summary: { platforms_total: 1, platforms_with_results: 1, results_total: 1, read_ok: 0, read_failed: 0 },
    };
    const { document, window } = bootPage({
      '/api/sources': SOURCES,
      '/api/search': badSearch,
      '/api/community/search': badCommunity,
    });
    await settle();

    const q = document.querySelector('#q') as unknown as { value: string };
    q.value = 'xss';
    (document.querySelector('#search-form') as unknown as { dispatchEvent(e: unknown): boolean }).dispatchEvent(
      new window.Event('submit', { bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.querySelectorAll('#results a').length).toBe(0);
    // prettyUrl 把 javascript: URL 显示成 host+path（alert(1)），这里只验证文本仍在且不是链接
    expect(document.querySelector('#results')?.textContent).toContain('alert(1)');

    // 社区页已改成状态表，不再渲染外部结果链接；断言页面里没有 javascript: 链接
    document.querySelector('button.tab[data-tab="community"]')!.dispatchEvent(
      new window.Event('click', { bubbles: true }),
    );
    expect(document.querySelectorAll('[data-panel="community"] a[href^="javascript:"]').length).toBe(0);
  });

  it('撞闸时横幅给出可读原因，而不是只显示初始的 hidden', async () => {
    // 用副本构造撞闸快照，别改模块级 STATUS 单例，避免用例之间互相污染
    const exhausted = JSON.parse(JSON.stringify(STATUS)) as typeof STATUS;
    exhausted.budgetExhausted = true;
    exhausted.spentMonth = 5;
    const { document } = bootPage({ '/api/status': exhausted });
    await settle();
    const banner = document.querySelector('#budget-banner');
    expect(banner?.hasAttribute('hidden')).toBe(false);
    expect(banner?.textContent || '').toContain('达到月限额');
  });

  it('权重留空时拒绝保存并提示，而不是静默按 0 提交', async () => {
    const { document, requests } = bootPage({ '/api/config': { ok: true, path: 'x', normalized: [] } });
    await settle();
    const rank = document.querySelector('#w-rank') as unknown as { value: string };
    rank.value = '';
    (document.querySelector('#prefs-save') as unknown as { click(): void }).click();
    await settle();
    expect(requests.find((r) => r.path === '/api/config')).toBeFalsy();
    expect(document.querySelector('#prefs-save-state')?.textContent).toContain('权重不能留空');
  });

  it('状态快照缺 network/policy 字段时仍渲染矩阵、总览与接入，表单不显示 undefined', async () => {
    const partial = JSON.parse(JSON.stringify(STATUS)) as Record<string, unknown>;
    delete partial.network;
    delete partial.policy;
    delete partial.networkMode;
    const { document } = bootPage({ '/api/status': partial });
    await settle();
    expect(document.querySelector('#matrix tbody')?.textContent).toContain('exa');
    expect(document.querySelector('#access-blocks')?.textContent).toContain('super-search');
    expect(document.querySelector('#overview-health')?.textContent).toContain('启用');
    expect((document.querySelector('#monthly-cny') as unknown as { value: string }).value).toBe('');
    expect((document.querySelector('#total-cny') as unknown as { value: string }).value).toBe('');
  });

  it('生活服务禁用行的复选框只设 property，不留 checked 属性', async () => {
    const lifeStatus = JSON.parse(JSON.stringify(STATUS)) as typeof STATUS;
    lifeStatus.life[0]!.enabled = false;
    const { document } = bootPage({ '/api/status': lifeStatus });
    await settle();
    const boxes = [...document.querySelectorAll('#life-matrix tbody input[type="checkbox"]')] as unknown as Array<{
      checked: boolean;
      hasAttribute(name: string): boolean;
    }>;
    expect(boxes[0]!.checked).toBe(false);
    expect(boxes[1]!.checked).toBe(true);
    expect(boxes.every((b) => !b.hasAttribute('checked'))).toBe(true);
  });
});


describe('设置页与中英文切换', () => {
  it('设置独立成页：左侧有设置标签，设置块都在设置面板里，总览只留状态', async () => {
    const { document } = bootPage();
    await settle();
    const settingsTab = document.querySelector('button.tab[data-tab="settings"]') as unknown as {
      click(): void;
      classList: { contains(n: string): boolean };
    };
    expect(settingsTab).toBeTruthy();
    settingsTab.click();
    const panel = (name: string) => document.querySelector(`[data-panel="${name}"]`) as unknown as { hidden: boolean };
    expect(panel('settings').hidden).toBe(false);
    expect(panel('overview').hidden).toBe(true);
    for (const sel of ['#network', '#monthly-cny', '#weight-preset', '#prefer-engines', '#intent-auto', '#lang-select-settings']) {
      expect(document.querySelector(`[data-panel="settings"] ${sel}`), sel).toBeTruthy();
    }
    // 总览不再放设置控件
    expect(document.querySelector('[data-panel="overview"] #weight-preset')).toBeNull();
    // 中文模式下 rank 等英文标签显示为中文
    expect(document.querySelector('[data-panel="settings"]')?.textContent).toContain('名次');
  });

  it('语言切换到英文后整页英文，切回中文恢复；选择写入 localStorage', async () => {
    const { document, window } = bootPage();
    await settle();
    const sel = document.querySelector('#lang-select-settings') as unknown as {
      querySelectorAll(s: string): ArrayLike<{ getAttribute(n: string): string | null; setAttribute(n: string, v: string): void; removeAttribute(n: string): void }>;
      dispatchEvent(e: unknown): boolean;
    };
    const pick = (value: string) => {
      for (const opt of Array.from(sel.querySelectorAll('option'))) {
        if (opt.getAttribute('value') === value) opt.setAttribute('selected', 'selected');
        else opt.removeAttribute('selected');
      }
      sel.dispatchEvent(new window.Event('change', { bubbles: true }));
    };
    pick('en');
    await settle();
    const bodyText = document.body.textContent || '';
    expect(bodyText).toContain('Ranking weights');
    expect(bodyText).toContain('Save & apply');
    expect(bodyText).toContain('Settings');
    expect(bodyText).not.toContain('排序权重');
    expect(document.documentElement.getAttribute('data-lang')).toBe('en');
    pick('zh');
    await settle();
    expect(document.body.textContent).toContain('排序权重');
    expect(document.body.textContent).not.toContain('Ranking weights');
  });

  it('英文模式下动态 aria-label 里的中文平台名也会一起翻译', async () => {
    const { document, window } = bootPage({ '/api/sources': SOURCES });
    await settle();
    (window as unknown as { PanelI18n: { setLang(lang: string): void } }).PanelI18n.setLang('en');
    await settle();
    const lifeToggle = document.querySelector('#life-matrix tbody input[type="checkbox"]');
    expect(lifeToggle?.getAttribute('aria-label')).toBe('Enable 12306 train tickets');
    const communitySelect = document.querySelector('#community-matrix select.inline-select');
    expect(communitySelect?.getAttribute('aria-label')).toBe('xiaohongshu primary category');
    const lifeText = document.querySelector('#life-matrix tbody')?.textContent || '';
    expect(lifeText).toContain('12306 train tickets');
    expect(lifeText).not.toContain('12306 火车票');
  });

  it('社区页不再显示全网热榜区块（界面撤掉，后端工具保留）', async () => {
    const { document } = bootPage();
    await settle();
    expect(document.querySelector('.trending-section')).toBeNull();
    expect(document.querySelector('#trending-load')).toBeNull();
  });
});


describe('界面细节检查', () => {
  it('总览有运行状态块；web 源不误标「默认池」；生活上限标签在前', async () => {
    const { document } = bootPage({ '/api/sources': SOURCES });
    await settle();
    expect(document.querySelector('#overview-net')?.textContent).toContain('直连');
    expect(document.querySelector('#overview-health')?.textContent).toContain('启用');
    expect(document.querySelector('#overview-ledger')?.textContent).toContain('本月');
    // web 引擎行不应出现「默认池」；社区行有默认池
    const rows = [...document.querySelectorAll('#sources-list .source-row')] as unknown as Array<{ textContent: string }>;
    const webRow = rows.find((r) => r.textContent.includes('exa'));
    expect(webRow?.textContent).not.toContain('默认池');
    const communityRow = rows.find((r) => r.textContent.includes('小红书'));
    expect(communityRow?.textContent).toContain('默认池');
    // 生活次数上限：标签在输入框前
    const capRow = document.querySelector('#life-matrix .life-cap-row');
    expect(capRow?.textContent?.startsWith('每日')).toBe(true);
  });
});

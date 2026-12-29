import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { App } from '../src/app.js';
import {
  loadCommunityCatalog,
  loadCommunityPlatformIds,
  resolveCommunityPlatformsPath,
  type CommunityCatalog,
} from '../src/layers/community/catalog.js';
import {
  SOURCE_CATALOG_OUTPUT,
  buildSourceCatalog,
  formatSources,
  type SourceCatalogResult,
} from '../src/layers/catalog.js';

/** 受控 fixture 路径：不依赖本机 community-search 目录的真实内容，测试只在 fixture 上断言归一化规则。 */
const FIXTURE_PLATFORMS = fileURLToPath(new URL('./fixtures/platforms.sample.json', import.meta.url));

/** 造一个只满足 buildSourceCatalog 所需的 App 替身（providers() + 运行态字段）。 */
function fakeApp(): App {
  return {
    providers: () => [
      {
        enabled: true,
        provider: { id: 'exa', label: 'Exa', requiresKey: true },
      },
      {
        enabled: false,
        provider: { id: 'deepseek', label: 'DeepSeek Search', requiresKey: true, keyless: {} },
      },
    ],
  } as unknown as App;
}

/** 注入用最小社区目录：只放一个 video 平台，验证投影与过滤，不依赖真实文件。 */
const FAKE_COMMUNITY: CommunityCatalog = {
  platforms: [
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
      notes: '实验性',
    },
  ],
  warnings: [],
};

describe('loadCommunityCatalog 动态平台目录', () => {
  it('固定 fixture：旧字段派生 search/read 工具链，显式 actions 原样生效，tier 映射默认池', () => {
    const catalog = loadCommunityCatalog(FIXTURE_PLATFORMS);
    expect(catalog.warnings).toEqual([]);
    const byId = Object.fromEntries(catalog.platforms.map((p) => [p.id, p]));
    expect(catalog.platforms.map((p) => p.id)).toEqual(['alpha', 'beta']);

    const alpha = byId.alpha!;
    expect(alpha.kind).toBe('community');
    expect(alpha.tier).toBe('first');
    expect(alpha.default_enabled).toBe(true);
    expect(alpha.auth).toBe('none');
    expect(alpha.actions['search']!.map((s) => s.method)).toEqual(['site', 'browser']);
    expect(alpha.actions['search']![1]!.adapter).toBe('alpha');
    expect(alpha.actions['search']![1]!.role).toBe('fallback');
    expect(alpha.actions['read']!.map((s) => s.method)).toEqual(['web_fetch', 'browser']);

    const beta = byId.beta!;
    expect(beta.kind).toBe('social');
    expect(beta.tier).toBe('optional');
    expect(beta.default_enabled).toBe(false);
    expect(beta.needs_login).toBe(true);
    expect(beta.auth).toBe('browser_login');
    expect(beta.actions['search']).toEqual([
      { method: 'site', adapter: null, role: null, on_error: null },
    ]);
    expect(beta.actions['read']!.map((s) => s.method)).toEqual(['web_fetch', 'browser']);
  });

  // 真实注册表只做冒烟且文件缺失时自动跳过：单元测试主体不依赖本机绝对路径。
  const realRegistry = resolveCommunityPlatformsPath();
  it.runIf(existsSync(realRegistry))('真实 platforms.json 冒烟：能读到新增的抖音/微博/知乎，且默认池非空', () => {
    const catalog = loadCommunityCatalog();
    expect(catalog.warnings).toEqual([]);
    const ids = catalog.platforms.map((p) => p.id);
    expect(ids).toContain('douyin');
    expect(ids).toContain('weibo');
    expect(ids).toContain('zhihu');
    expect(catalog.platforms.filter((p) => p.default_enabled).length).toBeGreaterThan(0);
    const douyin = catalog.platforms.find((p) => p.id === 'douyin')!;
    expect(douyin.kind).toBe('video');
    expect(douyin.actions['read']!.map((s) => s.method)).toEqual(['web_fetch', 'browser']);
  });

  it('文件不存在时不抛异常：返回空平台与 warning', () => {
    const catalog = loadCommunityCatalog('C:\\no-such-dir\\platforms.json');
    expect(catalog.platforms).toEqual([]);
    expect(catalog.warnings.length).toBe(1);
    expect(catalog.warnings[0]).toContain('读取失败');
  });

  it('loadCommunityPlatformIds：目录正常时只返回注册表 id；读不到时退回 19 个兜底 id', () => {
    // fixture 合法且无 warning → 只信注册表（alpha/beta），不混入兜底 id
    const fixtureIds = loadCommunityPlatformIds(FIXTURE_PLATFORMS);
    expect(fixtureIds).toEqual(['alpha', 'beta']);
    const fallback = loadCommunityPlatformIds('C:\\no-such-dir\\platforms.json');
    expect(fallback).toHaveLength(19);
    expect(fallback).toContain('enshan');
  });
});

describe('buildSourceCatalog 统一源目录', () => {
  it('合并 web provider 与社区平台并满足 SOURCE_CATALOG_OUTPUT 严格契约', () => {
    const catalog = buildSourceCatalog(fakeApp(), { community: FAKE_COMMUNITY });
    const lifeIds = ['life-train', 'life-train-transfers', 'life-train-sale-time', 'life-train-decide', 'life-taxi', 'life-nearby', 'life-location', 'life-route'];
    expect(catalog.sources.map((s) => s.id)).toEqual(['exa', 'deepseek', 'douyin', ...lifeIds]);
    const exa = catalog.sources[0]!;
    expect(exa.source).toBe('web');
    expect(exa.kind).toBe('web');
    expect(exa.enabled).toBe(true);
    expect(exa.auth).toBe('api_key');
    expect(exa.actions['search']![0]!.method).toBe('provider');

    const douyin = catalog.sources[2]!;
    expect(douyin.source).toBe('community');
    expect(douyin.kind).toBe('video');
    expect(douyin.default_enabled).toBe(false);
    expect(douyin.needs_login).toBe(true);

    expect(catalog.summary.total).toBe(11);
    expect(catalog.summary.web).toBe(2);
    expect(catalog.summary.community).toBe(1);
    expect(catalog.summary.life).toBe(8);
    expect(catalog.summary.default_enabled).toBe(10); // exa + deepseek + 8 个生活服务源
    expect(catalog.summary.by_kind).toEqual({ web: 2, video: 1, life: 8 });
    expect(catalog.summary.by_tier).toEqual({ first: 10, experimental: 1 });

    // 输出 schema 是严格契约：多余字段/缺字段都会在这里暴露
    expect(z.object(SOURCE_CATALOG_OUTPUT).strict().safeParse(catalog).success).toBe(true);
  });

  it('支持按 kind 与 only_enabled 过滤，并透传 warnings', () => {
    const withWarning = { ...FAKE_COMMUNITY, warnings: ['测试警告'] };
    const videoOnly = buildSourceCatalog(fakeApp(), { community: withWarning, kind: 'VIDEO' });
    expect(videoOnly.sources.map((s) => s.id)).toEqual(['douyin']);
    expect(videoOnly.warnings).toEqual(['测试警告']);

    const enabledOnly = buildSourceCatalog(fakeApp(), {
      community: FAKE_COMMUNITY,
      onlyEnabled: true,
    });
    expect(enabledOnly.sources.map((s) => s.id)).toEqual([
      'exa',
      'douyin',
      'life-train',
      'life-train-transfers',
      'life-train-sale-time',
      'life-train-decide',
      'life-taxi',
      'life-nearby',
      'life-location',
      'life-route',
    ]);
  });

  it('formatSources 渲染层级/能力/工具链与告警', () => {
    const catalog: SourceCatalogResult = buildSourceCatalog(fakeApp(), {
      community: { ...FAKE_COMMUNITY, warnings: ['目录告警'] },
    });
    const text = formatSources(catalog);
    expect(text).toContain('# 搜索源目录');
    expect(text).toContain('共 11 个源');
    expect(text).toContain('[web/web/first] exa');
    expect(text).toContain('search=provider:exa');
    expect(text).toContain('[community/video/experimental] douyin');
    expect(text).toContain('read=web_fetch→browser');
    expect(text).toContain('目录告警');
  });

  it('web 引擎与社区平台 id 撞名时给出 warning，不静默产生歧义', () => {
    const clash: CommunityCatalog = {
      ...FAKE_COMMUNITY,
      platforms: [{ ...FAKE_COMMUNITY.platforms[0]!, id: 'exa' }],
    };
    const catalog = buildSourceCatalog(fakeApp(), { community: clash });
    expect(catalog.sources.map((s) => s.id)).toEqual([
      'exa',
      'deepseek',
      'exa',
      'life-train',
      'life-train-transfers',
      'life-train-sale-time',
      'life-train-decide',
      'life-taxi',
      'life-nearby',
      'life-location',
      'life-route',
    ]);
    expect(catalog.warnings.some((w) => w.includes('源 id 重复：exa'))).toBe(true);
  });

  it('web 引擎的 default_enabled 跟引擎声明的 defaultEnabled 走，不写死 true', () => {
    // FreeSearch 单引擎档 defaultEnabled=false（默认关闭、须点名才参战），
    // 不能在源目录里被标成「默认池」并计入 summary.default_enabled
    const app = {
      providers: () => [
        {
          enabled: false,
          provider: {
            id: 'freesearch-global-startpage',
            label: 'startpage (global)',
            requiresKey: false,
            egress: 'global',
            defaultEnabled: false,
          },
        },
        {
          enabled: true,
          provider: { id: 'exa', label: 'Exa', requiresKey: true, egress: 'global' },
        },
      ],
    } as unknown as App;
    const catalog = buildSourceCatalog(app, {
      community: { platforms: [], warnings: [] },
    });
    const byId = Object.fromEntries(catalog.sources.map((s) => [s.id, s]));
    expect(byId['freesearch-global-startpage']?.default_enabled).toBe(false);
    expect(byId.exa?.default_enabled).toBe(true);
    // 1 个默认 web + 8 个 life；关闭的单引擎档不再误计
    expect(catalog.summary.default_enabled).toBe(9);
  });

  it('community.overrides 覆盖社区平台的主分类/地区/默认出口', () => {
    const app = {
      ...fakeApp(),
      config: () => ({
        community: {
          overrides: {
            douyin: { primary_category: '安全/逆向', region: 'global', default_egress: 'global' },
          },
        },
      }),
    } as unknown as App;
    const catalog = buildSourceCatalog(app, { community: FAKE_COMMUNITY });
    const dy = catalog.sources.find((s) => s.id === 'douyin')!;
    expect(dy.primary_category).toBe('安全/逆向');
    expect(dy.region).toBe('global');
    expect(dy.default_egress).toBe('global');
    expect(z.object(SOURCE_CATALOG_OUTPUT).strict().safeParse(catalog).success).toBe(true);
  });

  it('空目录时给出「没有匹配的源」而不是崩', () => {
    const empty = buildSourceCatalog(
      { providers: () => [] } as unknown as App,
      { community: { platforms: [], warnings: [] }, kind: 'weibo' },
    );
    expect(formatSources(empty)).toContain('（没有匹配的源）');
  });
});

describe('阶段 3：源目录分类/登录态/出口与社区源开关', () => {
  it('真实注册表：社区源带主分类/多标签/地区/默认出口/登录态三态', () => {
    const catalog = buildSourceCatalog(fakeApp());
    const byId = Object.fromEntries(catalog.sources.map((s) => [s.id, s]));
    expect(byId.github?.primary_category).toBe('开发者/开源');
    expect(byId.github?.tags).toContain('AI');
    // 2026-12-25 复测后固定：github 直连不稳定（web 多次超时）→ global；linux.do 直连不通 → global
    expect(byId.github?.default_egress).toBe('global');
    expect(byId.linuxdo?.default_egress).toBe('global');
    expect(byId.xiaohongshu?.login_mode).toBe('required');
    expect(byId.linuxdo?.login_mode).toBe('optional');
    expect(byId.coolapk?.login_mode).toBe('none');
    expect(byId.coolapk?.login_mode).toBe('none');
    // 对外登录要求两档：none/optional 都归为不强制登录，required 才是必须登录
    expect(byId.xiaohongshu?.login_requirement).toBe('required');
    expect(byId.linuxdo?.login_requirement).toBe('optional');
    expect(byId.coolapk?.login_requirement).toBe('optional');
    // web 引擎同样补齐字段（默认直连/代理映射到 default_egress）
    expect(byId.exa?.default_egress).toBe('cn'); // fakeApp 的 exa 没给 egress，默认 cn
    expect(byId.exa?.login_mode).toBe('none');
    expect(z.object(SOURCE_CATALOG_OUTPUT).strict().safeParse(catalog).success).toBe(true);
  });

  it('community.disabled 让对应社区源 enabled=false，only_enabled 会过滤掉', () => {
    const app = {
      ...fakeApp(),
      config: () => ({ community: { intentAuto: true, intentPlatforms: [], disabled: ['douyin'] } }),
    } as unknown as App;
    const all = buildSourceCatalog(app, { community: FAKE_COMMUNITY });
    const douyin = all.sources.find((s) => s.id === 'douyin')!;
    expect(douyin.enabled).toBe(false);
    const only = buildSourceCatalog(app, { community: FAKE_COMMUNITY, onlyEnabled: true });
    expect(only.sources.map((s) => s.id)).toEqual([
      'exa',
      'life-train',
      'life-train-transfers',
      'life-train-sale-time',
      'life-train-decide',
      'life-taxi',
      'life-nearby',
      'life-location',
      'life-route',
    ]);
  });
});

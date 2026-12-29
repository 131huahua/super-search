/**
 * 统一源目录（超聚合扩展）：把「Web 搜索引擎 provider」与「社区/社交/视频平台」投影成同一张表。
 *
 * 做什么：
 * - 给 MCP 工具 super_sources 与 HTTP GET /api/sources 提供数据；
 * - 每个源声明 kind / tier / capabilities / actions（每动作有序工具链）/ auth / 是否需登录 / 是否启用；
 * - 以后加抖音、微博、知乎等平台只改 community-search/platforms.json，这里自动出现，无需改接口。
 * 输入：App（取 web providers 运行态）+ 可选过滤条件（kind / onlyEnabled）+ 可注入的社区目录（测试用）。
 * 输出：{ sources, summary, warnings }，满足 SOURCE_CATALOG_OUTPUT 的 outputSchema。
 * 为什么不在这里调社区子进程：目录是只读元数据，直接读 platforms.json 即可；不依赖 Python 也能工作。
 */

import { z } from 'zod';
import type { App } from '../app.js';
import {
  COMMUNITY_ACTION_STEP,
  loadCommunityCatalog,
  type CommunityCatalog,
} from './community/catalog.js';
import { LIFE_SOURCE_DESCRIPTORS } from './life/index.js';
import { listPluginSources } from './registry.js';

/**
 * 登录要求两档（对外口径）：optional = 不强制登录（原 none/optional 合并），required = 必须登录。
 * 内部 login_mode 仍保留 none/optional/required 三态用于搜索策略与兼容。
 */
export function loginRequirementOf(loginMode: string | undefined): 'optional' | 'required' {
  return loginMode === 'required' ? 'required' : 'optional';
}

/** 统一源描述符：web provider 与社区平台共用同一套字段。 */
export const SOURCE_DESCRIPTOR = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  category: z.string(),
  /** 主分类（web 引擎固定为「搜索引擎」） */
  primary_category: z.string(),
  /** 社区平台的多类别+权威度（其他源可缺省） */
  categories: z.array(z.object({ name: z.string(), authority: z.number() })).optional(),
  /** 方向标签（可重复、可多选） */
  tags: z.array(z.string()),
  /** cn=中文 / global=海外 */
  region: z.string(),
  /** 展示用默认出口：cn=直连 / global=代理 / custom=自定义代理 */
  default_egress: z.string(),
  /** 内部登录策略三态：web 引擎恒为 none；社区平台 none / optional / required（搜索链行为用） */
  login_mode: z.string(),
  /** 对外登录要求两档：optional=不强制登录（原 none/optional），required=必须登录 */
  login_requirement: z.enum(['optional', 'required']),
  tier: z.string(),
  domains: z.array(z.string()),
  capabilities: z.array(z.string()),
  // 直接复用社区目录的步骤 schema，避免两处定义漂移导致严格 outputSchema 校验失败。
  actions: z.record(z.string(), z.array(COMMUNITY_ACTION_STEP)),
  auth: z.string(),
  needs_login: z.boolean(),
  default_enabled: z.boolean(),
  enabled: z.boolean(),
  source: z.string(),
  notes: z.string().nullable(),
  /** 社区平台：检索/读取首选方式与实测记录（web/life 缺省） */
  search_method: z.string().optional(),
  read_method: z.string().optional(),
  measured: z.record(z.string(), z.string()).optional(),
  browser_fallback: z.boolean().optional(),
  browser_read: z.unknown().optional(),
});

export type SourceDescriptor = z.infer<typeof SOURCE_DESCRIPTOR>;

/** super_sources 的结构化输出契约（输出层逐字段固定，严格客户端不会因多余字段失败）。 */
export const SOURCE_CATALOG_OUTPUT = {
  sources: z.array(SOURCE_DESCRIPTOR),
  summary: z.object({
    total: z.number(),
    web: z.number(),
    community: z.number(),
    life: z.number(),
    default_enabled: z.number(),
    by_kind: z.record(z.string(), z.number()),
    by_tier: z.record(z.string(), z.number()),
    by_source: z.record(z.string(), z.number()),
  }),
  warnings: z.array(z.string()),
};

export interface SourceCatalogResult {
  sources: SourceDescriptor[];
  summary: z.infer<(typeof SOURCE_CATALOG_OUTPUT)['summary']>;
  warnings: string[];
}

export interface SourceCatalogOptions {
  /** 只保留某个 kind（如 web / community / social / video / qa），不传=全部 */
  kind?: string;
  /** 只看启用中的源（web provider 受配置 enabled 约束；社区平台没有开关，视为已启用） */
  onlyEnabled?: boolean;
  /** 测试注入的社区目录；不传时读 community-search/platforms.json */
  community?: CommunityCatalog;
}

/**
 * 把 web provider 运行态投影成统一源描述符。
 *
 * 输入：app.providers() 的一行（ProviderRuntime）。
 * 输出：kind=web 的 SourceDescriptor；capabilities 目前只有 search。
 * 为什么 auth 用 requiresKey 判断：没有 key 的引擎（含 keyless 匿名档）auth 记 none，
 * 有 key 要求的记 api_key，调用方据此提示用户去配 key（signup 在 provider 面板里）。
 */
function webSourceFromRuntime(rt: {
  enabled: boolean;
  provider: {
    id: string;
    label: string;
    requiresKey?: boolean;
    keyless?: unknown;
    egress?: unknown;
    /** 引擎声明的默认参与状态；单引擎档（如 FreeSearch 子引擎）默认关闭 */
    defaultEnabled?: boolean;
  };
}): SourceDescriptor {
  const p = rt.provider;
  const keyless = p.keyless !== undefined;
  const egressText =
    p.egress === 'cn' || p.egress === 'global'
      ? p.egress
      : p.egress && typeof p.egress === 'object'
        ? 'custom'
        : 'cn';
  return {
    id: p.id,
    name: p.label,
    kind: 'web',
    category: '搜索引擎',
    primary_category: '搜索引擎',
    tags: [],
    region: egressText === 'global' ? 'global' : 'cn',
    default_egress: egressText,
    login_mode: 'none',
    login_requirement: 'optional',
    // 与社区平台共用同一套 tier 枚举：web 引擎默认参与（first），不再另造 core 值。
    tier: 'first',
    domains: [],
    capabilities: ['search'],
    actions: { search: [{ method: 'provider', adapter: p.id, role: null }] },
    auth: p.requiresKey ? 'api_key' : 'none',
    needs_login: false,
    // default_enabled 跟引擎自己的默认启用声明走（defaultEnabled=false 的单引擎档
    // 本来就要点名才用）；不是写死 true，否则会被误标成「默认池」
    default_enabled: p.defaultEnabled ?? true,
    enabled: rt.enabled,
    source: 'web',
    notes: keyless ? '支持免 key 匿名额度' : null,
  };
}

/**
 * 生成统一源目录。
 *
 * 输入：App、可选过滤条件与注入的社区目录。
 * 输出：{ sources, summary, warnings }；warnings 带上社区目录读取/校验问题，便于排查。
 * 为什么社区平台 enabled 固定 true：社区搜索没有单独的启停配置，tier 决定默认是否参与，
 * 点名即可使用；用 default_enabled（tier=first）表达「默认池」而不是假造开关。
 */
export function buildSourceCatalog(
  app: App,
  opts: SourceCatalogOptions = {},
): SourceCatalogResult {
  const community = opts.community ?? loadCommunityCatalog();
  const webSources = app.providers().map((rt) => webSourceFromRuntime(rt));
  // 社区平台源开关：配置 community.disabled 里列出的平台 enabled=false；
  // 用可选调用兜住测试替身（fakeApp 可能没实现 config()）
  const communityCfg = (app as unknown as {
    config?: () => {
      community?: {
        disabled?: string[];
        overrides?: Record<string, { primary_category?: string; region?: string; default_egress?: string }>;
      };
    };
  }).config?.()?.community;
  const disabledPlatforms = new Set<string>(communityCfg?.disabled ?? []);
  const overrides = communityCfg?.overrides ?? {};
  const communitySources: SourceDescriptor[] = community.platforms.map((p) => {
    const ov = overrides[p.id] ?? {};
    const region = ov.region ?? p.region ?? 'cn';
    const loginMode =
      p.login_mode ?? (p.needs_login || p.auth === 'browser_login' ? 'optional' : 'none');
    return {
      id: p.id,
      name: p.name,
      kind: p.kind,
      category: p.category,
      primary_category: ov.primary_category ?? p.primary_category ?? p.category,
      ...(p.categories ? { categories: p.categories } : {}),
      tags: p.tags ?? [],
      region,
      default_egress: ov.default_egress ?? p.default_egress ?? region,
      login_mode: loginMode,
      login_requirement: loginRequirementOf(loginMode),
      tier: p.tier,
      domains: p.domains,
      capabilities: p.capabilities,
      actions: p.actions,
      auth: p.auth,
      needs_login: p.needs_login,
      default_enabled: p.default_enabled,
      enabled: !disabledPlatforms.has(p.id),
      source: 'community',
      notes: p.notes,
      ...(p.search_method ? { search_method: p.search_method } : {}),
      ...(p.read_method ? { read_method: p.read_method } : {}),
      ...(p.measured ? { measured: p.measured } : {}),
      ...(p.browser_fallback !== undefined ? { browser_fallback: p.browser_fallback } : {}),
      ...(p.browser_read !== undefined ? { browser_read: p.browser_read } : {}),
    };
  });

  // 第三类源：生活服务源（train/taxi/nearby/location），静态注册表，全部默认启用
  const lifeSources: SourceDescriptor[] = LIFE_SOURCE_DESCRIPTORS.map((d) => ({
    id: d.id,
    name: d.name,
    kind: d.kind,
    category: d.category,
    primary_category: d.primary_category,
    tags: [...d.tags],
    region: d.region,
    default_egress: d.default_egress,
    login_mode: d.login_mode,
    login_requirement: loginRequirementOf(d.login_mode),
    tier: d.tier,
    domains: [...d.domains],
    capabilities: [...d.capabilities],
    actions: d.actions,
    auth: d.auth,
    needs_login: d.needs_login,
    default_enabled: d.default_enabled,
    enabled: true,
    source: 'life',
    notes: d.notes,
  }));

  // 插件源：插件通过 registerSource 加到任意层（web/community/life 或自定义层）
  const pluginSources: SourceDescriptor[] = listPluginSources().map((s) => ({
    id: s.id,
    name: s.name,
    kind: s.kind ?? 'community',
    category: s.category ?? '插件',
    primary_category: s.primary_category ?? s.category ?? '插件扩展',
    tags: [...(s.tags ?? [])],
    region: s.region ?? 'cn',
    default_egress: s.default_egress ?? 'cn',
    login_mode: s.login_mode ?? 'none',
    login_requirement: loginRequirementOf(s.login_mode ?? 'none'),
    tier: s.tier ?? 'optional',
    domains: [...(s.domains ?? [])],
    capabilities: [...(s.capabilities ?? ['search'])],
    actions: Object.fromEntries(
      Object.entries(s.actions ?? {}).map(([action, steps]) => [
        action,
        steps.map((st) => ({
          method: st.method,
          adapter: st.adapter ?? null,
          role: st.role ?? null,
          on_error: null,
        })),
      ]),
    ),
    auth: s.auth ?? 'none',
    needs_login: s.needs_login ?? false,
    default_enabled: s.default_enabled ?? false,
    enabled: s.enabled ?? true,
    source: s.layer,
    notes: s.notes ?? null,
  }));

  const merged = [...webSources, ...communitySources, ...lifeSources, ...pluginSources];

  // 跨来源 id 冲突检查放在过滤之前：被 kind/onlyEnabled 过滤掉的撞名源也要给 warning，
  // 否则换个查询参数提示就消失了；保留两条但给出 warning，便于发现配置撞名。
  const warnings = [...community.warnings];
  const seenIds = new Set<string>();
  for (const item of merged) {
    if (seenIds.has(item.id)) {
      warnings.push(
        `源 id 重复：${item.id}（web 引擎与社区平台同名，按 id 索引会有歧义）`,
      );
    }
    seenIds.add(item.id);
  }

  let sources = merged;
  if (opts.kind) {
    const wanted = opts.kind.trim().toLowerCase();
    sources = sources.filter((s) => s.kind.toLowerCase() === wanted);
  }
  if (opts.onlyEnabled) {
    // web provider 看 providers.*.enabled，社区平台看 community.disabled
    sources = sources.filter((s) => s.enabled);
  }

  const byKind: Record<string, number> = {};
  const byTier: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  for (const item of sources) {
    byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
    byTier[item.tier] = (byTier[item.tier] ?? 0) + 1;
    bySource[item.source] = (bySource[item.source] ?? 0) + 1;
  }

  return {
    sources,
    summary: {
      total: sources.length,
      web: sources.filter((s) => s.source === 'web').length,
      community: sources.filter((s) => s.source === 'community').length,
      life: sources.filter((s) => s.source === 'life').length,
      default_enabled: sources.filter((s) => s.default_enabled).length,
      by_kind: byKind,
      by_tier: byTier,
      by_source: bySource,
    },
    warnings,
  };
}

/** 把动作链渲染成紧凑文本，如 `search=site→browser:xiaohongshu`。 */
function formatActions(actions: SourceDescriptor['actions']): string {
  const parts: string[] = [];
  for (const [action, steps] of Object.entries(actions)) {
    const chain = steps
      .map((step) => (step.adapter ? `${step.method}:${step.adapter}` : step.method))
      .join('→');
    parts.push(`${action}=${chain}`);
  }
  return parts.join('；');
}

/**
 * 把源目录渲染成给模型/人看的文本块。
 *
 * 输入：buildSourceCatalog 的结果；输出：多行文本。
 * 为什么不用 untrusted 边界：这些元数据来自本机注册表与配置，不是外部网页内容。
 */
export function formatSources(catalog: SourceCatalogResult): string {
  const s = catalog.summary;
  const lines: string[] = [];
  lines.push('# 搜索源目录');
  lines.push(
    `共 ${s.total} 个源（web ${s.web} ｜ community ${s.community} ｜ life ${s.life ?? 0} ｜ 默认启用 ${s.default_enabled}）` +
      ` ｜ 类型：${Object.entries(s.by_kind)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')}` +
      ` ｜ 层级：${Object.entries(s.by_tier)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')}`,
  );
  if (catalog.warnings.length > 0) {
    lines.push(`⚠ ${catalog.warnings.join(' | ')}`);
  }
  lines.push('');
  if (catalog.sources.length === 0) {
    lines.push('（没有匹配的源）');
    return lines.join('\n').trimEnd();
  }
  for (const item of catalog.sources) {
    // 对外两档：不强制登录（细分 免登录 / 登录更佳）与 必须登录
    const reqLabel = item.login_requirement === 'required' ? '必须登录' : '不强制登录';
    const hintLabel =
      item.login_mode === 'none'
        ? '免登录'
        : item.login_mode === 'optional'
          ? '登录更佳'
          : '必须登录';
    const loginLabel = reqLabel === hintLabel ? reqLabel : `${reqLabel}（${hintLabel}）`;
    const flags = [
      item.enabled ? '已启用' : '未启用',
      item.default_enabled ? '默认池' : '需点名',
      loginLabel,
      `出口 ${item.default_egress}`,
    ];
    const notes = item.notes ? ` ｜ ${item.notes}` : '';
    lines.push(
      `- [${item.source}/${item.kind}/${item.tier}] ${item.id}（${item.name}）：${flags.join(' / ')}` +
        ` ｜ 能力 ${item.capabilities.join(',')} ｜ ${formatActions(item.actions)}${notes}`,
    );
  }
  return lines.join('\n').trimEnd();
}

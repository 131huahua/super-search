/**
 * 社区/社交/视频平台目录（超聚合扩展）：直接读 community-search/platforms.json，
 * 把旧式 search/read 字段派生为「每动作有序工具链」，供 super_sources / /api/sources / MCP 枚举使用。
 *
 * 做什么：读取并校验平台注册表 → 归一化成 CommunityPlatformDescriptor（含 kind/tier/能力/动作链/认证）。
 * 输入：platforms.json 路径（默认定位到仓库同级的 community-search/platforms.json，可用环境变量覆盖）。
 * 输出：{ platforms, warnings }；文件缺失或某条不合法只跳过并记 warning，不让整个网关挂掉。
 * 为什么在 Node 侧再读一遍而不是调 Python：super_sources 是只读元数据接口，直接读 JSON 只需
 *     几毫秒、不依赖子进程；Python 侧仍有 --list-platforms 作为同一份清单的第二消费者。
 * 为什么新增平台不用改这里：注册表里加的条目会随文件自动出现，动作链也能从旧字段派生；
 *     以后只加 actions.trending / actions.comments 等键，目录会自动把它们列成能力。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/**
 * 默认的平台注册表路径：指向本层内置的 python/platforms.json（src 与 dist 目录深度一致，
 * 开发态 tsx/vitest 与构建后解析结果相同）；不依赖外部仓库或个人目录。
 */
export const COMMUNITY_PLATFORMS_FILE_DEFAULT = fileURLToPath(
  new URL('./python/platforms.json', import.meta.url),
);

/** 读不到 platforms.json 时的兜底 id（第一版 19 个），保证模块导入不会因文件缺失而崩。 */
export const COMMUNITY_PLATFORM_IDS_FALLBACK = [
  'coolapk',
  'xiaohongshu',
  'linuxdo',
  'nodeseek',
  'enshan',
  'wuaipojie',
  'pcbeta',
  'kafan',
  'tampermonkey',
  'v2ex',
  'greasyfork',
  'openuserjs',
  'scriptcat',
  'hackernews',
  'lobsters',
  'stackoverflow',
  'level1techs',
  'reddit',
  'xda',
] as const;

/** 解析平台注册表路径：环境变量优先，便于测试或换目录。 */
export function resolveCommunityPlatformsPath(): string {
  const override = process.env.COMMUNITY_SEARCH_PLATFORMS;
  return override && override.trim() ? override.trim() : COMMUNITY_PLATFORMS_FILE_DEFAULT;
}

/** 动作链步骤的输入 schema（兼容旧字段派生与显式 actions 两种写法）。 */
const ACTION_STEP_INPUT = z.object({
  method: z.string().min(1),
  adapter: z.string().optional(),
  role: z.string().optional(),
  on_error: z.boolean().optional(),
});

/** platforms.json 单个平台条目中本模块关心的字段（未知字段忽略，不因扩展字段崩）。 */
const MANIFEST_PLATFORM = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.string().min(1).optional(),
  tier: z.string().min(1).optional(),
  category: z.string(),
  domains: z.array(z.string()),
  capabilities: z.array(z.string()).optional(),
  search: z.object({
    method: z.string().min(1),
    adapter: z.string().optional(),
    browser_adapter: z.string().optional(),
  }),
  read: z.object({ method: z.string().min(1) }),
  actions: z.record(z.string(), z.array(ACTION_STEP_INPUT)).optional(),
  auth: z.string().optional(),
  needs_login_in_browser: z.boolean().optional(),
  browser_fallback: z.boolean().optional(),
  // 实测记录（search/read 的实测结论）与浏览器读法配置；控制台详情抽屉展示用
  measured: z.record(z.string(), z.string()).optional(),
  browser_read: z.unknown().optional(),
  notes: z.string().optional(),
  // 阶段 3 分类/登录态/出口字段：旧注册表/夹具缺省时在下面的投影里补默认值
  login_mode: z.enum(['none', 'optional', 'required']).optional(),
  primary_category: z.string().optional(),
  // 多类别 + 领域权威度（0–1）；缺省时按 primary_category 1.0 兜底
  // 为什么限制 0–1：router 直接按 authority*10 计分，越界值（负值/超大值）会让单个平台
  // 压过所有主题判断，这里与文档口径一致地拒掉。
  categories: z
    .array(z.object({ name: z.string(), authority: z.number().min(0).max(1) }))
    .optional(),
  tags: z.array(z.string()).optional(),
  region: z.enum(['cn', 'global']).optional(),
  default_egress: z.enum(['cn', 'global']).optional(),
});

/** 归一化后的动作步骤：输出层字段固定，方便 outputSchema 与调用方消费。 */
export const COMMUNITY_ACTION_STEP = z.object({
  method: z.string(),
  adapter: z.string().nullable(),
  role: z.string().nullable(),
  // 可选：仅显式 actions 里配置 on_error 时才有，缺省 null 表示沿用默认失败规则。
  on_error: z.boolean().nullable().optional(),
});

/** 归一化后的平台描述符：源目录的核心契约，后续加平台/动作只扩充这些字段。 */
export const COMMUNITY_PLATFORM_DESCRIPTOR = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  category: z.string(),
  /** 主分类（= categories 里权威度最高的一项）；旧 category 保留兼容 */
  primary_category: z.string().optional(),
  /** 多类别 + 领域权威度（0–1），一个社区可以属于多个类别 */
  categories: z.array(z.object({ name: z.string(), authority: z.number() })).optional(),
  /** 方向标签（可重复、可多选，如 GitHub 既开源又 AI） */
  tags: z.array(z.string()).optional(),
  /** cn=中文社区 / global=海外社区 */
  region: z.string().optional(),
  /** 展示用默认出口：cn=直连 / global=梯子 */
  default_egress: z.string().optional(),
  /** 登录态三态：none / optional / required */
  login_mode: z.enum(['none', 'optional', 'required']).optional(),
  tier: z.string(),
  domains: z.array(z.string()),
  capabilities: z.array(z.string()),
  actions: z.record(z.string(), z.array(COMMUNITY_ACTION_STEP)),
  auth: z.string(),
  needs_login: z.boolean(),
  default_enabled: z.boolean(),
  notes: z.string().nullable(),
  /** 检索 / 正文读取的首选方式（site/api/browser/web_fetch 等），由注册表 search/read 字段来 */
  search_method: z.string().optional(),
  read_method: z.string().optional(),
  measured: z.record(z.string(), z.string()).optional(),
  browser_fallback: z.boolean().optional(),
  browser_read: z.unknown().optional(),
});

export type CommunityPlatformDescriptor = z.infer<typeof COMMUNITY_PLATFORM_DESCRIPTOR>;

export interface CommunityCatalog {
  platforms: CommunityPlatformDescriptor[];
  warnings: string[];
}

/** 把步骤数组补全成固定字段（adapter/role 缺省为 null；第二个及之后的步骤默认 role=fallback）。 */
function normalizeSteps(
  steps: Array<z.infer<typeof ACTION_STEP_INPUT>>,
): Array<z.infer<typeof COMMUNITY_ACTION_STEP>> {
  return steps.map((step, index) => ({
    method: step.method,
    adapter: step.adapter ?? null,
    role: step.role ?? (index > 0 ? 'fallback' : null),
    on_error: step.on_error ?? null,
  }));
}

/**
 * 把旧式 search/read/browser_fallback 字段派生为每动作有序工具链。
 * 与 community-search/community_search/registry.py 的 platform_actions 保持同一套规则：
 * 显式 actions 优先；否则 site/api/browser + browser_adapter + browser_fallback 派生。
 */
function deriveActions(
  platform: z.infer<typeof MANIFEST_PLATFORM>,
): Record<string, Array<z.infer<typeof COMMUNITY_ACTION_STEP>>> {
  if (platform.actions && Object.keys(platform.actions).length > 0) {
    const explicit: Record<string, Array<z.infer<typeof COMMUNITY_ACTION_STEP>>> = {};
    for (const [action, steps] of Object.entries(platform.actions)) {
      explicit[action] = normalizeSteps(steps);
    }
    return explicit;
  }

  const searchSteps: Array<z.infer<typeof ACTION_STEP_INPUT>> = [];
  if (platform.search.method === 'browser') {
    searchSteps.push({
      method: 'browser',
      adapter: platform.search.browser_adapter ?? platform.id,
    });
  } else {
    searchSteps.push({
      method: platform.search.method,
      ...(platform.search.method === 'api' && platform.search.adapter
        ? { adapter: platform.search.adapter }
        : {}),
    });
    if (platform.search.browser_adapter && platform.browser_fallback) {
      searchSteps.push({
        method: 'browser',
        adapter: platform.search.browser_adapter,
        role: 'fallback',
      });
    }
  }

  const readSteps: Array<z.infer<typeof ACTION_STEP_INPUT>> = [{ method: 'web_fetch' }];
  if (platform.browser_fallback) {
    readSteps.push({ method: 'browser', role: 'fallback' });
  }
  return { search: normalizeSteps(searchSteps), read: normalizeSteps(readSteps) };
}

/**
 * 读取并归一化社区平台目录。
 *
 * 输入：platforms.json 路径（默认见 resolveCommunityPlatformsPath）。
 * 输出：{ platforms, warnings }。文件读不到/不是 JSON/某条不合法 → 该部分跳过并写 warning，
 *       不抛异常：源目录只读接口不应因某个平台配置写坏而整体不可用。
 */
export function loadCommunityCatalog(
  filePath: string = resolveCommunityPlatformsPath(),
): CommunityCatalog {
  const warnings: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { platforms: [], warnings: [`社区平台目录读取失败（${filePath}）：${msg}`] };
  }

  const rawPlatforms =
    typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { platforms?: unknown }).platforms)
      ? ((parsed as { platforms: unknown[] }).platforms)
      : null;
  if (!rawPlatforms) {
    return { platforms: [], warnings: [`社区平台目录缺少 platforms 数组（${filePath}）`] };
  }

  const platforms: CommunityPlatformDescriptor[] = [];
  const seen = new Set<string>();
  rawPlatforms.forEach((item, index) => {
    const checked = MANIFEST_PLATFORM.safeParse(item);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      warnings.push(
        `platforms[${index}] 不合法已跳过：${issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : 'invalid shape'}`,
      );
      return;
    }
    const p = checked.data;
    if (seen.has(p.id)) {
      warnings.push(`平台 id 重复已跳过：${p.id}`);
      return;
    }
    seen.add(p.id);
    const actions = deriveActions(p);
    const capabilities =
      p.capabilities && p.capabilities.length > 0 ? p.capabilities : Object.keys(actions);
    const tier = p.tier ?? 'first';
    const needsLogin = Boolean(p.needs_login_in_browser);
    const region = p.region ?? 'cn';
    platforms.push({
      id: p.id,
      name: p.name,
      kind: p.kind ?? 'community',
      category: p.category,
      primary_category: p.primary_category ?? p.category,
      categories:
        p.categories && p.categories.length > 0
          ? p.categories
          : [{ name: p.primary_category ?? p.category, authority: 1 }],
      tags: p.tags ?? [],
      region,
      default_egress: p.default_egress ?? region,
      login_mode: p.login_mode ?? (needsLogin || p.auth === 'browser_login' ? 'optional' : 'none'),
      tier,
      domains: p.domains,
      capabilities,
      actions,
      auth: p.auth ?? (needsLogin ? 'browser_login' : 'none'),
      needs_login: needsLogin,
      default_enabled: tier === 'first',
      notes: p.notes ?? null,
      search_method: p.search.method,
      read_method: p.read.method,
      ...(p.measured ? { measured: p.measured } : {}),
      ...(p.browser_fallback !== undefined ? { browser_fallback: p.browser_fallback } : {}),
      ...(p.browser_read !== undefined ? { browser_read: p.browser_read } : {}),
    });
  });

  return { platforms, warnings };
}

/**
 * 读取平台 id 列表（MCP enum 与工具描述用）。
 * 输出：注册表完整且无坏条目时返回注册表全部 id；文件读不到/某条校验失败时返回
 *       「已读到的合法 id ∪ 19 个兜底 id」。
 * 为什么分三种情况：
 * - 目录正常：只信注册表，避免 enum 放行一个实际不在注册表里的幽灵 id；
 * - 目录有坏条目：取并集，避免一条写坏就把旧平台从 MCP enum 里静默移除；
 * - 目录读不到：退回 19 个兜底 id，保证 MCP server 仍能启动。
 */
export function loadCommunityPlatformIds(
  filePath: string = resolveCommunityPlatformsPath(),
): string[] {
  const catalog = loadCommunityCatalog(filePath);
  const loaded = catalog.platforms.map((p) => p.id);
  if (loaded.length === 0) return [...COMMUNITY_PLATFORM_IDS_FALLBACK];
  if (catalog.warnings.length === 0) return loaded;
  const merged = [...loaded];
  for (const id of COMMUNITY_PLATFORM_IDS_FALLBACK) {
    if (!merged.includes(id)) merged.push(id);
  }
  return merged;
}

/**
 * 源层注册表与插件机制：一个类别分一层，左右（任意层/任意位置）可扩展加源。
 *
 * 做什么：维护「层（layer）」目录（web / community / life / browser + 插件注册的自定义层），
 *         收集插件通过 API 注册的额外源描述符与 Web 引擎，并支持从 plugins/ 目录动态加载 .mjs 插件。
 * 输入：内置层定义 + plugins 目录里的模块（导出 default 或 register(api)）。
 * 输出：listLayers() / listPluginSources() / loadPlugins()。
 * 为什么需要：用户要求开源源可扩展——以后加新源/新引擎/新适配器不必改核心代码，
 *         在插件里 register 即可；面板与 /api/layers 也据此自动出现新层。
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerProvider } from './web/providers/registry.js';

export interface LayerDefinition {
  id: string;
  label: string;
  description: string;
}

/** 四个内置层（顺序即面板展示顺序） */
export const BUILTIN_LAYERS: LayerDefinition[] = [
  {
    id: 'web',
    label: '网页搜索',
    description: '多引擎检索与网页抓取（REST 引擎 + 自研 FreeSearch 免 key 引擎，全部进程内运行）',
  },
  {
    id: 'community',
    label: '社区搜索',
    description: '55 个社区/社交/视频平台（内置 Python 编排器 + 每平台工具链 + 浏览器兜底）',
  },
  {
    id: 'life',
    label: '生活服务',
    description: '12306 火车票 / 滴滴打车估价 / 高德附近 / 定位与地理编码（内置 life_core）',
  },
  {
    id: 'browser',
    label: '浏览器能力',
    description: '检测 ego-browser 与系统 Chrome/Edge；社区浏览器搜索/兜底需要 ego 能力',
  },
];

export interface PluginSourceDescriptor {
  /** 归属层：内置层 id 或插件注册的新层 id */
  layer: string;
  id: string;
  name: string;
  kind?: string;
  category?: string;
  primary_category?: string;
  tags?: string[];
  region?: string;
  default_egress?: string;
  login_mode?: 'none' | 'optional' | 'required';
  tier?: string;
  domains?: string[];
  capabilities?: string[];
  actions?: Record<string, Array<{ method: string; adapter?: string | null; role?: string | null }>>;
  auth?: string;
  needs_login?: boolean;
  default_enabled?: boolean;
  enabled?: boolean;
  notes?: string | null;
}

const layers = new Map<string, LayerDefinition>(BUILTIN_LAYERS.map((l) => [l.id, l]));
const pluginSources: PluginSourceDescriptor[] = [];

/** 注册一个新层（内置层已存在时抛错，避免插件静默覆盖内置层）。 */
export function registerLayer(def: LayerDefinition): void {
  if (!def || typeof def.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(def.id)) {
    throw new Error(`layer id 不合法：${String(def?.id)}`);
  }
  if (layers.has(def.id)) throw new Error(`layer id 已存在：${def.id}`);
  layers.set(def.id, {
    id: def.id,
    label: String(def.label || def.id),
    description: String(def.description || ''),
  });
}

/** 注册一个插件源描述符（归属某个已存在层；可在任意层左右追加新源）。 */
export function registerSource(source: PluginSourceDescriptor): void {
  if (!source || typeof source.id !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(source.id)) {
    throw new Error(`plugin source id 不合法：${String(source?.id)}`);
  }
  if (!layers.has(source.layer)) {
    throw new Error(`plugin source 归属的 layer 未注册：${source.layer}`);
  }
  if (pluginSources.some((s) => s.id === source.id)) {
    throw new Error(`plugin source id 重复：${source.id}`);
  }
  pluginSources.push({
    ...source,
    name: String(source.name || source.id),
    kind: source.kind ?? 'community',
    category: source.category ?? '插件',
    primary_category: source.primary_category ?? source.category ?? '插件扩展',
    tags: source.tags ?? [],
    region: source.region ?? 'cn',
    default_egress: source.default_egress ?? 'cn',
    login_mode: source.login_mode ?? 'none',
    tier: source.tier ?? 'optional',
    domains: source.domains ?? [],
    capabilities: source.capabilities ?? ['search'],
    actions: source.actions ?? {},
    auth: source.auth ?? 'none',
    needs_login: source.needs_login ?? false,
    default_enabled: source.default_enabled ?? false,
    enabled: source.enabled ?? true,
    notes: source.notes ?? null,
  });
}

/** 列出全部已注册层（内置 + 插件）。 */
export function listLayers(): LayerDefinition[] {
  return [...layers.values()];
}

/** 列出插件注册的额外源（拷贝，避免调用方修改内部状态）。 */
export function listPluginSources(): PluginSourceDescriptor[] {
  return pluginSources.map((s) => ({ ...s, tags: [...(s.tags ?? [])], domains: [...(s.domains ?? [])] }));
}

/** 测试用：清空插件层与插件源（不动内置层）。 */
export function resetPlugins(): void {
  pluginSources.length = 0;
  for (const key of [...layers.keys()]) {
    if (!BUILTIN_LAYERS.some((b) => b.id === key)) layers.delete(key);
  }
}

export interface PluginApi {
  registerLayer: typeof registerLayer;
  registerSource: typeof registerSource;
  registerProvider: typeof registerProvider;
}

/** 默认插件目录：仓库根 plugins/（dist 后 ../.. 仍是仓库根）；可用 SUPER_SEARCH_PLUGINS_DIR 覆盖。 */
export function defaultPluginsDir(): string {
  return process.env.SUPER_SEARCH_PLUGINS_DIR || fileURLToPath(new URL('../../plugins/', import.meta.url));
}

/**
 * 加载 plugins 目录下的 .mjs/.js 插件模块。
 * 输入：可选目录与日志；输出：{ loaded, warnings }。
 * 插件模块应 `export default function(api)` 或 `export function register(api)`；
 * 失败只记 warning，不影响网关启动（插件不能把主服务拖崩）。
 */
export async function loadPlugins(opts: { dir?: string; log?: (msg: string) => void } = {}): Promise<{
  loaded: string[];
  warnings: string[];
}> {
  const dir = opts.dir ?? defaultPluginsDir();
  const loaded: string[] = [];
  const warnings: string[] = [];
  if (!existsSync(dir)) return { loaded, warnings };
  const files = readdirSync(dir)
    .filter((f) => /\.(mjs|js)$/i.test(f))
    .sort();
  const api: PluginApi = { registerLayer, registerSource, registerProvider };
  for (const file of files) {
    const full = join(dir, file);
    try {
      if (!statSync(full).isFile()) continue;
      const mod = (await import(pathToFileURL(full).href)) as {
        default?: unknown;
        register?: unknown;
      };
      const fn =
        typeof mod.default === 'function'
          ? mod.default
          : typeof mod.register === 'function'
            ? mod.register
            : null;
      if (!fn) {
        warnings.push(`插件 ${file} 没有导出 default 或 register 函数`);
        continue;
      }
      await (fn as (a: PluginApi) => unknown)(api);
      loaded.push(file);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`插件 ${file} 加载失败：${msg}`);
      opts.log?.(`[plugins] ${file} 加载失败：${msg}`);
    }
  }
  return { loaded, warnings };
}

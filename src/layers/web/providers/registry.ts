import type { Config, ProviderConfig } from '../../../config/types.js';
import type { LangScore } from '../../../core/lang.js';
import type { Egress, ProviderQuota } from '../../../core/route.js';
import type { Provider } from './types.js';
import { exa } from './exa.js';
import { tavily } from './tavily.js';
import { firecrawl } from './firecrawl.js';
import { brave } from './brave.js';
import { serper } from './serper.js';
import { jina } from './jina.js';
import { bocha } from './bocha.js';
import { zhipu } from './zhipu.js';
import { deepseek } from './deepseek.js';
import { qianfan } from './qianfan.js';
import { makeFreeSearch, type FreeSearchEngineSpec } from './freesearch.js';

/**
 * 一个引擎在本次配置下的运行态。
 * `keys` 是全部可用 key（轮转池），`key` 只是池里的第一把，保留给旧调用方。
 */
export interface ProviderRuntime {
  provider: Provider;
  enabled: boolean;
  key?: string;
  /** 全部可用 key（轮转池）。旧调用方只给 key、不给这个字段也能跑 */
  keys?: string[];
  /** keyed = 必须带 key；keyless = 走匿名档（不带 key）；缺省按 keyed 处理 */
  keyMode?: 'keyed' | 'keyless';
  /** 适配器内置的官方额度（未被用户 limit 覆盖）；给面板区分「官方额度」与「自定义上限」 */
  officialQuota?: ProviderQuota;
  config: Record<string, unknown>;
}

/**
 * 把配置里的 key / keys 合并成一个去重的 key 池。
 *
 * 为什么要去重：同一把 key 出现两次会让轮转把请求打到同一把上，
 * 401 之后「换下一把」其实还在原地踏步，看上去像引擎一直坏着。
 * 输入：可能是一个字符串（逗号/分号/换行分隔）或字符串数组；
 * 输出：去重后保持原顺序的 key 数组。
 */
export function normalizeKeys(...sources: unknown[]): string[] {
  const out: string[] = [];
  for (const source of sources) {
    const items = Array.isArray(source)
      ? source
      : typeof source === 'string'
        ? source.split(/[,\n;]+/)
        : [];
    for (const item of items) {
      const value = String(item ?? '').trim();
      if (value !== '' && !out.includes(value)) out.push(value);
    }
  }
  return out;
}

const REST_PROVIDERS: Provider[] = [
  exa,
  tavily,
  firecrawl,
  brave,
  serper,
  jina,
  bocha,
  zhipu,
  deepseek,
  qianfan,
];

/** 插件注册的额外 Web 引擎（不改核心代码即可加源；由 loadPlugins 在启动时填充）。 */
const PLUGIN_PROVIDERS: Provider[] = [];

/**
 * 注册一个外部 Web 搜索 provider（插件 API）。
 * 输入：符合 Provider 契约的适配器；输出：无；id 重复时抛错避免静默覆盖内置引擎。
 */
export function registerProvider(provider: Provider): void {
  if (REST_PROVIDERS.some((p) => p.id === provider.id) || PLUGIN_PROVIDERS.some((p) => p.id === provider.id)) {
    throw new Error(`provider id 重复：${provider.id}`);
  }
  PLUGIN_PROVIDERS.push(provider);
}

/** 测试/重载用：清空插件 provider（不影响内置引擎）。 */
export function clearPluginProviders(): void {
  PLUGIN_PROVIDERS.length = 0;
}

/**
 * FreeSearch 引擎分组：cn 直连组与 global 代理组（参考 open-websearch 与 dsh-free-search 的免费引擎清单）。
 * 每个实例先出一个「聚合」provider，再为每个子引擎出一个单引擎档（默认关闭，配置 enabled 才参战）。
 * 为什么不依赖外部 open-websearch：引擎实现在 src/layers/web/freesearch/ 内直接跑，无守护进程/端口。
 */
const FREE_SEARCH_GROUPS: Record<string, { lang: LangScore; engines: FreeSearchEngineSpec[]; optional?: FreeSearchEngineSpec[] }> = {
  cn: {
    lang: { zh: 'strong', en: 'medium' },
    engines: [
      { id: 'bing', lang: 'both' },
      { id: 'baidu', lang: 'zh' },
      { id: 'sogou', lang: 'zh' },
      { id: 'so360', lang: 'zh' },
      { id: 'csdn', lang: 'zh' },
      { id: 'juejin', lang: 'zh' },
      { id: 'toutiao', lang: 'zh' },
    ],
    // 搜狗微信现在无浏览器 cookie 直接回空正文；先只注册单引擎档（默认关闭），等有浏览器兜底再进聚合组
    optional: [{ id: 'wechat', lang: 'zh' }],
  },
  global: {
    lang: { zh: 'weak', en: 'strong' },
    engines: [
      { id: 'duckduckgo', lang: 'both' },
      { id: 'bing', lang: 'both' },
      { id: 'hackernews', lang: 'en' },
      { id: 'startpage', lang: 'both' },
      { id: 'anysearch', lang: 'both' },
    ],
  },
};

function freeSearchProviders(): Provider[] {
  const out: Provider[] = [];
  for (const [name, group] of Object.entries(FREE_SEARCH_GROUPS)) {
    const egress: Egress = name === 'global' ? 'global' : 'cn';
    const basePriority = name === 'global' ? 6 : 8;
    out.push(
      makeFreeSearch({
        id: `freesearch-${name}`,
        label: `FreeSearch (${name})`,
        lang: group.lang,
        egress,
        priority: basePriority,
        trust: 0.65,
        engines: group.engines,
      }),
    );
    for (const engine of [...group.engines, ...(group.optional ?? [])]) {
      out.push(
        makeFreeSearch({
          id: `freesearch-${name}-${engine.id}`,
          label: `${engine.id} (${name})`,
          lang:
            engine.lang === 'zh'
              ? { zh: 'strong', en: 'weak' }
              : engine.lang === 'en'
                ? { zh: 'weak', en: 'strong' }
                : { zh: 'medium', en: 'medium' },
          egress,
          priority: basePriority - 1,
          trust: 0.65,
          engines: [engine],
          fixedEngine: engine.id,
          defaultEnabled: false,
        }),
      );
    }
  }
  return out;
}

export function buildProviders(cfg: Config): ProviderRuntime[] {
  // 单引擎档 id 是 `freesearch-<组>-<引擎>`，聚合档是 `freesearch-<组>`：
  // 统一按 id 去重，避免任何来源撞名导致配额/健康状态串在一起
  const seenIds = new Set<string>();
  const all = [...REST_PROVIDERS, ...PLUGIN_PROVIDERS, ...freeSearchProviders()].filter((provider) => {
    if (seenIds.has(provider.id)) return false;
    seenIds.add(provider.id);
    return true;
  });

  return all.map((provider) => {
    const pc = cfg.providers[provider.id] ?? {};
    // 配置里的次数上限盖过适配器写死的数字；null/缺省都表示"用默认"。
    // limitDaily / limitMonthly 是独立于计费周期的新闸门（0 = 一次都不许打）
    const toLimit = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
    const override = toLimit(pc.limit);
    const overrideDaily = toLimit(pc.limitDaily);
    const overrideMonthly = toLimit(pc.limitMonthly);
    const hasOverride =
      override !== undefined || overrideDaily !== undefined || overrideMonthly !== undefined;
    const runtimeProvider: Provider = {
      ...provider,
      egress: normalizeEgress(pc.proxy, provider.egress),
      priority:
        typeof pc.priority === 'number' && Number.isFinite(pc.priority)
          ? pc.priority
          : provider.priority,
      ...(provider.quota && hasOverride
        ? {
            quota: {
              ...provider.quota,
              ...(override !== undefined ? { limit: override } : {}),
              ...(overrideDaily !== undefined ? { limitDaily: overrideDaily } : {}),
              ...(overrideMonthly !== undefined ? { limitMonthly: overrideMonthly } : {}),
            },
          }
        : {}),
    };

    const keys = normalizeKeys(pc.keys, pc.key);
    const hasKey = keys.length > 0;
    const keylessSupported = provider.keyless !== undefined;
    const policy = pc.keyless === 'off' || pc.keyless === 'only' ? pc.keyless : 'auto';

    // keyless 只会把「缺 key 即禁用」改成「缺 key 走匿名档」；
    // 引擎没声明 keyless 时，only 档无意义，照样按 key 走
    const keyMode: 'keyed' | 'keyless' =
      policy === 'only' && keylessSupported
        ? 'keyless'
        : policy === 'off'
          ? 'keyed'
          : hasKey
            ? 'keyed'
            : keylessSupported
              ? 'keyless'
              : 'keyed';

    const usable = keyMode === 'keyless' || hasKey;
    // 显式 enabled 也要过「能不能用」这一关，否则一个缺 key 的引擎每次搜索都撞 401
    const wantsDefault = provider.requiresKey
      ? usable
      : (provider.defaultEnabled ?? true);
    // JSON 里写 "enabled": "false" 之类的字符串不能被当成真值
    const wanted = typeof pc.enabled === 'boolean' ? pc.enabled : wantsDefault;
    const enabled = wanted && (!provider.requiresKey || usable);

    return {
      provider: runtimeProvider,
      enabled,
      keys,
      ...(keys[0] ? { key: keys[0] } : {}),
      keyMode,
      // 保留适配器声明的原始官方额度：runtimeProvider.quota 已被用户 limit 覆盖
      ...(provider.quota ? { officialQuota: { ...provider.quota } } : {}),
      config: adapterConfig(pc),
    };
  });
}

/**
 * 配置里写错的出口不能悄悄放行：`{"uri": ...}` 这种拼错会让 makeHttp 拿不到代理地址，
 * 于是请求连同 key 一起从直连出去，而用户以为自己配上了代理。
 */
function normalizeEgress(raw: Egress | string | undefined, fallback: Egress): Egress {
  if (raw === 'cn' || raw === 'global') return raw;
  // 手写配置里常见 `"proxy": "http://127.0.0.1:7897"`（漏了对象包裹）
  if (typeof raw === 'string' && /^https?:\/\//i.test(raw)) return { proxy: raw };
  if (raw && typeof raw === 'object' && /^https?:\/\//i.test(raw.proxy)) return raw;
  return fallback;
}

/** ctx.config 会被 /api/status 原样序列化出去，明文 key 不能留在里面 */
function adapterConfig(pc: ProviderConfig): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...pc };
  delete copy.key;
  delete copy.keys;
  return copy;
}

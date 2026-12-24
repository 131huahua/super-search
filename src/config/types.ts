import type { Egress, NetworkMode, PolicyMode } from '../core/route.js';
import type { WeightPresetValue } from '../core/weights.js';

export interface MergeWeights {
  rank: number;
  consensus: number;
  trust: number;
  freshness: number;
}

export interface ProviderConfig {
  enabled?: boolean;
  key?: string;
  /**
   * 多 key：同一引擎可以配多把，请求时轮转。
   * 与 key 同时存在时两份合并去重；单把 key 的旧配置继续有效。
   */
  keys?: string[] | string;
  /**
   * keyless 档策略（只对声明了 keyless 的引擎有意义）：
   * - auto（默认）：有 key 用 key，没 key 用匿名档
   * - off：只用 key，缺 key 就禁用
   * - only：即使配了 key 也走匿名档，把付费额度留作后备
   */
  keyless?: 'auto' | 'off' | 'only';
  url?: string;
  /** 覆盖适配器里的默认出口 */
  proxy?: Egress;
  /** 覆盖适配器里的默认优先级 */
  priority?: number;
  /**
   * 次数上限，覆盖适配器里写死的那个数字。付费引擎也能设。
   * 缺省 = 用适配器默认；0 = 一次都不许打；null = 退回适配器默认。
   * 窗口跟着引擎的计费方式走：monthly/paid/free 按自然月，one-time 按总量。
   */
  limit?: number | null;
  /**
   * 每日次数上限（0 = 一次都不许打，null = 用引擎默认/不设）。
   * 面向全部带 key 引擎；独立于按计费周期算的 limit。
   */
  limitDaily?: number | null;
  /** 每月次数上限（按自然月重置；null = 不设） */
  limitMonthly?: number | null;
  /** 智谱等需要选择子引擎的 provider */
  engine?: string;
  [key: string]: unknown;
}

export interface Config {
  configVersion: number;
  server: {
    host: string;
    port: number;
    authToken: string;
  };
  network: {
    proxyUrl: string;
    probe: { direct: string; proxy: string };
    mode: NetworkMode;
  };
  policy: {
    mode: PolicyMode;
    budget: {
      /** 月限额（元）：本月花费上限，每月 1 号自然归零；0 = 不限制 */
      monthlyCny: number;
      /** 累计总闸（元）：历史累计上限，0 = 不限制（2026-12-08 起默认关闭） */
      totalCny: number;
      perSearchMaxProviders: number;
      timeoutMs: number;
    };
  };
  routing: {
    secondaryPick: boolean;
    /** 权重预设：预设名或 custom（用 mergeWeights）；旧配置缺省时按 mergeWeights 走 */
    weightPreset?: WeightPresetValue;
    mergeWeights: MergeWeights;
    /** 默认优先使用的引擎 id（按顺序）；单次请求的 prefer 可覆盖 */
    prefer?: string[];
  };
  cache: { ttlSec: number };
  /** 社区层开关：按意图自动带社区、意图默认平台、禁用的社区平台（源开关） */
  community: {
    intentAuto: boolean;
    intentPlatforms: string[];
    disabled: string[];
    /** 用户对单个社区平台的覆盖（主分类 / 地区 / 默认出口），保存到 config.json，不改内置 platforms.json */
    overrides: Record<string, { primary_category?: string; region?: 'cn' | 'global'; default_egress?: 'cn' | 'global' }>;
  };
  /**
   * 生活服务（super_life）的可选配置：全部留空时使用内置默认（数据在 ~/.websearch/life/，
   * Python 用 PATH 里的 python / python3）；这里只放路径，不放密钥（密钥走环境变量 / HKCU）。
   */
  life: {
    pythonPath: string;
    locationDb: string;
    nearbyDb: string;
    stationCache: string;
    /** 查询里命中明确生活服务意图（查火车/附近/定位）时，super_search 自动附带生活服务速览 */
    intentAuto: boolean;
  };
  providers: Record<string, ProviderConfig>;
}

export const DEFAULT_CONFIG: Config = {
  configVersion: 1,
  server: { host: '127.0.0.1', port: 8787, authToken: '' },
  network: {
    proxyUrl: 'http://127.0.0.1:7897',
    probe: {
      direct: 'https://www.baidu.com/',
      proxy: 'https://www.google.com/generate_204',
    },
    mode: 'auto',
  },
  policy: {
    mode: 'free-only',
    // 默认按月限额：累计总闸只涨不降，很容易在几个月后被历史花费卡死
    budget: { monthlyCny: 20, totalCny: 0, perSearchMaxProviders: 3, timeoutMs: 6000 },
  },
  routing: {
    secondaryPick: true,
    weightPreset: 'balanced',
    mergeWeights: { rank: 0.55, consensus: 0.25, trust: 0.15, freshness: 0.05 },
    prefer: [],
  },
  cache: { ttlSec: 600 },
  community: {
    intentAuto: true,
    intentPlatforms: ['zhihu', 'weibo'],
    disabled: [],
    overrides: {},
  },
  life: {
    pythonPath: '',
    locationDb: '',
    nearbyDb: '',
    stationCache: '',
    intentAuto: true,
  },
  providers: {},
};

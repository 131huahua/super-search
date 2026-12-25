/**
 * 生活服务源（Super Search 第三类源）：把 12306 火车票、滴滴打车估价、高德附近、定位/地理编码
 * 做成随仓库打包的内置能力（Python 模块在 scripts/life_core/），不依赖仓库外的个人目录。
 *
 * 做什么：提供生活服务源注册表（给统一源目录用）、输入校验、Python 桥接调用与统一输出契约。
 * 输入：service + 各服务参数（见 validateLifeInput）。
 * 输出：LIFE_OUTPUT 形状的 LifeResult。
 * 为什么走 Python 桥接：12306/高德/滴滴的限速、缓存、凭据与反爬细节都在内置的 Python 模块里，
 *     Node 侧只做参数校验、进程调用与结果归一化；内置模块随 npm 包一起分发。
 */

import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { COMMUNITY_ACTION_STEP } from '../community/catalog.js';
import type { ProviderConfig } from '../../config/types.js';
import type { ProviderQuota, SkipReason } from '../../core/route.js';
import type { QuotaLedger } from '../../core/quota.js';
import type { HealthRegistry } from '../../core/health.js';

type CommunityActionStep = z.infer<typeof COMMUNITY_ACTION_STEP>;

export const LIFE_SERVICES = [
  'train',
  'train_transfers',
  'train_sale_time',
  'train_decide',
  'taxi',
  'nearby',
  'location',
  'route',
] as const;
export type LifeService = (typeof LIFE_SERVICES)[number];

/** 统一输出契约：所有生活服务都返回这 7 个字段，strict 客户端可直接校验。 */
export const LIFE_OUTPUT = {
  service: z.enum(LIFE_SERVICES),
  ok: z.boolean(),
  source: z.string(),
  note: z.string(),
  summary: z.string(),
  items: z.array(z.record(z.string(), z.unknown())),
  meta: z.record(z.string(), z.unknown()),
};

export type LifeResult = {
  service: LifeService;
  ok: boolean;
  source: string;
  note: string;
  summary: string;
  items: Array<Record<string, unknown>>;
  meta: Record<string, unknown>;
};

/** 桥接脚本默认路径：本层内置的 python/life_bridge.py（src/layers/life 与 dist/layers/life 深度一致）。 */
export const LIFE_BRIDGE_SCRIPT = fileURLToPath(new URL('./python/life_bridge.py', import.meta.url));
/** 默认 Python：走 PATH 里的 python（Windows）/ python3（其它平台）；可用 SUPER_LIFE_PYTHON 或配置 life.pythonPath 覆盖。 */
export const LIFE_PYTHON_DEFAULT =
  process.env.SUPER_LIFE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
export const LIFE_TIMEOUT_MS = Number(process.env.SUPER_LIFE_TIMEOUT_MS) || 60_000;

/** 构造一个统一的失败结果（保证满足 LIFE_OUTPUT）。 */
export function lifeFail(service: LifeService, message: string, source = ''): LifeResult {
  return {
    service,
    ok: false,
    source,
    note: String(message).slice(0, 500),
    summary: `生活服务调用失败（${service}）：${String(message).slice(0, 300)}`,
    items: [],
    meta: {},
  };
}

export interface LifeSourceDescriptor {
  id: string;
  service: LifeService;
  name: string;
  kind: 'life';
  category: string;
  primary_category: string;
  tags: string[];
  region: string;
  default_egress: string;
  login_mode: 'none';
  tier: string;
  domains: string[];
  capabilities: string[];
  actions: Record<string, CommunityActionStep[]>;
  auth: string;
  needs_login: boolean;
  default_enabled: boolean;
  notes: string;
}

/**
 * 生活服务源注册表（供统一源目录/面板展示）。
 * 字段与 CommunityPlatformDescriptor 对齐，actions 用 python 桥接步骤表示。
 */
export const LIFE_SOURCE_DESCRIPTORS: LifeSourceDescriptor[] = [
  {
    id: 'life-train',
    service: 'train',
    name: '12306 火车票',
    kind: 'life',
    category: '出行/火车',
    primary_category: '生活服务',
    tags: ['出行', '火车', '12306', '车票'],
    region: 'cn',
    default_egress: 'cn',
    login_mode: 'none',
    tier: 'first',
    domains: [],
    capabilities: ['search'],
    actions: { search: [{ method: 'python', adapter: 'train', role: null }] },
    auth: 'none',
    needs_login: false,
    default_enabled: true,
    notes: '参数 from/to/date?/limit?；12306 公开接口（内置 life_core.train）',
  },
  {
    id: 'life-train-transfers',
    service: 'train_transfers',
    name: '12306 中转换乘',
    kind: 'life',
    category: '出行/火车',
    primary_category: '生活服务',
    tags: ['出行', '火车', '12306', '中转'],
    region: 'cn',
    default_egress: 'cn',
    login_mode: 'none',
    tier: 'first',
    domains: [],
    capabilities: ['search'],
    actions: { search: [{ method: 'python', adapter: 'train_transfers', role: null }] },
    auth: 'none',
    needs_login: false,
    default_enabled: true,
    notes: '参数 from/to/date?/middle_station?/limit?（1–20）；12306 中转换乘方案（内置 life_core.train.query_transfers）',
  },
  {
    id: 'life-train-sale-time',
    service: 'train_sale_time',
    name: '12306 起售时间',
    kind: 'life',
    category: '出行/火车',
    primary_category: '生活服务',
    tags: ['出行', '火车', '12306', '起售'],
    region: 'cn',
    default_egress: 'cn',
    login_mode: 'none',
    tier: 'first',
    domains: [],
    capabilities: ['search'],
    actions: { search: [{ method: 'python', adapter: 'train_sale_time', role: null }] },
    auth: 'none',
    needs_login: false,
    default_enabled: true,
    notes: '参数 station（车站或城市名）；12306 车站起售时间（内置 life_core.train.sale_time）',
  },
  {
    id: 'life-train-decide',
    service: 'train_decide',
    name: '12306 选车决策',
    kind: 'life',
    category: '出行/火车',
    primary_category: '生活服务',
    tags: ['出行', '火车', '12306', '选车'],
    region: 'cn',
    default_egress: 'cn',
    login_mode: 'none',
    tier: 'first',
    domains: [],
    capabilities: ['search'],
    actions: { search: [{ method: 'python', adapter: 'train_decide', role: null }] },
    auth: 'none',
    needs_login: false,
    default_enabled: true,
    notes: '参数 from/to/date?/prefer?=balance|time|money/seat?=二等座/depart_after?/depart_before?/arrive_before?；给最快/最便宜/最稳三档结论（内置 life_core.train.decide）',
  },
  {
    id: 'life-taxi',
    service: 'taxi',
    name: '滴滴打车估价',
    kind: 'life',
    category: '出行/打车',
    primary_category: '生活服务',
    tags: ['出行', '打车', '滴滴', '估价'],
    region: 'cn',
    default_egress: 'cn',
    login_mode: 'none',
    tier: 'first',
    domains: [],
    capabilities: ['search'],
    actions: { search: [{ method: 'python', adapter: 'taxi', role: null }] },
    auth: 'api_key',
    needs_login: false,
    default_enabled: true,
    notes: '参数 from_lng/from_lat/to_lng/to_lat/city?/from_name?/to_name?；只读估价，不会下单；需要 DIDI_MCP_KEY',
  },
  {
    id: 'life-nearby',
    service: 'nearby',
    name: '附近好玩 / 周边',
    kind: 'life',
    category: '生活/周边',
    primary_category: '生活服务',
    tags: ['生活', '附近', '周边', '玩乐', '美食'],
    region: 'cn',
    default_egress: 'cn',
    login_mode: 'none',
    tier: 'first',
    domains: [],
    capabilities: ['search'],
    actions: { search: [{ method: 'python', adapter: 'nearby', role: null }] },
    auth: 'api_key',
    needs_login: false,
    default_enabled: true,
    notes: '参数 lat?/lon?/radius?/category?/keyword?/limit?；不传坐标用最新定位（~/.websearch/life/location.db 或 life.locationDb）；高德周边（5000 次/月）',
  },
  {
    id: 'life-location',
    service: 'location',
    name: '定位 / 地理编码',
    kind: 'life',
    category: '生活/定位',
    primary_category: '生活服务',
    tags: ['定位', '位置', '地理编码'],
    region: 'cn',
    default_egress: 'cn',
    login_mode: 'none',
    tier: 'first',
    domains: [],
    capabilities: ['search'],
    actions: { search: [{ method: 'python', adapter: 'location', role: null }] },
    auth: 'none',
    needs_login: false,
    default_enabled: true,
    notes: 'mode=current 读手机最新定位并逆地理；mode=geocode 需要 address/city? 把地址转坐标',
  },
  {
    id: 'life-route',
    service: 'route',
    name: '高德路线规划',
    kind: 'life',
    category: '出行/路线',
    primary_category: '生活服务',
    tags: ['出行', '路线', '高德', '导航'],
    region: 'cn',
    default_egress: 'cn',
    login_mode: 'none',
    tier: 'first',
    domains: [],
    capabilities: ['search'],
    actions: { search: [{ method: 'python', adapter: 'route', role: null }] },
    auth: 'api_key',
    needs_login: false,
    default_enabled: true,
    notes: '参数：坐标 from_lng/from_lat/to_lng/to_lat 或地址 from/to；mode?=walking|driving|bicycling|transit（公交需 city）；高德路线规划',
  },
];


/** 生活服务对应的用量账本 id（与源目录 id 一致，配在 config.providers.<id> 下的开关/次数上限复用同一套校验）。 */
export const LIFE_SERVICE_ID: Record<LifeService, string> = {
  train: 'life-train',
  train_transfers: 'life-train-transfers',
  train_sale_time: 'life-train-sale-time',
  train_decide: 'life-train-decide',
  taxi: 'life-taxi',
  nearby: 'life-nearby',
  location: 'life-location',
  route: 'life-route',
};

export interface LifeQuotaMeta {
  id: string;
  /** 默认次数口径（free，不带 limit） */
  baseQuota: ProviderQuota;
  /** 官方个人认证免费日配额；超过后按 unitPriceCny 计费（记录到账本里） */
  freeDaily?: number;
  /** 官方超出免费额度后的单价（元/次） */
  unitPriceCny?: number;
  /** 官方依据链接 */
  officialSource: string[];
  /** 官网配额/计费说明（面板与状态里展示） */
  pricingNote: string;
  requiresKey: boolean;
}

/**
 * 各生活服务的官方配额与计费（2026-12-25 查官网）。
 * - 高德：个人认证开发者日配额 地理编码/逆地理编码 5000、路径规划 5000、周边/关键字搜索 100；
 *   基础 LBS 服务（路径规划/地理编码等）与基础搜索服务超出月配额后 30 元/万次（¥0.003/次）。
 *   来源：lbs.amap.com/upgrade、amap.wezhan.cn/faq/account/certification/39670。
 * - 滴滴：MCP 个人 Key 免费激活，官方文档未公开调用配额/单价，按免费不计费。
 *   来源：mcp.didichuxing.com/api。
 * - 12306：无官方开放 API 与公开配额/计费，公开查询接口免费但会限流/反爬；来源 12306 官网。
 */
export const LIFE_QUOTAS: Record<LifeService, LifeQuotaMeta> = {
  train: {
    id: LIFE_SERVICE_ID.train,
    baseQuota: { kind: 'free' },
    officialSource: ['https://www.12306.cn/'],
    pricingNote: '12306 公开查询接口，无官方开放平台配额与计费；免费，高频会被限流/反爬',
    requiresKey: false,
  },
  train_transfers: {
    id: LIFE_SERVICE_ID.train_transfers,
    baseQuota: { kind: 'free' },
    officialSource: ['https://www.12306.cn/'],
    pricingNote: '12306 公开中转查询接口，无官方配额与计费；免费，高频会被限流/反爬',
    requiresKey: false,
  },
  train_sale_time: {
    id: LIFE_SERVICE_ID.train_sale_time,
    baseQuota: { kind: 'free' },
    officialSource: ['https://www.12306.cn/'],
    pricingNote: '12306 起售时间公开数据（本地缓存），无官方配额与计费；免费',
    requiresKey: false,
  },
  train_decide: {
    id: LIFE_SERVICE_ID.train_decide,
    baseQuota: { kind: 'free' },
    officialSource: ['https://www.12306.cn/'],
    pricingNote: '12306 查票 + 选车计算，无官方配额与计费；免费，查票会受限流影响',
    requiresKey: false,
  },
  taxi: {
    id: LIFE_SERVICE_ID.taxi,
    baseQuota: { kind: 'free' },
    officialSource: ['https://mcp.didichuxing.com/api'],
    pricingNote: '滴滴 MCP 个人 Key 免费激活；官方文档未公开调用配额与单价，按免费不计费（只读估价）',
    requiresKey: true,
  },
  nearby: {
    id: LIFE_SERVICE_ID.nearby,
    baseQuota: { kind: 'free', limitDaily: 100 },
    freeDaily: 100,
    unitPriceCny: 0.003,
    officialSource: ['https://lbs.amap.com/upgrade', 'https://amap.wezhan.cn/faq/account/certification/39670'],
    pricingNote: '高德个人认证：周边/关键字搜索 100 次/日；超出按基础搜索服务 30 元/万次（¥0.003/次）购买流量包',
    requiresKey: true,
  },
  location: {
    id: LIFE_SERVICE_ID.location,
    baseQuota: { kind: 'free', limitDaily: 5000 },
    freeDaily: 5000,
    unitPriceCny: 0.003,
    officialSource: ['https://lbs.amap.com/upgrade', 'https://amap.wezhan.cn/faq/account/certification/39670'],
    pricingNote: '高德个人认证：地理编码/逆地理编码 5000 次/日；超出按基础 LBS 服务 30 元/万次（¥0.003/次）',
    requiresKey: true,
  },
  route: {
    id: LIFE_SERVICE_ID.route,
    baseQuota: { kind: 'free', limitDaily: 5000 },
    freeDaily: 5000,
    unitPriceCny: 0.003,
    officialSource: ['https://lbs.amap.com/upgrade', 'https://amap.wezhan.cn/faq/account/certification/39670'],
    pricingNote: '高德个人认证：路径规划 5000 次/日；超出按基础 LBS 服务 30 元/万次（¥0.003/次）',
    requiresKey: true,
  },
};

/**
 * 计算某生活服务生效的配额（官方默认 + config.providers.<id> 的日/月上限覆盖）。
 * 输入 service 与 provider 配置；输出 id、quota 与官方计费元信息。
 */
export function lifeQuotaFor(service: LifeService, cfg?: ProviderConfig): {
  id: string;
  quota: ProviderQuota;
  freeDaily?: number;
  unitPriceCny?: number;
  officialSource: string[];
  pricingNote: string;
  requiresKey: boolean;
} {
  const meta = LIFE_QUOTAS[service];
  const quota: ProviderQuota = { ...meta.baseQuota };
  if (cfg && typeof cfg.limitDaily === 'number') quota.limitDaily = cfg.limitDaily;
  if (cfg && typeof cfg.limitMonthly === 'number') quota.limitMonthly = cfg.limitMonthly;
  return {
    id: meta.id,
    quota,
    ...(meta.freeDaily !== undefined ? { freeDaily: meta.freeDaily } : {}),
    ...(meta.unitPriceCny !== undefined ? { unitPriceCny: meta.unitPriceCny } : {}),
    officialSource: meta.officialSource,
    pricingNote: meta.pricingNote,
    requiresKey: meta.requiresKey,
  };
}

/** 各生活服务对应的凭据配置 id（config.providers.<id>.key）：滴滴独立一把，高德附近/定位/路线共用一把。 */
export const LIFE_KEY_PROVIDER: Partial<Record<LifeService, string>> = {
  taxi: 'life-taxi',
  nearby: 'life-amap',
  location: 'life-amap',
  route: 'life-amap',
};

/** 凭据配置 id 对应的环境变量名（传给 Python 桥接的 env）。 */
export const LIFE_KEY_ENV: Record<string, string> = {
  'life-taxi': 'DIDI_MCP_KEY',
  'life-amap': 'SUPER_LIFE_AMAP_KEY',
};

const userEnvCache = new Map<string, { has: boolean; at: number }>();

/** 查 Windows 用户环境变量（HKCU\Environment）是否存在该名字（只读，不返回/记录值）。输入变量名；输出布尔。 */
function userEnvHas(name: string): boolean {
  const cached = userEnvCache.get(name);
  if (cached && Date.now() - cached.at < 5000) return cached.has;
  let has = false;
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', name], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      has = /REG_(?:SZ|EXPAND_SZ)\s+\S/.test(out);
    } catch {
      has = false;
    }
  }
  userEnvCache.set(name, { has, at: Date.now() });
  return has;
}

/** 把 config.providers 里的生活服务 key 转成 Python 桥接环境变量（高德/滴滴各一把）。输入配置；输出 env。 */
export function lifeKeyEnvFromConfig(cfg?: {
  providers?: Record<string, ProviderConfig | undefined>;
}): Record<string, string> {
  const env: Record<string, string> = {};
  const amap = cfg?.providers?.['life-amap']?.key;
  if (typeof amap === 'string' && amap.trim()) env.SUPER_LIFE_AMAP_KEY = amap.trim();
  const didi = cfg?.providers?.['life-taxi']?.key;
  if (typeof didi === 'string' && didi.trim()) env.DIDI_MCP_KEY = didi.trim();
  return env;
}

/** 合并生活服务路径配置 + key 配置，生成执行器选项（MCP/HTTP/意图预览共用）。 */
export function lifeRunOptionsFromConfig(cfg?: {
  life?: { pythonPath?: string; locationDb?: string; nearbyDb?: string; stationCache?: string };
  providers?: Record<string, ProviderConfig | undefined>;
}): LifeRunOptions {
  const base = lifeEnvFromConfig(cfg?.life);
  const keyEnv = lifeKeyEnvFromConfig(cfg);
  return {
    ...base,
    ...(Object.keys(keyEnv).length > 0 || base.env ? { env: { ...(base.env ?? {}), ...keyEnv } } : {}),
  };
}

/** 该生活服务是否已配置 key：config.providers.<keyProvider>.key，或环境变量 / HKCU 用户变量。输入 service 与配置；输出布尔。 */
export function lifeKeyConfigured(
  service: LifeService,
  cfg?: { providers?: Record<string, ProviderConfig | undefined> },
): boolean {
  const provider = LIFE_KEY_PROVIDER[service];
  if (!provider) return true; // train 系不需要 key
  const key = cfg?.providers?.[provider]?.key;
  if (typeof key === 'string' && key.trim()) return true;
  const envName = LIFE_KEY_ENV[provider];
  if (!envName) return false;
  if ((process.env[envName] ?? '').trim()) return true;
  // Python load_key 还认 AMAP_KEY / SUPER_LIFE_AMAP_KEY
  if (provider === 'life-amap') {
    if ((process.env.AMAP_KEY ?? '').trim() || userEnvHas('AMAP_KEY')) return true;
    return userEnvHas('SUPER_LIFE_AMAP_KEY');
  }
  return userEnvHas(envName);
}

export interface LifeExecuteDeps {
  ledger?: QuotaLedger;
  health?: HealthRegistry;
  /** config.providers[life-*]：enabled=false 或 limitDaily/limitMonthly 覆盖 */
  providerConfig?: ProviderConfig;
  run?: LifeRunner;
  opts?: LifeRunOptions;
}

/**
 * 构造超免费额后的付费额度。输入基础 quota、官方免费日额、单价与用户显式日上限；
 * 输出新的 paid quota。
 * 为什么删掉与 freeDaily 相同的 limitDaily：baseQuota.limitDaily 默认只是「官方免费额度」
 * 的口径；若继续带着它，dayCalls 到 100 转成 paid 时 overCountCap 仍会因
 * dayCalls >= 100 直接拒掉，付费分支永远走不到。用户显式配置的 limitDaily 必须保留，
 * 那是真正的总次数上限。
 */
function paidLifeQuota(
  quota: ProviderQuota,
  freeDaily: number,
  unitPriceCny: number,
  explicitDaily?: number,
): ProviderQuota {
  const paid: ProviderQuota = { ...quota, kind: 'paid', unitPriceCny };
  if (explicitDaily === undefined && paid.limitDaily === freeDaily) delete paid.limitDaily;
  return paid;
}

/**
 * 带额度/次数上限记账的生活服务执行入口（MCP/HTTP/意图速览共用）。
 * 输入：请求对象与依赖（账本/健康/配置/桥接执行器）；输出：LifeResult。
 * 为什么在失败时也 settle：预占必须释放，否则并发/下次调用会被在途占用卡住；
 *     失败不 record（与搜索网关口径一致：只记成功拿回结果的调用）。
 */
export async function executeLifeService(
  input: { service: LifeService } & Record<string, unknown>,
  deps: LifeExecuteDeps = {},
): Promise<LifeResult> {
  const service = input.service;
  const { id, quota: baseQuota, freeDaily, unitPriceCny } = lifeQuotaFor(service, deps.providerConfig);
  if (deps.providerConfig?.enabled === false) {
    return lifeFail(service, `该生活服务已在「设置」里关闭（providers.${id}.enabled=false）`);
  }
  let quota = baseQuota;
  let cost = 0;
  const explicitDaily =
    typeof deps.providerConfig?.limitDaily === 'number' ? deps.providerConfig.limitDaily : undefined;
  const overage = unitPriceCny !== undefined && freeDaily !== undefined
    ? { freeDaily, unitPriceCny }
    : undefined;
  if (deps.ledger && overage) {
    const snap = deps.ledger.snapshot(id, quota);
    if (snap.dayCalls >= overage.freeDaily) {
      // 超出官方免费日额度后按付费调用处理：受 policy.mode（免费优先会拒绝）与金额闸门约束
      cost = overage.unitPriceCny;
      quota = paidLifeQuota(quota, overage.freeDaily, overage.unitPriceCny, explicitDaily);
    }
  }
  let reserved = false;
  if (deps.ledger) {
    let verdict: true | SkipReason = deps.ledger.reserve(id, quota, cost);
    // 并发边界：快照只读、不含在途调用，可能把本应超出免费额的这笔先判成免费；
    // reserve 内部按 dayCalls + inflight 发现免费日额已满会回 quota_exhausted。
    // 若该服务支持官方超额计费，改按付费额度重试一次，让 policy.mode / 预算闸门决定放行，
    // 而不是把它误报成「次数上限已用尽」。
    if (verdict === 'quota_exhausted' && cost === 0 && overage) {
      const paid = paidLifeQuota(baseQuota, overage.freeDaily, overage.unitPriceCny, explicitDaily);
      const retry = deps.ledger.reserve(id, paid, overage.unitPriceCny);
      if (retry === true) {
        quota = paid;
        cost = overage.unitPriceCny;
        verdict = true;
      } else {
        verdict = retry;
      }
    }
    if (verdict !== true) {
      return lifeFail(
        service,
        verdict === 'paid_disabled'
          ? `已超出免费额度，当前策略为「免费优先」（${verdict}），需在设置切换为「可转付费」或等次日额度恢复`
          : verdict === 'budget_exhausted'
            ? `已超出免费额度，且本月/累计付费闸门已断（${verdict}），调高预算后再试`
            : `次数上限已用尽（${verdict}）：可在「设置 → 生活服务」或 config.providers.${id} 调高 limitDaily / limitMonthly`,
      );
    }
    reserved = true;
  }
  try {
    const result = await runLifeService(input, deps.run ?? defaultLifeRunner, deps.opts ?? {});
    if (deps.ledger && reserved) {
      deps.ledger.settle(id, cost);
      reserved = false;
      if (result.ok) deps.ledger.record(id, quota, { costCny: cost, units: 1 });
    }
    if (deps.health) {
      if (result.ok) deps.health.recordSuccess(id);
      else deps.health.recordFailure(id, 'transient', result.note || result.summary);
    }
    return result;
  } catch (err) {
    if (deps.ledger && reserved) deps.ledger.settle(id, cost);
    throw err;
  }
}


export interface LifeRunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 追加给桥接子进程的环境变量（数据路径/凭据等） */
  env?: Record<string, string>;
  /** 覆盖 Python 解释器路径 */
  python?: string;
}

/** 把配置里的 life 段转成桥接子进程的 python/env 覆盖（空字符串忽略，使用内置默认）。 */
/** life.pythonPath 只允许空串或裸解释器名（python / python3 / py / python3.12 等），不允许任意路径或命令。 */
export function isAllowedLifePython(value: string): boolean {
  const v = value.trim();
  if (!v) return true;
  return /^(?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?$/i.test(v);
}

/** 传给 Python 桥接的环境变量白名单：只保留运行 Python 必需的系统变量 + 业务变量，不把全部进程环境（其他引擎 key）带过去。 */
const LIFE_ENV_ALLOW = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'ComSpec',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL', 'LC_CTYPE',
];

/** 构造子进程基础环境。输入无；输出白名单环境变量副本（不含其它 provider 的 key）。 */
function baseLifeEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of LIFE_ENV_ALLOW) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

export function lifeEnvFromConfig(life?: {
  pythonPath?: string;
  locationDb?: string;
  nearbyDb?: string;
  stationCache?: string;
}): LifeRunOptions {
  const env: Record<string, string> = {};
  if (life?.locationDb) env.SUPER_LIFE_LOCATION_DB = life.locationDb;
  if (life?.nearbyDb) env.SUPER_LIFE_NEARBY_DB = life.nearbyDb;
  if (life?.stationCache) env.SUPER_LIFE_STATION_CACHE = life.stationCache;
  const py = typeof life?.pythonPath === 'string' ? life.pythonPath.trim() : '';
  return {
    // 配置里写任意路径/命令时忽略并回退默认 Python（load.ts / /api/config 也会先校验并拒绝）
    ...(py && isAllowedLifePython(py) ? { python: py } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

/** 默认生活服务桥接执行器：spawn Python 并把请求 JSON 从 stdin 送入，返回 stdout 文本。 */
export async function defaultLifeRunner(
  payload: string,
  opts: LifeRunOptions = {},
): Promise<string> {
  const python = opts.python || LIFE_PYTHON_DEFAULT;
  const timeoutMs = opts.timeoutMs ?? LIFE_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-X', 'utf8', LIFE_BRIDGE_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        // 白名单基础环境 + 本服务显式传入的 SUPER_LIFE_* / AMAP / DIDI 等；不继承其它 provider 的密钥
        ...baseLifeEnv(),
        ...(opts.env ?? {}),
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONDONTWRITEBYTECODE: '1',
      },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const kill = (): void => {
      try {
        child.kill();
      } catch {
        // 已经退出
      }
    };
    const timer = setTimeout(() => finish(() => { kill(); reject(new Error(`生活服务脚本超时（${timeoutMs}ms）`)); }), timeoutMs);
    const onAbort = (): void => finish(() => { kill(); reject(new Error('生活服务脚本已取消')); });
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (err) => finish(() => reject(new Error(`生活服务脚本启动失败：${err.message}`))));
    child.on('close', (code) => {
      finish(() => {
        if (code !== 0) {
          // 非 0 退出是解释器/脚本级异常：即使 stdout 有残留内容也不能当 JSON 结果，
          // 把 exit code 与 stderr 带回错误，Windows 上缺模块等问题才查得到原因。
          const detail = stderr.trim().slice(0, 300);
          reject(new Error(
            `生活服务脚本异常退出（exit ${code ?? 'signal'}）：${detail || '无 stderr 输出'}`,
          ));
          return;
        }
        if (stdout.trim()) {
          resolve(stdout);
          return;
        }
        reject(new Error(`生活服务脚本无输出（exit ${code}）：${stderr.slice(0, 300)}`));
      });
    });
    child.stdin.end(payload, 'utf8');
  });
}

export type LifeRunner = (payload: string, opts?: LifeRunOptions) => Promise<string>;

/** 统一执行入口：输入请求对象，输出 LIFE_OUTPUT 形状；进程/解析错误也转成 ok=false。 */
export async function runLifeService(
  input: { service: LifeService } & Record<string, unknown>,
  run: LifeRunner = defaultLifeRunner,
  opts: LifeRunOptions = {},
): Promise<LifeResult> {
  try {
    const stdout = await run(JSON.stringify(input), opts);
    // 桥接脚本把整段 JSON 打在 stdout；容忍前后空白
    const parsed: unknown = JSON.parse(stdout.trim());
    const checked = z.object(LIFE_OUTPUT).safeParse(parsed);
    if (!checked.success) {
      return lifeFail(input.service, `生活服务返回结构不合法：${checked.error.issues[0]?.message ?? 'shape'}`);
    }
    return checked.data as LifeResult;
  } catch (err) {
    return lifeFail(input.service, err instanceof Error ? err.message : String(err));
  }
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 校验并规整 super_life 工具/HTTP 的输入。
 * 输出：{ ok:true, payload } 或 { ok:false, service, error }；service 不合法时回落到 train 仅用于生成合法失败结果。
 */
export function validateLifeInput(raw: unknown): {
  ok: true;
  payload: { service: LifeService } & Record<string, unknown>;
} | { ok: false; service: LifeService; error: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, service: 'train', error: '参数必须是对象' };
  }
  const input = raw as Record<string, unknown>;
  const serviceRaw = String(input.service ?? '');
  if (!(LIFE_SERVICES as readonly string[]).includes(serviceRaw)) {
    return {
      ok: false,
      service: 'train',
      error: `service 只能是 ${LIFE_SERVICES.join(' / ')}（收到 ${JSON.stringify(input.service)}）`,
    };
  }
  const service = serviceRaw as LifeService;
  if (service === 'train') {
    const from = typeof input.from === 'string' ? input.from.trim() : '';
    const to = typeof input.to === 'string' ? input.to.trim() : '';
    if (!from || !to) return { ok: false, service, error: 'train 需要 from 和 to（出发站 / 到达站）' };
    if (input.date !== undefined && typeof input.date !== 'string') {
      return { ok: false, service, error: 'date 必须是 YYYY-MM-DD 字符串' };
    }
    if (
      input.limit !== undefined &&
      (!Number.isInteger(input.limit) || (input.limit as number) < 1 || (input.limit as number) > 50)
    ) {
      return { ok: false, service, error: 'limit 必须是 1–50 的整数' };
    }
    return {
      ok: true,
      payload: {
        service,
        from,
        to,
        ...(typeof input.date === 'string' && input.date.trim() ? { date: input.date.trim() } : {}),
        ...(input.limit !== undefined ? { limit: input.limit as number } : {}),
      },
    };
  }
  if (service === 'train_transfers') {
    const from = typeof input.from === 'string' ? input.from.trim() : '';
    const to = typeof input.to === 'string' ? input.to.trim() : '';
    if (!from || !to) return { ok: false, service, error: 'train_transfers 需要 from 和 to（出发站 / 到达站）' };
    for (const key of ['date', 'middle_station']) {
      if (input[key] !== undefined && typeof input[key] !== 'string') {
        return { ok: false, service, error: `${key} 必须是字符串` };
      }
    }
    if (
      input.limit !== undefined &&
      (!Number.isInteger(input.limit) || (input.limit as number) < 1 || (input.limit as number) > 20)
    ) {
      return { ok: false, service, error: 'limit 必须是 1–20 的整数' };
    }
    return {
      ok: true,
      payload: {
        service,
        from,
        to,
        ...(typeof input.date === 'string' && input.date.trim() ? { date: input.date.trim() } : {}),
        ...(typeof input.middle_station === 'string' && input.middle_station.trim()
          ? { middle_station: input.middle_station.trim() }
          : {}),
        ...(input.limit !== undefined ? { limit: input.limit as number } : {}),
      },
    };
  }
  if (service === 'train_sale_time') {
    const station = typeof input.station === 'string' ? input.station.trim() : '';
    if (!station) return { ok: false, service, error: 'train_sale_time 需要 station（车站或城市名）' };
    return { ok: true, payload: { service, station } };
  }
  if (service === 'train_decide') {
    const from = typeof input.from === 'string' ? input.from.trim() : '';
    const to = typeof input.to === 'string' ? input.to.trim() : '';
    if (!from || !to) return { ok: false, service, error: 'train_decide 需要 from 和 to（出发站 / 到达站）' };
    const prefer = input.prefer === undefined ? 'balance' : String(input.prefer);
    if (!['balance', 'time', 'money'].includes(prefer)) {
      return { ok: false, service, error: 'prefer 只能是 balance / time / money' };
    }
    const payload: { service: LifeService } & Record<string, unknown> = { service, from, to, prefer };
    for (const key of ['date', 'depart_after', 'depart_before', 'arrive_before', 'seat']) {
      if (input[key] !== undefined && typeof input[key] !== 'string') {
        return { ok: false, service, error: `${key} 必须是字符串` };
      }
      if (typeof input[key] === 'string' && input[key].trim()) payload[key] = input[key].trim();
    }
    return { ok: true, payload };
  }
  if (service === 'taxi') {
    for (const key of ['from_lng', 'from_lat', 'to_lng', 'to_lat']) {
      if (!isFiniteNumber(input[key])) {
        return { ok: false, service, error: `taxi 需要数字坐标 ${key}` };
      }
    }
    for (const key of ['city', 'from_name', 'to_name']) {
      if (input[key] !== undefined && typeof input[key] !== 'string') {
        return { ok: false, service, error: `${key} 必须是字符串` };
      }
    }
    return {
      ok: true,
      payload: {
        service,
        from_lng: input.from_lng,
        from_lat: input.from_lat,
        to_lng: input.to_lng,
        to_lat: input.to_lat,
        ...(typeof input.city === 'string' && input.city.trim() ? { city: input.city.trim() } : {}),
        ...(typeof input.from_name === 'string' && input.from_name.trim()
          ? { from_name: input.from_name.trim() }
          : {}),
        ...(typeof input.to_name === 'string' && input.to_name.trim()
          ? { to_name: input.to_name.trim() }
          : {}),
      },
    };
  }
  if (service === 'nearby') {
    const hasLat = input.lat !== undefined;
    const hasLon = input.lon !== undefined;
    if (hasLat !== hasLon) return { ok: false, service, error: 'lat 和 lon 要么都给，要么都不给' };
    if (hasLat && (!isFiniteNumber(input.lat) || !isFiniteNumber(input.lon))) {
      return { ok: false, service, error: 'lat / lon 必须是数字' };
    }
    if (
      input.radius !== undefined &&
      (!Number.isInteger(input.radius) || (input.radius as number) < 50 || (input.radius as number) > 5000)
    ) {
      return { ok: false, service, error: 'radius 必须是 50–5000 的整数（米）' };
    }
    if (
      input.limit !== undefined &&
      (!Number.isInteger(input.limit) || (input.limit as number) < 1 || (input.limit as number) > 50)
    ) {
      return { ok: false, service, error: 'limit 必须是 1–50 的整数' };
    }
    const cat = input.category ?? input.cat;
    if (cat !== undefined && !['all', '吃', '买', '生活', '玩乐'].includes(String(cat))) {
      return { ok: false, service, error: 'category 只能是 all / 吃 / 买 / 生活 / 玩乐' };
    }
    if (input.keyword !== undefined && typeof input.keyword !== 'string') {
      return { ok: false, service, error: 'keyword 必须是字符串' };
    }
    return {
      ok: true,
      payload: {
        service,
        ...(hasLat ? { lat: input.lat, lon: input.lon } : {}),
        ...(input.radius !== undefined ? { radius: input.radius } : {}),
        ...(cat !== undefined ? { cat: String(cat) } : {}),
        ...(typeof input.keyword === 'string' && input.keyword.trim()
          ? { keyword: input.keyword.trim() }
          : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      },
    };
  }
  if (service === 'route') {
    const mode = input.mode === undefined ? 'walking' : String(input.mode);
    if (!['walking', 'driving', 'bicycling', 'transit'].includes(mode)) {
      return { ok: false, service, error: 'route.mode 只能是 walking / driving / bicycling / transit' };
    }
    if (input.city !== undefined && typeof input.city !== 'string') {
      return { ok: false, service, error: 'city 必须是字符串' };
    }
    if (mode === 'transit' && !(typeof input.city === 'string' && input.city.trim())) {
      return { ok: false, service, error: 'route mode=transit 需要 city' };
    }
    const payload: { service: LifeService } & Record<string, unknown> = { service, mode };
    if (typeof input.city === 'string' && input.city.trim()) payload.city = input.city.trim();
    // 任一端既没有坐标也没有地址就报错；坐标必须成对且为数字
    for (const [lngKey, latKey, nameKey, label] of [
      ['from_lng', 'from_lat', 'from', '起点'],
      ['to_lng', 'to_lat', 'to', '终点'],
    ] as const) {
      const hasLng = input[lngKey] !== undefined;
      const hasLat = input[latKey] !== undefined;
      if (hasLng !== hasLat) return { ok: false, service, error: `${lngKey} 和 ${latKey} 要么都给，要么都不给` };
      if (hasLng) {
        if (!isFiniteNumber(input[lngKey]) || !isFiniteNumber(input[latKey])) {
          return { ok: false, service, error: `${lngKey} / ${latKey} 必须是数字` };
        }
        payload[lngKey] = input[lngKey];
        payload[latKey] = input[latKey];
      } else {
        const addr = typeof input[nameKey] === 'string' ? input[nameKey].trim() : '';
        if (!addr) return { ok: false, service, error: `route ${label}需要 ${lngKey}/${latKey} 坐标或 ${nameKey} 地址` };
        payload[nameKey] = addr;
      }
    }
    return { ok: true, payload };
  }
  // location
  const mode = input.mode === undefined ? 'current' : String(input.mode);
  if (mode !== 'current' && mode !== 'geocode') {
    return { ok: false, service, error: 'location.mode 只能是 current 或 geocode' };
  }
  if (mode === 'geocode') {
    const address = typeof input.address === 'string' ? input.address.trim() : '';
    if (!address) return { ok: false, service, error: 'location mode=geocode 需要 address' };
    if (input.city !== undefined && typeof input.city !== 'string') {
      return { ok: false, service, error: 'city 必须是字符串' };
    }
    return {
      ok: true,
      payload: {
        service,
        mode,
        address,
        ...(typeof input.city === 'string' && input.city.trim() ? { city: input.city.trim() } : {}),
      },
    };
  }
  return { ok: true, payload: { service, mode } };
}

const SERVICE_LABEL: Record<LifeService, string> = {
  train: '12306 火车票',
  train_transfers: '12306 中转换乘',
  train_sale_time: '12306 起售时间',
  train_decide: '12306 选车决策',
  taxi: '滴滴打车估价',
  nearby: '附近好玩 / 周边',
  location: '定位 / 地理编码',
  route: '高德路线规划',
};

/** 把生活服务结果渲染成给模型看的多行文本。输入 LifeResult；输出字符串。 */
export function formatLife(r: LifeResult): string {
  const lines: string[] = [`# 生活服务 · ${SERVICE_LABEL[r.service]}（${r.ok ? '成功' : '失败'}）`];
  lines.push(r.summary || (r.ok ? '（无摘要）' : '调用失败'));
  if (r.note) lines.push(`提示：${r.note}`);
  if (r.source) lines.push(`来源：${r.source}`);
  if (r.service === 'train' && r.items.length > 0) {
    lines.push('');
    r.items.forEach((it, idx) => {
      const seats = (it.seats as Record<string, unknown>) || {};
      const prices = (it.prices as Record<string, Record<string, unknown>>) || {};
      const seatBits = Object.keys(prices)
        .slice(0, 4)
        .map((seat) => {
          const p = prices[seat] || {};
          const extra =
            p.list_price !== undefined && p.list_price !== p.price ? `（公布 ¥${p.list_price}）` : '';
          return `${seat} ${seats[seat] ?? ''} ¥${p.price ?? '?'}${extra}`.trim();
        })
        .join(' / ');
      lines.push(
        `${idx + 1}. ${it.train} ${it.depart}→${it.arrive} ${it.from_station}→${it.to_station} ${it.duration}` +
          (seatBits ? ` ｜ ${seatBits}` : ''),
      );
    });
  } else if (r.service === 'train_transfers' && r.items.length > 0) {
    lines.push('');
    r.items.forEach((it, idx) => {
      const segs = (it.segments as Array<Record<string, unknown>>) || [];
      const segText = segs
        .map((s) => `${s.train} ${s.from_station}→${s.to_station} ${s.depart}→${s.arrive}`)
        .join(' / ');
      lines.push(
        `${idx + 1}. 经 ${it.middle_station}（等候 ${it.wait_time}，全程 ${it.total_duration}）｜ ${segText}`,
      );
    });
  } else if (r.service === 'train_sale_time' && r.items.length > 0) {
    lines.push('');
    r.items.forEach((it, idx) => {
      lines.push(`${idx + 1}. ${it.name} ${it.sale_time ?? ''}${it.code ? `（${it.code}）` : ''}`.trim());
    });
  } else if (r.service === 'train_decide' && r.items.length > 0) {
    lines.push('');
    r.items.forEach((it, idx) => {
      const rec = it.recommended ? ' ★推荐' : '';
      lines.push(
        `${idx + 1}. ${it.tier} ${it.train} ${it.depart}→${it.arrive} ${it.seat ?? ''} ¥${it.price ?? '?'}${rec}` +
          (it.why ? ` ｜ ${it.why}` : '') +
          (it.tradeoff ? ` ｜ 代价：${it.tradeoff}` : ''),
      );
    });
  } else if (r.service === 'route' && r.items.length > 0) {
    lines.push('');
    r.items.forEach((it, idx) => {
      const bits = [
        `${it.distance_m ?? '?'}m`,
        it.duration_text ? String(it.duration_text) : '',
        it.cost_per_person !== undefined && it.cost_per_person !== null ? `票价 ¥${it.cost_per_person}` : '',
        Array.isArray(it.lines) && it.lines.length ? `线路：${(it.lines as unknown[]).join(' / ')}` : '',
      ].filter(Boolean);
      lines.push(`${idx + 1}. ${it.mode ?? ''} ｜ ${bits.join(' ｜ ')}`);
    });
  } else if (r.service === 'taxi' && r.items.length > 0) {
    lines.push('');
    r.items.forEach((it, idx) => {
      lines.push(
        `${idx + 1}. ${it.product ?? '车型'}（${it.category ?? '—'}） ${it.price_text ?? ''}`.trim(),
      );
    });
  } else if (r.service === 'nearby' && r.items.length > 0) {
    lines.push('');
    r.items.forEach((it, idx) => {
      const bits = [
        `${it.distance_m ?? '?'}m`,
        it.category ? String(it.category) : '',
        it.rating ? `评分 ${it.rating}` : '',
        it.open_now === true ? '营业中' : it.open_now === false ? '已关门' : '',
        it.address ? String(it.address) : '',
      ].filter(Boolean);
      lines.push(`${idx + 1}. ${it.name ?? '—'} ｜ ${bits.join(' ｜ ')}`);
    });
  } else if (r.items.length > 0) {
    lines.push('');
    r.items.forEach((it, idx) => {
      const name = it.name || it.formatted_address || `#${idx + 1}`;
      const bits = [
        it.lat !== undefined && it.lon !== undefined ? `${it.lat}, ${it.lon}` : '',
        it.city ? String(it.city) : '',
        it.ts ? String(it.ts) : '',
        it.stale === true ? '定位可能过期' : '',
        it.note ? String(it.note) : '',
      ].filter(Boolean);
      lines.push(`${idx + 1}. ${name}${bits.length ? ` ｜ ${bits.join(' ｜ ')}` : ''}`);
    });
  }
  return lines.join('\n').trimEnd();
}

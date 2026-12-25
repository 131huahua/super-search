import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_CONFIG, type Config } from './types.js';
import { WEIGHT_PRESETS, isWeightPresetValue } from '../core/weights.js';
import { MAX_PROVIDERS_CAP } from '../core/route.js';

const ENV_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const hasOwn = (target: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(target, key);
/** 合并配置时禁止写入的原型相关键：避免 JSON 补丁里的 __proto__ 改掉结果对象原型 */
const UNSAFE_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function defaultConfigPath(): string {
  const fromEnv = process.env.WEBSEARCH_CONFIG;
  if (fromEnv) return resolve(fromEnv);
  // WEBSEARCH_HOME 决定数据目录（usage.json / cooldown.json / cache），
  // 配置也跟着它走，否则换数据目录后仍读默认位置的配置，两边不是一套
  const home = process.env.WEBSEARCH_HOME;
  if (home) return join(resolve(home), 'config.json');
  return join(homedir(), '.websearch', 'config.json');
}

export function expandEnv(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(ENV_RE, (_match, name: string) => process.env[name] ?? '');
  }
  if (Array.isArray(value)) return value.map(expandEnv);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // JSON.parse 会把 "__proto__" 变成自有属性；直接 out[k]= 会触发原型 setter
      if (UNSAFE_CONFIG_KEYS.has(k)) continue;
      out[k] = expandEnv(v);
    }
    return out;
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 只认 .env 那种「大写下划线名 + 以 KEY/TOKEN/SECRET/PASSWORD 结尾」的赋值形式。
// 放宽成「任意 NAME=」会把 base64 填充的 key（末尾 `==`）切成两半。
const ENV_ASSIGN_RE = /^[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*=\s*([\s\S]+)$/;
const SHELL_QUOTES_RE = /^["'`]+|["'`;,\s]+$/g;

/**
 * 粘贴容错：剥掉 `.env` 那种 `NAME=value` 外壳、引号和首尾空白。
 * 只剥外壳，不剥值本身的前缀——DeepSeek 的 key 就是以 sk- 开头的，
 * 按前缀剥会把好 key 弄坏。
 */
export function normalizeKeyPasted(input: string): string {
  let value = input.trim().replace(/^export\s+/i, '');
  const rhs = ENV_ASSIGN_RE.exec(value)?.[1];
  if (rhs !== undefined) value = rhs.trim();
  return value.replace(SHELL_QUOTES_RE, '');
}

/** 就地清理配置补丁里的 providers.*.key，返回被改动过的引擎 id。 */
export function normalizePastedKeys(patch: Record<string, unknown> | undefined): string[] {
  const changed: string[] = [];
  // 空请求体 / null 补丁：没有可清理的内容，直接返回
  if (!patch || typeof patch !== 'object') return changed;
  const providers = patch.providers;
  if (!isPlainObject(providers)) return changed;

  for (const [id, value] of Object.entries(providers)) {
    if (!isPlainObject(value) || typeof value.key !== 'string') continue;
    const next = normalizeKeyPasted(value.key);
    // 空串和纯空白一样是「没填」：不能因为 `'' === value.key` 就 continue，
    // 否则 patch 里保留 key:''，mergeConfig 会用空串覆盖磁盘上的真实 key
    if (next && next === value.key) continue;
    if (next) value.key = next;
    else delete value.key;
    changed.push(id);
  }
  return changed;
}

/** 数组整体替换，对象递归合并；面板保存配置时复用同一套语义。 */
export function mergeConfig<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : (override as T));
  }
  const out: Record<string, unknown> = { ...base };
  // 展开 base 时 own 的 __proto__ 是数据属性；先删掉再合并，避免它随补丁一起写回
  for (const key of UNSAFE_CONFIG_KEYS) delete out[key];
  for (const [k, v] of Object.entries(override)) {
    // 只读自有属性：k in out 会把 toString/constructor 等继承键当已有对象递归；
    // 同时跳过 __proto__/constructor/prototype，挡住 JSON 补丁篡改结果对象原型
    if (UNSAFE_CONFIG_KEYS.has(k)) continue;
    out[k] = hasOwn(out, k) ? mergeConfig(out[k], v) : v;
  }
  return out as T;
}

/**
 * 扫出配置里所有未设置的 `${ENV}` 占位符。
 * 展开本身是静默的（缺失 → 空串），所以必须单独扫一遍原始配置才能给出提示：
 * 否则「引擎被自动禁用」这件事在启动日志里完全看不见。
 */
function collectMissingEnvVars(
  value: unknown,
  path: string,
  missing: Map<string, string[]>,
): void {
  if (typeof value === 'string') {
    for (const match of value.matchAll(ENV_RE)) {
      const name = match[1];
      if (!name) continue;
      if (process.env[name] !== undefined) continue;
      const paths = missing.get(name) ?? [];
      if (!paths.includes(path)) paths.push(path || '(root)');
      missing.set(name, paths);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectMissingEnvVars(item, `${path}[${index}]`, missing));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      collectMissingEnvVars(child, path ? `${path}.${key}` : key, missing);
    }
  }
}

/** 字符串形式的数字（`${ENV}` 展开后的常见形态）救回来；救不回就是 undefined。 */
function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * 取一个「必须是对象」的配置段落，不是对象就整段回退默认值。
 *
 * `mergeConfig` 对非普通对象是**整体替换**，所以手写一个 `"routing": null`
 * 会把整段变成 null——不兜住的话，下面第一处解引用就会抛，
 * 而 loadConfig 抛错等于服务起不来。
 */
function asSection(
  host: Record<string, unknown>,
  key: string,
  fallback: unknown,
  warnings: string[],
): Record<string, unknown> {
  const value = host[key];
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (value !== undefined) {
    warnings.push(`${key} 必须是对象，已回退为默认值`);
  }
  const fresh = structuredClone(fallback) as Record<string, unknown>;
  host[key] = fresh;
  return fresh;
}

/**
 * 合并完默认值后的结构体检。
 *
 * 这里刻意**不抛错**：配置是人在面板和编辑器之间来回改的，一次笔误不该让服务起不来。
 * 回退默认值 + 留一条 warning（启动横幅和 /api/status 都能看到）比拒绝启动更可用。
 *
 * `server.port` 是例外中的例外——它必须是数字，因为 `net.Server.listen` 首参是字符串时
 * 会走命名管道重载：`"port": "8787"` 会让服务监听 `\\.\pipe\8787`，而启动横幅照常
 * 打印 http://127.0.0.1:8787，外部完全看不出问题。
 */
export function sanitizeConfig(config: Config, warnings: string[]): void {
  const root = config as unknown as Record<string, unknown>;

  const server = asSection(root, 'server', DEFAULT_CONFIG.server, warnings);
  const rawPort = server.port;
  const port = toFiniteNumber(rawPort);
  if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
    warnings.push(
      `server.port 非法（${JSON.stringify(rawPort)}），已回退为默认 ${DEFAULT_CONFIG.server.port}`,
    );
    server.port = DEFAULT_CONFIG.server.port;
  } else if (typeof rawPort !== 'number') {
    warnings.push(`server.port 写成了字符串（${JSON.stringify(rawPort)}），已按数字 ${port} 处理`);
    server.port = port;
  }

  // host 也必须兜：把端口号错写进 host（{"host":8787}）会让启动期
  // isLoopbackHost 收到数字，服务直接起不来
  if (typeof server.authToken !== 'string') {
    if (server.authToken !== undefined) {
      warnings.push(
        `server.authToken 必须是字符串（收到 ${JSON.stringify(server.authToken)}），已回退为空（仅回环可访问）`,
      );
    }
    server.authToken = '';
  }
  if (typeof server.host !== 'string' || server.host.trim() === '') {
    if (server.host !== undefined) {
      warnings.push(`server.host 必须是非空字符串（收到 ${JSON.stringify(server.host)}），已回退为 ${DEFAULT_CONFIG.server.host}`);
    }
    server.host = DEFAULT_CONFIG.server.host;
  }

  const cache = asSection(root, 'cache', DEFAULT_CONFIG.cache, warnings);
  const rawTtl = cache.ttlSec;
  const ttl = toFiniteNumber(rawTtl);
  if (ttl === undefined || !Number.isInteger(ttl) || ttl < 0) {
    // NaN 会让 `Date.now() - mtime > ttl * 1000` 恒为 false，条目永不过期
    warnings.push(
      `cache.ttlSec 非法（${JSON.stringify(rawTtl)}），已回退为默认 ${DEFAULT_CONFIG.cache.ttlSec}`,
    );
    cache.ttlSec = DEFAULT_CONFIG.cache.ttlSec;
  } else if (typeof rawTtl !== 'number') {
    cache.ttlSec = ttl;
  }

  const community = asSection(root, 'community', DEFAULT_CONFIG.community, warnings);
  if (typeof community.intentAuto !== 'boolean') {
    if (community.intentAuto !== undefined) {
      warnings.push(
        `community.intentAuto 必须是布尔值，已回退为默认 ${DEFAULT_CONFIG.community.intentAuto}`,
      );
    }
    community.intentAuto = DEFAULT_CONFIG.community.intentAuto;
  }
  for (const key of ['intentPlatforms', 'disabled'] as const) {
    const value = community[key];
    if (
      !Array.isArray(value) ||
      value.some((id) => typeof id !== 'string' || id.trim() === '')
    ) {
      if (value !== undefined) {
        warnings.push(`community.${key} 必须是非空字符串数组，已回退为默认值`);
      }
      community[key] = [...DEFAULT_CONFIG.community[key]];
    }
  }
  // 社区平台覆盖（主分类/地区/出口）：只保留合法字段，非法项丢弃并告警
  const rawOverrides = community.overrides;
  const cleanOverrides: Config['community']['overrides'] = {};
  if (rawOverrides !== undefined && (typeof rawOverrides !== 'object' || rawOverrides === null || Array.isArray(rawOverrides))) {
    warnings.push('community.overrides 必须是对象，已忽略');
  } else if (rawOverrides && typeof rawOverrides === 'object') {
    for (const [pid, raw] of Object.entries(rawOverrides as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const o = raw as Record<string, unknown>;
      const item: Config['community']['overrides'][string] = {};
      if (typeof o.primary_category === 'string' && o.primary_category.trim()) item.primary_category = o.primary_category.trim();
      if (o.region === 'cn' || o.region === 'global') item.region = o.region;
      if (o.default_egress === 'cn' || o.default_egress === 'global') item.default_egress = o.default_egress;
      if (Object.keys(item).length > 0) cleanOverrides[pid] = item;
      else warnings.push(`community.overrides.${pid} 没有合法字段，已忽略`);
    }
  }
  community.overrides = cleanOverrides;

  const life = asSection(root, 'life', DEFAULT_CONFIG.life, warnings) as {
    pythonPath: string;
    locationDb: string;
    nearbyDb: string;
    stationCache: string;
    intentAuto: boolean;
  };
  for (const key of ['pythonPath', 'locationDb', 'nearbyDb', 'stationCache'] as const) {
    if (typeof life[key] !== 'string') {
      if (life[key] !== undefined) {
        warnings.push(`life.${key} 必须是字符串，已回退为空（使用内置默认路径）`);
      }
      life[key] = '';
    }
  }
  // pythonPath 只允许裸解释器名（python/python3/py），禁止配置任意可执行路径/命令
  if (life.pythonPath && !/^(?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?$/i.test(life.pythonPath.trim())) {
    warnings.push('life.pythonPath 只能是 python / python3 / py 之类的解释器名（不允许路径或命令），已回退为默认');
    life.pythonPath = '';
  }
  // 数据文件路径禁止 .. 穿越；绝对路径仍允许（本机 phone-hub 数据目录在 ~/.websearch 之外）
  for (const key of ['locationDb', 'nearbyDb', 'stationCache'] as const) {
    if (/(^|[\\/])\.\.([\\/]|$)/.test(life[key])) {
      warnings.push(`life.${key} 不允许包含 .. 路径段，已回退为空（使用内置默认路径）`);
      life[key] = '';
    }
  }
  if (typeof life.intentAuto !== 'boolean') {
    if (life.intentAuto !== undefined) {
      warnings.push(`life.intentAuto 必须是布尔值，已回退为默认 ${DEFAULT_CONFIG.life.intentAuto}`);
    }
    life.intentAuto = DEFAULT_CONFIG.life.intentAuto;
  }

  const routing = asSection(root, 'routing', DEFAULT_CONFIG.routing, warnings);

  if (typeof routing.secondaryPick !== 'boolean') {
    if (routing.secondaryPick !== undefined) {
      warnings.push(
        `routing.secondaryPick 必须是布尔值，已回退为默认 ${DEFAULT_CONFIG.routing.secondaryPick}`,
      );
    }
    routing.secondaryPick = DEFAULT_CONFIG.routing.secondaryPick;
  }

  // weightPreset：预设名或 custom；缺省/非法时回退到内置默认 balanced
  if (routing.weightPreset === undefined) {
    routing.weightPreset = DEFAULT_CONFIG.routing.weightPreset;
  } else if (!isWeightPresetValue(routing.weightPreset)) {
    warnings.push(
      `routing.weightPreset 只能是 ${['balanced', 'authority', 'fresh', 'consensus', 'custom'].join(' / ')}（收到 ${JSON.stringify(routing.weightPreset)}），已回退为 ${DEFAULT_CONFIG.routing.weightPreset}`,
    );
    routing.weightPreset = DEFAULT_CONFIG.routing.weightPreset;
  }

  // 面板保存的默认优先引擎：必须是字符串数组；非法就回退空数组
  if (routing.prefer === undefined) {
    routing.prefer = [];
  } else if (
    !Array.isArray(routing.prefer) ||
    routing.prefer.some((id) => typeof id !== 'string' || id.trim() === '')
  ) {
    if (routing.prefer !== undefined) {
      warnings.push('routing.prefer 必须是非空字符串数组，已回退为空数组');
    }
    routing.prefer = [];
  }

  const defaultWeights = DEFAULT_CONFIG.routing.mergeWeights as unknown as Record<string, number>;
  const weights = routing.mergeWeights as unknown as Record<string, unknown> | null;
  if (!weights || typeof weights !== 'object' || Array.isArray(weights)) {
    // mergeResults 会直接读 weights.rank，null 会让每次搜索都抛异常
    warnings.push('routing.mergeWeights 必须是对象，已回退为默认权重');
    routing.mergeWeights = structuredClone(DEFAULT_CONFIG.routing.mergeWeights);
  } else {
    for (const key of ['rank', 'consensus', 'trust', 'freshness'] as const) {
      const value = toFiniteNumber(weights[key]);
      if (value === undefined || value < 0) {
        warnings.push(
          `routing.mergeWeights.${key} 非法（${JSON.stringify(weights[key])}），已回退为 ${defaultWeights[key]}`,
        );
        weights[key] = defaultWeights[key];
      } else if (typeof weights[key] !== 'number') {
        weights[key] = value;
      }
    }
  }

  const network = asSection(root, 'network', DEFAULT_CONFIG.network, warnings);
  if (!['auto', 'direct-only', 'proxy-only'].includes(String(network.mode))) {
    if (network.mode !== undefined) {
      warnings.push(
        `network.mode 只能是 auto / direct-only / proxy-only，已回退为 ${DEFAULT_CONFIG.network.mode}`,
      );
    }
    network.mode = DEFAULT_CONFIG.network.mode;
  }
  if (typeof network.proxyUrl !== 'string') {
    if (network.proxyUrl !== undefined) {
      warnings.push('network.proxyUrl 必须是字符串，已回退为默认值');
    }
    network.proxyUrl = DEFAULT_CONFIG.network.proxyUrl;
  }

  // probe 会被 network.ts 直接解引用 .direct / .proxy；写成 null 会让服务和 doctor 起不来
  const probe = network.probe as Record<string, unknown> | null;
  if (
    !probe || typeof probe !== 'object' || Array.isArray(probe) ||
    typeof probe.direct !== 'string' || typeof probe.proxy !== 'string'
  ) {
    if (network.probe !== undefined) {
      warnings.push('network.probe 必须是含 direct / proxy 字符串的对象，已回退为默认值');
    }
    network.probe = structuredClone(DEFAULT_CONFIG.network.probe);
  } else {
    // 只校验类型不够："" / "www.baidu.com" 会让 fetch 直接失败，
    // reachability 把全部直连引擎判成不可达，而启动横幅看不出是探活地址写错了
    for (const key of ['direct', 'proxy'] as const) {
      const value = probe[key];
      try {
        const url = new URL(String(value));
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme');
      } catch {
        warnings.push(
          `network.probe.${key} 不是合法的 http(s) URL（${JSON.stringify(value)}），已回退为默认值`,
        );
        probe[key] = DEFAULT_CONFIG.network.probe[key];
      }
    }
  }

  const policy = asSection(root, 'policy', DEFAULT_CONFIG.policy, warnings);
  if (policy.mode !== 'free-only' && policy.mode !== 'allow-paid') {
    if (policy.mode !== undefined) {
      warnings.push(
        `policy.mode 只能是 free-only 或 allow-paid（收到 ${JSON.stringify(policy.mode)}），已回退为 ${DEFAULT_CONFIG.policy.mode}`,
      );
    }
    policy.mode = DEFAULT_CONFIG.policy.mode;
  }

  // buildProviders 会直接遍历 providers 与 instances，null 会让它在启动阶段就炸
  asSection(root, 'providers', DEFAULT_CONFIG.providers, warnings);
  // 出口写错不能悄悄回退到直连：请求会带着 key 从用户没预期的出口发出。
  // 这里给一条启动告警，并删掉非法值让注册层用引擎默认出口
  for (const [id, value] of Object.entries(
    (root.providers ?? {}) as Record<string, unknown>,
  )) {
    if (!isPlainObject(value) || value.proxy === undefined) continue;
    const proxy = value.proxy;
    const ok =
      proxy === null ||
      proxy === 'cn' ||
      proxy === 'global' ||
      (typeof proxy === 'string' && /^https?:\/\//i.test(proxy)) ||
      (isPlainObject(proxy) &&
        typeof proxy.proxy === 'string' &&
        /^https?:\/\//i.test(proxy.proxy));
    if (!ok) {
      warnings.push(
        `providers.${id}.proxy 无法识别（${JSON.stringify(proxy)}），已回退为该引擎默认出口`,
      );
      delete value.proxy;
    }
  }

  const budget = asSection(policy, 'budget', DEFAULT_CONFIG.policy.budget, warnings);
  const defaultBudget = DEFAULT_CONFIG.policy.budget;
  const monthlyCny = toFiniteNumber(budget.monthlyCny);
  if (monthlyCny === undefined || monthlyCny < 0) {
    warnings.push(
      `policy.budget.monthlyCny 非法（${JSON.stringify(budget.monthlyCny)}），已回退为 ${defaultBudget.monthlyCny}`,
    );
    budget.monthlyCny = defaultBudget.monthlyCny;
  } else if (typeof budget.monthlyCny !== 'number') {
    // `"${MONTHLY_BUDGET}"` 展开后是字符串；只比较不写回，配置里就留下 "5"，
    // 下游做数值运算时全靠隐式转换，类型契约就不成立了
    budget.monthlyCny = monthlyCny;
  }
  const totalCny = toFiniteNumber(budget.totalCny);
  if (totalCny === undefined || totalCny < 0) {
    warnings.push(
      `policy.budget.totalCny 非法（${JSON.stringify(budget.totalCny)}），已回退为 ${defaultBudget.totalCny}`,
    );
    budget.totalCny = defaultBudget.totalCny;
  } else if (typeof budget.totalCny !== 'number') {
    budget.totalCny = totalCny;
  }
  const timeoutMs = toFiniteNumber(budget.timeoutMs);
  if (timeoutMs === undefined || timeoutMs < 500) {
    warnings.push(
      `policy.budget.timeoutMs 非法（${JSON.stringify(budget.timeoutMs)}），已回退为 ${defaultBudget.timeoutMs}`,
    );
    budget.timeoutMs = defaultBudget.timeoutMs;
  } else if (typeof budget.timeoutMs !== 'number') {
    budget.timeoutMs = timeoutMs;
  }
  const perSearch = toFiniteNumber(budget.perSearchMaxProviders);
  if (perSearch === undefined || !Number.isInteger(perSearch) || perSearch < 1) {
    warnings.push(
      `policy.budget.perSearchMaxProviders 非法（${JSON.stringify(budget.perSearchMaxProviders)}），已回退为 ${defaultBudget.perSearchMaxProviders}`,
    );
    budget.perSearchMaxProviders = defaultBudget.perSearchMaxProviders;
  } else if (perSearch > MAX_PROVIDERS_CAP) {
    warnings.push(
      `policy.budget.perSearchMaxProviders=${perSearch} 超过安全上限 ${MAX_PROVIDERS_CAP}，已夹到 ${MAX_PROVIDERS_CAP}`,
    );
    budget.perSearchMaxProviders = MAX_PROVIDERS_CAP;
  } else if (typeof budget.perSearchMaxProviders !== 'number') {
    budget.perSearchMaxProviders = perSearch;
  }
}

export interface LoadedConfig {
  config: Config;
  /** 未做 ${ENV} 插值的原始配置；写回磁盘时用它，避免把已解析的密钥落盘 */
  raw: Record<string, unknown>;
  path: string;
  exists: boolean;
  warnings: string[];
}

export function loadConfig(path: string = defaultConfigPath()): LoadedConfig {
  const warnings: string[] = [];

  if (!existsSync(path)) {
    return {
      config: structuredClone(DEFAULT_CONFIG),
      raw: structuredClone(DEFAULT_CONFIG) as unknown as Record<string, unknown>,
      path,
      exists: false,
      warnings: [`配置不存在，使用内置默认值：${path}`],
    };
  }

  // Windows 编辑器常写入 UTF-8 BOM；JSON.parse 见到 \uFEFF 头会直接抛，
  // 表现为「配置没坏却起不来」
  const rawText = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  let parsed: unknown = JSON.parse(rawText);
  // 顶层必须是对象：null / 数组 / 标量都是合法 JSON，但 mergeConfig 会整体替换，
  // sanitizeConfig 随即解引用崩掉，表现为「配置没改却起不来」
  if (!isPlainObject(parsed)) {
    warnings.push(`配置顶层必须是 JSON 对象（收到 ${JSON.stringify(parsed)}），已改用内置默认值`);
    parsed = structuredClone(DEFAULT_CONFIG) as unknown as Record<string, unknown>;
  }

  // 旧配置里的 budget.dailyCny 是"每天"的预算，新字段是"累计"的总闸。
  // 直接按缺省 50 顶上会让人莫名多出十倍额度，所以按原值迁过去并说明语义变了。
  if (isPlainObject(parsed)) {
    const policy = parsed.policy;
    const budget = isPlainObject(policy) ? policy.budget : undefined;
    if (isPlainObject(budget)) {
      if (budget.monthlyCny === undefined && typeof budget.dailyCny === 'number') {
        // 最早是"每日"，中间是"累计"；现在统一成"月限额"，一步迁到位
        budget.monthlyCny = budget.dailyCny;
        delete budget.dailyCny;
        if (typeof budget.totalCny !== 'number') budget.totalCny = 0;
        warnings.push(
          `已把旧的 budget.dailyCny（¥${budget.monthlyCny}）迁为 budget.monthlyCny（月限额，每月 1 号归零）`,
        );
      } else {
        if (budget.dailyCny !== undefined) {
          delete budget.dailyCny;
          warnings.push('已忽略 legacy 的 budget.dailyCny（现在只认 monthlyCny / totalCny）');
        }
        // 2026-12-08 之前只认累计总闸。累计只涨不降，几个月后就会把付费引擎永久卡死，
        // 现在把那个值改成月限额，totalCny 归 0（不限制）
        if (
          budget.monthlyCny === undefined &&
          typeof budget.totalCny === 'number' &&
          budget.totalCny > 0
        ) {
          budget.monthlyCny = budget.totalCny;
          budget.totalCny = 0;
          warnings.push(
            `已把累计总闸 budget.totalCny（¥${budget.monthlyCny}）迁为月限额 budget.monthlyCny；totalCny 置 0，不再限制累计花费`,
          );
        }
      }
    }
  }

  // 旧配置没有 weightPreset：如果手写的 mergeWeights 不是「平衡」预设值，
  // 说明用户自定义过权重，标记成 custom，避免被默认的 weightPreset=balanced 覆盖
  if (isPlainObject(parsed)) {
    const rawRouting = parsed.routing;
    if (
      isPlainObject(rawRouting) &&
      rawRouting.weightPreset === undefined &&
      isPlainObject(rawRouting.mergeWeights)
    ) {
      const mw = rawRouting.mergeWeights as Record<string, unknown>;
      const b = WEIGHT_PRESETS.balanced;
      const sameAsBalanced = (['rank', 'consensus', 'trust', 'freshness'] as const).every(
        (k) => Number(mw[k]) === b[k],
      );
      if (!sameAsBalanced) {
        rawRouting.weightPreset = 'custom';
        warnings.push('检测到自定义 routing.mergeWeights 且未写 weightPreset，已按 custom 处理');
      }
    }
  }

  // FreeSearch 迁移：旧配置里的 openwebsearch-* provider 改名 freesearch-*；
  // integrations.openWebSearch 守护进程配置已废弃（现为进程内引擎），读到时删掉并提示
  if (isPlainObject(parsed)) {
    if ('integrations' in parsed) {
      delete parsed.integrations;
      warnings.push('integrations.openWebSearch 已废弃（open-websearch 守护进程已由内置 FreeSearch 取代），已忽略');
    }
    const provs = parsed.providers;
    if (isPlainObject(provs)) {
      for (const key of Object.keys(provs)) {
        if (!key.startsWith('openwebsearch-')) continue;
        const next = `freesearch-${key.slice('openwebsearch-'.length)}`;
        if (!(next in provs)) provs[next] = provs[key];
        delete provs[key];
        warnings.push(`providers.${key} 已迁移为 ${next}（FreeSearch）`);
      }
    }
  }

  // 展开是静默的（缺失 → 空串），先扫一遍原始配置把缺的变量记下来：
  // 否则「引擎因缺 key 被自动禁用」在启动日志里完全看不出来
  const missingVars = new Map<string, string[]>();
  collectMissingEnvVars(parsed, '', missingVars);
  for (const [name, paths] of missingVars) {
    const shown = paths.slice(0, 3).join('、');
    const rest = paths.length > 3 ? ` 等 ${paths.length} 处` : '';
    const hint = /KEY|TOKEN|SECRET|PASSWORD/.test(name)
      ? '；对应引擎会因缺 key 被自动禁用'
      : '';
    warnings.push(`环境变量 ${name} 未设置：${shown}${rest} 会被展开成空字符串${hint}`);
  }

  const expanded = expandEnv(parsed);

  if (isPlainObject(expanded) && expanded.configVersion !== undefined) {
    const version = Number(expanded.configVersion);
    if (!Number.isFinite(version)) {
      warnings.push(
        `configVersion 不是数字（${JSON.stringify(expanded.configVersion)}），已忽略并按当前版本处理`,
      );
      delete expanded.configVersion;
    } else if (version !== DEFAULT_CONFIG.configVersion) {
      // 不阻断启动：配置是人在面板和编辑器之间来回改的，一次笔误不该让服务起不来
      warnings.push(
        `configVersion ${version} 与当前 ${DEFAULT_CONFIG.configVersion} 不一致，已按当前版本处理`,
      );
      delete expanded.configVersion;
    }
  }

  const merged = mergeConfig(structuredClone(DEFAULT_CONFIG), expanded);
  // 合并之后再体检：这一层兜住 mergeConfig 的整体替换语义（null / 字符串 / 缺字段）
  sanitizeConfig(merged, warnings);
  const raw = isPlainObject(parsed)
    ? (structuredClone(parsed) as Record<string, unknown>)
    : (structuredClone(DEFAULT_CONFIG) as unknown as Record<string, unknown>);

  return { config: merged, raw, path, exists: true, warnings };
}

/** 1 秒轮询 mtime；比 fs.watch 稳，且配置文件尚未创建时也能等到它出现。 */
export function watchConfig(
  path: string,
  onChange: (loaded: LoadedConfig) => void,
  onError: (err: unknown) => void,
): () => void {
  let last = mtimeOf(path);

  const timer = setInterval(() => {
    const current = mtimeOf(path);
    if (current === last) return;
    // 文件被临时移走/保存过程中消失：mtime=0 不代表「配置变成默认值」。
    // 直接重载会把运行中的配置整份换掉，而监听 socket 不会重绑
    if (current === 0) return;
    last = current;
    try {
      onChange(loadConfig(path));
    } catch (err) {
      onError(err);
    }
  }, 1000);

  timer.unref?.();
  return () => clearInterval(timer);
}

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

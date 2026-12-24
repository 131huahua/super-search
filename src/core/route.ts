import { type Lang, type LangScore, type LangVector, scoreProvider } from './lang.js';

export type Egress = 'cn' | 'global' | { proxy: string };

export type QuotaKind = 'free' | 'monthly' | 'one-time' | 'paid';

export interface ProviderQuota {
  kind: QuotaKind;
  /** monthly / one-time 的额度上限（调用次数或 token） */
  limit?: number;
  /** 每日调用次数上限（全部带 key 引擎通用；与计费周期无关） */
  limitDaily?: number;
  /** 每月调用次数上限（按自然月重置；与 limit 的计费语义分开） */
  limitMonthly?: number;
  /** paid 的单次价格，人民币 */
  unitPriceCny?: number;
}

/** 单次搜索最多并行的引擎数安全上限（面板与请求参数都不得超过它） */
export const MAX_PROVIDERS_CAP = 8;

export interface RoutableProvider {
  id: string;
  lang: LangScore;
  egress: Egress;
  /** 只用于同分时的 tie-break，不参与主排序 */
  priority: number;
  /** 0–1，结果质量的先验；由 npm run eval 校准 */
  trust: number;
  quota?: ProviderQuota;
  /** 时间过滤能力；带时间条件搜索时用它把能过滤的引擎排前面 */
  supportsTime?: 'exact' | 'approx';
}

export type SkipReason =
  | 'not_selected'
  | 'unknown_provider'
  | 'disabled'
  | 'lang_mismatch'
  | 'direct_unreachable'
  | 'proxy_unreachable'
  | 'quota_exhausted'
  | 'cooldown'
  | 'paid_disabled'
  | 'budget_exhausted'
  | 'egress_disabled';

export interface NetworkState {
  direct: boolean;
  proxy: boolean;
  /** 显式代理地址的探活结果；缺省时回落到 proxy */
  proxies?: Record<string, boolean>;
}

export type NetworkMode = 'auto' | 'direct-only' | 'proxy-only';
export type PolicyMode = 'free-only' | 'allow-paid';

export interface RouteOptions {
  selectedIds?: string[];
  maxProviders: number;
  secondaryPick: boolean;
  policy: PolicyMode;
  networkMode: NetworkMode;
  /**
   * 本次查询带时间条件。开了之后支持时间过滤的引擎在同分时优先——
   * 只做 tie-break 加权，不改变语言与网络层的结论，也不新增/剔除候选。
   */
  preferTimeCapable?: boolean;
  /**
   * 优先使用的引擎 id（按给定顺序）。它们不吃默认路由排序（也不因语言档位 weak 被剔），
   * 但仍要通过出口可达、冷却、策略、额度/金额闸门这些安全门。
   */
  preferIds?: string[];
}

/** 把请求/配置给的并发数夹到 [1, MAX_PROVIDERS_CAP]；非法值回落到 fallback。 */
export function clampMaxProviders(value: number | undefined, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  const base = Number.isFinite(n) ? n : fallback;
  return Math.min(MAX_PROVIDERS_CAP, Math.max(1, base));
}

export interface RouteDeps {
  quotaAllows(id: string): boolean;
  inCooldown(id: string): boolean;
  /** 累计花费是否已撞上总闸；撞上就一次性停掉所有付费引擎 */
  budgetExhausted(): boolean;
}

export interface RouteResult<T extends RoutableProvider = RoutableProvider> {
  chosen: T[];
  /** 每个候选的语言相关度，供融合层按语言给结果打折 */
  scoreById: Record<string, number>;
  skipped: { id: string; reason: SkipReason }[];
  primary: Lang;
  /** 因代理不可达而缺席的引擎数 */
  offshoreBlocked: number;
  /** 候选池为空时兜底挑的，说明两层逻辑没筛出主语言组 */
  fallback: boolean;
}

/** 第二层：网络出口可达性。返回 true 或一个跳过原因。 */
export function reachability(
  egress: Egress,
  net: NetworkState,
  mode: NetworkMode,
): true | SkipReason {
  const isCn = egress === 'cn';

  if (mode === 'direct-only') {
    // 用户自己关掉了代理腿，不是「代理探测失败」：原因要能区分开
    if (!isCn) return 'egress_disabled';
    // 直连腿本身就是死的（断网）时不该照样派发：那会让每个引擎各吃一次失败与冷却，
    // 报告成 provider_failed，而不是准确的 direct_unreachable
    return net.direct ? true : 'direct_unreachable';
  }
  if (mode === 'proxy-only') {
    if (isCn) return 'egress_disabled';
    // 自定义代理要走自己的探活结果，不能拿默认代理的状态代替
    if (egress === 'global') return net.proxy ? true : 'proxy_unreachable';
    const okCustom = net.proxies?.[egress.proxy] ?? net.proxy;
    return okCustom ? true : 'proxy_unreachable';
  }

  if (isCn) return net.direct ? true : 'direct_unreachable';
  if (egress === 'global') return net.proxy ? true : 'proxy_unreachable';

  const ok = net.proxies?.[egress.proxy] ?? net.proxy;
  return ok ? true : 'proxy_unreachable';
}

/**
 * 两层筛选：语言层 → 网络层 → 额度/健康 → 排序取前 N。
 * 纯函数，所有外部状态通过 deps 注入，便于四格决策表单测。
 */
export function routeProviders<T extends RoutableProvider>(
  providers: T[],
  q: LangVector,
  net: NetworkState,
  opts: RouteOptions,
  deps: RouteDeps,
): RouteResult<T> {
  const primary = q.primary;
  const secondary: Lang = primary === 'zh' ? 'en' : 'zh';
  const reasonById = new Map<string, SkipReason>();

  // 去重保序：重复的 prefer id 只认第一次出现的位置
  const preferIds: string[] = [];
  for (const id of opts.preferIds ?? []) {
    if (!preferIds.includes(id)) preferIds.push(id);
  }
  const preferSet = new Set(preferIds);
  const allKnown = new Set(providers.map((p) => p.id));
  for (const id of preferIds) {
    // 被禁用的引擎不在 providers（传入的是启用列表）里，也要报出来源不明的跳过原因，
    // 上层会把 unknown_provider 映射成 disabled，模型才知道点名的是一个关着的引擎
    if (!allKnown.has(id)) reasonById.set(id, 'unknown_provider');
  }

  let pool = providers;
  if (opts.selectedIds && opts.selectedIds.length > 0) {
    const known = new Set(providers.map((p) => p.id));
    for (const id of opts.selectedIds) {
      if (!known.has(id)) reasonById.set(id, 'unknown_provider');
    }
    const wanted = new Set(opts.selectedIds);
    pool = providers.filter((p) => wanted.has(p.id));
  }

  const scored: { p: T; score: number }[] = [];
  for (const p of pool) {
    const reach = reachability(p.egress, net, opts.networkMode);
    if (reach !== true) {
      reasonById.set(p.id, reach);
      continue;
    }
    if (deps.inCooldown(p.id)) {
      reasonById.set(p.id, 'cooldown');
      continue;
    }
    // 必须排在额度判定前面：free-only 下 ledger 也会拒绝付费引擎，
    // 放后面就会被报成 quota_exhausted，模型会误以为是额度用光了
    if (opts.policy === 'free-only' && p.quota?.kind === 'paid') {
      reasonById.set(p.id, 'paid_disabled');
      continue;
    }
    // 总闸优先于单个引擎的次数额度：钱花超了，剩下几次也不许再打，
    // 这样原因才不会退化成 quota_exhausted 而让人以为只是某个引擎用完了
    if (p.quota?.kind === 'paid' && deps.budgetExhausted()) {
      reasonById.set(p.id, 'budget_exhausted');
      continue;
    }
    if (!deps.quotaAllows(p.id)) {
      reasonById.set(p.id, 'quota_exhausted');
      continue;
    }
    // 用户显式点名的优先引擎不受语言档位淘汰（例如英文查询强制优先中文引擎）：
    // 这是「指定即优先」与默认路由的关键区别；出口/冷却/额度这些安全门仍然生效
    if (
      p.lang[primary] === 'weak' &&
      p.lang[secondary] === 'weak' &&
      !preferSet.has(p.id)
    ) {
      reasonById.set(p.id, 'lang_mismatch');
      continue;
    }
    scored.push({ p, score: scoreProvider(q, p.lang, p.trust) });
  }

  // 时间条件只会提升「能过滤」的引擎，不删任何候选：
  // 精确到天（exact）比只能按档位（approx）更值钱，所以给两档权重而不是布尔
  const timeRank = (p: T): number => {
    if (!opts.preferTimeCapable) return 0;
    if (p.supportsTime === 'exact') return 2;
    if (p.supportsTime === 'approx') return 1;
    return 0;
  };

  const byScore = (
    a: { p: T; score: number },
    b: { p: T; score: number },
  ): number =>
    b.score - a.score ||
    timeRank(b.p) - timeRank(a.p) ||
    b.p.priority - a.p.priority ||
    (a.p.quota?.unitPriceCny ?? 0) - (b.p.quota?.unitPriceCny ?? 0);

  const maxProviders = Math.max(1, Math.min(MAX_PROVIDERS_CAP, opts.maxProviders));

  // 第一优先：用户点名的 prefer 引擎按给定顺序占位（不吃 byScore 排序）
  const chosen: T[] = [];
  const chosenSet = new Set<string>();
  for (const id of preferIds) {
    if (chosen.length >= maxProviders) break;
    const hit = scored.find((x) => x.p.id === id);
    if (hit && !chosenSet.has(id)) {
      chosen.push(hit.p);
      chosenSet.add(id);
    }
  }

  const isPrimary = (p: T) => p.lang[primary] !== 'weak';
  const primaryAll = scored.filter((x) => isPrimary(x.p)).sort(byScore);
  const primaryGroup = primaryAll.filter((x) => !chosenSet.has(x.p.id));
  const secondaryGroup = scored.filter((x) => !isPrimary(x.p) && !chosenSet.has(x.p.id)).sort(byScore);

  for (const x of primaryGroup) {
    if (chosen.length >= maxProviders) break;
    chosen.push(x.p);
    chosenSet.add(x.p.id);
  }

  if (opts.secondaryPick) {
    // 主语言组为空时（只启用了弱语言引擎）「只补一条」会让整次查询只剩一个引擎，
    // maxProviders 的其余槽位白白浪费；此时副语言组与已选天然不相交，按名次补满。
    // 主语言组非空或已有 prefer 占位时仍只补一条：跨语言引擎只是补充，不该挤掉同语言候选。
    // limit 再与 maxProviders 取小，避免已经占满时多推出一个
    const hasPrimaryContext = primaryAll.length > 0 || chosen.length > 0;
    const limit = Math.min(hasPrimaryContext ? chosen.length + 1 : maxProviders, maxProviders);
    for (const extra of secondaryGroup) {
      if (chosen.length >= limit) break;
      if (!chosenSet.has(extra.p.id)) {
        chosen.push(extra.p);
        chosenSet.add(extra.p.id);
      }
    }
  }

  let fallback = false;
  if (chosen.length === 0 && scored.length > 0) {
    fallback = true;
    chosen.push(
      ...[...scored].sort(byScore).slice(0, maxProviders).map((x) => x.p),
    );
  }

  const chosenIds = new Set(chosen.map((p) => p.id));
  const skipped: { id: string; reason: SkipReason }[] = [];
  for (const p of providers) {
    if (chosenIds.has(p.id)) continue;
    skipped.push({ id: p.id, reason: reasonById.get(p.id) ?? 'not_selected' });
  }
  for (const [id, reason] of reasonById) {
    if (!providers.some((p) => p.id === id)) skipped.push({ id, reason });
  }

  const scoreById: Record<string, number> = {};
  for (const s of scored) scoreById[s.p.id] = s.score;

  return {
    chosen,
    scoreById,
    skipped,
    primary,
    offshoreBlocked: skipped.filter((s) => s.reason === 'proxy_unreachable').length,
    fallback,
  };
}

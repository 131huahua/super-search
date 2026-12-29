import type { Config } from '../config/types.js';
import type { NetworkState } from './route.js';
import type { MergedResult } from './merge.js';
import type { ProviderRuntime } from '../layers/web/providers/registry.js';
import { DiskCache } from './cache.js';
import type { QuotaLedger } from './quota.js';
import type { HealthRegistry } from './health.js';
import type { ErrorKind } from './errors.js';
import { randomBytes } from 'node:crypto';
import type { RingLog, CallLogSpan } from './logs.js';
import type { StatsStore } from './stats.js';
import { currentActorName } from './actor.js';
import type { Metrics } from './metrics.js';
import { type Freshness, type Provider, type ProviderCtx, type RawResult, type SearchQuery } from '../layers/web/providers/types.js';

import { langVector, LEVEL_VALUE, type LangVector } from './lang.js';
import { clampMaxProviders, routeProviders, type ProviderQuota, type SkipReason } from './route.js';
import { effectiveRoutingWeights, resolveRequestWeights } from './weights.js';
import { detectQueryNeed, type NeedParam, type NeedType } from './need.js';
import type { MergeWeights } from '../config/types.js';
import { keyFingerprint } from './health.js';
import { redactedNetwork } from './network.js';
import { mergeResults, type ProviderBatch } from './merge.js';
import { makeHttp } from './proxy.js';
import { isAbortError, ProviderError, redactSecrets } from './errors.js';

export interface SearchRequest {
  query: string;
  lang?: 'zh' | 'en';
  providers?: string[];
  maxResults: number;
  freshness?: Freshness;
  /** 某 ISO 日期之后（含当天）；比 freshness 精确 */
  after?: string;
  /** 最近 N 天；比 freshness 精确 */
  days?: number;
  includeDomains?: string[];
  excludeDomains?: string[];
  /** 优先使用的引擎 id（按顺序）；指定即优先，不吃默认路由排序 */
  prefer?: string[];
  /** 本次最多并行/选用的引擎数（1..8）；缺省用配置 perSearchMaxProviders */
  maxProviders?: number;
  /** 权重预设名（balanced / authority / fresh / consensus）；缺省用配置 */
  weightPreset?: string;
  /** 自定义权重（四键齐全）；优先级高于 weightPreset 与配置 */
  weights?: MergeWeights;
  /** 需求类型：auto 或缺省时按关键词自动判断；显式指定可覆盖检测 */
  need?: NeedParam;
}

/** 需求类型层的生效结果，随响应返回方便模型/面板知道为什么换了权重。 */
export interface SearchNeedInfo {
  type: NeedType;
  label: string;
  keywords: string[];
  /** 权重来源：request = 请求显式指定；need = 需求层；config = 配置默认 */
  weights_source: 'request' | 'need' | 'config';
}

export interface SearchResponse {
  query: string;
  lang: { primary: 'zh' | 'en'; weights: { zh: number; en: number } };
  network: NetworkState;
  providers_used: string[];
  providers_skipped: { id: string; reason: SkipReason }[];
  degraded: boolean;
  degraded_reasons: string[];
  warnings: string[];
  cost_cny: number;
  /** 缓存命中时省下的原始费用（人民币）；未命中/无缓存时缺省 */
  saved_cny?: number;
  cached: boolean;
  need: SearchNeedInfo;
  results: MergedResult[];
}

export interface ProviderTestResult {
  id: string;
  ok: boolean;
  /** 从发起请求到拿到结论的耗时；本地前置检查失败时为 0 */
  ms: number;
  kind?: ErrorKind | 'no_key' | 'not_found' | 'request_failed';
  message?: string;
  results: number;
  cost_cny: number;
}

/**
 * 哪些失败值得「换一把 key 再试」。
 * 只有这三类是「这把 key 自己的问题」；超时 / 网络 / 结构错误换 key 不会变好，
 * 反而会把整池 key 一起打进冷却，让一次网络抖动变成整条引擎停摆。
 */
const KEY_SPECIFIC_FAILURES = new Set(['auth', 'quota', 'rate_limit']);

/** 探活用的查询：稳定、两种语言各一条，能出结果就说明 key 和出口都是通的 */
const PROBE_QUERY: Record<'zh' | 'en', string> = {
  zh: '今天的金价',
  en: 'open source license comparison',
};

export interface SearchEngineDeps {
  getConfig(): Config;
  getProviders(): ProviderRuntime[];
  network(): Promise<NetworkState>;
  ledger: QuotaLedger;
  health: HealthRegistry;
  cache: DiskCache<SearchResponse>;
  metrics: Metrics;
  logs?: RingLog;
  /** 持久化统计（30 天用量/热力图）；测试可不传 */
  stats?: StatsStore;
}

function forcedVector(lang: 'zh' | 'en'): LangVector {
  return lang === 'zh'
    ? { zh: 1, en: 0, primary: 'zh' }
    : { zh: 0, en: 1, primary: 'en' };
}

function classify(err: unknown): { kind: ErrorKind; message: string; retryAfterMs?: number } {
  if (err instanceof ProviderError) {
    return {
      kind: err.kind,
      // 构造处已打码，这里再兜一层：旧对象/子类/手工篡改的 message 也能安全外发
      message: redactSecrets(err.message),
      ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
    };
  }
  if (isAbortError(err)) return { kind: 'transient', message: 'timeout' };
  // 普通 Error 的 message 也可能带上游 JSON 片段或 URL 里的 key，进 warnings 前先打码
  const message = redactSecrets(err instanceof Error ? err.message : String(err));
  return { kind: 'network', message };
}

export class SearchEngine {
  /** 同一查询的并发请求共用一次扇出：否则 N 个 agent 同时问同一件事就买 N 份结果 */
  private readonly inflightSearches = new Map<string, Promise<SearchResponse>>();

  constructor(private readonly deps: SearchEngineDeps) {}

  async search(req: SearchRequest): Promise<SearchResponse> {
    // 键用「查询本身」的粗粒度组合，不含网络状态与配置：同一瞬间的相同查询，
    // 出口与策略不会差到需要分开扇出。精确到配置的键由缓存层负责。
    const key = JSON.stringify([
      req.query,
      req.lang ?? null,
      req.maxResults,
      req.freshness ?? null,
      req.after ?? null,
      req.days ?? null,
      req.includeDomains ?? null,
      req.excludeDomains ?? null,
      req.providers ?? null,
      req.prefer ?? null,
      req.maxProviders ?? null,
      req.weightPreset ?? null,
      req.weights ?? null,
      req.need ?? null,
    ]);

    const inflight = this.inflightSearches.get(key);
    if (inflight) {
      const waitStart = Date.now();
      const shared = await inflight;
      // 计入合并：这条不算一次真实的扇出，但确实是一次请求
      this.deps.metrics.recordSearch({ coalesced: true, degraded: shared.degraded });
      // 付款只发生过一次；日志这条若照抄 cost，面板按日志求和的花费会随并发翻倍
      this.log(req, { ...shared, cost_cny: 0 }, waitStart, false);
      return { ...shared };
    }

    const task = this.searchUncached(req);
    this.inflightSearches.set(key, task);
    try {
      return await task;
    } finally {
      // 无论成功还是抛错都要摘掉，否则后续相同查询会永远等在同一个死 promise 上
      this.inflightSearches.delete(key);
    }
  }

  private async searchUncached(req: SearchRequest): Promise<SearchResponse> {
    const startedAt = Date.now();
    /** 请求链路各阶段耗时（给监控页瀑布图；start 相对请求开始毫秒） */
    const spans: CallLogSpan[] = [];
    /** 记录一个阶段耗时：输入 stage/label/阶段起点/状态；输出无。 */
    const markSpan = (
      stage: string,
      label: string,
      start: number,
      status: CallLogSpan['status'] = 'ok',
    ): void => {
      const now = Date.now();
      spans.push({
        stage,
        label,
        start: Math.max(0, start - startedAt),
        dur: Math.max(0, now - start),
        status,
      });
    };
    // 别的进程（stdio 子进程）可能刚花过钱：路由判断之前先同步一次账本，
    // 否则总闸只看得见本进程的消耗，两个进程会各自放行最后一份额度
    this.deps.ledger.refresh();
    const cfg = this.deps.getConfig();
    const q = req.lang ? forcedVector(req.lang) : langVector(req.query);
    const probeStart = Date.now();
    const net = await this.deps.network();
    markSpan(
      'probe',
      `双路出口探测 (CN ${net.direct ? '✓' : '✗'} / PROXY ${net.proxy ? '✓' : '✗'})`,
      probeStart,
    );

    const runtime = this.deps.getProviders();
    const byId = new Map(runtime.map((r) => [r.provider.id, r]));
    const enabled = runtime.filter((r) => r.enabled).map((r) => r.provider);
    // 路由只看得到启用的引擎，所以「有这个引擎但被关掉了」会退化成 unknown_provider。
    // 模型据此会反复重试一个缺 key 的引擎，得把两者分开
    const disabledIds = new Set(runtime.filter((r) => !r.enabled).map((r) => r.provider.id));

    // 需求类型层：先判「找工具 / 对比 / 排障 / 教程 / 学术 / 新闻 / 事实」，
    // 它只给软偏好（融合权重、是否弱化跨站合并、是否带社区速览），不改变引擎语言/出口路由
    const need = detectQueryNeed(req.query, req.need);
    // 本次生效的权重 / 并发数 / 优先引擎：请求参数优先，否则用配置里的个人偏好。
    // 需求层权重只在一处让位：请求显式传了 weights / weight_preset，或用户在配置里
    // 明确选了非 balanced 的预设（custom 也算明确选择）——尊重用户设定，不静默覆盖
    const explicitRequestWeights = Boolean(req.weights || req.weightPreset);
    const configIsDefaultBalanced =
      !cfg.routing.weightPreset || cfg.routing.weightPreset === 'balanced';
    const needWeightsApply =
      !explicitRequestWeights && Boolean(need.weights) && configIsDefaultBalanced;
    const effectiveWeights = needWeightsApply
      ? { ...need.weights! }
      : resolveRequestWeights(cfg.routing, {
          ...(req.weightPreset ? { weightPreset: req.weightPreset } : {}),
          ...(req.weights ? { weights: req.weights } : {}),
        });
    const weightsSource: SearchNeedInfo['weights_source'] = explicitRequestWeights
      ? 'request'
      : needWeightsApply
        ? 'need'
        : 'config';
    const configuredWeights = effectiveRoutingWeights(cfg.routing);
    const maxProviders = clampMaxProviders(
      req.maxProviders,
      cfg.policy.budget.perSearchMaxProviders,
    );
    const preferIds =
      req.prefer && req.prefer.length > 0 ? req.prefer : (cfg.routing.prefer ?? []);

    // 带时间条件时让「能过滤」的引擎优先（只做同分加权，不删候选）
    const hasTime = Boolean(req.freshness || req.after || req.days);
    const routeStart = Date.now();
    const route = routeProviders(
      enabled,
      q,
      net,
      {
        ...(req.providers ? { selectedIds: req.providers } : {}),
        ...(preferIds.length > 0 ? { preferIds } : {}),
        maxProviders,
        secondaryPick: cfg.routing.secondaryPick,
        policy: cfg.policy.mode,
        networkMode: cfg.network.mode,
        ...(hasTime ? { preferTimeCapable: true } : {}),
      },
      {
        quotaAllows: (id) => {
          const rt = byId.get(id);
          if (!rt) return false;
          // keyless 走的是匿名额度，跟这个引擎的月度 key 额度不是一本账：
          // 用 key 额度去拦匿名档，等于「key 用完了连免费档一起关掉」
          if (this.deps.ledger.canCall(id, this.quotaFor(rt))) return true;
          // key 额度打满时，只要还有匿名档就让引擎留下——
          // 派发层会自动降到无 key 调用。这正是 tavily 400/400 那种情况
          return this.keylessFallbackAllowed(rt);
        },
        inCooldown: (id) => {
          const rt = byId.get(id);
          // 所有 key 都冷却时，只要引擎还有匿名档，就交给派发层降级，
          // 不能在路由层直接判死——否则「key 全坏」会连带丢掉匿名档
          if (rt && this.keylessFallbackAllowed(rt) && !this.deps.health.providerWideCooldown(id)) {
            return false;
          }
          return this.deps.health.inCooldown(id);
        },
        budgetExhausted: () => this.deps.ledger.budgetExhausted(),
      },
    );
    markSpan(
      'route',
      `路由筛选：选中 ${route.chosen.length} 个引擎${route.skipped.length ? `，跳过 ${route.skipped.length}` : ''}`,
      routeStart,
    );

    const cacheKey = DiskCache.keyOf({
      q: req.query,
      lang: q.primary,
      weights: [q.zh.toFixed(3), q.en.toFixed(3)],
      providers: req.providers ?? null,
      max: req.maxResults,
      freshness: req.freshness ?? null,
      after: req.after ?? null,
      days: req.days ?? null,
      include: req.includeDomains ?? null,
      exclude: req.excludeDomains ?? null,
      net: { direct: net.direct, proxy: net.proxy, proxies: net.proxies ?? null },
      // 输出相关的配置也要进键：否则面板改了策略或权重之后，
      // 最长 ttlSec 内仍在返回用旧配置算出来的融合结果。
      // 这里用「本次实际生效的权重/并发/优先序」而不是配置原值：
      // 同一条 query 传 fresh 预设与 balanced 预设不能互相命中缓存
      policy: cfg.policy.mode,
      routing: {
        weights: [
          effectiveWeights.rank,
          effectiveWeights.consensus,
          effectiveWeights.trust,
          effectiveWeights.freshness,
        ],
        preset: req.weightPreset ?? cfg.routing.weightPreset ?? null,
        secondaryPick: cfg.routing.secondaryPick,
        maxProviders,
        prefer: preferIds,
        need: need.type,
        keepAlternatives: need.keepAlternatives,
        // 配置默认权重也进键：自定义权重 + 预设名相同但底层配置不同时别串缓存
        configuredWeights: [
          configuredWeights.rank,
          configuredWeights.consensus,
          configuredWeights.trust,
          configuredWeights.freshness,
        ],
      },
      enabled: enabled.map((p) => p.id).sort(),
    });

    const cacheStart = Date.now();
    const cached = this.deps.cache.get(cacheKey);
    if (cached) {
      markSpan('cache', `缓存查重 (ttl=${cfg.cache.ttlSec}s) HIT`, cacheStart, 'hit');
      this.deps.metrics.recordSearch({ cached: true, degraded: cached.degraded });
      // 命中不再花上游的钱：cost_cny 归零，另给 saved_cny 记原本会花的钱。
      // 否则响应/日志里的 cost 会和真实账本口径分叉，30 天成本与节省额都会重复计。
      const saved = cached.cost_cny;
      const hit: SearchResponse = {
        ...cached,
        cached: true,
        cost_cny: 0,
        ...(saved > 0 ? { saved_cny: saved } : {}),
      };
      this.log(req, hit, startedAt, true, spans);
      this.deps.stats?.record({
        at: Date.now(),
        cacheHit: true,
        savedCny: saved,
        costCny: 0,
        paid: false,
        latencyMs: Date.now() - startedAt,
        error: hit.degraded,
        resultCount: hit.results.length,
        degraded: hit.degraded,
      });
      return hit;
    }
    markSpan('cache', `缓存查重 (ttl=${cfg.cache.ttlSec}s) MISS`, cacheStart, 'miss');

    const query: SearchQuery = {
      query: req.query,
      maxResults: req.maxResults,
      ...(req.freshness ? { freshness: req.freshness } : {}),
      ...(req.after ? { after: req.after } : {}),
      ...(req.days !== undefined ? { days: req.days } : {}),
      ...(req.includeDomains?.length ? { includeDomains: req.includeDomains } : {}),
      ...(req.excludeDomains?.length ? { excludeDomains: req.excludeDomains } : {}),
      ...(q.primary ? { lang: q.primary } : {}),
    };

    const timeoutMs = cfg.policy.budget.timeoutMs;
    const warnings: string[] = [];
    const used: string[] = [];
    const failed: string[] = [];
    let cost = 0;

    // 路由通过只说明「此刻看起来能打」。真正派发前还要占一次额度：
    // 检查与记账之间隔着一次网络往返，并发搜索会在同一个窗口里一起通过检查，
    // 再一起记账把总闸挤爆
    const estimateOf = (id: string): number => {
      const rt = byId.get(id);
      const p = rt?.provider;
      const quota = rt ? this.quotaFor(rt) : undefined;
      if (!p || quota?.kind !== 'paid') return 0;
      try {
        // 适配器算价抛错不该连累整次搜索：按 0 估，实际花费仍以 record 为准
        return p.estimateCostCny?.(rt.config) ?? quota.unitPriceCny ?? 0;
      } catch {
        return quota.unitPriceCny ?? 0;
      }
    };

    const chosen: Provider[] = [];
    const reservedCost = new Map<string, number>();
    /** 真正在账本里占过额度的 provider；只有这些才需要 settle */
    const reservedIds = new Set<string>();
    /** 这个引擎本轮还能不能动用 key；额度打满降级到匿名档时置 false */
    const allowKeysById = new Map<string, boolean>();
    const reserveDenied: { id: string; reason: SkipReason }[] = [];
    for (const p of route.chosen) {
      const cost = estimateOf(p.id);
      const rt = byId.get(p.id);
      const quota = rt ? this.quotaFor(rt) : p.quota;
      const canUseKey = rt ? this.deps.ledger.canCall(p.id, quota) : true;
      // 额度打满但引擎有匿名档时，预占也不该按 key 额度拦：
      // 否则路由放行了，预占这一关又把它报成 quota_exhausted（实测踩过）
      const reserveQuota =
        rt && !canUseKey && this.keylessFallbackAllowed(rt) ? undefined : quota;
      const verdict = this.deps.ledger.reserve(p.id, reserveQuota, cost);
      if (verdict === true) {
        chosen.push(p);
        reservedCost.set(p.id, cost);
        // quota 为 undefined 时 reserve 不加在途计数，结算也必须跳过
        if (reserveQuota !== undefined) reservedIds.add(p.id);
        allowKeysById.set(p.id, canUseKey);
      } else {
        reserveDenied.push({ id: p.id, reason: verdict });
      }
    }

    const settled = await Promise.allSettled(
      chosen.map(async (p): Promise<ProviderBatch | null> => {
        const rt = byId.get(p.id);
        const held = reservedCost.get(p.id) ?? 0;
        if (!rt) {
          this.deps.ledger.settle(p.id, held);
          return null;
        }

        const providerStart = Date.now();
        const egressLabel = typeof p.egress === 'string' ? p.egress : 'proxy';
        const localWarnings: string[] = [];
        try {
          const outcome = await this.runProvider(rt, query, timeoutMs, cfg, localWarnings, {
            // 额度打满时不用再拿 key 去撞一次 402：直接进匿名档
            allowKeys: allowKeysById.get(p.id) ?? true,
          });
          markSpan('upstream', `${p.id} (${egressLabel})`, providerStart);
          const results = outcome.results;
          this.deps.metrics.recordProvider(p.id, true, Date.now() - providerStart);
          this.deps.health.recordSuccess(p.id);
          // 降级到匿名档的那次调用没花 key 的额度，也不该按付费价记账
          const actualCost = outcome.keyless ? 0 : held;
          this.deps.ledger.record(
            p.id,
            outcome.keyless ? undefined : this.quotaFor(rt),
            { costCny: actualCost, units: 1 },
          );
          used.push(p.id);
          cost += actualCost;
          return {
            provider: p.id,
            trust: p.trust,
            relevance: route.scoreById[p.id] ?? 1,
            results,
          };
        } catch (err) {
          markSpan('upstream', `${p.id} (${egressLabel}) 失败`, providerStart, 'fail');
          const info = classify(err);
          this.deps.metrics.recordProvider(p.id, false, Date.now() - providerStart);
          this.deps.health.recordFailure(p.id, info.kind, info.message, info.retryAfterMs);
          // classifyHttp 的错误消息自带 `引擎: ` 前缀，别再加一层变成 "tavily: tavily: 429"
          warnings.push(
            info.message.startsWith(`${p.id}: `) ? info.message : `${p.id}: ${info.message}`,
          );
          failed.push(p.id);
          return null;
        } finally {
          if (reservedIds.has(p.id)) this.deps.ledger.settle(p.id, held);
          // 引擎自报的非致命问题（如某个子引擎不可用）也要让模型看见
          for (const message of localWarnings) warnings.push(`${p.id}: ${redactSecrets(message)}`);
        }
      }),
    );

    const batches: ProviderBatch[] = [];
    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value) batches.push(item.value);
    }

    const mergeStart = Date.now();
    const rawCount = batches.reduce((n, b) => n + b.results.length, 0);
    const results = mergeResults(batches, effectiveWeights, req.maxResults, {
      keepAlternatives: need.keepAlternatives,
    });
    markSpan('merge', `URL 归一化去重与融合 (${rawCount}→${results.length})`, mergeStart);

    const degradedReasons: string[] = [];
    if (chosen.length < 2) degradedReasons.push('candidate_pool_lt_2');
    for (const id of failed) degradedReasons.push(`provider_failed:${id}`);
    if (results.length < Math.ceil(req.maxResults / 2)) degradedReasons.push('few_results');
    // direct-only 是用户自己选的出口，境外引擎缺席不是故障，别让模型去查梯子
    if (
      cfg.network.mode === 'auto' &&
      route.offshoreBlocked > 0 &&
      !chosen.some((p) => p.egress !== 'cn')
    ) {
      degradedReasons.push('offshore_engines_unreachable');
    }
    if (route.fallback) degradedReasons.push('route_fallback');
    // 总闸断了要显式说出来：否则模型只看到结果变少，会误以为是它的问题
    if (
      route.skipped.some((s) => s.reason === 'budget_exhausted') ||
      reserveDenied.some((s) => s.reason === 'budget_exhausted')
    ) {
      degradedReasons.push('paid_budget_exhausted');
    }

    const skipped = [
      ...route.skipped.map((s) =>
        s.reason === 'unknown_provider' && disabledIds.has(s.id)
          ? { id: s.id, reason: 'disabled' as const }
          : s,
      ),
      ...reserveDenied,
    ];
    // 跳过原因的分布是最能说明「为什么结果变少」的指标
    for (const s of skipped) this.deps.metrics.recordSkip(s.reason);
    // 只把有信息量的跳过（冷却/额度/不通/预算/必须付费等）进瀑布；not_selected/disabled 是常态噪声
    for (const s of skipped.filter(
      (x) => x.reason !== 'not_selected' && x.reason !== 'disabled',
    ).slice(0, 6)) {
      spans.push({
        stage: 'fail',
        label: `${s.id} 跳过：${s.reason}`,
        start: Math.max(0, Date.now() - startedAt),
        dur: 0,
        status: 'skip',
      });
    }

    const response: SearchResponse = {
      query: req.query,
      lang: { primary: q.primary, weights: { zh: q.zh, en: q.en } },
      // 自定义代理的键可能是带 user:pass 的原始 URL；响应会进模型上下文与缓存
      network: redactedNetwork(net),
      // 并发回调 push 的顺序不稳定，排一下：相同的查询要给出相同的输出，
      // 否则这份数组还会被原样写进缓存
      providers_used: [...used].sort(),
      providers_skipped: skipped,
      degraded: degradedReasons.length > 0,
      degraded_reasons: degradedReasons,
      warnings,
      cost_cny: Math.round(cost * 10_000) / 10_000,
      cached: false,
      need: {
        type: need.type,
        label: need.label,
        keywords: need.keywords,
        weights_source: weightsSource,
      },
      results,
    };

    // 缓存写入策略（按降级原因分档）：
    // - 未选中引擎的 cooldown/quota_exhausted 跳过不阻断缓存（否则现网几乎每次都写不进去）；
    // - 预算撞闸 paid_budget_exhausted 不写（钱的状态不由缓存决定，解除后要重新取数）；
    // - 有选中引擎失败（provider_failed:*）但仍有结果：写短 TTL（60s），
    //   既不让失败的引擎把缓存拖死，也不把缺一份来源的结果固化 10 分钟；
    // - 所有选中引擎全军覆没（0 结果）不写。
    const budgetBlocked = degradedReasons.includes('paid_budget_exhausted');
    const partialFailure = degradedReasons.some((r) => r.startsWith('provider_failed:'));
    let cacheTtlOverride: number | undefined;
    let shouldCache = !budgetBlocked;
    if (partialFailure) {
      if (results.length === 0) shouldCache = false;
      else cacheTtlOverride = 60;
    }
    const finishStart = Date.now();
    if (shouldCache) this.deps.cache.set(cacheKey, response, cacheTtlOverride);
    this.deps.metrics.recordSearch({ degraded: response.degraded });
    markSpan('billing', '记账并写入日志', finishStart);
    this.log(req, response, startedAt, false, spans);
    const paidUsed = [...used].some((id) => {
      const rt = byId.get(id);
      return rt ? this.quotaFor(rt)?.kind === 'paid' : false;
    });
    this.deps.stats?.record({
      at: Date.now(),
      cacheHit: false,
      savedCny: 0,
      costCny: response.cost_cny,
      paid: paidUsed,
      latencyMs: Date.now() - startedAt,
      error: response.degraded,
      resultCount: results.length,
      degraded: response.degraded,
    });
    return response;
  }

  /**
   * 对单个引擎打一条最小查询，只回通不通。
   * 不走路由、额度、冷却任何一关——用户是明确要验证这一个引擎，
   * 被 free-only 或冷却挡掉就失去了意义。
   */
  async testProvider(id: string, queryOverride?: string, keyOverride?: string): Promise<ProviderTestResult> {
    const startedAt = Date.now();
    const rt = this.deps.getProviders().find((r) => r.provider.id === id);
    if (!rt) {
      return { id, ok: false, ms: 0, kind: 'not_found', message: '没有这个引擎', results: 0, cost_cny: 0 };
    }
    // keyMode 缺省按 keyed 处理（旧运行态不带这个字段）
    const keyless = rt.keyMode === 'keyless';
    // 空串 / 纯空白与「没传」同义：http 层虽已归一化，直接调用方仍可能传 ''，
    // 用 ?? 会把配置里可用的 key 顶掉，探测于是误报鉴权失败
    const overrideKey =
      typeof keyOverride === 'string' && keyOverride.trim() !== ''
        ? keyOverride.trim()
        : undefined;
    // 探活也要避开正在冷却的 key：之前固定取 keys[0]，key1 刚 401 进冷却、
    // 真实搜索已轮到 key2，面板却仍报 auth 失败
    // 面板可能刚改过还没保存的 key：优先用调用方传来的，其次挑没在冷却的
    const probeKey = keyless
      ? undefined
      : (overrideKey ?? this.pickKey(rt, new Set()) ?? rt.keys?.[0] ?? rt.key);
    // keyless 档不需要 key，所以「未配置 key」只在真的走 keyed 时才算错误
    if (rt.provider.requiresKey && !keyless && probeKey === undefined) {
      return { id, ok: false, ms: 0, kind: 'no_key', message: '未配置 key', results: 0, cost_cny: 0 };
    }
    // 探活刻意绕过路由 / 引擎额度 / 冷却（用户就是要单独验这一个），但总闸管的是钱：
    // 一个面板按钮不该能绕过它，否则撞线之后还能继续花
    // free-only 下付费引擎本来就不该被探测——否则面板会在不花钱的配置里偷偷计费
    if (this.quotaFor(rt)?.kind === 'paid' && this.deps.getConfig().policy.mode === 'free-only') {
      return {
        id,
        ok: false,
        ms: 0,
        kind: 'quota',
        message: '当前是 free-only 策略，付费引擎不参与探测',
        results: 0,
        cost_cny: 0,
      };
    }
    if (this.quotaFor(rt)?.kind === 'paid' && this.deps.ledger.budgetExhausted()) {
      return {
        id,
        ok: false,
        ms: 0,
        kind: 'quota',
        message: '付费闸门已断（月限额或累计总闸），付费引擎暂停（调高对应额度后才能再探测）',
        results: 0,
        cost_cny: 0,
      };
    }

    const p = rt.provider;
    const cfg = this.deps.getConfig();
    const lang = LEVEL_VALUE[p.lang.zh] >= LEVEL_VALUE[p.lang.en] ? 'zh' : 'en';
    const query: SearchQuery = {
      query: queryOverride?.trim() || PROBE_QUERY[lang],
      maxResults: 3,
      lang,
    };
    const timeoutMs = cfg.policy.budget.timeoutMs;
    const warnings: string[] = [];

    try {
      const results = await p.search(query, {
        ...(probeKey ? { key: probeKey } : {}),
        timeoutMs,
        config: rt.config,
        http: makeHttp(p.egress, cfg.network.proxyUrl, timeoutMs),
        warn: (message: string) => warnings.push(message),
      });
      const quota = this.quotaFor(rt);
      const cost =
        quota?.kind === 'paid'
          ? (p.estimateCostCny?.(rt.config) ?? quota.unitPriceCny ?? 0)
          : 0;
      this.deps.ledger.record(p.id, quota, { costCny: cost, units: 1 });
      // 测通了顺手解掉冷却：最常见的场景就是 key 贴错撞了 401，
      // 改对之后不该再让用户干等一小时
      this.deps.health.recordSuccess(p.id);
      // 单 key 引擎的冷却挂在 key 指纹上；只清引擎级的话，面板探测成功也解不开它
      if (probeKey !== undefined) this.deps.health.recordSuccess(p.id, probeKey);
      return {
        id,
        ok: true,
        ms: Date.now() - startedAt,
        results: results.length,
        cost_cny: cost,
        ...(warnings.length ? { message: redactSecrets(warnings.join('；')) } : {}),
      };
    } catch (err) {
      const info = classify(err);
      // 故意不记 health：一次测试失败不该让引擎进冷却，
      // 真正的失败由随后的搜索去记，否则改好 key 反而被自己罚站
      return {
        id,
        ok: false,
        ms: Date.now() - startedAt,
        kind: info.kind,
        message: info.message,
        results: 0,
        cost_cny: 0,
      };
    }
  }

  private log(
    req: SearchRequest,
    res: SearchResponse,
    startedAt: number,
    cached: boolean,
    spans: CallLogSpan[] = [],
  ): void {
    const now = Date.now();
    this.deps.logs?.push({
      id: `tr_${randomBytes(3).toString('hex')}`,
      tool: 'super_search',
      at: now,
      query: req.query,
      lang: res.lang.primary,
      used: res.providers_used,
      skipped: res.providers_skipped,
      cost: res.cost_cny,
      ...(res.saved_cny ? { savedCost: res.saved_cny } : {}),
      ms: now - startedAt,
      degraded: res.degraded_reasons,
      cached,
      status: 200,
      results: res.results.length,
      ...(currentActorName() ? { keyName: currentActorName() } : {}),
      spans: [...spans].sort((a, b) => a.start - b.start || a.dur - b.dur),
    });
  }

  /**
   * 调一个引擎，必要时在它自己的 key 池里轮转。
   *
   * 输入：运行态（含 keys / keyMode）、查询、超时、配置，以及用于收集
   * 非致命提示的数组（会拼进 super_search 的 warnings）。
   * 输出：该引擎的结果数组。所有 key 都失败时抛出最后一个错误。
   *
   * 为什么要在这里轮转而不是在适配器里：适配器只看见一把 key，
   * 它既不知道这把是不是刚被 429 冻住，也不知道下一把是谁。
   */
  private async runProvider(
    rt: ProviderRuntime,
    query: SearchQuery,
    timeoutMs: number,
    cfg: Config,
    localWarnings: string[],
    opts: { allowKeys: boolean } = { allowKeys: true },
  ): Promise<{ results: RawResult[]; keyless: boolean }> {
    const p = rt.provider;
    const buildCtx = (key: string | undefined): ProviderCtx => ({
      ...(key ? { key } : {}),
      timeoutMs,
      config: rt.config,
      http: makeHttp(p.egress, cfg.network.proxyUrl, timeoutMs),
      warn: (message: string) => localWarnings.push(message),
    });

    // 旧运行态只给 key、不给 keys：当成只有一把 key 的池子。
    // allowKeys=false 表示这个引擎的 key 额度已经打满，不该再去撞一次 402
    const keys = opts.allowKeys ? (rt.keys ?? (rt.key ? [rt.key] : [])) : [];
    // 匿名档 / 本来就不要 key 的引擎：一次调用，没有可轮转的东西
    if (rt.keyMode === 'keyless' || keys.length === 0) {
      // 既没 key、也没匿名档的引擎不该被悄悄放出去（正常路由已经拦过，
      // 这里是给直接调用方兜底）
      if (rt.provider.requiresKey && rt.keyMode !== 'keyless' && !this.keylessFallbackAllowed(rt)) {
        throw new ProviderError('quota', `${p.id}: key 额度已用尽且没有匿名档`);
      }
      return {
        results: await p.search(query, buildCtx(undefined)),
        // allowKeys=false 说明这次是「key 打满降级」，记账时不能算进 key 额度
        keyless: rt.keyMode === 'keyless' || !opts.allowKeys,
      };
    }

    const tried = new Set<string>();
    let lastError: unknown;
    for (let attempt = 0; attempt < keys.length; attempt += 1) {
      const key = this.pickKey(rt, tried);
      if (key === undefined) break;
      tried.add(keyFingerprint(key));
      try {
        const results = await p.search(query, buildCtx(key));
        // 成功就解掉这把 key 自己的冷却；provider 级别的由外层统一清
        this.deps.health.recordSuccess(p.id, key);
        return { results, keyless: false };
      } catch (err) {
        const info = classify(err);
        // 只有「这一把 key 的问题」才值得换下一把。超时 / 网络 / 结构错误换 key
        // 不会变好，反而会把整池 key 一起打进冷却
        if (!KEY_SPECIFIC_FAILURES.has(info.kind)) throw err;
        this.deps.health.recordFailure(p.id, info.kind, info.message, info.retryAfterMs, key);
        lastError = err;
        if (tried.size < keys.length) {
          localWarnings.push(`第 ${tried.size} 把 key 失败（${info.kind}），已切换下一把`);
        }
      }
    }

    // 所有 key 都不行（冷却 / 额度打满 / 全部无效）时，还有匿名档就降级再试一次。
    // 这一条正是「tavily 400/400 打满」的出口：key 用完了不等于引擎消失。
    if (this.keylessFallbackAllowed(rt)) {
      localWarnings.push('所有 key 不可用，已降级到匿名档');
      return { results: await p.search(query, buildCtx(undefined)), keyless: true };
    }
    throw lastError ?? new ProviderError('auth', `${p.id}: 所有 key 都在冷却`);
  }

  /**
   * 这个引擎在当前配置下允许「key 用尽后自动降级到匿名档」吗？
   * 只有声明了 keyless 且没被配置成 off 的引擎可以。
   */
  private keylessFallbackAllowed(rt: ProviderRuntime): boolean {
    if (rt.provider.keyless === undefined) return false;
    return rt.config.keyless !== 'off';
  }

  /** 挑一把「本轮没试过、也不在冷却」的 key；没有就返回 undefined */
  private pickKey(rt: ProviderRuntime, tried: Set<string>): string | undefined {
    for (const key of rt.keys ?? (rt.key ? [rt.key] : [])) {
      if (tried.has(keyFingerprint(key))) continue;
      if (this.deps.health.keyInCooldown(rt.provider.id, key)) continue;
      return key;
    }
    return undefined;
  }

  /**
   * keyless 档不占该引擎的 key 额度：匿名额度和月度额度是两本账。
   * 传 undefined 给账本 = 这次调用既不算 key 用量、也不受月度上限约束
   * （仍会记一次 dayCalls，方便看今天打了多少匿名请求）。
   */
  private quotaFor(rt: ProviderRuntime): ProviderQuota | undefined {
    return rt.keyMode === 'keyless' ? undefined : rt.provider.quota;
  }


}

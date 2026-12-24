import type { Egress, ProviderQuota, RoutableProvider } from '../../../core/route.js';
import type { LangScore } from '../../../core/lang.js';
import { ProviderError } from '../../../core/errors.js';

export type Freshness = 'day' | 'week' | 'month' | 'year';

export interface SearchQuery {
  query: string;
  maxResults: number;
  lang?: 'zh' | 'en';
  /**
   * 粗档时间过滤（旧口径，保留兼容）。
   * 与 after / days 同时存在时，适配器优先用 after / days —— 它们的语义更精确。
   */
  freshness?: Freshness;
  /** 只保留该 ISO 日期（含当天）之后发布的结果 */
  after?: string;
  /** 只保留最近 N 天内发布的结果 */
  days?: number;
  includeDomains?: string[];
  excludeDomains?: string[];
}

/**
 * 把 after / days 折算成最接近的固定档。
 * 为什么是近似而不是精确：多数引擎只认 day/week/month/year 四档，
 * 传一个它不认识的窗口不如退到最近档位，至少过滤还在生效。
 */
export function bucketForDays(days: number): Freshness {
  if (days <= 2) return 'day';
  if (days <= 14) return 'week';
  if (days <= 90) return 'month';
  return 'year';
}

/** 统一取「这个查询该用哪个固定档」：精确字段优先，否则用旧的 freshness */
export function effectiveBucket(q: SearchQuery): Freshness | undefined {
  if (q.days !== undefined) return bucketForDays(q.days);
  return q.freshness;
}

/** ISO 日期（N 天前，UTC）；引擎要 startPublishedDate 这类字段时用 */
export function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

/** 固定档折算成天数：给「精确日期」引擎用，把粗档也变成可传的 ISO 日期 */
export function daysForBucket(bucket: Freshness): number {
  return bucket === 'day' ? 1 : bucket === 'week' ? 7 : bucket === 'month' ? 30 : 365;
}

export interface RawResult {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
  /** 在该 provider 返回结果里的 0-based 名次 */
  rank: number;
}

export interface FetchedLink {
  text: string;
  href: string;
}

export interface FetchedPage {
  url: string;
  title?: string;
  text: string;
  links?: FetchedLink[];
  /** 实际用的抽取方式，便于排查 */
  via: string;
}

export interface HttpResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export interface HttpInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /**
   * 只给解析中间页跳转链接用：'manual' 表示不跟随跳转、把 3xx 原样返回。
   * 为什么不加 'follow'：默认行为已经同源跟随；跨源跳转必须显式拿 Location 自己判，
   * 不能让 makeHttp 把自定义凭证头带到别的域名去。
   */
  redirect?: 'manual';
}

export type HttpFn = (url: string, init?: HttpInit) => Promise<HttpResponse>;

export interface ProviderCtx {
  key?: string;
  timeoutMs: number;
  config: Record<string, unknown>;
  /** 已按该 provider 的 egress 绑好 dispatcher */
  http: HttpFn;
  /** 可选：把非致命问题报给上层，最终出现在 super_search 的 warnings 里 */
  warn?(message: string): void;
}

export interface ProviderDetail {
  name: string;
  note?: string;
}

export interface Provider extends RoutableProvider {
  label: string;
  kind: 'rest' | 'mcp-http';
  /** 没有 key 的引擎（如 FreeSearch）默认可启用 */
  requiresKey: boolean;
  /**
   * 无 key 时的匿名档。有它就说明这个引擎「没 key 也能跑」——
   * 注册层据此把它从「缺 key 即禁用」改成「缺 key 走 keyless」。
   */
  keyless?: { label: string; note?: string };
  /** 时间过滤能力：exact=能精确到某天，approx=只能按档位，缺省=不支持 */
  supportsTime?: 'exact' | 'approx';
  /** 缺省是否启用；缺省 true。FreeSearch 的单引擎档注册为 false */
  defaultEnabled?: boolean;
  lang: LangScore;
  egress: Egress;
  quota?: ProviderQuota;
  /** 申请 key 的控制台地址，面板里直接给出入口 */
  signup?: string;
  /** 面板展开后显示的内部构成：子引擎、远程端点之类 */
  details?: ProviderDetail[];
  /** 单次调用预估成本（人民币）；不填则用 quota.unitPriceCny */
  estimateCostCny?(config: Record<string, unknown>): number;
  search(q: SearchQuery, ctx: ProviderCtx): Promise<RawResult[]>;
}

export function requireKey(providerId: string, ctx: ProviderCtx): string {
  if (!ctx.key) {
    throw new ProviderError('auth', `${providerId}: missing api key`);
  }
  return ctx.key;
}

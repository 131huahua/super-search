import { ProviderError } from '../../../core/errors.js';
import type { ProviderCtx, RawResult, SearchQuery } from './types.js';

/**
 * 查询里的过滤条件各家支持程度差很多。不支持就明说，
 * 否则模型以为 exclude_domains 生效了，拿回来的结果里还带着被排除的域名。
 */
export function warnUnsupported(
  q: SearchQuery,
  ctx: ProviderCtx,
  supported: {
    include?: boolean;
    exclude?: boolean;
    /** 支持 day/week/month/year 这类粗档 */
    freshness?: boolean;
    /** 支持「某日期之后」的精确过滤 */
    after?: boolean;
    /** 支持「最近 N 天」的精确过滤 */
    days?: boolean;
    includeOnlyFirst?: boolean;
  },
): void {
  const missing: string[] = [];
  if (q.includeDomains?.length && !supported.include) missing.push('include_domains');
  if (q.excludeDomains?.length && !supported.exclude) missing.push('exclude_domains');
  if (q.freshness && !supported.freshness) missing.push('freshness');
  // after / days 是精确口径，和粗档分开报：只支持档位的引擎对它们只能近似
  if (q.after !== undefined && !supported.after) missing.push('after');
  if (q.days !== undefined && !supported.days) missing.push('days');
  if (missing.length > 0) ctx.warn?.(`不支持 ${missing.join(' / ')}，已忽略`);

  if (supported.includeOnlyFirst && (q.includeDomains?.length ?? 0) > 1) {
    ctx.warn?.('只应用了第一个 include_domains，其余被忽略');
  }
}

export function parseJson<T>(provider: string, body: string): T {
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new ProviderError('schema', `${provider}: 返回的不是合法 JSON`);
  }
}

export function clip(text: string | null | undefined, max = 600): string {
  if (!text) return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export interface DraftResult {
  title?: string | null;
  url?: string | null;
  snippet?: string | null;
  publishedAt?: string | null;
}

export function toRanked(items: DraftResult[], limit: number): RawResult[] {
  const out: RawResult[] = [];
  for (const item of items) {
    const url = item.url?.trim();
    if (!url) continue;
    out.push({
      title: clip(item.title, 200) || url,
      url,
      snippet: clip(item.snippet),
      ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
      rank: out.length,
    });
    if (out.length >= limit) break;
  }
  return out;
}

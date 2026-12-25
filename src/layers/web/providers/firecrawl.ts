import { classifyHttp, ProviderError } from '../../../core/errors.js';
import { parseJson, toRanked, warnUnsupported } from './helpers.js';
import { bucketForDays, type Provider } from './types.js';

/**
 * Firecrawl /v2/search 的响应有两种形状：
 * v2 是 `data.web[]`，早期版本是 `data[]`。两种都接，
 * 因为有的自建网关还在代理旧版接口，只认 v2 会让那类部署整条引擎失效。
 */
interface FirecrawlResponse {
  success?: boolean;
  error?: string;
  data?:
    | Array<{ url?: string; title?: string; description?: string; date?: string }>
    | {
        web?: Array<{ url?: string; title?: string; description?: string; date?: string }>;
      };
}

const TBS = {
  day: 'qdr:d',
  week: 'qdr:w',
  month: 'qdr:m',
  year: 'qdr:y',
} as const;

/**
 * 绝对日期过滤用 Google 的 cdr 语法：`cdr:1,cd_min:M/D/YYYY`。
 * 为什么要转 M/D/YYYY：这是 tbs 唯一接受的日期写法，
 * 直接塞 ISO（2026-11-01）不会报错，但过滤会静默不生效。
 */
function cdrForDate(iso: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!match) return null;
  const [, year, month, day] = match;
  return `cdr:1,cd_min:${Number(month)}/${Number(day)}/${year}`;
}

const provider: Provider = {
  id: 'firecrawl',
  label: 'Firecrawl',
  kind: 'rest',
  requiresKey: true,
  keyless: {
    label: 'keyless 匿名额度',
    note: '不配 key 时直接打 /v2/search 的匿名额度；该额度按出口 IP 判定，走代理/VPN 会被 403',
  },
  supportsTime: 'approx',
  lang: { zh: 'weak', en: 'strong' },
  egress: 'global',
  priority: 7,
  trust: 0.85,
  // keyed 按 credits 计，具体额度随套餐变；用 free 语义表示「不设月度上限」，
  // 需要限流时在 config 里给 providers.firecrawl.limit 覆盖
  quota: { kind: 'free' },
  signup: 'https://www.firecrawl.dev',

  async search(q, ctx) {
    // /v2/search 没有域名过滤参数：声明成「支持」会让模型以为过滤生效了
    warnUnsupported(q, ctx, { freshness: true, after: true, days: true });
    const bucket = q.days !== undefined ? bucketForDays(q.days) : q.freshness;
    const afterTbs = q.after ? cdrForDate(q.after) : undefined;
    if (q.after && afterTbs === null) {
      // 与 serper 同一口径：格式不对时 tbs 会变成 undefined，请求照样 200 但过滤没生效，
      // 必须让调用方知道，不能静默丢掉时间条件
      ctx.warn?.(`after=${q.after} 不是 YYYY-MM-DD，时间过滤没有生效`);
    }
    const tbs = q.after ? (afterTbs ?? undefined) : bucket ? TBS[bucket] : undefined;

    const res = await ctx.http('https://api.firecrawl.dev/v2/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(ctx.key ? { authorization: `Bearer ${ctx.key}` } : {}),
      },
      body: JSON.stringify({
        query: q.query,
        limit: Math.min(q.maxResults, 20),
        sources: ['web'],
        ...(tbs ? { tbs } : {}),
        ...(q.lang ? { lang: q.lang } : {}),
      }),
    });

    const body = await res.text();
    if (!res.ok) throw classifyHttp('firecrawl', res.status, body, res.headers.get('retry-after'));

    const json = parseJson<FirecrawlResponse>('firecrawl', body);
    if (json.success === false) {
      // 200 里的业务错误不是「我们的请求非法」：按 bad_request 归会白关 10 分钟，
      // 按 transient 归只冷却 30 秒，重试成本低
      throw new ProviderError('transient', `firecrawl: ${json.error ?? 'success=false'}`);
    }

    const items = Array.isArray(json.data) ? json.data : (json.data?.web ?? []);
    return toRanked(
      items.map((r) => ({
        title: r.title,
        url: r.url,
        snippet: r.description,
        publishedAt: r.date,
      })),
      q.maxResults,
    );
  },
};

export const firecrawl = provider;

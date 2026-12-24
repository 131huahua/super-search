import { classifyHttp } from '../../../core/errors.js';
import { parseJson, toRanked, warnUnsupported } from './helpers.js';
import { bucketForDays, type Provider } from './types.js';

interface TavilyResponse {
  results?: Array<{
    title?: string;
    url?: string;
    content?: string;
    published_date?: string;
  }>;
}

const TIME_RANGE = {
  day: 'day',
  week: 'week',
  month: 'month',
  year: 'year',
} as const;

const provider: Provider = {
  id: 'tavily',
  label: 'Tavily',
  kind: 'rest',
  requiresKey: true,
  keyless: {
    label: 'keyless 匿名额度',
    note: '不配 key 时发 x-tavily-access-mode: keyless，走官方匿名额度；配额按 IP 计',
  },
  // 固定档是它的一等参数；「某日期之后」用 start_date 精确传
  supportsTime: 'approx',
  lang: { zh: 'medium', en: 'strong' },
  egress: 'global',
  priority: 8,
  trust: 0.9,
  quota: { kind: 'monthly', limit: 1000 },
  signup: 'https://app.tavily.com',

  async search(q, ctx) {
    // 匿名档同样支持域名/时间参数，所以这里的 supported 不因 key 的有无而变
    warnUnsupported(q, ctx, {
      include: true,
      exclude: true,
      freshness: true,
      after: true,
      days: true,
    });
    // 不 requireKey：没有 key 时走 keyless 头，这是 P0 的核心路径。
    // 为什么不复用 requireKey：那样缺 key 直接抛 auth，等于把匿名档整个关掉
    const bucket =
      q.days !== undefined ? bucketForDays(q.days) : q.freshness;
    const res = await ctx.http('https://api.tavily.com/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(ctx.key
          ? { authorization: `Bearer ${ctx.key}` }
          : { 'x-tavily-access-mode': 'keyless' }),
      },
      body: JSON.stringify({
        query: q.query,
        // Tavily 的上限是 20；传 25 会直接 400，而 bad_request 会把这个引擎关进
        // 10 分钟冷却——一个纯粹的参数问题变成了「引擎挂了」
        max_results: Math.min(q.maxResults, 20),
        search_depth: 'basic',
        include_published_date: true,
        ...(bucket ? { time_range: TIME_RANGE[bucket] } : {}),
        // start_date 和 time_range 同时给时以更严格的那个为准；两个都传不会报错
        ...(q.after ? { start_date: q.after } : {}),
        ...(q.includeDomains?.length ? { include_domains: q.includeDomains } : {}),
        ...(q.excludeDomains?.length ? { exclude_domains: q.excludeDomains } : {}),
        ...(q.lang ? { language: q.lang } : {}),
      }),
    });

    const body = await res.text();
    if (!res.ok) throw classifyHttp('tavily', res.status, body, res.headers.get('retry-after'));

    const json = parseJson<TavilyResponse>('tavily', body);
    return toRanked(
      (json.results ?? []).map((r) => ({
        title: r.title,
        url: r.url,
        snippet: r.content,
        publishedAt: r.published_date,
      })),
      q.maxResults,
    );
  },
};

export const tavily = provider;

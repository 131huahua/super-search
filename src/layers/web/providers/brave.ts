import { classifyHttp } from '../../../core/errors.js';
import { parseJson, toRanked, warnUnsupported } from './helpers.js';
import { effectiveBucket, requireKey, type Provider } from './types.js';

interface BraveResponse {
  web?: {
    results?: Array<{
      title?: string;
      url?: string;
      description?: string;
      extra_snippets?: string[];
      page_age?: string;
    }>;
  };
}

const FRESHNESS = { day: 'pd', week: 'pw', month: 'pm', year: 'py' } as const;

export const brave: Provider = {
  id: 'brave',
  label: 'Brave',
  kind: 'rest',
  requiresKey: true,
  supportsTime: 'approx',
  lang: { zh: 'weak', en: 'strong' },
  egress: 'global',
  priority: 7,
  trust: 0.7,
  quota: { kind: 'monthly', limit: 1000 },
  signup: "https://api-dashboard.search.brave.com/",

  async search(q, ctx) {
    // brave 只认 pd/pw/pm/py 四档；「最近 N 天」折成最近档位，绝对日期明确告诉调用方不支持
    warnUnsupported(q, ctx, { freshness: true, days: true });
    const key = requireKey('brave', ctx);
    const params = new URLSearchParams({
      q: q.query,
      count: String(Math.min(q.maxResults, 20)),
      country: q.lang === 'zh' ? 'CN' : 'US',
      search_lang: q.lang === 'zh' ? 'zh-hans' : 'en',
    });
    const bucket = effectiveBucket(q);
    if (bucket) params.set('freshness', FRESHNESS[bucket]);

    const res = await ctx.http(
      `https://api.search.brave.com/res/v1/web/search?${params.toString()}`,
      {
        headers: {
          accept: 'application/json',
          'x-subscription-token': key,
        },
      },
    );

    const body = await res.text();
    if (!res.ok) throw classifyHttp('brave', res.status, body, res.headers.get('retry-after'));

    const json = parseJson<BraveResponse>('brave', body);
    return toRanked(
      (json.web?.results ?? []).map((r) => ({
        title: r.title,
        url: r.url,
        // 空字符串也要回退：Brave 对部分结果给 description="" 但带 extra_snippets
        snippet: r.description?.trim() || r.extra_snippets?.join(' '),
        publishedAt: r.page_age,
      })),
      q.maxResults,
    );
  },
};

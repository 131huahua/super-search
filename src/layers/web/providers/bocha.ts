import { classifyHttp, ProviderError } from '../../../core/errors.js';
import { parseJson, toRanked, warnUnsupported } from './helpers.js';
import { effectiveBucket, requireKey, type Provider } from './types.js';

interface BochaResponse {
  code?: number;
  msg?: string;
  data?: {
    webPages?: {
      value?: Array<{
        name?: string;
        url?: string;
        snippet?: string;
        summary?: string;
        datePublished?: string;
      }>;
    };
  };
}

const FRESHNESS = {
  day: 'oneDay',
  week: 'oneWeek',
  month: 'oneMonth',
  year: 'oneYear',
} as const;

export const bocha: Provider = {
  id: 'bocha',
  label: '博查',
  kind: 'rest',
  requiresKey: true,
  supportsTime: 'approx',
  lang: { zh: 'strong', en: 'weak' },
  egress: 'cn',
  priority: 10,
  trust: 0.9,
  quota: { kind: 'paid', unitPriceCny: 0.036 },
  signup: "https://open.bochaai.com",

  async search(q, ctx) {
    warnUnsupported(q, ctx, { include: true, freshness: true, days: true });
    const key = requireKey('bocha', ctx);
    const res = await ctx.http('https://api.bochaai.com/v1/web-search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        query: q.query,
        count: Math.min(q.maxResults, 50),
        summary: true,
        freshness: effectiveBucket(q) ? FRESHNESS[effectiveBucket(q)!] : 'noLimit',
        ...(q.includeDomains?.length ? { include: q.includeDomains.join('|') } : {}),
      }),
    });

    const body = await res.text();
    if (!res.ok) throw classifyHttp('bocha', res.status, body, res.headers.get('retry-after'));

    const json = parseJson<BochaResponse>('bocha', body);
    if (typeof json.code === 'number' && json.code !== 200 && json.code !== 0) {
      // 业务码也要按错误类别分：401 必须归 auth，否则多 key 轮换会短路
      const kind =
        json.code === 401
          ? 'auth'
          : json.code === 402
            ? 'quota'
            : json.code === 429
              ? 'rate_limit'
              : 'bad_request';
      throw new ProviderError(kind, `bocha: ${json.code} ${json.msg ?? ''}`);
    }

    return toRanked(
      (json.data?.webPages?.value ?? []).map((r) => ({
        title: r.name,
        url: r.url,
        snippet: r.summary ?? r.snippet,
        publishedAt: r.datePublished,
      })),
      q.maxResults,
    );
  },
};

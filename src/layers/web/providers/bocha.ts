import { classifyHttp, ProviderError } from '../../../core/errors.js';
import { parseJson, toRanked, warnUnsupported } from './helpers.js';
import { effectiveBucket, requireKey, type Provider } from './types.js';

interface BochaResponse {
  code?: number | string;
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
    // 业务码可能是数字，也可能被序列化成字符串（"401"）：只认 number 会把上游错误
    // 当成「成功但 0 条结果」；非数字字符串同样不能放行。200 与 0 都表示成功
    const rawCode = json.code;
    const code =
      typeof rawCode === 'number'
        ? rawCode
        : typeof rawCode === 'string' && /^-?\d+$/.test(rawCode.trim())
          ? Number(rawCode.trim())
          : typeof rawCode === 'string'
            ? Number.NaN
            : undefined;
    if (code !== undefined && code !== 200 && code !== 0) {
      // 业务码也要按错误类别分：401 必须归 auth，否则多 key 轮换会短路
      const kind =
        code === 401
          ? 'auth'
          : code === 402
            ? 'quota'
            : code === 429
              ? 'rate_limit'
              : 'bad_request';
      throw new ProviderError(kind, `bocha: ${String(rawCode)} ${json.msg ?? ''}`);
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

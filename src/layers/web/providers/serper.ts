import { classifyHttp } from '../../../core/errors.js';
import { parseJson, toRanked, warnUnsupported } from './helpers.js';
import { effectiveBucket, requireKey, type Provider } from './types.js';

interface SerperResponse {
  organic?: Array<{
    title?: string;
    link?: string;
    snippet?: string;
    date?: string;
    position?: number;
  }>;
}

const TBS = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' } as const;

/**
 * Google 的绝对日期过滤走 tbs 的 cdr 语法，日期必须写成 M/D/YYYY。
 * 直接传 ISO 不会报错，但过滤会静默不生效——这是最坏的一种失败。
 */
function cdrForDate(iso: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!match) return null;
  const [, year, month, day] = match;
  return `cdr:1,cd_min:${Number(month)}/${Number(day)}/${year}`;
}

export const serper: Provider = {
  id: 'serper',
  label: 'Serper (Google)',
  kind: 'rest',
  requiresKey: true,
  supportsTime: 'approx',
  lang: { zh: 'medium', en: 'strong' },
  egress: 'global',
  priority: 6,
  trust: 0.85,
  quota: { kind: 'one-time', limit: 2500 },
  signup: "https://serper.dev",

  async search(q, ctx) {
    warnUnsupported(q, ctx, { freshness: true, days: true, after: true });
    const key = requireKey('serper', ctx);
    const bucket = effectiveBucket(q);
    const afterTbs = q.after ? cdrForDate(q.after) : undefined;
    if (q.after && afterTbs === null) {
      // 静默丢掉时间条件正是本文件注释里说的最坏失败
      ctx.warn?.(`after=${q.after} 不是 YYYY-MM-DD，时间过滤没有生效`);
    }
    const tbs = q.after ? (afterTbs ?? undefined) : bucket ? TBS[bucket] : undefined;
    const res = await ctx.http('https://google.serper.dev/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
      },
      body: JSON.stringify({
        q: q.query,
        num: Math.min(q.maxResults, 100),
        gl: q.lang === 'zh' ? 'cn' : 'us',
        hl: q.lang === 'zh' ? 'zh-cn' : 'en',
        ...(tbs ? { tbs } : {}),
      }),
    });

    const body = await res.text();
    if (!res.ok) throw classifyHttp('serper', res.status, body, res.headers.get('retry-after'));

    const json = parseJson<SerperResponse>('serper', body);
    return toRanked(
      (json.organic ?? []).map((r) => ({
        title: r.title,
        url: r.link,
        snippet: r.snippet,
        publishedAt: r.date,
      })),
      q.maxResults,
    );
  },
};

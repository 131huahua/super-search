import { classifyHttp } from '../../../core/errors.js';
import { parseJson, toRanked, warnUnsupported } from './helpers.js';
import { requireKey, type Provider } from './types.js';

interface DeepSeekResponse {
  results?: Array<{
    title?: string;
    url?: string;
    snippet?: string;
    summary?: string;
    date?: string;
    rerank_score?: number;
  }>;
}

export const deepseek: Provider = {
  id: 'deepseek',
  label: 'DeepSeek Search',
  kind: 'rest',
  requiresKey: true,
  // 唯一双语都强的引擎，也是梯子关闭时英文查询的兜底
  lang: { zh: 'strong', en: 'strong' },
  egress: 'cn',
  priority: 8,
  trust: 0.85,
  quota: { kind: 'paid', unitPriceCny: 0.0054 },
  signup: "https://platform.deepseek.com/api_keys",

  async search(q, ctx) {
    warnUnsupported(q, ctx, {});
    if (q.query.length > 128) {
      // 截断后后半段限定条件会失效；静默丢弃会让调用方以为结果对得上查询
      ctx.warn?.('查询超过 128 字，已截断到 128 字提交（后半段条件不会生效）');
    }
    const key = requireKey('deepseek', ctx);
    const res = await ctx.http('https://api.deepseek.com/v1/tools/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        query: q.query.slice(0, 128),
        count: Math.min(q.maxResults, 50),
        need_content: false,
      }),
    });

    const body = await res.text();
    if (!res.ok) throw classifyHttp('deepseek', res.status, body, res.headers.get('retry-after'));

    const json = parseJson<DeepSeekResponse>('deepseek', body);
    return toRanked(
      [...(json.results ?? [])]
        .sort((a, b) => (b.rerank_score ?? 0) - (a.rerank_score ?? 0))
        .map((r) => ({
          title: r.title,
          url: r.url,
          snippet: r.snippet ?? r.summary,
          publishedAt: r.date,
        })),
      q.maxResults,
    );
  },
};

import { classifyHttp, ProviderError } from '../../../core/errors.js';
import { parseJson, toRanked, warnUnsupported } from './helpers.js';
import { requireKey, type Provider } from './types.js';

interface JinaSearchResponse {
  code?: number | string;
  status?: number;
  data?: Array<{
    title?: string;
    url?: string;
    description?: string;
    content?: string;
  }>;
}

/**
 * Jina 同时承担搜索与正文兜底：
 * s.jina.ai 搜索、r.jina.ai 读页面。key 可选，无 key 走匿名限流。
 */
export const jina: Provider = {
  id: 'jina',
  label: 'Jina',
  kind: 'rest',
  // 2026-10 起 s.jina.ai 匿名调用返回 401，必须有 key
  requiresKey: true,
  lang: { zh: 'medium', en: 'strong' },
  egress: 'global',
  priority: 5,
  trust: 0.7,
  quota: { kind: 'free' },
  signup: "https://jina.ai/api-dashboard/",

  async search(q, ctx) {
    warnUnsupported(q, ctx, {});
    // requiresKey 契约：匿名调用必然 401，缺 key 时在发请求前就抛 auth，
    // 不让调用方为一次注定失败的请求白等一轮超时
    const key = requireKey('jina', ctx);
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${key}`,
    };

    const res = await ctx.http(
      `https://s.jina.ai/${encodeURIComponent(q.query)}`,
      { headers },
    );

    const body = await res.text();
    if (!res.ok) throw classifyHttp('jina', res.status, body, res.headers.get('retry-after'));

    const json = parseJson<JinaSearchResponse>('jina', body);
    // s.jina.ai 会用 HTTP 200 + body.code 报错（如 code:401 / status:40101）；
    // 只看 HTTP 状态会把鉴权失败当成「成功但 0 条结果」。
    // code 可能是数字也可能被序列化成字符串（"401"），两种情况都要认；
    // 非数字字符串按无法识别的业务失败处理，不能悄悄放行成空结果
    const rawCode = json.code;
    const code =
      typeof rawCode === 'number'
        ? rawCode
        : typeof rawCode === 'string' && /^-?\d+$/.test(rawCode.trim())
          ? Number(rawCode.trim())
          : typeof rawCode === 'string'
            ? Number.NaN
            : undefined;
    if (code !== undefined && code !== 200) {
      // 403 归 bad_request（与 errors.ts 的既定取舍一致：有效 key 也可能被地区/WAF 拒，
      // 按 auth 会白关 60 分钟）；只有 401 才是这把 key 的问题
      const kind =
        code === 401
          ? 'auth'
          : code === 402
            ? 'quota'
            : code === 429
              ? 'rate_limit'
              : 'bad_request';
      throw new ProviderError(kind, `jina: code ${String(rawCode)} status ${json.status ?? ''}`);
    }
    return toRanked(
      (Array.isArray(json.data) ? json.data : []).map((r) => ({
        title: r.title,
        url: r.url,
        snippet: r.description ?? r.content,
      })),
      q.maxResults,
    );
  },
};

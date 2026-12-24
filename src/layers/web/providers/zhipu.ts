import { classifyHttp, ProviderError } from '../../../core/errors.js';
import { parseJson, toRanked, warnUnsupported } from './helpers.js';
import { effectiveBucket, requireKey, type Provider } from './types.js';

interface ZhipuResponse {
  search_result?: Array<{
    title?: string;
    content?: string;
    link?: string;
    publish_date?: string;
  }>;
  error?: { code?: string; message?: string };
}

const FRESHNESS = {
  day: 'oneDay',
  week: 'oneWeek',
  month: 'oneMonth',
  year: 'oneYear',
} as const;

const ENGINE_PRICE: Record<string, number> = {
  search_std: 0.01,
  search_pro: 0.03,
  search_pro_sogou: 0.05,
  search_pro_quark: 0.05,
};

const DEFAULT_ENGINE = 'search_pro';

/**
 * 归一化引擎名。必须用 hasOwn：`ENGINE_PRICE['constructor']` 会命中原型链拿到函数，
 * 一路传进 reserve / record 之后 spentCny 会变成字符串，累计花费变成 NaN、总闸永远不触发。
 */
function resolveEngine(config: Record<string, unknown>): string {
  const engine = typeof config.engine === 'string' ? config.engine : DEFAULT_ENGINE;
  return Object.hasOwn(ENGINE_PRICE, engine) ? engine : DEFAULT_ENGINE;
}

export const zhipu: Provider = {
  id: 'zhipu',
  label: '智谱',
  kind: 'rest',
  requiresKey: true,
  supportsTime: 'approx',
  lang: { zh: 'strong', en: 'weak' },
  egress: 'cn',
  priority: 7,
  trust: 0.8,
  quota: { kind: 'paid', unitPriceCny: 0.03 },
  signup: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",

  estimateCostCny(config) {
    return ENGINE_PRICE[resolveEngine(config)] ?? 0.03;
  },

  async search(q, ctx) {
    warnUnsupported(q, ctx, { include: true, includeOnlyFirst: true, freshness: true, days: true });
    const key = requireKey('zhipu', ctx);
    // 和 estimateCostCny 用同一个归一化：配置写错引擎名时账本按默认价预占，
    // 请求也必须发默认引擎，否则会出现「按 0.03 记账、实际被 API 拒成 400」
    const engine = resolveEngine(ctx.config);
    const configuredEngine = typeof ctx.config.engine === 'string' ? ctx.config.engine : undefined;
    if (configuredEngine !== undefined && configuredEngine !== engine) {
      // 静默换引擎会让结果与单价都对不上；说清楚配置值实际没生效
      ctx.warn?.(`未知的子引擎 ${configuredEngine}，已回退到 ${engine}`);
    }
    if (q.query.length > 70) {
      // 智谱最多收 70 字；截断后后半段限定条件会失效，必须让调用方看见
      ctx.warn?.(`查询超过 70 字，已截断到 70 字提交（后半段条件不会生效）`);
    }
    const bucket = effectiveBucket(q);

    const res = await ctx.http('https://open.bigmodel.cn/api/paas/v4/web_search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        search_query: q.query.slice(0, 70),
        search_engine: engine,
        search_intent: false,
        count: Math.min(q.maxResults, 50),
        content_size: 'medium',
        // 只认四档；「最近 N 天」由 effectiveBucket 折算，绝对日期在上面已经报过不支持。
        // 没有时间条件时必须发 noLimit——早先这里的 `?? 'day'` 会把每条查询
        // 都静默限制在最近 24 小时，历史结果直接搜不到
        search_recency_filter: bucket ? FRESHNESS[bucket] : 'noLimit',
        ...(q.includeDomains?.length
          ? { search_domain_filter: q.includeDomains[0] }
          : {}),
      }),
    });

    const body = await res.text();
    if (!res.ok) throw classifyHttp('zhipu', res.status, body, res.headers.get('retry-after'));

    const json = parseJson<ZhipuResponse>('zhipu', body);
    if (json.error) {
      const detail = `${json.error.code ?? ''} ${json.error.message ?? ''}`.trim();
      // 上游可能用 200 返回鉴权/额度/限流错误；一律按 bad_request 会记 10 分钟
      // 引擎级冷却，而且多 key 轮换不会换 key（KEY_SPECIFIC_FAILURES 只认这三类）
      const kind = /(?:auth|unauthor|invalid.*key|api.?key|鉴权|无效.*key)/i.test(detail)
        ? 'auth'
        : /(?:quota|balance|insufficient|余额|额度)/i.test(detail)
          ? 'quota'
          : /(?:rate.?limit|too many|频率|限流|429)/i.test(detail)
            ? 'rate_limit'
            : 'bad_request';
      throw new ProviderError(kind, `zhipu: ${detail}`);
    }

    // 单价随所选子引擎变化，由 estimateCostCny 回传给账本

    return toRanked(
      (json.search_result ?? []).map((r) => ({
        title: r.title,
        url: r.link,
        snippet: r.content,
        publishedAt: r.publish_date,
      })),
      q.maxResults,
    );
  },
};

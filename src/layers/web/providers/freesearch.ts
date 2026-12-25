/**
 * FreeSearch Provider 适配器：把内置免费搜索引擎集合包装成统一 Provider。
 * 做什么：按出口拆 cn/global 两个聚合 provider + 每个子引擎一个单引擎档，供路由/额度/冷却复用。
 * 输入：FreeSearchOptions（id、语言档、出口、引擎清单、固定子引擎等）。
 * 输出：符合 Provider 契约的对象；search() 并行调用内置引擎并合并去重。
 * 为什么不再走本地守护进程：引擎代码在 src/layers/web/freesearch/ 内，进程内直接跑，
 *     不依赖外部 open-websearch 包，也不再占 8788/8789 端口。
 */
import type { Egress } from '../../../core/route.js';
import type { LangScore } from '../../../core/lang.js';
import { ProviderError } from '../../../core/errors.js';
import { effectiveBucket } from './types.js';
import { toRanked, warnUnsupported } from './helpers.js';
import type { Provider } from './types.js';
import { FREE_ENGINES, searchFreeEngines } from '../freesearch/index.js';
import { detectBrowserCapabilities } from '../../browser/index.js';
import { renderWithSystemBrowser } from '../../browser/driver.js';

export interface FreeSearchEngineSpec {
  id: string;
  /** 该子引擎对哪种语言的查询有意义；拿中文 query 打 sogou 只会换来验证码页 */
  lang: 'zh' | 'en' | 'both';
}

const LANG_NOTE: Record<'zh' | 'en' | 'both', string> = {
  both: '双语',
  zh: '中文',
  en: '英文',
};

export interface FreeSearchOptions {
  id: string;
  label: string;
  lang: LangScore;
  egress: Egress;
  priority: number;
  trust: number;
  /** 聚合档：可用子引擎清单；单引擎档传一个元素，且 fixedEngine 会钉死它 */
  engines: FreeSearchEngineSpec[];
  /** 单引擎档：只允许打这一个子引擎，忽略配置里的 engines 覆盖 */
  fixedEngine?: string;
  defaultEnabled?: boolean;
}

export function makeFreeSearch(opts: FreeSearchOptions): Provider {
  return {
    id: opts.id,
    label: opts.label,
    kind: 'rest',
    requiresKey: false,
    ...(opts.defaultEnabled === false ? { defaultEnabled: false } : {}),
    lang: opts.lang,
    egress: opts.egress,
    priority: opts.priority,
    trust: opts.trust,
    quota: { kind: 'free' },
    details: opts.engines.map((e) => ({ name: e.id, note: LANG_NOTE[e.lang] })),

    async search(q, ctx) {
      // Bing 的 qft 与 DuckDuckGo 的 df 会认时间粗档；Baidu/CSDN 等忽略，但两个聚合组都含 Bing
      warnUnsupported(q, ctx, { freshness: true });
      // 单引擎档钉死自己的子引擎：配置里写 engines 也不该让它偷偷扩回去
      const byLang = opts.engines.filter((e) => !q.lang || e.lang === 'both' || e.lang === q.lang);
      const requested = opts.fixedEngine
        ? [opts.fixedEngine]
        : Array.isArray(ctx.config.engines)
          ? (ctx.config.engines as unknown[]).map(String)
          : (byLang.length > 0 ? byLang : opts.engines).map((e) => e.id);
      // 配置里写错的引擎名不能静默变成「0 条结果」：未知 id 直接过滤并告警，
      // 否则既不会被当成失败、也没任何提示，表面看就是引擎正常但没结果
      const unknown = requested.filter((id) => !Object.hasOwn(FREE_ENGINES, id));
      if (unknown.length > 0) ctx.warn?.(`未知的子引擎 ${unknown.join(' / ')}，已忽略`);
      const engineIds = requested.filter((id) => Object.hasOwn(FREE_ENGINES, id));
      if (engineIds.length === 0) return [];
      const freshness = effectiveBucket(q);
      // 有浏览器能力（ego 或系统 Chrome/Edge）时给引擎一个渲染兜底：HTTP 被反爬拦时可改用真实页面
      const browserCap = detectBrowserCapabilities();
      const browser = browserCap.ready
        ? async (url: string, waitMs = 3000): Promise<string> => {
            const rendered = await renderWithSystemBrowser({
              url,
              waitMs,
              timeoutMs: 25_000,
              // 引擎解析器要 HTML，不是 innerText：让 CDP 直接把渲染后的 outerHTML 带回来
              expression: '(() => ({ title: document.title || "", url: location.href || "", text: document.documentElement ? document.documentElement.outerHTML : "" }))()',
            });
            return rendered.text;
          }
        : undefined;
      const outcome = await searchFreeEngines(engineIds, {
        http: ctx.http,
        query: q.query,
        limit: q.maxResults,
        ...(q.lang ? { lang: q.lang } : {}),
        ...(freshness ? { freshness } : {}),
        ...(browser ? { browser } : {}),
      });
      for (const failure of outcome.failures) {
        ctx.warn?.(`${failure.engine}: ${failure.code} — ${failure.message}`);
      }
      // 子引擎全部失败才整体报错；部分成功时把失败放进 warnings，结果照常融合
      if (outcome.hits.length === 0 && outcome.failures.length === engineIds.length) {
        const detail = outcome.failures.map((f) => `${f.engine}: ${f.message}`).join('；');
        // 全是被验证码/冷却挡住时报 rate_limit，让上层冷却逻辑与告警文案匹配真实原因
        const allBlocked = outcome.failures.every((f) => f.code === 'rate_limit' || f.code === 'cooldown' || f.code === 'bad_request');
        throw new ProviderError(allBlocked ? 'rate_limit' : 'network', `${opts.id}: 所有子引擎失败：${detail.slice(0, 300)}`);
      }
      return toRanked(outcome.hits, q.maxResults);
    },
  };
}

export { FREE_ENGINES };

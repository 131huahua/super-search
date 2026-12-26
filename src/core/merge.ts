import type { RawResult } from '../layers/web/providers/types.js';
import type { MergeWeights } from '../config/types.js';
import {
  cleanSnippet,
  cleanTitle,
  extractResultMeta,
  jaccard,
  similarityTokens,
  siteOf,
  type ResultMeta,
} from './clean.js';

const TRACKING_PARAM =
  // source / ref / from 在不少站点是区分资源的业务参数（?source=pdf 与 ?source=html
  // 是不同页面），不能当追踪参数剔掉，否则两个页面会被合并成一个
  /^(utm_|gclid$|fbclid$|msclkid$|yclid$|spm$|scm$|ref_src$|share_|_hs|mc_|igshid$|vd_source$)/i;

/**
 * 保守归一化：只去掉追踪参数、统一大小写、去掉片段。
 * 不动路径，也不把 m. 改成 www.——那会把能打开的链接改成 404。
 */
export function normalizeUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

  url.hash = '';
  url.hostname = url.hostname.toLowerCase();
  if (
    (url.protocol === 'http:' && url.port === '80') ||
    (url.protocol === 'https:' && url.port === '443')
  ) {
    url.port = '';
  }

  const kept: [string, string][] = [];
  for (const [key, value] of url.searchParams) {
    if (!TRACKING_PARAM.test(key)) kept.push([key, value]);
  }
  kept.sort((a, b) => a[0].localeCompare(b[0]));

  const params = new URLSearchParams();
  for (const [key, value] of kept) params.append(key, value);
  const search = params.toString();

  let pathname = url.pathname;
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);

  return `${url.protocol}//${url.host}${pathname}${search ? `?${search}` : ''}`;
}

function freshnessScore(publishedAt: string | undefined, now = Date.now()): number {
  if (!publishedAt) return 0.5;
  const at = Date.parse(publishedAt);
  if (!Number.isFinite(at)) return 0.5;
  const days = (now - at) / 86_400_000;
  if (days <= 7) return 1;
  if (days <= 30) return 0.8;
  if (days <= 365) return 0.5;
  return 0.2;
}

export interface ProviderBatch {
  provider: string;
  trust: number;
  /** 该引擎对本查询语言的相关度（0–1），来自路由层 */
  relevance: number;
  results: RawResult[];
}

export interface MergedResult {
  title: string;
  url: string;
  snippet: string;
  /** 站点名（去 www. 的主机名），方便模型一眼看来源 */
  site: string;
  /** 从标题/摘要识别出的作者（可选） */
  author?: string;
  /** 从标题/摘要识别出的来源名（可选） */
  sourceName?: string;
  publishedAt?: string;
  score: number;
  sources: { provider: string; rank: number }[];
}

export interface MergeOptions {
  /**
   * 推荐/对比类需求：弱化跨站近重复合并（同站同标题仍合并）。
   * 为什么要留这个开关：这两类问题需要上层看到多个候选方案，
   * 不同站点各自列的清单/教程即使主题相似也可能是不同轮子，不该被当成转载合并掉。
   */
  keepAlternatives?: boolean;
}

export function mergeResults(
  batches: ProviderBatch[],
  weights: MergeWeights,
  max: number,
  opts: MergeOptions = {},
): MergedResult[] {
  const totalWeight =
    weights.rank + weights.consensus + weights.trust + weights.freshness || 1;

  interface Acc {
    title: string;
    url: string;
    snippet: string;
    site: string;
    author?: string;
    sourceName?: string;
    publishedAt?: string;
    bestRankScore: number;
    bestTrust: number;
    bestRelevance: number;
    /** 去掉 trust 后的纯语言相关度（来自产出 bestRelevance 的那一批） */
    bestLangDot: number;
    freshness: number;
    sources: { provider: string; rank: number }[];
  }

  const byUrl = new Map<string, Acc>();

  for (const batch of batches) {
    for (const result of batch.results) {
      const normalized = normalizeUrl(result.url);
      if (!normalized) continue;

      // 在融合入口统一清洗标题/摘要：去 HTML 标签、实体、零宽字符并压空白，
      // 下游去重长度比较与给模型看的文本块都直接拿到干净文本
      const title = cleanTitle(result.title);
      const snippet = cleanSnippet(result.snippet);
      const meta: ResultMeta = extractResultMeta({
        title,
        snippet,
        url: normalized,
        ...(result.publishedAt ? { publishedAt: result.publishedAt } : {}),
      });
      const rankScore = 1 / (result.rank + 1);
      // scoreProvider = langDot * (0.6 + 0.4*trust)；先还原成 langDot，
      // 融合时直接用，避免拿另一家的 max(trust) 当分母多折一次
      const langDot = Math.max(0, Math.min(1, batch.relevance / (0.6 + 0.4 * batch.trust)));
      const existing = byUrl.get(normalized);
      if (!existing) {
        byUrl.set(normalized, {
          title,
          url: normalized,
          snippet,
          site: meta.site,
          ...(meta.author ? { author: meta.author } : {}),
          ...(meta.sourceName ? { sourceName: meta.sourceName } : {}),
          publishedAt: result.publishedAt ?? meta.publishedAt,
          bestRankScore: rankScore,
          bestTrust: batch.trust,
          bestRelevance: batch.relevance,
          bestLangDot: langDot,
          freshness: freshnessScore(result.publishedAt),
          sources: [{ provider: batch.provider, rank: result.rank }],
        });
        continue;
      }

      existing.bestRankScore = Math.max(existing.bestRankScore, rankScore);
      existing.bestTrust = Math.max(existing.bestTrust, batch.trust);
      if (batch.relevance > existing.bestRelevance) {
        existing.bestRelevance = batch.relevance;
        existing.bestLangDot = langDot;
      }
      // freshness 与展示用的 publishedAt 必须来自同一份副本，否则会出现
      // 「显示 2020 年的日期、却按最新鲜的打分排在最前」。
      // 没有日期的副本不参与新鲜度比较：freshnessScore(undefined) 是中性 0.5，
      // 拿它去抬一条有旧日期的结果，就会把 2020 年的条目抬成「新鲜」
      if (result.publishedAt) {
        const incomingFreshness = freshnessScore(result.publishedAt);
        // 同为 7 天内时分数都饱和在 1；只比分数会冻住先到的旧日期，
        // 所以分数相等时再按实际时间戳取更新的那份
        const existingAt = existing.publishedAt ? Date.parse(existing.publishedAt) : NaN;
        const incomingAt = Date.parse(result.publishedAt);
        const newerOnTie =
          incomingFreshness === existing.freshness &&
          Number.isFinite(incomingAt) &&
          (!Number.isFinite(existingAt) || incomingAt > existingAt);
        if (incomingFreshness > existing.freshness || newerOnTie) {
          existing.freshness = incomingFreshness;
          existing.publishedAt = result.publishedAt;
        }
      }
      if (snippet.length > existing.snippet.length) existing.snippet = snippet;
      if (!existing.publishedAt && result.publishedAt) {
        // 只补日期不改 freshness 会再次造成「日期与打分不同源」
        existing.publishedAt = result.publishedAt;
        existing.freshness = freshnessScore(result.publishedAt);
      }
      // 同一 URL 的多个副本标题取更完整（更长）的那份，与摘要同一口径；
      // 之前只在标题为空时补，先到的短标题会一直被冻结
      if (title.length > existing.title.length) existing.title = title;
      // 元信息只补缺不覆盖：先到的作者/来源/推断日期与 URL 同源，后来的副本不一定更准
      if (!existing.author && meta.author) existing.author = meta.author;
      if (!existing.sourceName && meta.sourceName) existing.sourceName = meta.sourceName;
      if (!existing.publishedAt && meta.publishedAt) existing.publishedAt = meta.publishedAt;

      // 同一 provider 可能从多个子引擎返回同一 URL，来源只保留一条更优名次
      const same = existing.sources.find((s) => s.provider === batch.provider);
      if (same) same.rank = Math.min(same.rank, result.rank);
      else existing.sources.push({ provider: batch.provider, rank: result.rank });
    }
  }

  const merged: MergedResult[] = [];
  for (const acc of byUrl.values()) {
    const consensus = Math.min(acc.sources.length, 3) / 3;
    const weighted =
      (weights.rank * acc.bestRankScore +
        weights.consensus * consensus +
        weights.trust * acc.bestTrust +
        weights.freshness * acc.freshness) /
      totalWeight;
    // 副语言引擎的结果要打折，否则英文查询里中文引擎会排在前面。
    // 用产出 bestRelevance 的那一批自己的 langDot；不能再除以 max(trust)，
    // 那会把 A 家的高相关度按 B 家的信任折一次
    const relevanceFactor = Math.max(0.15, Math.min(1, acc.bestLangDot));
    const score = weighted * relevanceFactor;

    merged.push({
      title: acc.title || acc.url,
      url: acc.url,
      snippet: acc.snippet,
      site: acc.site,
      ...(acc.author ? { author: acc.author } : {}),
      ...(acc.sourceName ? { sourceName: acc.sourceName } : {}),
      publishedAt: acc.publishedAt,
      score: Math.round(score * 10_000) / 10_000,
      sources: acc.sources,
    });
  }

  merged.sort((a, b) => b.score - a.score);

  // 近重复聚类：不同 URL 但标题高度相似的同一内容（转载/镜像）合并成一条。
  // 为什么保守：只在同一站点标题归一化后完全相同，或跨站标题词集合 Jaccard ≥0.85
  // 且摘要也相似时才合并；宁可漏合并，也不把「同主题不同文章」误合成一条。
  const normTitle = (s: string): string =>
    s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const kept: MergedResult[] = [];
  for (const item of merged) {
    const tTokens = similarityTokens(item.title);
    const sTokens = similarityTokens(item.snippet);
    const dup = kept.find((k) => {
      const kt = similarityTokens(k.title);
      const sameSite = k.site === item.site;
      if (sameSite && normTitle(k.title) === normTitle(item.title) && normTitle(item.title).length >= 6) {
        return true;
      }
      if (tTokens.size < 3 || kt.size < 3) return false;
      const sim = jaccard(kt, tTokens);
      if (sim < 0.85) return false;
      // 保留多个候选时只认「同站转载」；跨站即使标题相似也各留一条
      if (opts.keepAlternatives) return sameSite;
      return sameSite || jaccard(similarityTokens(k.snippet), sTokens) >= 0.4;
    });
    if (!dup) {
      kept.push(item);
      continue;
    }
    // 合并到分高/先到的条目：来源去重合并，摘要取更长，元信息补缺，分数取高
    for (const src of item.sources) {
      const same = dup.sources.find((s) => s.provider === src.provider);
      if (same) same.rank = Math.min(same.rank, src.rank);
      else dup.sources.push(src);
    }
    if (item.snippet.length > dup.snippet.length) dup.snippet = item.snippet;
    if (!dup.author && item.author) dup.author = item.author;
    if (!dup.sourceName && item.sourceName) dup.sourceName = item.sourceName;
    if (!dup.publishedAt && item.publishedAt) dup.publishedAt = item.publishedAt;
    dup.score = Math.max(dup.score, item.score);
  }
  return kept.slice(0, max);
}

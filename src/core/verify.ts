/**
 * 引用核对后处理（可选）：把搜索结果摘要素回原文抓取，检查摘要里的实词有没有真的出现在页面上。
 *
 * 做什么：给结果逐条打核对状态（verified / mismatch / unreachable）与覆盖率分数。
 * 输入：搜索结果（标题/摘要/URL）与注入的抓取函数（生产环境是 fetchPage）。
 * 输出：原结果数组的浅拷贝，前 max 条附带 verification。
 *
 * 为什么只核摘要不核「引号原话」：搜索引擎返回的 snippet 多数是引擎自己拼的摘要，
 * 不是带引号的原文引用；所以这里用「摘要实词覆盖率 + 标题覆盖率」做近似核对，
 * 覆盖率对外暴露，调用方可按阈值自己决定信不信。
 * 为什么不在这里直接丢弃不符项：丢弃策略属于调用方（server.ts 的 drop_unverified），
 * 核心模块只负责给事实，方便单测和复用。
 */

export interface CitationTarget {
  title: string;
  snippet: string;
  url: string;
}

export interface CitationVerification {
  checked: true;
  status: 'verified' | 'mismatch' | 'unreachable';
  /** 是否通过核对（status === 'verified'） */
  matched: boolean;
  /** 摘要内容词在正文里的覆盖率 0–1 */
  coverage: number;
  /** 标题内容词在正文里的覆盖率 0–1 */
  title_coverage: number;
  /** 抓取通道（readability / body-text / jina 等） */
  via?: string;
  /** 抓取失败时的简短原因（不含正文） */
  error?: string;
}

export interface CitationVerificationSummary {
  checked: number;
  verified: number;
  mismatched: number;
  unreachable: number;
}

/** 抓取函数返回值的最小结构（与 FetchedPage 兼容）。 */
export interface VerifyPage {
  title?: string;
  text: string;
  via?: string;
}

export type VerifyFetchFn = (url: string) => Promise<VerifyPage>;

/** 判定阈值：摘要覆盖 >= 0.5 直接算对上；标题高度吻合时摘要门槛放宽到 0.3。 */
export const MIN_SNIPPET_COVERAGE = 0.5;
export const MIN_TITLE_COVERAGE = 0.6;
export const MIN_SNIPPET_WITH_TITLE = 0.3;

/** 英文高频停用词：不计入覆盖率，否则 "the / and / with" 之类会让任何页面都显得匹配。 */
const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'you',
  'your', 'can', 'will', 'not', 'have', 'has', 'had', 'but', 'its', 'into', 'about',
  'more', 'than', 'when', 'what', 'how', 'why', 'who', 'which', 'their', 'they',
  'them', 'also', 'such', 'using', 'use', 'used', 'via', 'per', 'com', 'www', 'http',
  'https', 'html', 'org', 'net', 'all', 'any', 'one', 'two', 'out', 'our', 'is',
  'of', 'to', 'in', 'on', 'at', 'by', 'as', 'be', 'or', 'an', 'it', 'if', 'do',
  'does', 'did', 'no', 'so', 'up', 'we', 'my', 'me', 'is', 'it', 'this', 'that',
]);

/** 中文常见虚词 bigram：同样不参与覆盖率。 */
const ZH_STOP_BIGRAMS = new Set([
  '的是', '了这', '这个', '一个', '我们', '可以', '如何', '怎么', '什么', '以及',
  '或者', '因为', '所以', '但是', '如果', '使用', '进行', '通过', '支持', '需要',
  '还是', '就是', '没有', '不是', '这些', '那些', '自己', '已经', '之后', '之前',
]);

/**
 * 把文本切成用于核对的内容词集合。
 * 输入：任意文本；输出：英文/数字词（长度 >= 2，去停用词）与中文 bigram 的集合。
 * 为什么中文用 bigram 而不是整句：页面排版会插入空格/标点，整句匹配太脆；
 * bigram 对换行和标点不敏感，又能过滤掉大部分单字噪声。
 */
export function contentTokens(text: string): Set<string> {
  const normalized = String(text ?? '').normalize('NFKC').toLowerCase();
  const tokens = new Set<string>();
  for (const m of normalized.matchAll(/[a-z0-9]{2,}/g)) {
    const token = m[0];
    if (!EN_STOPWORDS.has(token)) tokens.add(token);
  }
  for (const m of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    if (run.length === 1) continue;
    for (let i = 0; i < run.length - 1; i += 1) {
      const bg = run.slice(i, i + 2);
      if (!ZH_STOP_BIGRAMS.has(bg)) tokens.add(bg);
    }
  }
  return tokens;
}

/**
 * 计算 quote 的内容词有多少比例出现在 pageTokens 里。
 * 输入：quote 文本、正文 token 集合；输出：0–1（quote 没有内容词时为 0）。
 */
export function tokenCoverage(quote: string, pageTokens: Set<string>): number {
  const need = contentTokens(quote);
  if (need.size === 0) return 0;
  let hit = 0;
  for (const token of need) {
    if (pageTokens.has(token)) hit += 1;
  }
  return Math.round((hit / need.size) * 1000) / 1000;
}

/**
 * 给一条结果对照已抓到的页面打分（同步纯函数，便于单测）。
 * 输入：结果目标与页面内容；输出：CitationVerification。
 * 为什么用 max(摘要覆盖率, 标题覆盖率加权) 做判定：摘要被引擎改写是常态，
 * 但若标题几乎逐词出现在正文里、摘要也有一小半吻合，就足以认为结果指向了同一内容。
 */
export function scoreCitation(
  target: CitationTarget,
  page: VerifyPage,
): CitationVerification {
  const pageTokens = contentTokens(`${page.title ?? ''} ${page.text}`);
  const quote = target.snippet.trim() || target.title.trim();
  const coverage = tokenCoverage(quote, pageTokens);
  const titleCoverage = tokenCoverage(target.title, pageTokens);
  const matched =
    coverage >= MIN_SNIPPET_COVERAGE ||
    (titleCoverage >= MIN_TITLE_COVERAGE && coverage >= MIN_SNIPPET_WITH_TITLE);
  return {
    checked: true,
    status: matched ? 'verified' : 'mismatch',
    matched,
    coverage,
    title_coverage: titleCoverage,
    ...(page.via ? { via: page.via } : {}),
  };
}

/**
 * 并行核对前 max 条结果（其余原样保留、不带 verification）。
 * 输入：结果数组、最大核对条数与注入的抓取函数；输出：新数组（不修改原对象）。
 * 为什么限制 max：每条都是一次整页抓取，全量核对会把搜索延迟拖到几十秒；
 * 默认只核前几条，调用方显式传大值才多核。
 */
export async function verifyCitations<T extends CitationTarget>(
  results: readonly T[],
  opts: { max?: number; fetchPage: VerifyFetchFn },
): Promise<Array<T & { verification?: CitationVerification }>> {
  const max = Math.max(0, Math.min(opts.max ?? 5, results.length));
  const checked = await Promise.all(
    results.slice(0, max).map(async (item): Promise<CitationVerification> => {
      try {
        const page = await opts.fetchPage(item.url);
        return scoreCitation(item, page);
      } catch (err) {
        // 只回简短原因，不回正文；错误消息可能带上游响应片段，截断后交给调用方展示
        const raw = err instanceof Error ? err.message : String(err);
        return {
          checked: true,
          status: 'unreachable',
          matched: false,
          coverage: 0,
          title_coverage: 0,
          error: raw.length > 160 ? `${raw.slice(0, 160)}…` : raw,
        };
      }
    }),
  );
  return results.map((item, index) =>
    index < max ? { ...item, verification: checked[index]! } : { ...item },
  );
}

/** 汇总核对结果计数。输入带 verification 的结果；输出各类数量。 */
export function summarizeVerifications(
  items: ReadonlyArray<{ verification?: CitationVerification }>,
): CitationVerificationSummary {
  const summary: CitationVerificationSummary = {
    checked: 0,
    verified: 0,
    mismatched: 0,
    unreachable: 0,
  };
  for (const item of items) {
    const v = item.verification;
    if (!v) continue;
    summary.checked += 1;
    if (v.status === 'verified') summary.verified += 1;
    else if (v.status === 'mismatch') summary.mismatched += 1;
    else summary.unreachable += 1;
  }
  return summary;
}

/**
 * 「按意图带社区」的关键词规则。
 *
 * 做什么：判断一条查询是否属于口碑/评价/避坑/推荐/真实体验类意图。
 * 输入：查询字符串。
 * 输出：{ matched, keywords }；keywords 是命中的关键词（去重、保持规则顺序）。
 * 为什么用关键词规则而不是模型：2026-12-24 定案为“关键词规则（推荐）”——轻量、可预期、不花钱，
 * 也不会给每次搜索引入额外模型调用延迟。
 */

/** 中文关键词：口碑、评价、避坑、推荐、真实体验及常见等价说法。 */
const ZH_KEYWORDS = [
  '口碑',
  '评价',
  '评测',
  '测评',
  '避坑',
  '踩坑',
  '踩雷',
  '翻车',
  '推荐',
  '值得买',
  '值得入手',
  '好用吗',
  '怎么样',
  '真实体验',
  '使用体验',
  '体验',
  '种草',
  '拔草',
  '优缺点',
  '哪个好',
  '求推荐',
  '劝退',
  '开箱',
];

/** 英文关键词（小写匹配，按整词边界判断，避免 review 命中 preview 之类）。 */
const EN_PATTERNS: Array<{ keyword: string; re: RegExp }> = [
  { keyword: 'review', re: /\breviews?\b/i },
  { keyword: 'opinion', re: /\bopinions?\b/i },
  { keyword: 'recommend', re: /\brecommend(?:ed|ation)?\b/i },
  { keyword: 'worth it', re: /\bworth\s+it\b/i },
  { keyword: 'pros and cons', re: /\bpros\s+and\s+cons\b/i },
  { keyword: 'experience', re: /\bexperience\s+with\b/i },
];

export interface IntentMatch {
  matched: boolean;
  keywords: string[];
}

/** 检测查询是否带社区口碑/评价类意图。输入任意字符串；输出命中结果。 */
export function detectCommunityIntent(query: string): IntentMatch {
  const text = String(query ?? '');
  const hits: string[] = [];
  for (const kw of ZH_KEYWORDS) {
    if (text.includes(kw)) hits.push(kw);
  }
  for (const { keyword, re } of EN_PATTERNS) {
    if (re.test(text)) hits.push(keyword);
  }
  return { matched: hits.length > 0, keywords: hits };
}

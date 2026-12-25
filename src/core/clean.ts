/**
 * 面向 AI 分析的结果清洗：去 HTML 标签/实体、零宽与控制字符、压空白。
 *
 * 做什么：把搜索引擎/网页返回的标题与摘要清洗成可读单行文本。
 * 输入：任意值（null/undefined 视作空串）与可选最大长度。
 * 输出：清洗后的字符串（不会抛异常）。
 * 为什么在融合层之前清洗：标题/摘要会同时进入去重、共识合并与最终给模型看的文本块；
 * 在入口清一次，比在每个输出格式里各清一次更省、更一致。
 */

const TAG_RE = /<\/?[a-zA-Z][^>]*>/g;
const ZERO_WIDTH_RE = /[\u200b-\u200f\u202a-\u202e\ufeff]/g;
// 控制字符（含制表/换行/回车）先替换成空格，随后统一压成单行
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** 解码常见 HTML 实体（不引入第三方依赖；数字实体也做基本支持）。 */
export function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    return ENTITY_MAP[body.toLowerCase()] ?? match;
  });
}

/**
 * 清洗一段外部文本。
 * 输入：任意值；输出：干净文本。截断时尽量落在句末标点，减少把句子切一半给模型。
 */
export function cleanText(value: unknown, maxChars?: number): string {
  if (value === null || value === undefined) return '';
  // 先解实体再剥标签：上游常把 HTML 转义成 &lt;img ...&gt;；反过来做的话
  // 标签正则匹配不到实体文本，解码后却会还原成真标签留在「清洗后」的文本里
  const plain = decodeEntities(String(value))
    .replace(TAG_RE, ' ')
    .replace(ZERO_WIDTH_RE, '')
    .replace(CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxChars === undefined || plain.length <= maxChars) return plain;
  let cut = plain.slice(0, maxChars);
  const pos = Math.max(...['。', '！', '？', '；', '.', '!', '?', ';'].map((ch) => cut.lastIndexOf(ch)));
  if (pos >= Math.floor(maxChars * 0.6)) cut = cut.slice(0, pos + 1);
  return `${cut.trim()}…`;
}

/** 标题里常见的纯导航片段（整段等于这些词时丢弃，避免「登录 | 注册 | 标题」这类模板前缀）。 */
const NAV_SEGMENT_RE = /^(?:登录|注册|首页|主页|更多|下载|帮助|反馈|设置|关于我们|联系我们|网站地图|English|中文)$/i;

/**
 * 清洗标题：先按 cleanText 去标签/空白，再丢掉被 | / ｜ 分隔的纯导航片段。
 * 输入任意值；输出干净标题。只丢「整段就是导航词」的片段，不做模糊删除，避免误伤标题正文。
 */
export function cleanTitle(value: unknown): string {
  const text = cleanText(value);
  if (!/[|｜]/.test(text)) return text;
  const kept = text
    .split(/\s*[|｜]\s*/)
    .filter((seg) => seg && !NAV_SEGMENT_RE.test(seg));
  return kept.length > 0 ? kept.join(' | ') : text;
}

export function cleanSnippet(value: unknown): string {
  return cleanText(value);
}


export interface ResultMeta {
  /** 站点名（去掉 www. 的主机名）；URL 非法时为空串 */
  site: string;
  /** 从摘要/标题里识别出的作者（如「作者：张三」） */
  author?: string;
  /** 从摘要/标题里识别出的来源名（如「来源：新华社」） */
  sourceName?: string;
  /** 统一成 YYYY-MM-DD 的日期（优先用调用方已有的 publishedAt） */
  publishedAt?: string;
}

/** 取 URL 的站点名：去掉 www. 前缀、转小写。输入 URL；输出站点名（失败为空串）。 */
export function siteOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * 从结果里抽取结构化元信息，方便模型比较来源/作者/时间。
 * 输入 title/snippet/url 与已有 publishedAt；输出 ResultMeta。
 * 为什么用保守正则：只认「作者：」「来源：」和明确的 YYYY-MM-DD/YYYY年M月D日 日期，
 *     宁可缺字段也不把正文里的数字乱猜成作者或日期。
 */
export function extractResultMeta(input: {
  title?: string;
  snippet?: string;
  url: string;
  publishedAt?: string;
}): ResultMeta {
  const text = `${input.title ?? ''} ${input.snippet ?? ''}`.replace(/\s+/g, ' ');
  const meta: ResultMeta = { site: siteOf(input.url) };
  const author = text.match(/(?:作者|撰文|文)\s*[:：]\s*([@\w\u4e00-\u9fa5.·-]{2,20})/);
  if (author) meta.author = author[1]!.replace(/[。，,；;].*$/, '');
  const source = text.match(/来源\s*[:：]\s*([^\s|｜,，。；;]{2,24})/);
  if (source) meta.sourceName = source[1]!;
  const existing = input.publishedAt?.trim();
  if (existing) {
    meta.publishedAt = existing;
  } else {
    const m = text.match(/(20\d{2})\s*[-年/.]\s*(\d{1,2})\s*[-月/.]\s*(\d{1,2})/);
    if (m) {
      meta.publishedAt = `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`;
    }
  }
  return meta;
}

/** 用于近重复判断的词集合：拉丁词取长度≥2 的词，CJK 取相邻双字。输入标题/摘要；输出小写词集合。 */
export function similarityTokens(text: string): Set<string> {
  const norm = String(text ?? '').normalize('NFKC').toLowerCase().replace(/<[^>]+>/g, ' ');
  const out = new Set<string>();
  for (const m of norm.matchAll(/[a-z0-9]{2,}/g)) out.add(m[0]);
  for (const m of norm.matchAll(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g)) {
    const seg = m[0];
    if (seg.length === 1) continue;
    for (let i = 0; i < seg.length - 1; i += 1) out.add(seg.slice(i, i + 2));
  }
  return out;
}

/** 两个词集合的 Jaccard 相似度。输入两个集合；输出 0–1。 */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

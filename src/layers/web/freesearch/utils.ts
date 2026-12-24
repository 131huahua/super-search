/**
 * FreeSearch 公共工具：HTML 解析、文本清洗、挑战页识别与跳转 URL 解码。
 * 输入：各引擎返回的 HTML/文本；输出：统一的轻量 DOM 访问与结果清洗。
 */
import { parseHTML } from 'linkedom';
import { cleanText } from '../../../core/clean.js';
import type { HttpFn } from '../providers/types.js';
import type { FreeHit } from './types.js';

export interface MiniEl {
  getAttribute(name: string): string | null;
  textContent?: string | null;
  querySelector(sel: string): MiniEl | null;
  querySelectorAll(sel: string): ArrayLike<MiniEl>;
  children?: ArrayLike<MiniEl>;
  parentElement?: MiniEl | null;
  nextElementSibling?: MiniEl | null;
}

export interface MiniDoc {
  title?: string;
  querySelector(sel: string): MiniEl | null;
  querySelectorAll(sel: string): ArrayLike<MiniEl>;
}

/** 解析 HTML 成轻量 DOM（linkedom）。输入 HTML 字符串；输出 MiniDoc。 */
export function parseDoc(html: string): MiniDoc {
  const { document } = parseHTML(html);
  return document as unknown as MiniDoc;
}

/** 取元素纯文本并清洗。输入 MiniEl|null；输出干净字符串。 */
export function textOf(el: MiniEl | null | undefined): string {
  return cleanText(el?.textContent ?? '');
}

/** 取属性并清洗。输入元素与属性名；输出字符串（无则空串）。 */
export function attrOf(el: MiniEl | null | undefined, name: string): string {
  return cleanText(el?.getAttribute(name) ?? '');
}

/** 判断页面是否命中挑战/验证码特征。输入 HTML 与特征词；输出命中的特征或 null。 */
export function detectChallenge(html: string, patterns: string[]): string | null {
  const lower = html.toLowerCase();
  for (const p of patterns) {
    if (lower.includes(p.toLowerCase())) return p;
  }
  return null;
}

/** 解码 Bing 的 /ck/a 跳转（u 参数是 a1+base64url）。输入 href；输出真实 URL 或空串。 */
export function decodeBingUrl(href: string): string {
  const raw = href.trim();
  if (!raw) return '';
  try {
    let u = new URL(raw.startsWith('//') ? `https:${raw}` : raw, 'https://cn.bing.com');
    // 相对路径 /ck/a 可能缺少协议，补成完整 URL 再判断
    if (u.hostname.toLowerCase().endsWith('bing.com') && u.pathname.startsWith('/ck/a')) {
      const enc = u.searchParams.get('u');
      if (!enc) return '';
      const payload = enc.startsWith('a1') ? enc.slice(2) : enc;
      const decoded = Buffer.from(payload, 'base64url').toString('utf8').trim();
      if (!/^https?:\/\//i.test(decoded)) return '';
      u = new URL(decoded);
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.hostname.toLowerCase().endsWith('bing.com') && u.pathname.startsWith('/search')) return '';
    for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'ref', 'source']) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return '';
  }
}

/** 解码 DuckDuckGo 重定向（/l/?uddg=...）。输入 href；输出真实 URL 或空串。 */
export function decodeDuckUrl(href: string): string {
  const raw = href.trim();
  if (!raw) return '';
  try {
    const u = new URL(raw.startsWith('//') ? `https:${raw}` : raw, 'https://duckduckgo.com');
    if (u.hostname.endsWith('duckduckgo.com') && u.pathname.startsWith('/l/')) {
      const target = u.searchParams.get('uddg');
      if (target && /^https?:\/\//i.test(target)) return target;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.toString();
  } catch {
    return '';
  }
}


/** 各引擎共用的桌面 Chrome UA：手机 UA 常被引擎降级成简版页面，解析器认不出来。 */
export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

/** 按查询语言生成请求头。输入 lang；输出可直接传给 http 的 headers。 */
export function htmlHeaders(lang?: 'zh' | 'en'): Record<string, string> {
  return {
    'User-Agent': DEFAULT_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': lang === 'zh' ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache',
  };
}

/** 解码常见 HTML 实体。输入原始字符串；输出解码后的字符串。 */
export function decodeEntities(input: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    mdash: '—', ndash: '–', hellip: '…', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
  };
  return String(input ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, name: string) => {
    const key = name.toLowerCase();
    if (named[key] !== undefined) return named[key]!;
    if (key.startsWith('#x')) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : match;
    }
    if (key.startsWith('#')) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

/** 去重用的 URL 归一化：忽略片段、utm/spm 等跟踪参数与末尾斜杠。输入原 URL；输出去重键（解析失败返回原串）。 */
export function dedupeKey(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|spm$|from$|fbclid$|gclid$|share_|ref$|source$)/i.test(k)) u.searchParams.delete(k);
    }
    let s = u.toString();
    if (s.endsWith('/')) s = s.slice(0, -1);
    return s;
  } catch {
    return raw;
  }
}

const CHROME_HOSTS = ['microsoft.com', 'msn.com', 'msn.cn', 'google.com', 'gstatic.com', 'googleusercontent.com', 'mozilla.org', 'apple.com', 'adobe.com'];
const NAV_TITLES = /^(登录|注册|首页|主页|更多|下载|试试|帮助|反馈|设置|关于我们|Edge|Chrome|Firefox|Safari|MSN)$/i;

/**
 * 通用兜底解析：特定解析器 0 命中时，从页面里捞看起来像结果的锚点。
 * 输入 HTML、要忽略的站点域名（引擎自家域名）、上限与基准地址；输出 FreeHit[]。
 * 为什么需要：站点改版后专用选择器会失效，捞通用锚点比整条引擎直接报 0 强；但必须排除
 *     浏览器套件/导航/图片等噪声，否则会把「下载 Edge」这类链接当结果。
 */
export function parseGenericAnchors(
  html: string,
  opts: { ignoreHosts?: string[]; origin?: string; limit?: number } = {},
): FreeHit[] {
  const doc = parseDoc(html);
  const ignored = [...CHROME_HOSTS, ...(opts.ignoreHosts ?? [])];
  const limit = opts.limit ?? 10;
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  const anchors = doc.querySelectorAll('a[href]');
  for (let i = 0; i < anchors.length && out.length < limit; i += 1) {
    const a = anchors[i]!;
    const rawHref = decodeEntities(attrOf(a, 'href')).replace(/^\/\//, 'https://');
    let href = rawHref;
    if (opts.origin && href.startsWith('/')) {
      try {
        href = new URL(href, opts.origin).toString();
      } catch {
        continue;
      }
    }
    if (!/^https?:\/\//i.test(href)) continue;
    let host = '';
    try {
      host = new URL(href).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (ignored.some((entry) => host === entry || host.endsWith(`.${entry}`))) continue;
    if (/\.(png|jpe?g|gif|svg|ico|css|js|woff2?)(\?|$)/i.test(href)) continue;
    const title = textOf(a);
    if (!title || title.length < 2 || NAV_TITLES.test(title)) continue;
    const key = dedupeKey(href);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ title, url: href, snippet: '' });
  }
  return out;
}

/** 判断是不是搜狗/360 的签名中间页（/link?url=...）。输入 URL；输出布尔值。 */
export function isSignedRedirectUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    const isEngine = host === 'www.sogou.com' || host === 'sogou.com' || host === 'www.so.com' || host === 'so.com';
    return isEngine && u.pathname === '/link';
  } catch {
    return false;
  }
}

/**
 * 把搜狗/360 的签名中间页换回真实地址：manual 请求只读 302 的 Location。
 * 输入命中列表、http 与每跳超时；输出去掉中间页后的新数组（解不出来保留原链）。
 * 为什么最多解 6 条：每条多一次网络往返，全解会拖慢整次搜索；超出部分保留原链不影响点击。
 */
export async function resolveSignedLinks(hits: FreeHit[], http: HttpFn, timeoutMs = 3000): Promise<FreeHit[]> {
  const pending = hits.filter((h) => isSignedRedirectUrl(h.url)).slice(0, 6);
  if (pending.length === 0) return hits;
  await Promise.all(
    pending.map(async (hit) => {
      try {
        const res = await http(hit.url, {
          method: 'GET',
          headers: { 'User-Agent': DEFAULT_UA, Accept: 'text/html,*/*' },
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
        const location = res.headers.get('location');
        if (!location) return;
        const next = new URL(location, hit.url);
        if (next.protocol !== 'http:' && next.protocol !== 'https:') return;
        // 搜狗经常把你跳到反爬页而不是文章页；这不是真实地址，保留原链更好
        if (/antispider|captcha/i.test(next.pathname) || /antispider/i.test(next.hostname)) return;
        if (isSignedRedirectUrl(next.toString())) return;
        hit.url = next.toString();
      } catch {
        // 解不出来就保留原链，不阻塞、不报错
      }
    }),
  );
  return hits;
}


/**
 * 用浏览器能力渲染页面（没有则返回 null，不抛错）。
 * 输入 ctx 与 URL 及等待毫秒；输出页面纯文本或 null。
 * 为什么吞掉浏览器错误：浏览器兜底是最后一道尝试，失败时保留原来的 HTTP 结果/错误即可。
 */
export async function browserRenderIfAvailable(
  ctx: { browser?: (url: string, waitMs?: number) => Promise<string> },
  url: string,
  waitMs = 3000,
): Promise<string | null> {
  if (!ctx.browser) return null;
  try {
    const text = await ctx.browser(url, waitMs);
    return text && text.trim() ? text : null;
  } catch {
    return null;
  }
}

/** 只收明显垃圾域名；宁可漏判也不误杀正常站点（参考 dsh-free-search 的保守口径）。 */
const SPAM_DOMAIN_RE = /(^|\.)(?:casino\d*|bet\d+|payday-?loans?|replica(?:s)?|fake|spam|porn|xxx|adult|sex)\.(?:com|net|org|top|xyz|club|site|online|info|biz)$/i;

/** 提取查询词用于相关性门控：拉丁词取长度≥2，CJK 取相邻双字。输入查询；输出词数组。 */
export function freeQueryTerms(query: string): string[] {
  const text = String(query ?? '').normalize('NFKC').toLowerCase();
  const stop = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'how', 'what', 'when', 'where', 'which', 'who', 'why', 'can', 'are', 'was', 'not', 'yes', 'vs', 'via', 'about', 'into', 'your']);
  const terms: string[] = [];
  const seen = new Set<string>();
  const add = (term: string): void => {
    if (!term || seen.has(term) || terms.length >= 16) return;
    seen.add(term);
    terms.push(term);
  };
  for (const m of text.matchAll(/[a-z0-9]{2,}/g)) if (!stop.has(m[0])) add(m[0]);
  for (const m of text.matchAll(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g)) {
    const seg = m[0];
    if (seg.length === 1) continue;
    for (let i = 0; i < seg.length - 1; i += 1) add(seg.slice(i, i + 2));
  }
  return terms;
}

/**
 * 判断一批免费引擎结果是否和查询相关（dsh-free-search looksRelevant 的保守版本）。
 * 输入查询与命中；输出布尔值。无可用查询词（单字/纯符号）时一律放行。
 */
export function looksRelevantFree(query: string, hits: FreeHit[]): boolean {
  const terms = freeQueryTerms(query);
  if (terms.length === 0 || hits.length === 0) return true;
  const strong = terms.filter((t) => !/^\d+$/.test(t));
  const usable = strong.length > 0 ? strong : terms;
  const titleStrong = strong.filter((t) => /[\u3400-\u9fff]/.test(t) || t.length >= 4);
  const titleTokens = titleStrong.length > 0 ? titleStrong : usable;
  const matched = new Set<string>();
  const titleMatched = new Set<string>();
  let relevant = 0;
  for (const hit of hits) {
    const title = `${hit.title ?? ''}`.toLowerCase();
    const hay = `${title} ${hit.snippet ?? ''} ${hit.url ?? ''}`.toLowerCase();
    const found = usable.filter((t) => hay.includes(t));
    if (found.length > 0) {
      relevant += 1;
      for (const t of found) matched.add(t);
      for (const t of titleTokens) if (title.includes(t)) titleMatched.add(t);
    }
  }
  const enoughSources = relevant >= Math.max(1, Math.ceil(hits.length / 3));
  const enoughTokens = matched.size >= Math.min(2, usable.length) || matched.size / usable.length >= 0.5;
  return enoughSources && enoughTokens && titleMatched.size > 0;
}

/**
 * 结果质量门控：过滤明显垃圾域名；整批都不沾查询词时按空结果处理。
 * 输入查询与去重后的命中；输出过滤后的命中。为什么整批丢而不是逐条丢：低相关批次往往
 * 是引擎返回了缓存页/无关推荐，逐条留会污染融合结果。
 */
export function gateFreeHits(query: string, hits: FreeHit[]): FreeHit[] {
  const clean = hits.filter((h) => {
    try {
      return !SPAM_DOMAIN_RE.test(new URL(h.url).hostname.toLowerCase());
    } catch {
      return false;
    }
  });
  return looksRelevantFree(query, clean) ? clean : [];
}

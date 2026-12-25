import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { htmlToMarkdown } from './markdown.js';
import type { FetchedLink } from '../providers/types.js';

export interface Extracted {
  title?: string;
  text: string;
  links: FetchedLink[];
  via: string;
}

export interface ExtractOptions {
  /** true 时把 Readability 正文 HTML 转成真 Markdown；默认 false 保持纯文本 */
  markdown?: boolean;
}

/**
 * 收集正文里的链接。
 * 输入：document 与页面 URL（用于解析相对地址）；输出：最多 200 条、按 resolved href 去重的链接。
 * 为什么要去重：导航/侧栏里有大量 `href="#top"` 这类同页变体，不去重会把 200 条配额吃光。
 */
function collectLinks(document: unknown, base: string): FetchedLink[] {
  const doc = document as {
    querySelectorAll(selector: string): ArrayLike<{
      getAttribute(name: string): string | null;
      textContent: string | null;
    }>;
  };

  const out: FetchedLink[] = [];
  const seen = new Set<string>();
  const nodes = doc.querySelectorAll('a[href]');
  for (let i = 0; i < nodes.length && out.length < 200; i += 1) {
    const node = nodes[i];
    if (!node) continue;
    const href = node.getAttribute('href');
    if (!href) continue;
    // 纯锚点（#top / #comment-1）指向本页，不是新链接
    if (href.trim().startsWith('#')) continue;
    try {
      const resolved = new URL(href, base);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
      const key = resolved.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ text: (node.textContent ?? '').trim().slice(0, 200), href: key });
    } catch {
      // 跳过非法 href
    }
  }
  return out;
}

/** 数字实体：越界/非法码点原样退回空串，避免 RangeError */
function safeCodePoint(code: number): string {
  if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

/** 把 Readability 给的 HTML 片段转成带段落边界的纯文本（textContent 会把段落连成一行） */
function htmlToText(html: string): string {
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote|pre)>/gi, '\n')
    // 标签匹配要认引号：`<a title="2024 > 2023">` 里属性值带 `>` 时，
    // `[^>]+` 会在第一个 `>` 截断，把属性残片当正文留下来
    .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, '');
  // 顺序很重要：先解 &lt;/&gt; 等具名实体，最后才解 &amp;。
  // 反过来会把 `&amp;lt;` 双重解码成 '<'，把本该显示的字面量吃掉
  const decoded = withBreaks
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => safeCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
  return decoded.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 页面声明 <base href> 时，相对链接要以它为基准，而不是当前页 URL。
 * 解析失败就回退当前页，不能让一条坏 base 把整页链接都丢掉。
 */
function effectiveBase(document: unknown, fallback: string): string {
  const el = (
    document as { querySelector(selector: string): { getAttribute(name: string): string | null } | null }
  ).querySelector('base[href]');
  const raw = el?.getAttribute('href');
  if (!raw) return fallback;
  try {
    return new URL(raw, fallback).toString();
  } catch {
    return fallback;
  }
}

export function extractReadable(html: string, url: string, opts: ExtractOptions = {}): Extracted {
  const { document } = parseHTML(html);
  // 噪声节点必须在取正文之前删掉：body.textContent 会把内联 <script> 的整段 bundle
  // 源码当成正文，SPA 壳页面尤其明显
  for (const selector of ['script', 'style', 'noscript', 'template']) {
    const noisy = (document as unknown as { querySelectorAll(s: string): ArrayLike<{ remove(): void }> })
      .querySelectorAll(selector);
    for (let i = 0; i < noisy.length; i += 1) noisy[i]?.remove();
  }

  // 先算一次有效基准（尊重 <base href>）：links 与 Markdown 相对地址都按它解析
  const base = effectiveBase(document, url);
  const links = collectLinks(document, base);
  const docTitle = (document as unknown as { title?: string }).title;
  // Readability 会就地改写 document（删节点、拆 br）；先留一份兜底正文，
  // 否则「抽不出正文但 body 可用」的页面拿到的是被裁剪过的残片
  const bodySnapshot = (
    (document as unknown as { body?: { textContent?: string } }).body?.textContent ?? ''
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  try {
    // parse() 会修改传入的文档；给它克隆一份，保留下面的 body 兜底
    const clone = (
      document as unknown as { cloneNode(deep: boolean): unknown }
    ).cloneNode(true);
    const reader = new Readability(
      clone as ConstructorParameters<typeof Readability>[0],
      { charThreshold: 200 },
    );
    const article = reader.parse();
    if (article) {
      // content 是带段落标签的 HTML；markdown 模式转成真 Markdown，
      // 其余模式保持原来的换行纯文本
      const text = article.content
        ? opts.markdown
          ? htmlToMarkdown(article.content, base)
          : htmlToText(article.content)
        : (article.textContent ?? '').trim();
      if (text.length > 0) {
        return {
          ...(article.title ? { title: article.title } : {}),
          text,
          links,
          via: 'readability',
        };
      }
    }
  } catch {
    // 交给兜底
  }

  return {
    ...(docTitle ? { title: docTitle } : {}),
    text: bodySnapshot,
    links,
    via: 'body-text',
  };
}

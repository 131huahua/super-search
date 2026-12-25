import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

/**
 * 把原始 href/src 解析为绝对 http(s) URL。
 * 输入：原始属性值、页面基准 URL；输出：绝对 URL 字符串，或 null（空值/非法/非 http(s)/data:）。
 * 为什么与 collectLinks 同样只放行 http/https：正文里的 javascript:/mailto:/data: 链接
 * 如果原样写进 Markdown，模型或下游渲染器可能把它当成可点击目标；非法链接只保留可见文本。
 * 为什么 data: 图片直接丢弃：Readability 正文里常见的 base64 图片会撑爆 max_chars 预算。
 */
function resolveHttpUrl(raw: string | null | undefined, baseUrl: string): string | null {
  const value = (raw ?? '').trim();
  if (!value || /^data:/i.test(value)) return null;
  try {
    const resolved = new URL(value, baseUrl || undefined);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

/**
 * 百分号编码会破坏 Markdown 链接目标语法的字符。
 * 输入：已通过 http(s) 校验的绝对 URL；输出：可安全放进 `<...>` 目标的 URL。
 * 为什么连括号/方括号也编码：页面可控的 href 里若含 `)[x](javascript:...)`，
 * 不编码就会提前闭合当前链接并伪造出第二个链接；`<...>` 配合编码后，
 * 目标内部不再有能闭合 Markdown 语法的分隔符。
 */
function encodeMarkdownDestination(url: string): string {
  return url.replace(/[()<>[\]\\]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

/**
 * 转义链接文字中尚未转义的方括号。
 * 输入：Turndown 处理后的链接文字或兜底 URL；输出：不会提前闭合 `[...]` 的单行文字。
 * 为什么不能直接全局替换：Turndown 已把普通文本里的 `]` 转成 `\]`；
 * 再补一层反斜杠会变成字面 `\\`，让后面的 `]` 反而变成未转义闭合符。
 */
function escapeLinkLabel(text: string): string {
  let out = '';
  for (const ch of text) {
    if (ch === '[' || ch === ']') {
      let slashes = 0;
      for (let j = out.length - 1; j >= 0 && out[j] === '\\'; j -= 1) slashes += 1;
      if (slashes % 2 === 0) out += '\\';
    }
    out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * 把 HTML 片段转成 Markdown（标题 / 列表 / 链接 / 图片 / 代码 / 表格）。
 * 输入：Readability 的 article.content 或任意 HTML 片段，以及已解析好的页面基准 URL；
 * 输出：规范化后的 Markdown 字符串（空输入返回空串）。
 * 为什么用 turndown + turndown-plugin-gfm：手写表格与嵌套列表的边界很容易出错，
 * 这两个库只做 HTML→Markdown 转换，不参与抓取/网络请求。
 */
export function htmlToMarkdown(html: string, baseUrl: string): string {
  if (!html.trim()) return '';

  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    fence: '```',
    bulletListMarker: '-',
    emDelimiter: '*',
    strongDelimiter: '**',
    linkStyle: 'inlined',
  });

  service.use(gfm);
  // 噪声节点直接移除，不能只靠 turndown 忽略标签：script/style 里的文本会被当成正文留下来
  service.remove(['script', 'style', 'noscript', 'template', 'head', 'title']);

  // 自定义链接规则：解析相对地址、限定 http(s)，非法 href 仅保留链接文字
  service.addRule('absoluteHttpLink', {
    filter: (node) => node.nodeName.toLowerCase() === 'a',
    replacement: (content, node) => {
      const href = resolveHttpUrl(node.getAttribute('href'), baseUrl);
      if (!href) return content;
      const label = content.trim() ? escapeLinkLabel(content) : escapeLinkLabel(href);
      return `[${label}](<${encodeMarkdownDestination(href)}>)`;
    },
  });

  // 自定义图片规则：相对地址绝对化，data:/非法地址丢弃（不留下坏链接）
  service.addRule('absoluteHttpImage', {
    filter: 'img',
    replacement: (_content, node) => {
      const src = resolveHttpUrl(node.getAttribute('src'), baseUrl);
      if (!src) return '';
      const alt = (node.getAttribute('alt') ?? '')
        .replace(/\s+/g, ' ')
        .replace(/([\[\]])/g, '\\$1')
        .trim();
      return `![${alt}](<${encodeMarkdownDestination(src)}>)`;
    },
  });

  // NBSP 归一为普通空格；连续 3 个以上换行折叠为 2 个，保证段落间距稳定
  return service
    .turndown(html)
    .replace(/\u00a0/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

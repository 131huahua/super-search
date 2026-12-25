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
 * 给尚未被反斜杠转义的指定字符前补反斜杠。
 * 输入：文本与需要转义的字符集合；输出：转义后的文本。
 * 为什么要数前面连续反斜杠：Turndown 已把普通文本里的 `]` 和行首 `>` 转义；
 * 直接全局替换会变成 `\\]`（字面反斜杠 + 未转义闭合符），反而破坏语法。
 */
function escapeUnescapedChars(text: string, chars: string): string {
  let out = '';
  for (const ch of text) {
    if (chars.includes(ch)) {
      let slashes = 0;
      for (let j = out.length - 1; j >= 0 && out[j] === '\\'; j -= 1) slashes += 1;
      if (slashes % 2 === 0) out += '\\';
    }
    out += ch;
  }
  return out;
}

/**
 * 转义链接文字中尚未转义的方括号。
 * 输入：Turndown 处理后的链接文字或兜底 URL；输出：不会提前闭合 `[...]` 的单行文字。
 * 尖括号已由 service.escape 在文本节点层转义；这里保留代码跨内的原始字符不改。
 */
function escapeLinkLabel(text: string): string {
  return escapeUnescapedChars(text, '[]').replace(/\s+/g, ' ').trim();
}

/**
 * 判断表格是否带表头行（thead 或首行全是 th）。
 * 输入：table 节点；输出：true 表示 GFM 插件可以转成表格，false 走安全纯文本兜底。
 * 为什么需要：turndown-plugin-gfm 对无表头表格调用 keep() 输出原始 outerHTML，
 * 页面里的 onclick/onerror 等属性会原样进入 Markdown；改为返回已转换的子内容。
 */
function hasTableHeading(node: unknown): boolean {
  const table = node as unknown as {
    rows?: ArrayLike<{ parentNode?: { nodeName?: string }; cells?: ArrayLike<{ nodeName?: string }> }>;
  };
  const firstRow = table.rows?.[0];
  if (!firstRow) return false;
  if (firstRow.parentNode?.nodeName?.toUpperCase() === 'THEAD') return true;
  const cells = firstRow.cells ? Array.from(firstRow.cells) : [];
  return cells.length > 0 && cells.every((c) => c.nodeName?.toUpperCase() === 'TH');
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

  // 原始 HTML 防护：文本节点的 < > 统一转义，页面里 &lt;script&gt; 这类文本解出来
  // 不会在 Markdown 渲染器里变成可执行标签；代码跨/围栏内由 Turndown 自己跳过转义。
  const baseEscape = service.escape.bind(service);
  service.escape = (text: string): string => escapeUnescapedChars(baseEscape(text), '<>');

  // 无表头表格不能走插件 keep() 输出 outerHTML（会带页面 onclick/onerror 属性）；
  // 本规则比插件规则先匹配，返回已转换的单元格内容作为普通文本表格行。
  service.addRule('safeTableWithoutHeading', {
    filter: (node) => node.nodeName.toLowerCase() === 'table' && !hasTableHeading(node),
    replacement: (content) => `\n\n${content.trim()}\n\n`,
  });

  // 自定义链接规则：解析相对地址、限定 http(s)，非法 href 仅保留链接文字
  service.addRule('absoluteHttpLink', {
    filter: (node) => node.nodeName.toLowerCase() === 'a',
    replacement: (content, node) => {
      const href = resolveHttpUrl(node.getAttribute('href'), baseUrl);
      if (!href) return content;
      const fallback = escapeLinkLabel(escapeUnescapedChars(href, '<>'));
      const label = content.trim() ? escapeLinkLabel(content) : fallback;
      return `[${label}](<${encodeMarkdownDestination(href)}>)`;
    },
  });

  // 自定义图片规则：相对地址绝对化，data:/非法地址丢弃（不留下坏链接）
  service.addRule('absoluteHttpImage', {
    filter: 'img',
    replacement: (_content, node) => {
      const src = resolveHttpUrl(node.getAttribute('src'), baseUrl);
      if (!src) return '';
      const rawAlt = (node.getAttribute('alt') ?? '').replace(/\s+/g, ' ');
      const alt = escapeUnescapedChars(rawAlt.replace(/\\/g, '\\\\'), '[]<>').trim();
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

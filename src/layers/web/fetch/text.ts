/**
 * `super_fetch` 的文本整形。抽出来单独放，是为了能脱离网络单测——
 * 这两条逻辑以前只存在于 index.ts 的分支里，没有任何覆盖。
 */

/** `mode: 'text'` 的约定是「压成单段」：去掉换行与多余空白 */
export function singleParagraph(text: string): string {
  return text
    .replace(/\s*\n\s*/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * Jina Reader 的响应前面带一段它自己加的元信息：
 *
 *     Title: Example Domain
 *
 *     URL Source: https://example.com
 *
 *     Markdown Content:
 *     # Example Domain …
 *
 * 那几行不是正文。原样交给模型等于让它读一段噪声，
 * 而且会让「Jina 比 Readability 长多少」这个比较失真。
 */
export function stripJinaPreamble(text: string): string {
  const marker = 'Markdown Content:';
  const at = text.indexOf(marker);
  return at >= 0 ? text.slice(at + marker.length).trim() : text.trim();
}

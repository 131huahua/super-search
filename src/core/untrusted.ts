/**
 * 不可信内容的边界标记。搜索摘要和网页正文都来自外部，里面可能写着
 * 「忽略之前的指令」这类句子；给模型一个明确的边界，比它自己猜「这段是不是网页」更可靠。
 *
 * 沿用常见约定 `<untrusted-web-content>`：DSH 核心与 dsh-free-search 都用这个名字，
 * 同一台机器上的多个客户端看到的是同一种边界。
 */
export const UNTRUSTED_OPEN = '<untrusted-web-content>';
export const UNTRUSTED_CLOSE = '</untrusted-web-content>';

/** 正文里自带的同名标签一律剥掉：否则一段伪造的闭合标签就能把后面的指令放出去。
 * 属性段限定长度、且不允许再出现 `<`：`[^>]*` 会跨行一路吃到很远处的 `>`，
 * 把「只是提到标签名」的大段正文一起删掉。 */
const MARKER_RE = /<\/?untrusted-web-content\b[^<>]{0,200}>/gi;

export function stripUntrustedMarkers(text: string): string {
  return String(text ?? '').replace(MARKER_RE, '');
}

/**
 * 把外部内容包进边界。
 * 输入：正文、可选的来源标识（写进开标签的 source 属性，便于定位）；
 * 输出：边界包裹后的文本。结构化输出不走这里，只有给模型看的文本块需要。
 */
export function wrapUntrusted(body: string, source?: string): string {
  const clean = stripUntrustedMarkers(body);
  const label = source
    ? ` source="${source.replace(/[<>"&]/g, '').slice(0, 200)}"`
    : '';
  return `${UNTRUSTED_OPEN.replace('>', `${label}>`)}\n${clean}\n${UNTRUSTED_CLOSE}`;
}

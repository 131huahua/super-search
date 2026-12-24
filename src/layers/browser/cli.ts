/**
 * 浏览器驱动 CLI：给 Python 社区层（没有 ego 时）调用。
 *
 * 做什么：从 stdin 读 JSON {url, expression?, waitMs?, timeoutMs?}，用系统 Chrome/Edge 渲染并输出 JSON。
 * 输入：stdin JSON；输出：stdout JSON（成功带 title/url/text/result/via，失败带 error）。
 * 为什么永远 exit 0：调用方（Python browser.py）按 JSON 里的 error 判断失败原因；
 *     抛栈退出只会得到一段 stderr，无法区分「没浏览器」和「页面超时」。
 */

import { renderWithSystemBrowser } from './driver.js';

async function main(): Promise<void> {
  let raw = '';
  for await (const chunk of process.stdin) raw += String(chunk);
  let req: { url?: unknown; expression?: unknown; waitMs?: unknown; timeoutMs?: unknown };
  try {
    req = JSON.parse(raw || '{}') as typeof req;
  } catch (err) {
    process.stdout.write(JSON.stringify({ error: `请求不是合法 JSON：${err instanceof Error ? err.message : String(err)}` }));
    return;
  }
  if (typeof req.url !== 'string' || !/^https?:\/\//i.test(req.url)) {
    process.stdout.write(JSON.stringify({ error: 'url 必须是 http(s) 地址' }));
    return;
  }
  try {
    const out = await renderWithSystemBrowser({
      url: req.url,
      ...(typeof req.expression === 'string' ? { expression: req.expression } : {}),
      ...(typeof req.waitMs === 'number' ? { waitMs: req.waitMs } : {}),
      ...(typeof req.timeoutMs === 'number' ? { timeoutMs: req.timeoutMs } : {}),
    });
    process.stdout.write(JSON.stringify(out));
  } catch (err) {
    process.stdout.write(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
}

await main();

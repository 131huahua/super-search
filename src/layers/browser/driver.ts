/**
 * 系统浏览器通用驱动（Chrome / Edge headless + CDP）：没有 ego-browser 时的浏览器兜底。
 *
 * 做什么：用本机 Chrome/Edge 以无头模式打开网页，等页面渲染后执行一段 JS 并返回结果。
 * 输入：{ url, expression?, waitMs?, timeoutMs? }。
 * 输出：{ title, url, text, result, via:'browser:cdp' }。
 * 为什么直接说 CDP 而不是装 Playwright：Super Search 是单包分发，不能再拖一个几百 MB 的
 *     浏览器/驱动依赖；Node 24 自带 WebSocket，Chrome/Edge 自带 --remote-debugging-port，够用。
 * 为什么用临时 user-data-dir：不能碰用户正在用的浏览器配置目录（会被锁），每次用完删掉；
 *     代价是拿不到用户的登录态——需要登录态的兜底仍优先走 ego。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectBrowserCapabilities } from './index.js';
import { assertSafeUrl } from '../web/fetch/guard.js';

export interface RenderOptions {
  url: string;
  /** 在页面上下文里执行的 JS 表达式，返回值会被序列化；默认返回 title/url/body.innerText */
  expression?: string;
  /** 页面 load 之后额外等待的毫秒数（SPA 渲染） */
  waitMs?: number;
  /** 整次启动+渲染的超时 */
  timeoutMs?: number;
}

export interface RenderResult {
  title: string;
  url: string;
  text: string;
  result?: unknown;
  via: 'browser:cdp';
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
  sessionId?: string;
}

const DEFAULT_WAIT_MS = 2500;
const DEFAULT_TIMEOUT_MS = 30_000;

/** 简单睡眠。输入毫秒；输出 Promise。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 默认抽取表达式：与 Python 版 browser_read 的通用抽取保持同一形状。输入无；输出 JS 表达式串。 */
export function defaultExtractExpression(): string {
  return `(() => ({
    title: document.title || "",
    url: location.href || "",
    text: (document.body && document.body.innerText) || ""
  }))()`;
}

/**
 * 启动系统浏览器并建立 CDP 连接。
 * 输入：整次渲染剩余的超时预算；输出 { child, ws, send, close, dir }。
 * 失败时（启动超时/进程退出/CDP 连接失败）先杀子进程并安排删临时目录再抛出，
 * 否则失败路径会留下孤儿 Chrome 进程与 super-search-browser-* 目录。
 * 为什么从 stderr 解析 ws 地址：--remote-debugging-port=0 由系统分配端口，只有 stderr 的
 *     "DevTools listening on ws://..." 才告诉了我们实际端口。
 */
async function launchBrowser(timeoutMs: number): Promise<{
  child: ChildProcess;
  ws: WebSocket;
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>;
  dir: string;
  close: (reason?: string) => void;
}> {
  const cap = detectBrowserCapabilities();
  const browser = cap.system[0];
  if (!browser) {
    throw new Error('没有可用的系统 Chrome / Edge（只有 ego 或都没有）；无法使用通用浏览器驱动');
  }
  const WS = (globalThis as unknown as { WebSocket?: new (url: string) => WebSocket }).WebSocket;
  if (!WS) throw new Error('当前 Node 版本没有内置 WebSocket（需要 Node 22+）');
  const dir = mkdtempSync(join(tmpdir(), 'super-search-browser-'));
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-features=Translate',
    '--remote-debugging-port=0',
    `--user-data-dir=${dir}`,
    'about:blank',
  ];
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let closed = false;
  let child: ChildProcess | null = null;
  let ws: WebSocket | null = null;

  // 临时目录不能刚 kill 就立刻删（Windows 可能还占着句柄）：统一延迟清理，删不掉交给系统 tmp 清理
  const removeDirLater = (): void => {
    setTimeout(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 忽略
      }
    }, 500).unref?.();
  };

  // 统一拒绝所有在途 CDP 请求：ws 断开 / 进程退出 / 整体超时关闭时 send() 不能永远悬着
  const rejectAllPending = (err: Error): void => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  // 幂等关闭：先拒 pending（让 await send 立即拿到失败原因），再关 ws、杀进程、延迟删目录
  const close = (reason = '浏览器连接已关闭'): void => {
    if (closed) return;
    closed = true;
    rejectAllPending(new Error(reason));
    try {
      ws?.close();
    } catch {
      // 已关闭
    }
    try {
      child?.kill();
    } catch {
      // 已退出
    }
    removeDirLater();
  };

  try {
    child = spawn(browser.executable, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    let wsUrl: string | null = null;
    const started = Date.now();
    // 等 stderr 出现 DevTools 地址；超时或进程提前退出都要立刻失败，不能挂在 Promise 上
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`浏览器启动超时（${timeoutMs}ms）`)), timeoutMs);
      const onData = (chunk: Buffer): void => {
        stderr += chunk.toString('utf8');
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m && !wsUrl) {
          wsUrl = m[1]!;
          clearTimeout(timer);
          resolve();
        }
      };
      child!.stderr?.on('data', onData);
      child!.once('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`浏览器启动失败：${err.message}`));
      });
      child!.once('exit', (code) => {
        if (!wsUrl) {
          clearTimeout(timer);
          reject(new Error(`浏览器提前退出（exit ${code}）：${stderr.slice(0, 200)}（耗时 ${Date.now() - started}ms）`));
          return;
        }
        // 启动后浏览器崩溃/被杀：立刻关闭并拒掉所有在途 CDP 请求，不等到 overall 定时器
        if (!closed) close(`浏览器进程已退出（exit ${code}）`);
      });
    });

    const socket = new WS(wsUrl!);
    ws = socket;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 5000);
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket 连接失败'));
      });
    });
    // 连接建立后监听断开事件：在途 send() 必须被拒绝，不能挂起
    socket.addEventListener('close', () => rejectAllPending(new Error('CDP WebSocket 已关闭')));
    socket.addEventListener('error', () => rejectAllPending(new Error('CDP WebSocket 出错')));
    // 收到 CDP 响应按 id 找到 pending 并 resolve/reject
    socket.addEventListener('message', (event: MessageEvent) => {
      let msg: CdpMessage;
      try {
        msg = JSON.parse(String(event.data)) as CdpMessage;
      } catch {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP 调用失败'));
        else p.resolve(msg.result ?? {});
      }
    });
    const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error('浏览器连接已关闭'));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve: (v) => resolve(v as Record<string, unknown>), reject });
        try {
          socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        } catch (err) {
          pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    return { child: child!, ws: socket, send, dir, close };
  } catch (err) {
    close(err instanceof Error ? err.message : String(err));
    throw err;
  }
}

export type BrowserRequestVerdict =
  | { ok: true }
  | { ok: false; fatal: boolean; error: Error };

/**
 * 判断浏览器发出的单个请求（主文档、iframe、子资源、每一跳重定向）是否允许放行。
 * 输入：请求 URL、是否主文档（主文档被拒要终止整次渲染）；输出：放行或拒绝结论。
 * 为什么不只拦主文档：恶意页面的 iframe 或 fetch/img 子资源同样能打向内网/云元数据；
 *    CDP Fetch 对每个请求（含每一跳重定向）都会暂停一次，所以这里必须逐请求校验。
 * 为什么放行 data:/blob:/about:：它们是浏览器本地合成内容，不产生网络连接，
 *    连同 http(s) 一起拒绝会破坏内联图片/Worker/空白 iframe，却没减少任何 SSRF 面。
 * 为什么子资源被拒只 failRequest 不终止整页：第三方广告/统计 iframe 撞到内网地址
 *    只应被拦掉，不能把用户真正要看的页面一起关掉；主文档被拒才设置 fatal 并关闭。
 */
export async function validateBrowserRequest(rawUrl: string, mainFrame: boolean): Promise<BrowserRequestVerdict> {
  let protocol = '';
  try {
    protocol = new URL(rawUrl).protocol.toLowerCase();
  } catch {
    return {
      ok: false,
      fatal: mainFrame,
      error: new Error(`浏览器拒绝访问不安全地址：无效 URL ${rawUrl.slice(0, 120)}`),
    };
  }
  if (protocol === 'data:' || protocol === 'blob:' || protocol === 'about:') {
    return { ok: true };
  }
  try {
    await assertSafeUrl(rawUrl);
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      fatal: mainFrame,
      error: new Error(`浏览器拒绝访问不安全地址：${message}`),
    };
  }
}

/**
 * 用系统浏览器打开 URL 并执行表达式。
 * 输入：RenderOptions；输出：RenderResult。
 * 安全：初始 URL 与浏览器发出的每个请求（主文档/iframe/子资源/重定向）都过
 *     assertSafeUrl（与 fetch 层同一 SSRF 守卫），避免页面跳过初始检查打内网或回环地址。
 */
export async function renderWithSystemBrowser(opts: RenderOptions): Promise<RenderResult> {
  // 先校验初始 URL：不合法直接拒绝，连浏览器都不用启动（CLI 与进程内两条调用路径统一在此拦）
  await assertSafeUrl(opts.url);
  const timeoutMs = Math.max(3000, Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, 120_000));
  const waitMs = Math.max(0, Math.min(opts.waitMs ?? DEFAULT_WAIT_MS, 20_000));
  // 整次“启动 + 渲染”共用一个绝对 deadline，避免 launch 与等 load 各吃一份 timeout 变成 2×timeout
  const deadline = Date.now() + timeoutMs;
  const b = await launchBrowser(Math.max(500, deadline - Date.now()));
  // 到 deadline 后多留 1 秒收尾；close 会拒绝在途 CDP 请求，调用方不会挂住
  const overall = setTimeout(
    () => b.close(`浏览器渲染超时（${timeoutMs}ms）`),
    Math.max(1, deadline - Date.now()) + 1000,
  ).unref?.();
  let blockedNav: Error | null = null;
  let onCdpMessage: ((event: MessageEvent) => void) | null = null;
  try {
    const target = await b.send('Target.createTarget', { url: 'about:blank' });
    const targetId = String(target.targetId ?? '');
    if (!targetId) throw new Error('CDP 创建页面失败');
    const attached = await b.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = String(attached.sessionId ?? '');
    await b.send('Page.enable', {}, sessionId);
    await b.send('Runtime.enable', {}, sessionId);
    // 主文档每一跳（含重定向）都校验：只校验 opts.url 会被 302 到内网绕过
    const tree = await b.send('Page.getFrameTree', {}, sessionId).catch(() => ({} as Record<string, unknown>));
    const mainFrameId = String(
      (tree.frameTree as { frame?: { id?: unknown } } | undefined)?.frame?.id ?? targetId,
    );
    onCdpMessage = (event: MessageEvent): void => {
      let msg: CdpMessage;
      try {
        msg = JSON.parse(String(event.data)) as CdpMessage;
      } catch {
        return;
      }
      if (msg.method !== 'Fetch.requestPaused' || !msg.params || blockedNav) return;
      const requestId = String(msg.params.requestId ?? '');
      const request = msg.params.request as { url?: unknown } | undefined;
      const url = typeof request?.url === 'string' ? request.url : '';
      const frameId = typeof msg.params.frameId === 'string' ? msg.params.frameId : '';
      const resourceType = typeof msg.params.resourceType === 'string' ? msg.params.resourceType : '';
      const session = msg.sessionId ?? sessionId;
      if (!requestId || !url) return;
      // 只有主 frame 是 fatal；iframe 与子资源（含每一跳重定向）都校验，但拒绝时只 fail 该请求
      const isMainFrame = frameId ? frameId === mainFrameId : resourceType === 'Document';
      // 校验是异步 DNS/协议检查：先暂停该请求，结论回来后再放行或拦截
      void (async () => {
        const verdict = await validateBrowserRequest(url, isMainFrame);
        if (verdict.ok) {
          try {
            await b.send('Fetch.continueRequest', { requestId }, session);
          } catch {
            // 连接已关闭，无需处理
          }
          return;
        }
        try {
          await b.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, session);
        } catch {
          // 连接已关闭
        }
        if (verdict.fatal) {
          if (!blockedNav) blockedNav = verdict.error;
          b.close(verdict.error.message);
        }
      })();
    };
    // 不加 resourceType 过滤：Document/iframe/XHR/fetch/script/img 等所有网络请求都过同一守卫
    await b.send(
      'Fetch.enable',
      { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
      sessionId,
    );
    b.ws.addEventListener('message', onCdpMessage);
    await b.send('Page.navigate', { url: opts.url }, sessionId);
    // 等 load：轮询 readyState 比监听事件更稳（事件可能早于监听注册到达）
    while (Date.now() < deadline && !blockedNav) {
      await sleep(250);
      if (blockedNav) break;
      try {
        const r = await b.send(
          'Runtime.evaluate',
          { expression: 'document.readyState', returnByValue: true },
          sessionId,
        );
        if (r.result && (r.result as { value?: unknown }).value === 'complete') {
          break;
        }
      } catch (err) {
        if (blockedNav) break;
        // 超时/连接关闭/进程退出要立刻抛出明确原因，不能吞掉后再干等
        if (err instanceof Error && /超时|已关闭|已退出|拒绝访问/.test(err.message)) throw err;
        // 页面还在导航，继续等
      }
    }
    if (blockedNav) throw blockedNav;
    // 剩余预算里再等 waitMs，不让额外等待突破整体 deadline
    const waitBudget = Math.max(0, Math.min(waitMs, deadline - Date.now()));
    if (waitBudget > 0) await sleep(waitBudget);
    if (blockedNav) throw blockedNav;
    const expression = opts.expression || defaultExtractExpression();
    const evalRes = await b.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    if (evalRes.exceptionDetails) {
      const d = evalRes.exceptionDetails as { text?: string; exception?: { description?: string } };
      throw new Error(`页面脚本执行失败：${d.exception?.description || d.text || 'unknown'}`);
    }
    // Runtime.evaluate 的 result.value 可能不是对象（自定义表达式返回字符串/数字）：
    // 按契约返回 text/result，别把原始值强当对象导致 text 成空串还被当成成功
    const rawValue = (evalRes.result as { value?: unknown } | undefined)?.value;
    if (typeof rawValue !== 'object' || rawValue === null || Array.isArray(rawValue)) {
      const text =
        rawValue === undefined || rawValue === null
          ? ''
          : typeof rawValue === 'string'
            ? rawValue
            : String(rawValue);
      await b.send('Target.closeTarget', { targetId }).catch(() => {});
      return {
        title: '',
        url: opts.url,
        text,
        ...(rawValue !== undefined ? { result: rawValue } : {}),
        via: 'browser:cdp',
      };
    }
    const value = rawValue as Record<string, unknown>;
    await b.send('Target.closeTarget', { targetId }).catch(() => {});
    return {
      title: String(value.title ?? ''),
      url: String(value.url ?? opts.url),
      text: String(value.text ?? ''),
      ...(Object.keys(value).length > 0 ? { result: value } : {}),
      via: 'browser:cdp',
    };
  } finally {
    if (overall) clearTimeout(overall);
    if (onCdpMessage) b.ws.removeEventListener('message', onCdpMessage);
    b.close();
  }
}

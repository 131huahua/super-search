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
 * 输入：超时；输出 { child, ws, send, close, dir }。
 * 为什么从 stderr 解析 ws 地址：--remote-debugging-port=0 由系统分配端口，只有 stderr 的
 *     "DevTools listening on ws://..." 才告诉了我们实际端口。
 */
async function launchBrowser(timeoutMs: number): Promise<{
  child: ChildProcess;
  ws: WebSocket;
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>;
  dir: string;
  close: () => void;
}> {
  const cap = detectBrowserCapabilities();
  const browser = cap.system[0];
  if (!browser) {
    throw new Error('没有可用的系统 Chrome / Edge（只有 ego 或都没有）；无法使用通用浏览器驱动');
  }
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
  const child = spawn(browser.executable, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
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
    child.stderr.on('data', onData);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`浏览器启动失败：${err.message}`));
    });
    child.on('exit', (code) => {
      if (!wsUrl) {
        clearTimeout(timer);
        reject(new Error(`浏览器提前退出（exit ${code}）：${stderr.slice(0, 200)}（耗时 ${Date.now() - started}ms）`));
      }
    });
  });

  const WS = (globalThis as unknown as { WebSocket?: new (url: string) => WebSocket }).WebSocket;
  if (!WS) throw new Error('当前 Node 版本没有内置 WebSocket（需要 Node 22+）');
  const ws = new WS(wsUrl!);
  const pending = new Map<number, Pending>();
  let nextId = 1;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 5000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('CDP WebSocket 连接失败'));
    });
  });
  ws.addEventListener('message', (event: MessageEvent) => {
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
      const id = nextId++;
      pending.set(id, { resolve: (v) => resolve(v as Record<string, unknown>), reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  const close = (): void => {
    try {
      ws.close();
    } catch {
      // 已关闭
    }
    try {
      child.kill();
    } catch {
      // 已退出
    }
    // Chrome 退出可能还占着临时目录句柄：延迟再删，删不掉就留给系统临时目录清理
    setTimeout(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 忽略
      }
    }, 500).unref?.();
  };
  return { child, ws, send, dir, close };
}

/**
 * 用系统浏览器打开 URL 并执行表达式。
 * 输入：RenderOptions；输出 RenderResult。
 */
export async function renderWithSystemBrowser(opts: RenderOptions): Promise<RenderResult> {
  const timeoutMs = Math.max(3000, Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, 120_000));
  const waitMs = Math.max(0, Math.min(opts.waitMs ?? DEFAULT_WAIT_MS, 20_000));
  const b = await launchBrowser(timeoutMs);
  const overall = setTimeout(() => b.close(), timeoutMs + 1000).unref?.();
  try {
    const target = await b.send('Target.createTarget', { url: 'about:blank' });
    const targetId = String(target.targetId ?? '');
    if (!targetId) throw new Error('CDP 创建页面失败');
    const attached = await b.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = String(attached.sessionId ?? '');
    await b.send('Page.enable', {}, sessionId);
    await b.send('Runtime.enable', {}, sessionId);
    await b.send('Page.navigate', { url: opts.url }, sessionId);
    // 等 load：轮询 readyState 比监听事件更稳（事件可能早于监听注册到达）
    const deadline = Date.now() + Math.max(5000, timeoutMs - 5000);
    let loaded = false;
    while (Date.now() < deadline) {
      await sleep(250);
      try {
        const r = await b.send(
          'Runtime.evaluate',
          { expression: 'document.readyState', returnByValue: true },
          sessionId,
        );
        if (r.result && (r.result as { value?: unknown }).value === 'complete') {
          loaded = true;
          break;
        }
      } catch {
        // 页面还在导航，继续等
      }
    }
    if (!loaded) {
      // 不直接判失败：有些站点 load 永远不触发，但 DOM 已经能抽
    }
    if (waitMs > 0) await sleep(waitMs);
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
    const value = ((evalRes.result as { value?: unknown } | undefined)?.value ?? {}) as Record<string, unknown>;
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
    b.close();
  }
}

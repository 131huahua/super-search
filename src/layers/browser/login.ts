/**
 * 社区平台「去登录」：在浏览器里弹登录页并交给用户操作。
 *
 * 做什么：优先用 ego lite 新建 task space 打开平台首页并 handOff 给用户；没有 ego 时用系统默认浏览器打开。
 * 输入：平台 id 与登录 URL；输出：{opened, via, error?}。
 * 为什么优先 ego：社区浏览器兜底读的是 ego 的登录态；在 ego 里登录完，后续 live/browser 步骤才能复用。
 *     系统浏览器只作为没有 ego 时的兜底（登录态不会进 ego）。
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { detectBrowserCapabilities } from './index.js';

export interface LoginOpenResult {
  opened: boolean;
  via: 'ego' | 'system' | null;
  error?: string;
}

/**
 * 杀掉子进程及其子孙进程（超时清理用）。
 * 输入：直接子进程；输出：无。
 * 为什么 Windows 用 taskkill /F /T：ego-browser nodejs 会再拉起 node/Chrome 子孙进程，
 *     child.kill() 只杀直接子进程，会留下页面/进程继续跑（与 Python browser.py 的 _kill_process_tree 对齐）。
 * 为什么用 spawnSync：要在回退“系统浏览器”之前确认旧进程树已被清掉，避免同时弹出两套浏览器。
 */
function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid && process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      return;
    } catch {
      // taskkill 起不来时退回普通 kill
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // 已退出
  }
}

/** 用系统默认浏览器打开 URL（不等待；失败返回 false）。输入 URL；输出 Promise<boolean>。 */
function openSystemUrl(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      if (process.platform === 'win32') {
        // 用单引号包 URL 并转义：Start-Process 不经过 cmd 的 & 解析
        const safe = url.replace(/'/g, "''");
        child = spawn('powershell.exe', ['-NoProfile', '-Command', `Start-Process '${safe}'`], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
      } else {
        const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
        child = spawn(cmd, [url], { detached: true, stdio: 'ignore' });
      }
    } catch {
      resolve(false);
      return;
    }
    // 必须以真正 spawn 成功（'spawn' 事件）为准：'error'（如 Linux 没装 xdg-open 的 ENOENT）
    // 会在 spawn 之后异步触发，之前立刻 resolve(true) 会把没打开报成已打开。
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
    child.once('error', () => resolve(false));
  });
}

/**
 * 启动 ego-browser nodejs 子进程。
 * 输入：ego-browser 可执行路径；输出：带 stdin/stdout/stderr 管道的 ChildProcess。
 * 为什么 Windows 的 .cmd/.bat 要经 cmd /c：Node 不能直接 spawn .cmd（无 shell 会 ENOENT/EINVAL），
 *     与 Python ego_argv 的 cmd /c 做法一致；用 windowsVerbatimArguments 传整串命令，
 *     避免 Node 再给带引号的路径补引号导致 cmd 解析失败。
 */
function spawnEgoNodejs(exe: string): ChildProcess {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(exe)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawn(comspec, ['/d', '/s', '/c', `""${exe}" nodejs"`], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(exe, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

export interface EgoScriptResult {
  /** 脚本是否在超时前退出且退出码为 0（或命中 marker） */
  ok: boolean;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * 用 ego-browser nodejs 执行一段脚本（社区登录态探测 / 退出会话等复用）。
 * 输入：脚本源码、超时毫秒数、可选成功标记；输出：stdout/stderr/是否成功。
 * 为什么不直接把脚本交给外部 shell：与 openInEgo 共用同一套 .cmd 处理与进程树清理，
 * 避免 Windows 上 ego-browser.cmd 启动失败或超时后遗留孤儿浏览器进程。
 */
export function runEgoNodeScript(
  script: string,
  opts: { timeoutMs?: number; marker?: string } = {},
): Promise<EgoScriptResult> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  return new Promise((resolve) => {
    const cap = detectBrowserCapabilities();
    const exe = cap.ego.executable;
    if (!cap.ego.available || !exe) {
      resolve({ ok: false, stdout: '', stderr: 'ego-browser unavailable', timedOut: false });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawnEgoNodejs(exe);
    } catch (err) {
      resolve({
        ok: false,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
      });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    let timedOut = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok, stdout, stderr, timedOut });
    };
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      finish(false);
    }, timeoutMs);
    child.once('error', (err) => {
      stderr += err instanceof Error ? err.message : String(err);
      finish(false);
    });
    child.stdin?.on('error', () => finish(false));
    child.once('close', (code) => {
      const ok = opts.marker ? stdout.includes(opts.marker) : code === 0;
      finish(ok);
    });
    child.stdin?.end(script, 'utf8');
  });
}

/**
 * 登录页打开前的 Cloudflare/Turnstile 等待脚本（JS 源码；中文用 \\u 转义保持脚本 ASCII）。
 * 普通页面立即返回；验证页最多等 25 秒，期间尝试点击 Turnstile 复选框或“确认/继续”按钮，
 * 让 ego 打开后尽量直接落到目标页再 handOff，而不是把手动转圈页丢给用户。
 */
const LOGIN_CHALLENGE_WAIT_JS = `
async function waitLoginChallenge(page, maxMs) {
  const started = Date.now();
  const detect = () => page.evaluate(() => {
    const title = document.title || "";
    const body = (document.body && document.body.innerText) || "";
    const head = title + "\\n" + body.slice(0, 2000);
    const patterns = [
      "Just a moment",
      "Checking your browser",
      "Verify you are human",
      "Attention Required",
      "Checking if the site connection is secure",
      "\\u8bf7\\u5b8c\\u6210\\u5b89\\u5168\\u9a8c\\u8bc1",
      "\\u8bf7\\u5b8c\\u6210\\u4ee5\\u4e0b\\u64cd\\u4f5c\\uff0c\\u9a8c\\u8bc1\\u60a8\\u662f\\u771f\\u4eba",
      "\\u6b63\\u5728\\u9a8c\\u8bc1"
    ];
    let patterned = false;
    for (const p of patterns) { if (head.includes(p)) { patterned = true; break; } }
    const selector = '#challenge-form, #challenge-running, #challenge-stage, #challenge-error-text, iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], .cf-turnstile';
    const widget = !!document.querySelector(selector);
    const main = !!document.querySelector('main, article, [role="main"]');
    return patterned || (widget && !main && body.trim().length < 2000);
  }).catch(() => false);
  const clickTarget = () => page.evaluate(() => {
    const frame = document.querySelector('iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], iframe[title*="Cloudflare"], iframe[title*="challenge"]');
    if (frame) {
      const r = frame.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const x = r.left + (r.width > 120 ? Math.min(32, r.width / 2) : r.width / 2);
        return { x, y: r.top + r.height / 2 };
      }
    }
    const wanted = ["verify you are human", "\\u786e\\u8ba4\\u60a8\\u662f\\u4eba\\u7c7b", "\\u786e\\u8ba4\\u4f60\\u662f\\u4eba\\u7c7b", "\\u786e\\u8ba4", "\\u7ee7\\u7eed", "verify", "confirm", "continue"];
    const nodes = [...document.querySelectorAll('button, input[type="submit"], a, [role="button"]')];
    for (const el of nodes) {
      const t = ((el.innerText || el.value || el.getAttribute("aria-label") || "") + "").trim().toLowerCase();
      if (!t || t.length > 40) continue;
      if (!wanted.some((w) => t.includes(w))) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    return null;
  }).catch(() => null);
  if (!(await detect())) return { challenge: false, cleared: true, waitedMs: Date.now() - started };
  let clicks = 0;
  let lastClick = 0;
  while (Date.now() - started < maxMs) {
    await page.waitForTimeout(800);
    if (clicks < 5 && Date.now() - lastClick >= 1800) {
      const target = await clickTarget();
      if (target) {
        try { await page.mouse.click(target.x, target.y); clicks += 1; lastClick = Date.now(); } catch (e) {}
      }
    }
    if (!(await detect())) {
      await page.waitForTimeout(1200);
      return { challenge: true, cleared: true, waitedMs: Date.now() - started, clicks };
    }
  }
  return { challenge: true, cleared: false, waitedMs: Date.now() - started, clicks };
}
`;

/** 用 ego-browser nodejs 打开页面并 handOff 给用户。输入 URL 与平台 id；输出 Promise<boolean>。 */
function openInEgo(url: string, platformId: string): Promise<boolean> {
  return new Promise((resolve) => {
    const cap = detectBrowserCapabilities();
    const exe = cap.ego.executable;
    if (!cap.ego.available || !exe) {
      resolve(false);
      return;
    }
    const space = `super-search-login-${platformId}-${Date.now()}`;
    const script = `
${LOGIN_CHALLENGE_WAIT_JS}
try {
  const task = await createTaskSpace(${JSON.stringify(space)});
  const page = task.page("p1");
  await page.goto(${JSON.stringify(url)}, { timeout: 35000 });
  try { await waitLoginChallenge(page, 25000); } catch (e) {}
  await task.handOff();
  console.log("SUPER_SEARCH_LOGIN_HANDOFF");
} catch (e) {
  console.error("login open failed: " + (e && e.message ? e.message : String(e)));
  process.exitCode = 1;
}
`;
    let child: ChildProcess;
    try {
      child = spawnEgoNodejs(exe);
    } catch {
      resolve(false);
      return;
    }
    let done = false;
    let stdout = '';
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ok);
    };
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    // goto 最长 35s + 验证页等待最长 25s + handoff，总预算给 75s
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(false);
    }, 75_000);
    child.once('error', () => finish(false));
    child.stdin?.on('error', () => finish(false));
    child.once('close', () => {
      // 成功以脚本自己打印的 handoff 标记为准：ego nodejs 是否透传 process.exitCode
      // 是外部实现细节，只看退出码会把 goto 抛错误报成“已在 ego 打开”。
      finish(stdout.includes('SUPER_SEARCH_LOGIN_HANDOFF'));
    });
    child.stdin?.end(script, 'utf8');
  });
}

/** 打开平台登录页：先 ego，失败回退系统默认浏览器。输入平台 id 与 URL；输出 LoginOpenResult。 */
export async function openLoginPage(platformId: string, url: string): Promise<LoginOpenResult> {
  // 与 browser/cli.ts 一致先限制协议：Start-Process 会按任意 URL 协议调起本机处理器
  // （file:/ms-settings: 等），调用方只该打开 http(s) 登录页。
  if (!/^https?:\/\//i.test(url)) {
    return { opened: false, via: null, error: '登录地址必须是 http(s) URL' };
  }
  if (await openInEgo(url, platformId)) return { opened: true, via: 'ego' };
  if (await openSystemUrl(url)) return { opened: true, via: 'system' };
  return { opened: false, via: null, error: '无法打开浏览器（ego 与系统默认浏览器都失败）' };
}

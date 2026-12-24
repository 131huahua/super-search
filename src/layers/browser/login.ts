/**
 * 社区平台「去登录」：在浏览器里弹登录页并交给用户操作。
 *
 * 做什么：优先用 ego lite 新建 task space 打开平台首页并 handOff 给用户；没有 ego 时用系统默认浏览器打开。
 * 输入：平台 id 与登录 URL；输出：{opened, via, error?}。
 * 为什么优先 ego：社区浏览器兜底读的是 ego 的登录态；在 ego 里登录完，后续 live/browser 步骤才能复用。
 *     系统浏览器只作为没有 ego 时的兜底（登录态不会进 ego）。
 */

import { spawn } from 'node:child_process';
import { detectBrowserCapabilities } from './index.js';

export interface LoginOpenResult {
  opened: boolean;
  via: 'ego' | 'system' | null;
  error?: string;
}

/** 用系统默认浏览器打开 URL（不等待；失败静默）。输入 URL；输出 Promise<boolean>。 */
function openSystemUrl(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      if (process.platform === 'win32') {
        // 用单引号包 URL 并转义：Start-Process 不经过 cmd 的 & 解析
        const safe = url.replace(/'/g, "''");
        const child = spawn(
          'powershell.exe',
          ['-NoProfile', '-Command', `Start-Process '${safe}'`],
          { detached: true, stdio: 'ignore', windowsHide: true },
        );
        child.on('error', () => resolve(false));
        child.unref();
        resolve(true);
        return;
      }
      const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
      const child = spawn(cmd, [url], { detached: true, stdio: 'ignore' });
      child.on('error', () => resolve(false));
      child.unref();
      resolve(true);
    } catch {
      resolve(false);
    }
  });
}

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
try {
  const task = await createTaskSpace(${JSON.stringify(space)});
  const page = task.page("p1");
  await page.goto(${JSON.stringify(url)}, { timeout: 35000 });
  await task.handOff();
  console.log("SUPER_SEARCH_LOGIN_HANDOFF");
} catch (e) {
  console.error("login open failed: " + (e && e.message ? e.message : String(e)));
  process.exitCode = 1;
}
`;
    const child = spawn(exe, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ok);
    };
    // 用户登录可能需要很久，但脚本本身只是打开页面并 handOff，给 20 秒足够
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 已退出
      }
      finish(false);
    }, 20_000);
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
    child.stdin.end(script, 'utf8');
  });
}

/** 打开平台登录页：先 ego，失败回退系统默认浏览器。输入平台 id 与 URL；输出 LoginOpenResult。 */
export async function openLoginPage(platformId: string, url: string): Promise<LoginOpenResult> {
  if (await openInEgo(url, platformId)) return { opened: true, via: 'ego' };
  if (await openSystemUrl(url)) return { opened: true, via: 'system' };
  return { opened: false, via: null, error: '无法打开浏览器（ego 与系统默认浏览器都失败）' };
}

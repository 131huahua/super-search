/**
 * 浏览器能力层（browser layer）：随软件探测/提供浏览器能力。
 *
 * 做什么：检测本机可用的浏览器能力——ego-browser（默认后端，带用户登录态）与
 *         系统安装的 Chrome / Edge（无 ego 时的通用无头 CDP 驱动，driver.ts）。
 * 输入：可选的环境变量与平台（默认 process.env / process.platform）。
 * 输出：BrowserCapabilities（ready 表示社区浏览器步骤当前是否可用）。
 * 为什么需要这一层：社区搜索里的浏览器搜索/兜底会打开真实网页，必须有可用浏览器能力；
 *         打开社区前先检测，没有能力时给出明确中文原因，而不是运行到一半才报错。
 */

import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export interface BrowserBackendStatus {
  available: boolean;
  executable: string | null;
}

export interface BrowserCapabilities {
  /** 社区搜索的浏览器步骤当前是否可用（ego 优先；没有 ego 时可用系统 Chrome/Edge 无头驱动） */
  ready: boolean;
  ego: BrowserBackendStatus & { checked: string[] };
  system: Array<{ name: string; executable: string }>;
  note: string;
}

/**
 * 判断路径是不是可执行文件（而不是同名目录或 POSIX 上没 +x 的占位文件）。
 * 输入：路径与平台；输出：true 表示可当作可执行文件启动。
 * 为什么不能只看 existsSync：PATH 目录里同名目录/无执行位文件会让能力探测误报 ready；
 *     Windows 没有执行位，普通文件即可（.cmd/.bat 由 login.ts 决定经 cmd 包装启动）。
 */
function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== 'win32') accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 在 PATH 里找第一个存在的可执行文件（不执行，只查文件类型与执行权限）。 */
function findInPath(
  names: string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

/**
 * 探测当前可用的浏览器能力。
 * 输入：环境变量与平台（便于测试注入）；输出：BrowserCapabilities。
 * 为什么优先 ego：社区层的浏览器脚本（小红书/Reddit/ScriptCat 与登录态读取）按 ego-browser 的
 *     taskSpace/page API 编写；本机有 ego 时直接复用其登录态，不导出 Cookie、不开第二套浏览器。
 */
export function detectBrowserCapabilities(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): BrowserCapabilities {
  const home = env.USERPROFILE || env.HOME || homedir();
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || 'C:/Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || env.PROGRAMFILES || programFiles;
  const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');

  const egoChecked: string[] = [];
  const pushChecked = (p: string): string => {
    if (!egoChecked.includes(p)) egoChecked.push(p);
    return p;
  };
  const candidates: string[] = [];
  if (env.EGO_BROWSER_PATH) candidates.push(pushChecked(env.EGO_BROWSER_PATH));
  if (platform === 'win32') {
    candidates.push(
      pushChecked(join(home, '.local', 'share', 'ego', 'active_version_dir', 'ego-browser.exe')),
      pushChecked(join(programFiles, 'Citro Labs', 'ego lite', 'Application', 'Current', 'ego-browser.exe')),
      pushChecked(join(localAppData, 'Programs', 'ego lite', 'ego-browser.exe')),
    );
  } else if (platform === 'darwin') {
    candidates.push(
      pushChecked(join(home, '.local', 'share', 'ego', 'active_version_dir', 'ego-browser')),
      pushChecked('/Applications/ego lite.app/Contents/MacOS/ego-browser'),
    );
  } else {
    candidates.push(
      pushChecked(join(home, '.local', 'share', 'ego', 'active_version_dir', 'ego-browser')),
      pushChecked('/usr/local/bin/ego-browser'),
    );
  }
  let egoExecutable: string | null = null;
  for (const c of candidates) {
    if (isExecutableFile(c, platform)) {
      egoExecutable = c;
      break;
    }
  }
  if (!egoExecutable) {
    const names = platform === 'win32' ? ['ego-browser.exe', 'ego-browser.cmd', 'ego-browser'] : ['ego-browser'];
    egoExecutable = findInPath(names, env, platform);
    if (egoExecutable) egoChecked.push(`PATH:${egoExecutable}`);
  }

  const system: Array<{ name: string; executable: string }> = [];
  const addSystem = (name: string, executable: string): void => {
    if (isExecutableFile(executable, platform)) system.push({ name, executable });
  };
  if (platform === 'win32') {
    addSystem('Chrome', join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    addSystem('Chrome', join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    addSystem('Edge', join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    addSystem('Edge', join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    addSystem('Chromium', join(localAppData, 'Chromium', 'Application', 'chrome.exe'));
  } else if (platform === 'darwin') {
    addSystem('Chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    addSystem('Edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    addSystem('Chromium', '/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    for (const [name, cmd] of [
      ['Chrome', 'google-chrome'],
      ['Chromium', 'chromium'],
      ['Chromium', 'chromium-browser'],
      ['Edge', 'microsoft-edge'],
    ] as const) {
      const found = findInPath([cmd], env, platform);
      if (found) system.push({ name, executable: found });
    }
  }

  const egoAvailable = Boolean(egoExecutable);
  const cdpAvailable = system.length > 0;
  const note = egoAvailable
    ? 'ego 浏览器能力可用：社区搜索的浏览器搜索/兜底可打开真实网页并复用登录态'
    : cdpAvailable
      ? `未检测到 ego 浏览器能力（ego-browser）；已探测到系统浏览器（${system.map((s) => s.name).join(' / ')}），浏览器搜索/兜底改用无头 CDP 驱动（无登录态；需要登录态的兜底请安装 ego）`
      : '未检测到浏览器能力：未找到 ego-browser，也没有探测到系统 Chrome / Edge；社区搜索只能使用 site:/API 直搜，浏览器搜索/兜底不可用';
  return {
    ready: egoAvailable || cdpAvailable,
    ego: { available: egoAvailable, executable: egoExecutable, checked: egoChecked },
    system,
    note,
  };
}

/**
 * 社区浏览器步骤的准入检查：没有 ego 能力时抛出带指引的中文错误。
 * 输入：动作说明；输出：无（可用时）；不可用时抛 Error。
 */
export function requireBrowserCapability(action = '浏览器搜索/兜底'): void {
  const cap = detectBrowserCapabilities();
  if (!cap.ready) {
    throw new Error(
      `未检测到可用浏览器能力（${action} 需要）：${cap.note}。请安装 ego lite 或系统 Chrome/Edge，或改用 search_method=direct/auto 只走直搜与 API`,
    );
  }
}

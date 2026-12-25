import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_LAYERS,
  listLayers,
  listPluginSources,
  loadPlugins,
  registerLayer,
  registerSource,
  resetPlugins,
} from '../src/layers/registry.js';
import { detectBrowserCapabilities } from '../src/layers/browser/index.js';
import { renderWithSystemBrowser, validateBrowserRequest } from '../src/layers/browser/driver.js';
import { openLoginPage } from '../src/layers/browser/login.js';
import { buildSourceCatalog } from '../src/layers/catalog.js';
import { COMMUNITY_SCRIPT_DEFAULT } from '../src/layers/community/index.js';
import { COMMUNITY_PLATFORMS_FILE_DEFAULT as CATALOG_PLATFORMS } from '../src/layers/community/catalog.js';
import { LIFE_BRIDGE_SCRIPT } from '../src/layers/life/index.js';
import type { App } from '../src/app.js';
import { z } from 'zod';
import { SOURCE_CATALOG_OUTPUT } from '../src/layers/catalog.js';

const temps: string[] = [];
afterEach(() => {
  resetPlugins();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('分层目录与内置资产（一个包）', () => {
  it('四个内置层 web / community / life / browser 已注册', () => {
    expect(listLayers().map((l) => l.id)).toEqual(['web', 'community', 'life', 'browser']);
    expect(BUILTIN_LAYERS.map((l) => l.label)).toEqual(['网页搜索', '社区搜索', '生活服务', '浏览器能力']);
  });

  it('社区层与生活服务的 Python 都在 src/layers 内置目录里，FreeSearch 引擎也在仓库内', async () => {
    expect(existsSync(COMMUNITY_SCRIPT_DEFAULT)).toBe(true);
    expect(existsSync(CATALOG_PLATFORMS)).toBe(true);
    expect(COMMUNITY_SCRIPT_DEFAULT).toContain(join('src', 'layers', 'community', 'python'));
    expect(LIFE_BRIDGE_SCRIPT).toContain(join('src', 'layers', 'life', 'python'));
    expect(existsSync(LIFE_BRIDGE_SCRIPT)).toBe(true);
    expect(existsSync(join(LIFE_BRIDGE_SCRIPT, '..', 'life_core', 'train.py'))).toBe(true);
    expect(existsSync(join(COMMUNITY_SCRIPT_DEFAULT, '..', 'youke', '__init__.py'))).toBe(true);
    // open-websearch 已被自研 FreeSearch 取代：不再依赖 open-websearch npm 包，引擎在仓库内
    expect(existsSync(join(import.meta.dirname, '..', 'src', 'layers', 'web', 'freesearch', 'index.ts'))).toBe(true);
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    expect(pkg.dependencies?.['open-websearch']).toBeUndefined();
  });
});

describe('插件注册与左右扩展', () => {
  it('插件可注册新层、往任意层加源，统一源目录自动出现并计入 by_source', () => {
    registerLayer({ id: 'custom', label: '自定义层', description: '插件加的层' });
    registerSource({ layer: 'custom', id: 'my-source', name: '我的源', kind: 'custom', capabilities: ['search'] });
    registerSource({ layer: 'web', id: 'my-web', name: '我的引擎', kind: 'web' });
    expect(listLayers().map((l) => l.id)).toContain('custom');
    expect(listPluginSources().map((s) => s.id)).toEqual(['my-source', 'my-web']);

    const catalog = buildSourceCatalog({ providers: () => [] } as unknown as App, {
      community: { platforms: [], warnings: [] },
    });
    const ids = catalog.sources.map((s) => s.id);
    expect(ids).toContain('my-source');
    expect(ids).toContain('my-web');
    expect(catalog.summary.by_source.custom).toBe(1);
    expect(catalog.summary.by_source.web).toBe(1);
    expect(z.object(SOURCE_CATALOG_OUTPUT).strict().safeParse(catalog).success).toBe(true);
  });

  it('重名层/重名源/未注册层会明确报错', () => {
    expect(() => registerLayer({ id: 'web', label: 'x', description: '' })).toThrow(/已存在/);
    expect(() => registerSource({ layer: 'nope', id: 'a', name: 'a' })).toThrow(/未注册/);
    registerSource({ layer: 'life', id: 'dup', name: 'a' });
    expect(() => registerSource({ layer: 'life', id: 'dup', name: 'b' })).toThrow(/重复/);
  });

  it('loadPlugins 从目录加载 .mjs 插件；坏插件只记 warning 不崩', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'super-search-plugins-'));
    temps.push(dir);
    writeFileSync(
      join(dir, 'good.mjs'),
      `export default function(api) {
        api.registerLayer({ id: 'pluglayer', label: '插件层', description: 'from plugin' });
        api.registerSource({ layer: 'pluglayer', id: 'plug-source', name: '插件源' });
      }`,
    );
    writeFileSync(join(dir, 'bad.mjs'), 'throw new Error("boom");');
    const res = await loadPlugins({ dir });
    expect(res.loaded).toEqual(['good.mjs']);
    expect(res.warnings.join(' ')).toContain('bad.mjs');
    expect(listLayers().map((l) => l.id)).toContain('pluglayer');
    expect(listPluginSources().map((s) => s.id)).toContain('plug-source');
  });
});

describe('浏览器能力层', () => {
  it('检测 ego 与系统浏览器；都不存在时 ready=false 且给出中文原因', () => {
    const none = detectBrowserCapabilities(
      { USERPROFILE: 'C:/nobody', ProgramFiles: 'C:/nope', PATH: '' },
      'win32',
    );
    expect(none.ego.available).toBe(false);
    expect(none.system).toEqual([]);
    expect(none.ready).toBe(false);
    expect(none.note).toContain('未检测到浏览器能力');

    // 用当前仓库里真实存在的文件冒充 ego 可执行路径
    const existing = join(import.meta.dirname, '..', 'package.json');
    const fakeEgo = detectBrowserCapabilities(
      { USERPROFILE: 'C:/nobody', ProgramFiles: 'C:/nope', PATH: '', EGO_BROWSER_PATH: existing },
      'win32',
    );
    expect(fakeEgo.ego.available).toBe(true);
    expect(fakeEgo.ready).toBe(true);
    expect(fakeEgo.note).toContain('ego 浏览器能力可用');
  });

  it('PATH 里的同名目录不算可执行文件，.cmd 垫片会被探测为 ego', () => {
    const dir = mkdtempSync(join(tmpdir(), 'browser-path-'));
    temps.push(dir);
    mkdirSync(join(dir, 'ego-browser.exe'));
    const env = { USERPROFILE: 'C:/nobody', ProgramFiles: 'C:/nope', PATH: dir };
    const bogus = detectBrowserCapabilities(env, 'win32');
    expect(bogus.ego.available).toBe(false);

    writeFileSync(join(dir, 'ego-browser.cmd'), '@echo off\r\n', 'utf8');
    const found = detectBrowserCapabilities(env, 'win32');
    expect(found.ego.available).toBe(true);
    expect(found.ego.executable).toBe(join(dir, 'ego-browser.cmd'));
  });

  it('renderWithSystemBrowser 在启动浏览器前拒绝内网/回环与非法协议地址（SSRF 守卫）', async () => {
    await expect(
      renderWithSystemBrowser({ url: 'http://127.0.0.1:8787/api/status' }),
    ).rejects.toThrow(/拒绝访问内网地址/);
    await expect(
      renderWithSystemBrowser({ url: 'http://169.254.169.254/latest/meta-data/' }),
    ).rejects.toThrow(/拒绝访问内网地址/);
    await expect(
      renderWithSystemBrowser({ url: 'file:///C:/Windows/win.ini' }),
    ).rejects.toThrow(/只允许 http\/https/);
  });

  it('浏览器请求守卫覆盖主文档、iframe 与子资源，只放行本地合成协议', async () => {
    expect(await validateBrowserRequest('data:image/png;base64,AA==', false)).toEqual({ ok: true });
    expect(await validateBrowserRequest('blob:https://example.com/abc', false)).toEqual({ ok: true });
    expect(await validateBrowserRequest('about:blank', false)).toEqual({ ok: true });

    const subLoopback = await validateBrowserRequest('http://127.0.0.1:8787/api/status', false);
    expect(subLoopback.ok).toBe(false);
    if (!subLoopback.ok) {
      expect(subLoopback.fatal).toBe(false);
      expect(subLoopback.error.message).toMatch(/拒绝访问内网地址/);
    }
    const iframeMetadata = await validateBrowserRequest('http://169.254.169.254/latest/meta-data/', false);
    expect(iframeMetadata.ok).toBe(false);
    if (!iframeMetadata.ok) {
      expect(iframeMetadata.fatal).toBe(false);
      expect(iframeMetadata.error.message).toMatch(/拒绝访问内网地址/);
    }
    const mainLoopback = await validateBrowserRequest('http://127.0.0.1:8787/', true);
    expect(mainLoopback.ok).toBe(false);
    if (!mainLoopback.ok) {
      expect(mainLoopback.fatal).toBe(true);
    }
    const localFile = await validateBrowserRequest('file:///C:/Windows/win.ini', false);
    expect(localFile.ok).toBe(false);
    if (!localFile.ok) {
      expect(localFile.fatal).toBe(false);
      expect(localFile.error.message).toMatch(/只允许 http\/https/);
    }
    const invalid = await validateBrowserRequest('not a url', false);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.message).toMatch(/无效 URL/);
  });

  it('openLoginPage 拒绝非 http(s) 登录地址，不启动任何浏览器', async () => {
    const res = await openLoginPage('demo', 'file:///C:/Windows/system32/calc.exe');
    expect(res).toEqual({ opened: false, via: null, error: '登录地址必须是 http(s) URL' });
  });

  it.skipIf(process.platform !== 'win32')(
    'Windows 上 ego 为 .cmd 垫片时经 cmd /c 启动，并以 handoff 标记判定成功',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'browser-ego-'));
      temps.push(dir);
      const shim = join(dir, 'ego-browser.cmd');
      // 脚本先读掉 stdin（避免父进程写 script 时撞 EPIPE），再输出成功标记
      writeFileSync(
        shim,
        '@echo off\r\nfindstr "^" >nul\r\necho SUPER_SEARCH_LOGIN_HANDOFF\r\nexit /b 0\r\n',
        'utf8',
      );
      const old = process.env.EGO_BROWSER_PATH;
      process.env.EGO_BROWSER_PATH = shim;
      try {
        const res = await openLoginPage('demo', 'https://example.com/');
        expect(res).toEqual({ opened: true, via: 'ego' });
      } finally {
        if (old === undefined) delete process.env.EGO_BROWSER_PATH;
        else process.env.EGO_BROWSER_PATH = old;
      }
    },
  );
});

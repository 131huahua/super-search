import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
});

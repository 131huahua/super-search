import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, mergeConfig } from '../src/config/load.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeConfig(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'wsc-'));
  dirs.push(dir);
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify(content), 'utf8');
  return file;
}

describe('配置结构体检', () => {
  it('mergeWeights 为 null 时回退默认权重，而不是让每次搜索都抛异常', () => {
    const file = writeConfig({ routing: { mergeWeights: null } });
    const loaded = loadConfig(file);

    expect(loaded.config.routing.mergeWeights.rank).toBe(0.55);
    expect(loaded.config.routing.mergeWeights.consensus).toBe(0.25);
    expect(loaded.warnings.join('\n')).toContain('mergeWeights');
  });

  it('单个权重非法时只回退那一个字段', () => {
    const file = writeConfig({ routing: { mergeWeights: { rank: -1, trust: 0.4 } } });
    const loaded = loadConfig(file);

    expect(loaded.config.routing.mergeWeights.rank).toBe(0.55);
    expect(loaded.config.routing.mergeWeights.trust).toBe(0.4);
    expect(loaded.warnings.join('\n')).toContain('mergeWeights.rank');
  });

  it('字符串端口转成数字：否则 net.Server.listen 会把它当命名管道路径', () => {
    const file = writeConfig({ server: { port: '8799' } });
    const loaded = loadConfig(file);

    expect(loaded.config.server.port).toBe(8799);
    expect(typeof loaded.config.server.port).toBe('number');
    // 断言稳定的配置路径，而不是随时会改的自然语言片段
    expect(loaded.warnings.join('\n')).toContain('server.port');
  });

  it('非法端口回退默认值', () => {
    const file = writeConfig({ server: { port: 'abc' } });
    const loaded = loadConfig(file);

    expect(loaded.config.server.port).toBe(8787);
    expect(loaded.warnings.join('\n')).toContain('server.port');
  });

  it('ttlSec 不是有限数字时回退默认，避免 NaN 让缓存永不过期', () => {
    const file = writeConfig({ cache: { ttlSec: 'abc' } });
    const loaded = loadConfig(file);

    expect(loaded.config.cache.ttlSec).toBe(600);
    expect(loaded.warnings.join('\n')).toContain('ttlSec');
  });

  it('secondaryPick 不是布尔值时回退默认', () => {
    const file = writeConfig({ routing: { secondaryPick: 'yes' } });
    const loaded = loadConfig(file);

    expect(loaded.config.routing.secondaryPick).toBe(true);
    expect(loaded.warnings.join('\n')).toContain('secondaryPick');
  });
});

describe('整段配置为 null 时不崩', () => {
  // mergeConfig 对非普通对象是整体替换：手写一个 "routing": null 会把整段变成 null。
  // 体检层必须先把段落还原成对象，否则第一处解引用就抛，服务直接起不来。
  it.each([
    ['routing', { routing: null }, (c: ReturnType<typeof loadConfig>['config']) => c.routing.secondaryPick, true],
    ['cache', { cache: null }, (c: ReturnType<typeof loadConfig>['config']) => c.cache.ttlSec, 600],
    ['server', { server: null }, (c: ReturnType<typeof loadConfig>['config']) => c.server.port, 8787],
    ['network', { network: null }, (c: ReturnType<typeof loadConfig>['config']) => c.network.proxyUrl, 'http://127.0.0.1:7897'],
    [
      'policy.budget',
      { policy: { budget: null } },
      (c: ReturnType<typeof loadConfig>['config']) => c.policy.budget.monthlyCny,
      20,
    ],
  ])('%s 回退为默认值', (_name, body, read, expected) => {
    const file = writeConfig(body);
    // 直接赋值：loadConfig 抛错本身就会让用例失败，塞进 expect 回调反而让
    // TS 的控制流分析看不到赋值，`loaded` 退化成 evolving any
    const loaded = loadConfig(file);
    expect(read(loaded.config)).toBe(expected);
  });

  it('policy.mode 非法时回退，避免把付费引擎当成免费放行', () => {
    const file = writeConfig({ policy: { mode: 123 } });
    const loaded = loadConfig(file);
    expect(loaded.config.policy.mode).toBe('free-only');
    expect(loaded.warnings.join('\n')).toContain('policy.mode');
  });
});

describe('${ENV} 展开提示', () => {
  it('未设置的变量会点名给出提示，而不是静默变成空串', () => {
    const file = writeConfig({
      providers: { tavily: { enabled: true, key: '${WSH_TEST_MISSING_KEY}' } },
    });
    const loaded = loadConfig(file);

    const text = loaded.warnings.join('\n');
    expect(text).toContain('WSH_TEST_MISSING_KEY');
    expect(text).toContain('providers.tavily.key');
    // 展开结果确实是空串——行为不变，只是现在看得见
    expect(loaded.config.providers.tavily?.key).toBe('');
  });

  it('已设置的变量不产生提示', () => {
    process.env.WSH_TEST_PRESENT_KEY = 'sk-test-123';
    try {
      const file = writeConfig({
        providers: { tavily: { enabled: true, key: '${WSH_TEST_PRESENT_KEY}' } },
      });
      const loaded = loadConfig(file);

      expect(loaded.config.providers.tavily?.key).toBe('sk-test-123');
      expect(loaded.warnings.join('\n')).not.toContain('WSH_TEST_PRESENT_KEY');
    } finally {
      delete process.env.WSH_TEST_PRESENT_KEY;
    }
  });
});   // 之前漏了这个：预算迁移那组其实是嵌套在 ENV 组里的

describe('预算字段迁移（2026-12-08）', () => {
  it('只有累计总闸的旧配置会迁成月限额，并把总闸归零', () => {
    const file = writeConfig({
      policy: { mode: 'allow-paid', budget: { totalCny: 5, perSearchMaxProviders: 3, timeoutMs: 6000 } },
    });
    const loaded = loadConfig(file);
    expect(loaded.config.policy.budget.monthlyCny).toBe(5);
    expect(loaded.config.policy.budget.totalCny).toBe(0);
    expect(loaded.warnings.join(' ')).toContain('月限额');
  });
});

describe('权重预设 / 默认优先引擎 / 并发上限（阶段 2）', () => {
  it('默认 weightPreset=balanced、prefer=[]，mergeWeights 为平衡值', () => {
    const file = writeConfig({});
    const loaded = loadConfig(file);
    expect(loaded.config.routing.weightPreset).toBe('balanced');
    expect(loaded.config.routing.prefer).toEqual([]);
    expect(loaded.config.routing.mergeWeights).toEqual({
      rank: 0.55,
      consensus: 0.25,
      trust: 0.15,
      freshness: 0.05,
    });
  });

  it('旧配置手写自定义 mergeWeights 且没写 weightPreset 时自动标成 custom', () => {
    const file = writeConfig({
      routing: {
        mergeWeights: { rank: 0.4, consensus: 0.3, trust: 0.2, freshness: 0.1 },
      },
    });
    const loaded = loadConfig(file);
    expect(loaded.config.routing.weightPreset).toBe('custom');
    expect(loaded.config.routing.mergeWeights.rank).toBe(0.4);
    expect(loaded.warnings.join(' ')).toContain('custom');
  });

  it('weightPreset 非法时回退 balanced 并告警', () => {
    const file = writeConfig({ routing: { weightPreset: 'nope' } });
    const loaded = loadConfig(file);
    expect(loaded.config.routing.weightPreset).toBe('balanced');
    expect(loaded.warnings.join(' ')).toContain('weightPreset');
  });

  it('routing.prefer 非字符串数组时回退空数组', () => {
    const file = writeConfig({ routing: { prefer: ['exa', 3] } });
    const loaded = loadConfig(file);
    expect(loaded.config.routing.prefer).toEqual([]);
    expect(loaded.warnings.join(' ')).toContain('prefer');
  });

  it('perSearchMaxProviders 超过安全上限 8 时夹到 8', () => {
    const file = writeConfig({ policy: { budget: { perSearchMaxProviders: 99 } } });
    const loaded = loadConfig(file);
    expect(loaded.config.policy.budget.perSearchMaxProviders).toBe(8);
    expect(loaded.warnings.join(' ')).toContain('安全上限');
  });
});

describe('社区配置段（阶段 3）', () => {
  it('默认开启 intentAuto，默认平台为 xiaohongshu/zhihu/weibo，disabled 为空', () => {
    const loaded = loadConfig(writeConfig({}));
    expect(loaded.config.community).toEqual({
      intentAuto: true,
      intentPlatforms: ['zhihu', 'weibo'],
      disabled: [],
      overrides: {},
    });
  });

  it('非法 community 字段回退默认并告警', () => {
    const loaded = loadConfig(
      writeConfig({ community: { intentAuto: 'yes', intentPlatforms: 'weibo', disabled: [''] } }),
    );
    expect(loaded.config.community.intentAuto).toBe(true);
    expect(loaded.config.community.intentPlatforms).toEqual(['zhihu', 'weibo']);
    expect(loaded.config.community.disabled).toEqual([]);
    expect(loaded.warnings.join(' ')).toContain('community.');
  });
});

describe('FreeSearch 迁移（2026-12-25）', () => {
  it('旧的 openwebsearch-* provider 自动改名为 freesearch-*，integrations 被忽略并告警', () => {
    const file = writeConfig({
      integrations: { openWebSearch: { package: 'open-websearch@2.2.0', instances: [{ name: 'cn', port: 8788 }] } },
      providers: {
        'openwebsearch-cn': { enabled: true },
        'openwebsearch-cn-bing': { enabled: true },
        'openwebsearch-global': { enabled: false },
      },
    });
    const loaded = loadConfig(file);
    expect(loaded.config.providers['freesearch-cn']).toEqual({ enabled: true });
    expect(loaded.config.providers['freesearch-cn-bing']).toEqual({ enabled: true });
    expect(loaded.config.providers['freesearch-global']).toEqual({ enabled: false });
    expect((loaded.config.providers as Record<string, unknown>)['openwebsearch-cn']).toBeUndefined();
    expect((loaded.config as unknown as Record<string, unknown>).integrations).toBeUndefined();
    expect(loaded.warnings.join(' ')).toContain('FreeSearch');
  });
});


describe('配置合并不走原型链', () => {
  it('补丁里的 __proto__ / constructor / prototype 不会改结果原型或注入继承字段', () => {
    const patch = JSON.parse(
      '{"__proto__":{"polluted":true},"server":{"__proto__":{"port":9},"port":8799},"routing":{"secondaryPick":false}}',
    ) as unknown;
    const merged = mergeConfig(
      { server: { port: 8787 }, routing: { secondaryPick: true } },
      patch,
    ) as { server: Record<string, unknown>; routing: { secondaryPick: boolean } };

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect('polluted' in merged).toBe(false);
    expect(merged.server.port).toBe(8799);
    expect('polluted' in merged.server).toBe(false);
    expect(merged.server.polluted).toBeUndefined();
    expect(merged.routing.secondaryPick).toBe(false);
  });

  it('磁盘配置里的 __proto__ 在加载时被忽略，不污染全局原型', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsc-'));
    dirs.push(dir);
    const file = join(dir, 'config.json');
    // 手写 JSON 字符串而不是 JSON.stringify 对象：后者不会生成 own 的 __proto__ 属性
    writeFileSync(
      file,
      '{"__proto__":{"polluted":true},"server":{"__proto__":{"port":9},"port":"8799"}}',
      'utf8',
    );
    const loaded = loadConfig(file);
    expect(loaded.config.server.port).toBe(8799);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect('polluted' in loaded.config).toBe(false);
    expect('polluted' in loaded.config.server).toBe(false);
  });
});

describe('社区平台覆盖（community.overrides）', () => {
  it('保留合法的分类/地区/出口覆盖，丢弃非法字段', () => {
    const loaded = loadConfig(writeConfig({
      community: {
        overrides: {
          xiaohongshu: { primary_category: '安全/逆向', region: 'global', default_egress: 'global' },
          bad: { region: 'moon', default_egress: 'global' },
        },
      },
    }));
    expect(loaded.config.community.overrides.xiaohongshu).toEqual({
      primary_category: '安全/逆向', region: 'global', default_egress: 'global',
    });
    expect(loaded.config.community.overrides.bad).toEqual({ default_egress: 'global' });

    // null 表示恢复默认：加载时丢掉该项
    const reset = loadConfig(writeConfig({ community: { overrides: { xiaohongshu: null } } }));
    expect(reset.config.community.overrides).toEqual({});
  });
});

import { describe, expect, it } from 'vitest';
import { SearchEngine } from '../src/core/search.js';
import { HealthRegistry } from '../src/core/health.js';
import { Metrics } from '../src/core/metrics.js';
import type { Config } from '../src/config/types.js';
import type { Provider } from '../src/layers/web/providers/types.js';
import type { ProviderRuntime } from '../src/layers/web/providers/registry.js';

const CFG = {
  policy: {
    mode: 'free-only',
    budget: { totalCny: 5, perSearchMaxProviders: 3, timeoutMs: 1000 },
  },
  network: { proxyUrl: 'http://127.0.0.1:7897', mode: 'auto' },
  routing: {
    secondaryPick: false,
    mergeWeights: { rank: 0.55, consensus: 0.25, trust: 0.15, freshness: 0.05 },
  },
  cache: { ttlSec: 600 },
} as unknown as Config;

function makeEngine(
  search: Provider['search'],
  network: () => Promise<{ direct: boolean; proxy: boolean }> = async () => ({
    direct: true,
    proxy: true,
  }),
): SearchEngine {
  const provider = {
    id: 'probe',
    label: 'Probe',
    kind: 'rest',
    requiresKey: false,
    lang: { zh: 'strong', en: 'strong' },
    egress: 'cn',
    priority: 5,
    trust: 0.8,
    quota: { kind: 'free' },
    search,
  } as unknown as Provider;

  const runtime: ProviderRuntime = { provider, enabled: true, config: {} };

  const ledger = {
    refresh: () => {},
    canCall: () => true,
    reserve: () => true as const,
    settle: () => {},
    record: () => {},
    budgetExhausted: () => false,
  };

  return new SearchEngine({
    getConfig: () => CFG,
    getProviders: () => [runtime],
    network,
    ledger: ledger as never,
    health: new HealthRegistry(),
    cache: { get: () => undefined, set: () => {} } as never,
    metrics: new Metrics(),
  });
}

const oneResult = [{ title: 't', url: 'https://example.com/a', snippet: 's', rank: 0 }];

describe('并发合并（single-flight）', () => {
  it('相同查询并发时只扇出一次', async () => {
    let calls = 0;
    const engine = makeEngine(async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return oneResult;
    });

    const [first, second] = await Promise.all([
      engine.search({ query: 'same', maxResults: 3 }),
      engine.search({ query: 'same', maxResults: 3 }),
    ]);

    expect(calls).toBe(1);
    expect(first.results).toHaveLength(1);
    expect(second.results).toHaveLength(1);
  });

  it('参数不同则各扇出一次', async () => {
    let calls = 0;
    const engine = makeEngine(async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return oneResult;
    });

    await Promise.all([
      engine.search({ query: 'a', maxResults: 3 }),
      engine.search({ query: 'b', maxResults: 3 }),
    ]);

    expect(calls).toBe(2);
  });

  it('扇出抛错时不会把后续相同查询带进同一个失败 promise', async () => {
    let providerCalls = 0;
    let netCalls = 0;
    // provider 自己的异常会被 allSettled 吞成 degraded，不会穿透 search()；
    // 用 network() 抛错来模拟真正会让整次搜索 reject 的故障
    const engine = makeEngine(
      async () => {
        providerCalls += 1;
        return oneResult;
      },
      async () => {
        netCalls += 1;
        if (netCalls === 1) throw new Error('probe boom');
        return { direct: true, proxy: true };
      },
    );

    await expect(engine.search({ query: 'x', maxResults: 3 })).rejects.toThrow('probe boom');

    // 失败后必须把在途记录摘掉，否则第二次会直接拿到同一个已 reject 的 promise
    const second = await engine.search({ query: 'x', maxResults: 3 });
    expect(providerCalls).toBe(1);
    expect(second.results).toHaveLength(1);
  });
});

describe('阶段 2：请求级权重 / prefer / maxProviders', () => {
  function makeMultiEngine(
    defs: Array<{
      id: string;
      trust: number;
      search: Provider['search'];
    }>,
  ): { engine: SearchEngine; calls: Record<string, number> } {
    const calls: Record<string, number> = {};
    const runtimes: ProviderRuntime[] = defs.map((d) => {
      calls[d.id] = 0;
      const provider = {
        id: d.id,
        label: d.id,
        kind: 'rest',
        requiresKey: false,
        lang: { zh: 'strong', en: 'strong' },
        egress: 'cn',
        priority: 5,
        trust: d.trust,
        quota: { kind: 'free' },
        search: async (q: Parameters<Provider['search']>[0], ctx: Parameters<Provider['search']>[1]) => {
          calls[d.id] = (calls[d.id] ?? 0) + 1;
          return d.search(q, ctx);
        },
      } as unknown as Provider;
      return { provider, enabled: true, config: {} };
    });

    const ledger = {
      refresh: () => {},
      canCall: () => true,
      reserve: () => true as const,
      settle: () => {},
      record: () => {},
      budgetExhausted: () => false,
    };
    const engine = new SearchEngine({
      getConfig: () => CFG,
      getProviders: () => runtimes,
      network: async () => ({ direct: true, proxy: true }),
      ledger: ledger as never,
      health: new HealthRegistry(),
      cache: { get: () => undefined, set: () => {} } as never,
        metrics: new Metrics(),
    });
    return { engine, calls };
  }

  const hit = (url: string, publishedAt?: string) => async () => [
    { title: url, url, snippet: 's', rank: 0, ...(publishedAt ? { publishedAt } : {}) },
  ];

  it('weight_preset=fresh 让带新日期的结果压过权威引擎；默认 balanced 相反', async () => {
    const recent = new Date().toISOString();
    const { engine } = makeMultiEngine([
      { id: 'authoritative', trust: 0.95, search: hit('https://a.example/x') },
      { id: 'freshsite', trust: 0.6, search: hit('https://b.example/y', recent) },
    ]);

    const balanced = await engine.search({ query: '测试查询', maxResults: 5 });
    expect(balanced.results[0]!.url).toBe('https://a.example/x');

    const fresh = await engine.search({ query: '测试查询', maxResults: 5, weightPreset: 'fresh' });
    expect(fresh.results[0]!.url).toBe('https://b.example/y');
  });

  it('prefer 指定即优先，maxProviders=1 时只派发被点名的引擎', async () => {
    const { engine, calls } = makeMultiEngine([
      { id: 'alpha', trust: 0.9, search: hit('https://a.example/1') },
      { id: 'beta', trust: 0.6, search: hit('https://b.example/2') },
    ]);

    const res = await engine.search({
      query: '测试查询',
      maxResults: 3,
      prefer: ['beta'],
      maxProviders: 1,
    });
    expect(res.providers_used).toEqual(['beta']);
    expect(calls.alpha).toBe(0);
    expect(calls.beta).toBe(1);
    expect(res.providers_skipped.find((s) => s.id === 'alpha')?.reason).toBe('not_selected');
  });

  it('prefer 多引擎按顺序占位；不传 prefer 时按默认路由', async () => {
    const { engine } = makeMultiEngine([
      { id: 'alpha', trust: 0.9, search: hit('https://a.example/1') },
      { id: 'beta', trust: 0.6, search: hit('https://b.example/2') },
    ]);
    const res = await engine.search({
      query: '测试查询',
      maxResults: 3,
      prefer: ['beta', 'alpha'],
      maxProviders: 2,
    });
    expect(res.providers_used).toEqual(['alpha', 'beta']);
    // providers_used 排序过；用 skipped 验证没有引擎被排除
    expect(res.providers_skipped.filter((s) => s.reason !== 'not_selected')).toEqual([]);
  });

  it('需求类型层：对比查询自动用 compare 权重，并返回 need 元数据', async () => {
    const { engine } = makeMultiEngine([{ id: 'alpha', trust: 0.9, search: hit('https://a.example/1') }]);
    const res = await engine.search({ query: 'postgres vs mysql 对比', maxResults: 3 });
    expect(res.need.type).toBe('compare');
    expect(res.need.weights_source).toBe('need');
    expect(res.need.keywords.length).toBeGreaterThan(0);
  });

  it('需求类型层：显式 weight_preset 优先，weights_source=request', async () => {
    const { engine } = makeMultiEngine([{ id: 'alpha', trust: 0.9, search: hit('https://a.example/1') }]);
    const res = await engine.search({
      query: 'postgres vs mysql 对比',
      maxResults: 3,
      weightPreset: 'fresh',
    });
    expect(res.need.type).toBe('compare');
    expect(res.need.weights_source).toBe('request');
  });

  it('需求类型层：普通查询回落到 fact，沿用配置权重', async () => {
    const { engine } = makeMultiEngine([{ id: 'alpha', trust: 0.9, search: hit('https://a.example/1') }]);
    const res = await engine.search({ query: '测试查询', maxResults: 3 });
    expect(res.need.type).toBe('fact');
    expect(res.need.weights_source).toBe('config');
  });

  it('需求类型层：need 参数可显式覆盖自动判断', async () => {
    const { engine } = makeMultiEngine([{ id: 'alpha', trust: 0.9, search: hit('https://a.example/1') }]);
    const res = await engine.search({ query: '测试查询', maxResults: 3, need: 'howto' });
    expect(res.need.type).toBe('howto');
    expect(res.need.weights_source).toBe('need');
  });
});

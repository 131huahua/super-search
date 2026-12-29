import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiskCache } from '../src/core/cache.js';
import { HealthRegistry } from '../src/core/health.js';
import { RingLog } from '../src/core/logs.js';
import { Metrics } from '../src/core/metrics.js';
import { SearchEngine } from '../src/core/search.js';
import { withActor } from '../src/core/actor.js';
import type { Config } from '../src/config/types.js';
import type { Provider } from '../src/layers/web/providers/types.js';
import type { ProviderRuntime } from '../src/layers/web/providers/registry.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const CFG = {
  policy: {
    mode: 'allow-paid',
    budget: { totalCny: 5, perSearchMaxProviders: 3, timeoutMs: 1000 },
  },
  network: { proxyUrl: 'http://127.0.0.1:7897', mode: 'auto' },
  routing: {
    secondaryPick: false,
    mergeWeights: { rank: 0.55, consensus: 0.25, trust: 0.15, freshness: 0.05 },
  },
  cache: { ttlSec: 600 },
} as unknown as Config;

function runtime(
  id: string,
  search: Provider['search'],
  extra: Partial<Provider> = {},
): ProviderRuntime {
  const provider = {
    id,
    label: id,
    kind: 'rest',
    requiresKey: false,
    lang: { zh: 'strong', en: 'strong' },
    egress: 'cn',
    priority: 5,
    trust: 0.8,
    quota: { kind: 'free' },
    search,
    ...extra,
  } as unknown as Provider;
  return { provider, enabled: true, config: {} };
}

/** 构造带真实 DiskCache 的 SearchEngine；返回 engine / logs / cache。 */
function makeEngine(
  runtimes: ProviderRuntime[],
  health = new HealthRegistry(),
): { engine: SearchEngine; logs: RingLog; cache: DiskCache<unknown>; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'wscache-search-'));
  dirs.push(dir);
  const cache = new DiskCache<unknown>(dir, 600);
  const logs = new RingLog(200);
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
    health,
    cache: cache as never,
    metrics: new Metrics(),
    logs,
  });
  return { engine, logs, cache, dir };
}

describe('搜索缓存写入条件与成本口径', () => {
  it('别的引擎在冷却时仍写入缓存；重复查询命中 cost=0 且 saved_cny=原费用', async () => {
    let calls = 0;
    const alpha = runtime(
      'alpha',
      async () => {
        calls += 1;
        return [{ title: 't', url: 'https://example.com/a', snippet: 's', rank: 0 }];
      },
      { quota: { kind: 'paid', unitPriceCny: 0.01 }, priority: 10 },
    );
    const beta = runtime('beta', async () => []);
    const health = new HealthRegistry();
    health.recordFailure('beta', 'rate_limit', '429', 120_000);
    const { engine, logs } = makeEngine([alpha, beta], health);

    const first = await engine.search({ query: '缓存写入测试', maxResults: 3 });
    expect(first.cached).toBe(false);
    expect(first.cost_cny).toBeCloseTo(0.01);
    expect(first.providers_skipped.some((s) => s.id === 'beta' && s.reason === 'cooldown')).toBe(true);
    expect(calls).toBe(1);

    const second = await engine.search({ query: '缓存写入测试', maxResults: 3 });
    expect(second.cached).toBe(true);
    expect(second.cost_cny).toBe(0);
    expect(second.saved_cny).toBeCloseTo(0.01);
    expect(calls).toBe(1);

    // 日志：第一次有链路 spans；第二次 cache=true、cost=0、savedCost 记原费用
    const list = logs.list();
    expect(list).toHaveLength(2);
    const hitLog = list[0]!;
    expect(hitLog.cached).toBe(true);
    expect(hitLog.cost).toBe(0);
    expect(hitLog.savedCost).toBeCloseTo(0.01);
    expect(hitLog.id).toMatch(/^tr_/);
    expect(hitLog.spans.some((s) => s.stage === 'cache' && s.status === 'hit')).toBe(true);
    const missLog = list[1]!;
    expect(missLog.tool).toBe('super_search');
    expect(missLog.results).toBe(1);
    expect(missLog.spans.some((s) => s.stage === 'cache' && s.status === 'miss')).toBe(true);
    expect(missLog.spans.some((s) => s.stage === 'upstream')).toBe(true);
    expect(missLog.spans.some((s) => s.stage === 'merge')).toBe(true);
    expect(missLog.spans.some((s) => s.stage === 'billing')).toBe(true);
  });

  it('withActor 上下文里的调用方名称写入日志 keyName', async () => {
    const p = runtime('alpha', async () => [
      { title: 't', url: 'https://example.com/a', snippet: 's', rank: 0 },
    ]);
    const { engine, logs } = makeEngine([p]);
    await withActor('demo-key', () => engine.search({ query: 'actor 名称测试', maxResults: 3 }));
    await engine.search({ query: 'actor 匿名测试', maxResults: 3 });
    const list = logs.list();
    expect(list[0]!.keyName).toBeUndefined();
    expect(list[1]!.keyName).toBe('demo-key');
  });

  it('部分选中引擎失败但仍有结果时写短 TTL（60s）缓存，重复查询可命中', async () => {
    const good = runtime('good', async () => [
      { title: 't', url: 'https://example.com/good', snippet: 's', rank: 0 },
    ]);
    const bad = runtime('bad', async () => {
      throw new Error('boom');
    });
    const { engine, dir } = makeEngine([good, bad]);
    const first = await engine.search({ query: '部分失败短缓存', maxResults: 3 });
    expect(first.degraded_reasons).toContain('provider_failed:bad');
    expect(first.cached).toBe(false);
    const files = readdirSync(dir).filter((n) => n.endsWith('.json'));
    expect(files).toHaveLength(1);
    const env = JSON.parse(readFileSync(join(dir, files[0]!), 'utf8')) as { expiresAt?: number };
    expect(typeof env.expiresAt).toBe('number');
    expect(env.expiresAt!).toBeLessThanOrEqual(Date.now() + 61_000);

    const second = await engine.search({ query: '部分失败短缓存', maxResults: 3 });
    expect(second.cached).toBe(true);
    expect(second.cost_cny).toBe(0);
  });

  it('真正选中的引擎全部失败（0 结果）时不写缓存', async () => {
    let calls = 0;
    const p = runtime('flaky', async () => {
      calls += 1;
      throw new Error('boom');
    });
    const { engine, cache } = makeEngine([p]);
    const first = await engine.search({ query: '失败不缓存', maxResults: 3 });
    expect(first.degraded_reasons).toContain('provider_failed:flaky');
    // 失败结果不写缓存：目录里没有条目
    expect(cache.stats().entries).toBe(0);
    const second = await engine.search({ query: '失败不缓存', maxResults: 3 });
    expect(second.cached).toBe(false);
    // 第一次失败后引擎进了冷却，第二次被路由跳过不再打上游；关键是没命中缓存
    expect(calls).toBe(1);
  });
});

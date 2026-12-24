import { describe, expect, it } from 'vitest';
import { SearchEngine } from '../src/core/search.js';
import { HealthRegistry } from '../src/core/health.js';
import { Metrics } from '../src/core/metrics.js';
import { ProviderError } from '../src/core/errors.js';
import type { QuotaLedger } from '../src/core/quota.js';
import type { Config } from '../src/config/types.js';
import type { Provider } from '../src/layers/web/providers/types.js';
import type { ProviderRuntime } from '../src/layers/web/providers/registry.js';
import type { SearchQuery } from '../src/layers/web/providers/types.js';

const CFG = {
  policy: {
    mode: 'allow-paid',
    budget: { totalCny: 5, perSearchMaxProviders: 3, timeoutMs: 1000 },
  },
  network: { proxyUrl: 'http://127.0.0.1:7897', mode: 'auto' },
  routing: { secondaryPick: false, mergeWeights: {} },
  cache: { ttlSec: 600 },
} as unknown as Config;

interface Harness {
  engine: SearchEngine;
  health: HealthRegistry;
  spent: { id: string; costCny: number }[];
  seen: SearchQuery[];
}

function harness(provider: Partial<Provider>, key?: string): Harness {
  const seen: SearchQuery[] = [];
  const spent: { id: string; costCny: number }[] = [];

  const full = {
    id: 'probe',
    label: 'Probe',
    kind: 'rest',
    requiresKey: true,
    lang: { zh: 'strong', en: 'weak' },
    egress: 'cn',
    priority: 5,
    trust: 0.8,
    quota: { kind: 'free' },
    search: async () => [{ title: 't', url: 'https://example.com', snippet: 's', rank: 0 }],
    ...provider,
  } as unknown as Provider;

  const runtime: ProviderRuntime = {
    provider: full,
    enabled: true,
    ...(key ? { key } : {}),
    config: {},
  };

  const ledger = {
    refresh: () => {},
    budgetExhausted: () => false,
    record: (id: string, _q: unknown, usage: { costCny?: number } = {}) =>
      spent.push({ id, costCny: usage.costCny ?? 0 }),
  } as unknown as QuotaLedger;

  const health = new HealthRegistry();

  const engine = new SearchEngine({
    getConfig: () => CFG,
    getProviders: () => [runtime],
    network: async () => ({ direct: true, proxy: true }),
    ledger,
    health,
    cache: { get: () => undefined, set: () => {}, keyOf: () => '' } as never,
    metrics: new Metrics(),
  });

  // 探活本身不该走 http，包一层把传入的 query 记下来
  const original = full.search;
  full.search = async (q, ctx) => {
    seen.push(q);
    return original(q, ctx);
  };

  return { engine, health, spent, seen };
}

describe('testProvider', () => {
  it('没有 key 时直接拒绝，不打网络', async () => {
    const h = harness({});
    const res = await h.engine.testProvider('probe');
    expect(res.ok).toBe(false);
    expect(res.kind).toBe('no_key');
    expect(h.seen).toHaveLength(0);
  });

  it('不存在的引擎回 not_found', async () => {
    const h = harness({}, 'k');
    const res = await h.engine.testProvider('nobody');
    expect(res.kind).toBe('not_found');
  });

  it('按引擎的强语言挑探活查询，只取 3 条', async () => {
    const h = harness({ lang: { zh: 'weak', en: 'strong' } }, 'k');
    const res = await h.engine.testProvider('probe');
    expect(res.ok).toBe(true);
    expect(h.seen[0]?.lang).toBe('en');
    expect(h.seen[0]?.maxResults).toBe(3);
  });

  it('通了就报耗时和条数，付费引擎照常记账', async () => {
    const h = harness(
      {
        quota: { kind: 'paid', unitPriceCny: 0.036 },
        search: async () => [
          { title: 'a', url: 'https://a.example', snippet: '', rank: 0 },
          { title: 'b', url: 'https://b.example', snippet: '', rank: 1 },
        ],
      },
      'k',
    );
    const res = await h.engine.testProvider('probe');
    expect(res).toMatchObject({ ok: true, results: 2, cost_cny: 0.036 });
    expect(h.spent).toEqual([{ id: 'probe', costCny: 0.036 }]);
  });

  it('测通之后清掉之前的冷却', async () => {
    const h = harness({}, 'k');
    h.health.recordFailure('probe', 'auth', '401');
    expect(h.health.inCooldown('probe')).toBe(true);

    await h.engine.testProvider('probe');
    expect(h.health.inCooldown('probe')).toBe(false);
  });

  it('探活成功也清掉单 key 冷却（它挂在 key 指纹上）', async () => {
    const h = harness({}, 'k');
    // 单 key 引擎的冷却目标不是 'probe' 而是 'probe#<指纹>'；
    // 只断言引擎级会漏掉这条最常见的情况（key 贴错撞 401）
    h.health.recordFailure('probe', 'auth', '401', undefined, 'k');
    expect(h.health.keyInCooldown('probe', 'k')).toBe(true);
    const res = await h.engine.testProvider('probe');
    expect(res.ok).toBe(true);
    expect(h.health.keyInCooldown('probe', 'k')).toBe(false);
  });

  it('失败只报类别，不把引擎关进冷却', async () => {
    const h = harness({
      search: async () => {
        throw new ProviderError('auth', '401 invalid key');
      },
    }, 'k');

    const res = await h.engine.testProvider('probe');
    expect(res.ok).toBe(false);
    expect(res.kind).toBe('auth');
    expect(res.message).toContain('401');
    // 失败不记冷却，否则改好 key 也得干等一小时
    expect(h.health.inCooldown('probe')).toBe(false);
    expect(h.spent).toHaveLength(0);
  });
});

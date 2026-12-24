import { describe, expect, it } from 'vitest';
import { SearchEngine } from '../src/core/search.js';
import { HealthRegistry } from '../src/core/health.js';
import { Metrics } from '../src/core/metrics.js';
import { ProviderError } from '../src/core/errors.js';
import type { Config } from '../src/config/types.js';
import type { Provider, ProviderCtx, SearchQuery } from '../src/layers/web/providers/types.js';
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

interface Record_ {
  id: string;
  quota: unknown;
  usage: { units?: number };
}

/**
 * 造一个只有单个引擎的搜索环境。
 * 输入：provider 覆盖项、运行态覆盖项；输出：引擎、健康表、调用记录、记账记录。
 */
function harness(
  provider: Partial<Provider>,
  runtime: Partial<ProviderRuntime>,
  opts: { quotaAllows?: () => boolean } = {},
) {
  const calls: { key?: string }[] = [];
  const records: Record_[] = [];
  const reserveQuotas: (unknown)[] = [];

  const full = {
    id: 'probe',
    label: 'Probe',
    kind: 'rest',
    requiresKey: true,
    lang: { zh: 'strong', en: 'strong' },
    egress: 'cn',
    priority: 5,
    trust: 0.8,
    quota: { kind: 'monthly', limit: 100 },
    search: async (_q: SearchQuery, ctx: ProviderCtx) => {
      calls.push({ ...(ctx.key ? { key: ctx.key } : {}) });
      return [{ title: 't', url: 'https://example.com/a', snippet: 's', rank: 0 }];
    },
    ...provider,
  } as unknown as Provider;

  const rt: ProviderRuntime = {
    provider: full,
    enabled: true,
    config: {},
    ...runtime,
  };

  const health = new HealthRegistry();
  health.registerKeys('probe', rt.keys ?? []);

  const ledger = {
    refresh: () => {},
    canCall: opts.quotaAllows ?? (() => true),
    // 模拟真实账本：额度不允许且这次预占仍挂在 key 额度上 → 拒绝
    reserve: (_id: string, quota: unknown) => {
      reserveQuotas.push(quota);
      if (quota !== undefined && opts.quotaAllows && !opts.quotaAllows()) {
        return 'quota_exhausted' as const;
      }
      return true as const;
    },
    settle: () => {},
    record: (id: string, quota: unknown, usage: { units?: number } = {}) =>
      records.push({ id, quota, usage }),
    budgetExhausted: () => false,
  };

  const engine = new SearchEngine({
    getConfig: () => CFG,
    getProviders: () => [rt],
    network: async () => ({ direct: true, proxy: true }),
    ledger: ledger as never,
    health,
    cache: { get: () => undefined, set: () => {}, keyOf: () => '' } as never,
    metrics: new Metrics(),
  });

  return { engine, health, calls, records, reserveQuotas };
}

describe('多 key 轮换（P2）', () => {
  it('第一把 401 时换第二把，而不是整条引擎失败', async () => {
    const { engine, health, calls } = harness(
      {
        search: async (_q, ctx) => {
          calls.push({ ...(ctx.key ? { key: ctx.key } : {}) });
          if (ctx.key === 'k1') throw new ProviderError('auth', '401 bad key');
          return [{ title: 'ok', url: 'https://example.com/ok', snippet: '', rank: 0 }];
        },
      },
      { keys: ['k1', 'k2'], keyMode: 'keyed' },
    );

    const res = await engine.search({ query: 'q', maxResults: 3 });
    expect(res.results).toHaveLength(1);
    expect(calls.map((c) => c.key)).toEqual(['k1', 'k2']);
    // 坏掉的是这一把 key，不是这个引擎
    expect(health.keyInCooldown('probe', 'k1')).toBe(true);
    expect(health.keyInCooldown('probe', 'k2')).toBe(false);
    expect(health.inCooldown('probe')).toBe(false);
  });

  it('网络错误不换 key：换一把也一样不通', async () => {
    const { engine, calls } = harness(
      {
        search: async (_q, ctx) => {
          calls.push({ ...(ctx.key ? { key: ctx.key } : {}) });
          throw new ProviderError('network', 'connect timeout');
        },
      },
      { keys: ['k1', 'k2'], keyMode: 'keyed' },
    );

    const res = await engine.search({ query: 'q', maxResults: 3 });
    expect(res.results).toHaveLength(0);
    expect(calls.map((c) => c.key)).toEqual(['k1']);
  });

  it('冷却中的 key 直接跳过', async () => {
    const { engine, health, calls } = harness({}, { keys: ['k1', 'k2'], keyMode: 'keyed' });
    health.recordFailure('probe', 'rate_limit', '429', 60_000, 'k1');

    await engine.search({ query: 'q', maxResults: 3 });
    expect(calls.map((c) => c.key)).toEqual(['k2']);
  });
});

describe('额度打满后的匿名降级（P0）', () => {
  it('key 额度用尽时改走匿名档，且不占月度额度', async () => {
    const { engine, calls, records, reserveQuotas } = harness(
      { keyless: { label: '匿名档' } },
      { keys: ['k1'], keyMode: 'keyed' },
      { quotaAllows: () => false },
    );

    const res = await engine.search({ query: 'q', maxResults: 3 });
    expect(res.results).toHaveLength(1);
    // 没有拿已经打满的 key 再去撞一次 402
    expect(calls[0]?.key).toBeUndefined();
    // 恰好发生一次：空数组下标取值也是 undefined，不补长度区分不了「没记账」
    expect(reserveQuotas).toHaveLength(1);
    expect(records).toHaveLength(1);
    // 预占也必须按「不占 key 额度」走，否则会在预占这一步被拒成 quota_exhausted
    expect(reserveQuotas[0]).toBeUndefined();
    expect(records[0]?.quota).toBeUndefined();
  });

  it('没有匿名档的引擎在额度用尽时仍然被跳过', async () => {
    const { engine, calls } = harness(
      {},
      { keys: ['k1'], keyMode: 'keyed' },
      { quotaAllows: () => false },
    );

    const res = await engine.search({ query: 'q', maxResults: 3 });
    expect(res.results).toHaveLength(0);
    expect(calls).toHaveLength(0);
    expect(res.providers_skipped[0]?.reason).toBe('quota_exhausted');
  });
});

describe('keyless 运行态（P0）', () => {
  it('不传 key，也不占月度额度', async () => {
    const { engine, calls, records } = harness({}, { keyMode: 'keyless', keys: [] });

    const res = await engine.search({ query: 'q', maxResults: 3 });
    expect(res.results).toHaveLength(1);
    expect(calls[0]?.key).toBeUndefined();
    // quota 传 undefined：匿名调用不该消耗这个引擎的 key 额度
    expect(records[0]?.quota).toBeUndefined();
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { AccessKeyStore } from '../src/core/accessKeys.js';
import { DiskCache } from '../src/core/cache.js';
import { RingLog } from '../src/core/logs.js';
import { Metrics } from '../src/core/metrics.js';
import { StatsStore } from '../src/core/stats.js';
import { QuotaWatchStore } from '../src/core/quotaWatch.js';
import { startHttpServer } from '../src/mcp/http.js';

const FAKE_KEY = ['sk', 'test', '1234', '5678'].join('-');

const dirs: string[] = [];
const servers: Array<{ close: (cb?: () => void) => void }> = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeApp(authToken = ''): {
  app: App;
  keys: AccessKeyStore;
  cache: DiskCache<unknown>;
  stats: StatsStore;
  logs: RingLog;
  quotaWatch: QuotaWatchStore;
} {
  const dir = mkdtempSync(join(tmpdir(), 'wsconsole-'));
  dirs.push(dir);
  const cfg = {
    configVersion: 1,
    server: { host: '127.0.0.1', port: 0, authToken },
    network: {
      mode: 'auto',
      proxyUrl: 'http://127.0.0.1:7897',
      probe: { direct: 'https://www.baidu.com/', proxy: 'https://www.google.com/generate_204' },
    },
    policy: {
      mode: 'free-only',
      budget: { monthlyCny: 20, totalCny: 0, perSearchMaxProviders: 3, timeoutMs: 6000 },
    },
    routing: {
      secondaryPick: true,
      weightPreset: 'balanced',
      mergeWeights: { rank: 0.55, consensus: 0.25, trust: 0.15, freshness: 0.05 },
      prefer: [],
    },
    cache: { ttlSec: 600 },
    community: { intentAuto: true, intentPlatforms: ['zhihu'], disabled: [], overrides: {} },
    life: { pythonPath: '', locationDb: '', nearbyDb: '', stationCache: '', intentAuto: true },
    providers: { alpha: { limit: 500 } },
  };
  const fakeProviders = [
    {
      provider: {
        id: 'alpha',
        label: 'Alpha',
        lang: { zh: 'strong', en: 'weak' },
        egress: 'cn',
        priority: 7,
        trust: 0.8,
        requiresKey: true,
        keyless: { label: '匿名' },
        quota: { kind: 'paid', unitPriceCny: 0.01, limit: 500 },
        signup: 'https://example.com',
      },
      enabled: true,
      key: FAKE_KEY,
      keys: [FAKE_KEY],
      keyMode: 'keyed',
      config: {},
    },
    {
      provider: {
        id: 'freesearch-cn-bing',
        label: 'bing (cn)',
        lang: { zh: 'strong', en: 'weak' },
        egress: 'cn',
        priority: 7,
        trust: 0.65,
        requiresKey: false,
        quota: { kind: 'free' },
      },
      enabled: true,
      keys: [],
      keyMode: 'keyed',
      config: {},
    },
  ];
  const keys = new AccessKeyStore(join(dir, 'keys.json'));
  const cache = new DiskCache<unknown>(join(dir, 'cache'), 600);
  const stats = new StatsStore(join(dir, 'stats'));
  const logs = new RingLog(200);
  const quotaWatch = new QuotaWatchStore(join(dir, 'quota-watch.json'));
  const ledger = {
    snapshot: () => ({ used: 0, dayCalls: 0, monthCalls: 0, totalCalls: 0, daySpentCny: 0, monthSpentCny: 0, spentCny: 0 }),
    dailySpentCny: () => 0,
    monthSpentCny: () => 0,
    totalSpentCny: () => 0,
    budgetExhausted: () => false,
  };
  const app = {
    config: () => cfg,
    network: async () => ({ direct: true, proxy: true }),
    providers: () => fakeProviders,
    ledger,
    health: { snapshot: (id: string) => ({ id, coolForMs: 0, failures: 0 }) },
    loaded: () => ({ path: 'x', exists: true, warnings: [] }),
    cache,
    stats,
    logs,
    metrics: new Metrics(),
    accessKeys: keys,
    quotaWatch,
  } as unknown as App;
  return { app, keys, cache, stats, logs, quotaWatch };
}

async function start(app: App): Promise<string> {
  const server = await startHttpServer(app);
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('控制台新增 HTTP 接口', () => {
  it('/api/status 新字段、/api/cache、/api/stats/usage、/api/metrics 扩展', async () => {
    const { app, stats } = makeApp('');
    stats.record({
      at: Date.now(),
      cacheHit: false,
      savedCny: 0,
      costCny: 0.02,
      paid: true,
      latencyMs: 120,
      error: false,
      resultCount: 3,
      degraded: false,
    });
    const base = await start(app);
    const status = (await (await fetch(`${base}/api/status`)).json()) as Record<string, any>;
    expect(status.gateway.version).toBeTruthy();
    expect(typeof status.gateway.uptimeSec).toBe('number');
    expect(status.network.mode).toBe('auto');
    expect(status.network.proxyUrl).toBe('http://127.0.0.1:7897');
    expect(status.network.probe.direct).toMatchObject({ ok: true });
    expect(status.routing.secondaryPick).toBe(true);
    expect(status.cache).toMatchObject({ ttlSec: 600, enabled: true, entries: 0, hitRate: 0 });
    // providers 新字段：掩码 key（不回明文）、计费档、优先级、健康态、父级与配额覆盖
    const alpha = status.providers.find((p: any) => p.id === 'alpha');
    expect(alpha).toMatchObject({
      billing: 'paid',
      priority: 7,
      healthStatus: 'healthy',
      keyMasked: 'sk-t****5678',
      keysCount: 1,
      keylessMode: 'auto',
      quotaOverride: { limit: 500 },
      // 官方额度与官网（未被自定义上限覆盖）
      officialQuota: { kind: 'paid', unitPriceCny: 0.01, limit: 500 },
      website: 'https://example.com',
      latencyMs: 0,
      successRate: null,
    });
    expect(JSON.stringify(status)).not.toContain(FAKE_KEY);
    const child = status.providers.find((p: any) => p.id === 'freesearch-cn-bing');
    expect(child.parent).toBe('freesearch-cn');
    expect(child.billing).toBe('free');
    // 生活服务元数据与生命周期字段
    expect(status.life).toHaveLength(8);
    const train = status.life.find((l: any) => l.service === 'train');
    expect(train).toMatchObject({ auth: 'none', domain: 'move', limitMonth: null });
    expect(train.officialQuota).toMatchObject({ kind: 'free' });
    expect(train.sharedKeyWith).toEqual([]);
    expect(typeof train.params).toBe('string');
    expect(train.params.length).toBeGreaterThan(0);
    expect(train.sample.length).toBeGreaterThan(0);
    const nearby = status.life.find((l: any) => l.service === 'nearby');
    expect(nearby.auth).toBe('AMAP_KEY');
    expect(nearby.domain).toBe('food');
    // 生活服务官方默认额度与共用密钥关系：高德三项共享 AMAP_KEY，但额度/上限仍按服务各自独立
    expect(nearby.officialQuota).toMatchObject({ kind: 'free', limitDaily: 100 });
    expect(nearby.sharedKeyWith).toEqual(['life-location', 'life-route']);
    const route = status.life.find((l: any) => l.service === 'route');
    expect(route.officialQuota).toMatchObject({ kind: 'free', limitDaily: 5000 });
    expect(route.sharedKeyWith).toEqual(['life-nearby', 'life-location']);
    const taxi = status.life.find((l: any) => l.service === 'taxi');
    expect(taxi.sharedKeyWith).toEqual([]);

    const cache = (await (await fetch(`${base}/api/cache`)).json()) as Record<string, unknown>;
    expect(cache).toMatchObject({ ttlSec: 600, enabled: true, entries: 0, hitRate: 0 });

    const clear = await fetch(`${base}/api/cache/clear`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(clear.status).toBe(200);
    expect(await clear.json()).toMatchObject({ ok: true, removed: 0 });

    const usage = (await (await fetch(`${base}/api/stats/usage?days=7`)).json()) as Record<string, any>;
    expect(usage.days).toBe(7);
    expect(usage.usage).toHaveLength(7);
    expect(usage.summary.requests).toBe(1);
    expect(usage.summary.savingsCny).toBe(0);

    const metrics = (await (await fetch(`${base}/api/metrics`)).json()) as Record<string, any>;
    expect(metrics.searches.total).toBe(0);
    expect(metrics.requests30d).toBe(1);
    expect(metrics.costCny).toBeUndefined();
    expect(metrics.avgLatencyMs).toBe(120);
    expect(Array.isArray(metrics.usage30d)).toBe(true);
    expect(metrics.heatmap).toHaveLength(7);
  });

  it('API key CRUD、作用域、撤销与 RPM 限流（本机开放模式可管理）', async () => {
    const { app } = makeApp('');
    const base = await start(app);
    const post = (path: string, body: unknown, auth?: string) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        },
        body: JSON.stringify(body),
      });

    const createdRes = await post('/api/keys', { name: 'read-key', scopes: ['api:read'], limitRpm: 2 });
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as {
      ok: boolean;
      key: { id: string; prefix: string; scopes: string[] };
      secret: string;
    };
    expect(created.ok).toBe(true);
    expect(created.secret).toMatch(/^ss_live_/);
    expect(created.key.scopes).toEqual(['api:read']);

    const list = (await (await fetch(`${base}/api/keys`)).json()) as {
      keys: Array<Record<string, unknown>>;
    };
    expect(list.keys).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(created.secret);
    expect(list.keys[0]).not.toHaveProperty('hash');

    const badScope = await fetch(`${base}/api/keys`, {
      headers: { authorization: `Bearer ${created.secret}` },
    });
    expect(badScope.status).toBe(403);

    // api:read 作用域可以读缓存状态（GET），1、2 次通过，第 3 次撞 RPM=2 限流
    const r1 = await fetch(`${base}/api/cache`, { headers: { authorization: `Bearer ${created.secret}` } });
    const r2 = await fetch(`${base}/api/cache`, { headers: { 'x-api-key': created.secret } });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const r3 = await fetch(`${base}/api/cache`, { headers: { authorization: `Bearer ${created.secret}` } });
    expect(r3.status).toBe(429);
    expect(r3.headers.get('retry-after')).toBeTruthy();

    // 撤销后立即 401（即使窗口已过）
    const revoked = await post(`/api/keys/${created.key.id}/revoke`, {});
    expect(revoked.status).toBe(200);
    expect(((await revoked.json()) as { key: { status: string } }).key.status).toBe('revoked');
    const afterRevoke = await fetch(`${base}/api/cache`, {
      headers: { authorization: `Bearer ${created.secret}` },
    });
    expect(afterRevoke.status).toBe(401);

    const restored = await post(`/api/keys/${created.key.id}/restore`, {});
    expect(restored.status).toBe(200);
    const invalid = await post('/api/keys', { scopes: ['bogus'] });
    expect(invalid.status).toBe(400);
    const invalidRpm = await post('/api/keys', { limitRpm: 0 });
    expect(invalidRpm.status).toBe(400);
  });

  it('配置主令牌后：主令牌与带 config 作用域的 key 可用，缺失作用域 403，错误 token 401', async () => {
    const { app } = makeApp('master-secret');
    const base = await start(app);
    const noAuth = await fetch(`${base}/api/cache`);
    expect(noAuth.status).toBe(401);
    const wrong = await fetch(`${base}/api/cache`, { headers: { authorization: 'Bearer nope' } });
    expect(wrong.status).toBe(401);
    const master = await fetch(`${base}/api/cache`, {
      headers: { authorization: 'Bearer master-secret' },
    });
    expect(master.status).toBe(200);

    const createdRes = await fetch(`${base}/api/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer master-secret' },
      body: JSON.stringify({ name: 'admin-key', scopes: ['config'] }),
    });
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as { secret: string; key: { id: string } };

    const clear = await fetch(`${base}/api/cache/clear`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${created.secret}`,
      },
      body: '{}',
    });
    expect(clear.status).toBe(200);

    // config 作用域不含 api:read/mcp:status → 普通 GET 403
    const status = await fetch(`${base}/api/status`, {
      headers: { authorization: `Bearer ${created.secret}` },
    });
    expect(status.status).toBe(403);
  });

  it('/api/quota-watch 返回官方刷新规则与提醒，核对结果可写回', async () => {
    const { app } = makeApp('');
    const base = await start(app);
    const status = (await (await fetch(`${base}/api/status`)).json()) as Record<string, any>;
    expect(status.quotaWatch.entries).toHaveLength(10);
    expect(status.quotaWatch.entries.find((e: any) => e.provider === 'firecrawl')).toMatchObject({
      accountScope: 'per-account',
      cycle: 'billing-cycle',
    });

    const initial = (await (await fetch(`${base}/api/quota-watch`)).json()) as Record<string, any>;
    expect(initial.reminders.some((r: any) => r.provider === 'exa' && r.level === 'unchecked')).toBe(true);

    const post = (body: unknown) =>
      fetch(`${base}/api/quota-watch/check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const checked = await post({ provider: 'exa', remaining: '$9.50 剩余', resetDay: 1 });
    expect(checked.status).toBe(200);
    const checkedBody = (await checked.json()) as Record<string, any>;
    expect(checkedBody.ok).toBe(true);
    expect(checkedBody.entry).toMatchObject({
      provider: 'exa',
      lastKnownRemaining: { zh: '$9.50 剩余', en: '$9.50 剩余' },
    });
    expect(checkedBody.entry.checkedAt).toBeTruthy();
    // 12 月 27 日核对后距 1 月 1 日自然月刷新不足 7 天：状态是 soon，但不再是 unchecked
    expect(['ok', 'soon']).toContain(checkedBody.entry.state);
    const exaReminder = checkedBody.quotaWatch.reminders.find((r: any) => r.provider === 'exa');
    expect(exaReminder?.level).toBe(checkedBody.entry.state === 'soon' ? 'soon' : undefined);

    expect((await post({ provider: 'nope' })).status).toBe(400);
    expect((await post({ provider: 'exa', resetDay: 40 })).status).toBe(400);
    expect((await post({ provider: 'exa', remaining: '' })).status).toBe(400);
    // GET 与 POST 都要求 JSON + 正确鉴权；坏请求体返回 400
    const badJson = await fetch(`${base}/api/quota-watch/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{oops',
    });
    expect(badJson.status).toBe(400);
  });

  it('MCP key 作用域 fail-closed：未知工具/缺失名称/批量越权调用都 403', async () => {
    const { app } = makeApp('master-secret');
    const base = await start(app);
    const createdRes = await fetch(`${base}/api/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer master-secret' },
      body: JSON.stringify({ name: 'search-only', scopes: ['mcp:search'] }),
    });
    const { secret } = (await createdRes.json()) as { secret: string };
    const call = (body: unknown) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
        body: JSON.stringify(body),
      });
    const toolsCall = (name: unknown) => ({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: {} },
    });

    // 有映射但无对应作用域：mcp:life → 403
    expect((await call(toolsCall('super_life'))).status).toBe(403);
    // 未在映射表里的新/未知工具：fail-closed → 403（不能因 needed 为空而放行）
    expect((await call(toolsCall('super_unknown_tool'))).status).toBe(403);
    // 缺失名称 / 非字符串名称 → 403
    expect((await call(toolsCall(undefined))).status).toBe(403);
    expect((await call(toolsCall(123))).status).toBe(403);
    // JSON-RPC 批量数组里夹带越权调用 → 整批拒绝
    const batch = await call([toolsCall('super_life'), toolsCall('super_search')]);
    expect(batch.status).toBe(403);
    const body = (await batch.json()) as { error?: { code?: number; message?: string } };
    expect(body.error?.code).toBe(-32003);
    expect(body.error?.message).toContain('mcp:life');
  });
});

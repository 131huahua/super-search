import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { startHttpServer } from '../src/mcp/http.js';

/**
 * 造一个够 buildStatus 跑起来的最小 App。
 * 输入：监听地址与 token；输出：App 替身。
 * 为什么要把 ledger/ows 等补齐：只给 config 的话，带 token 的请求会走到
 * /api/status 的 buildStatus 里炸掉，测不出「token 被接受」这件事。
 */
function fakeApp(host: string, authToken: string): App {
  const cfg = {
    server: { host, authToken, port: 0 },
    policy: {
      mode: 'free-only',
      budget: { monthlyCny: 20, totalCny: 0, perSearchMaxProviders: 3, timeoutMs: 6000 },
    },
    network: {
      mode: 'auto',
      proxyUrl: 'http://127.0.0.1:7897',
      probe: { direct: 'https://www.baidu.com/', proxy: 'https://www.google.com/' },
    },
  };
  return {
    config: () => cfg,
    network: async () => ({ direct: true, proxy: true }),
    providers: () => [],
    ledger: {
      snapshot: () => ({ used: 0, dayCalls: 0, daySpentCny: 0, monthSpentCny: 0, spentCny: 0 }),
      totalSpentCny: () => 0,
      dailySpentCny: () => 0,
      monthSpentCny: () => 0,
      budgetExhausted: () => false,
    },
    health: { snapshot: () => ({ id: 'x', coolForMs: 0, failures: 0 }) },
    loaded: () => ({ path: 'x', exists: true, warnings: [] }),
  } as unknown as App;
}

describe('启动期安全守门', () => {
  it('绑到非回环地址且 token 为空时拒绝启动', () => {
    // 这个组合等于把能改任意 provider key 的 /api/config 无认证地开放给局域网
    expect(() => startHttpServer(fakeApp('0.0.0.0', ''))).toThrow(/authToken/);
    expect(() => startHttpServer(fakeApp('192.168.1.10', ''))).toThrow(/authToken/);
  });

  it('回环地址不需要 token', async () => {
    const server = await startHttpServer(fakeApp('127.0.0.1', ''));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('GET /api/sources 返回统一源目录（受控 fixture），且受 /api/* 鉴权保护', async () => {
    const prev = process.env.COMMUNITY_SEARCH_PLATFORMS;
    process.env.COMMUNITY_SEARCH_PLATFORMS = fileURLToPath(
      new URL('./fixtures/platforms.sample.json', import.meta.url),
    );
    const server = await startHttpServer(fakeApp('0.0.0.0', 'secret-token'));
    const port = (server.address() as AddressInfo).port;
    try {
      const denied = await fetch(`http://127.0.0.1:${port}/api/sources`);
      expect(denied.status).toBe(401);
      // fixture 里 beta 是 kind=social 的社区平台；kind 过滤应只返回它
      const allowed = await fetch(`http://127.0.0.1:${port}/api/sources?kind=social`, {
        headers: { authorization: 'Bearer secret-token' },
      });
      expect(allowed.status).toBe(200);
      const body = (await allowed.json()) as {
        sources: { id: string; kind: string; source: string }[];
        summary: { total: number; community: number };
        warnings: string[];
      };
      expect(body.warnings).toEqual([]);
      expect(body.sources.length).toBeGreaterThan(0);
      expect(body.summary.total).toBe(body.sources.length);
      expect(body.summary.community).toBe(1);
      expect(body.sources.map((s) => s.id)).toEqual(['beta']);
      expect(body.sources.every((s) => s.kind === 'social')).toBe(true);
      expect(body.sources.every((s) => s.source === 'community')).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prev === undefined) delete process.env.COMMUNITY_SEARCH_PLATFORMS;
      else process.env.COMMUNITY_SEARCH_PLATFORMS = prev;
    }
  });

  it('POST /api/community/search 校验请求形状（空查询 / 空平台数组 / 越界 limit 返回 400）', async () => {
    const server = await startHttpServer(fakeApp('0.0.0.0', 'secret-token'));
    const port = (server.address() as AddressInfo).port;
    const post = (body: unknown) =>
      fetch(`http://127.0.0.1:${port}/api/community/search`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    try {
      expect((await post({ query: '  ' })).status).toBe(400);
      expect((await post({ query: 'x', platforms: [] })).status).toBe(400);
      expect((await post({ query: 'x', platforms: [''] })).status).toBe(400);
      expect((await post({ query: 'x', limit: 0 })).status).toBe(400);
      expect((await post({ query: 'x', read_top: 11 })).status).toBe(400);
      expect((await post({ query: 'x', live: 'yes' })).status).toBe(400);
      expect((await post({ query: 'x', login: 'maybe' })).status).toBe(400);
      expect((await post({ query: 'x', search_method: 'magic' })).status).toBe(400);
      // 白名单校验：未知平台 id 直接 400，不进入 Python 子进程
      expect((await post({ query: 'x', platforms: ['not-a-real-platform'] })).status).toBe(400);
      expect((await post({ query: 'x', platforms: ['enshan,evil'] })).status).toBe(400);
      expect((await post({ query: 'x'.repeat(501) })).status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('GET /api/community/trending 校验 limit/sources 形状', async () => {
    const server = await startHttpServer(fakeApp('0.0.0.0', 'secret-token'));
    const port = (server.address() as AddressInfo).port;
    const get = (qs: string) =>
      fetch(`http://127.0.0.1:${port}/api/community/trending${qs}`, {
        headers: { authorization: 'Bearer secret-token' },
      });
    try {
      expect((await get('?limit=0')).status).toBe(400);
      expect((await get('?limit=51')).status).toBe(400);
      expect((await get('?limit=abc')).status).toBe(400);
      expect((await get('?sources=,,')).status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('POST /api/search 校验并透传 prefer / max_providers / weight_preset / weights', async () => {
    const app = fakeApp('0.0.0.0', 'secret-token') as unknown as Record<string, unknown>;
    let seen: Record<string, unknown> | null = null;
    app.engine = {
      search: async (req: Record<string, unknown>) => {
        seen = req;
        return { ok: true };
      },
    };
    const server = await startHttpServer(app as never);
    const port = (server.address() as AddressInfo).port;
    const post = (body: unknown) =>
      fetch(`http://127.0.0.1:${port}/api/search`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    try {
      expect((await post({ query: 'x', max_providers: 0 })).status).toBe(400);
      expect((await post({ query: 'x', max_providers: 9 })).status).toBe(400);
      expect((await post({ query: 'x', max_providers: 1.5 })).status).toBe(400);
      expect((await post({ query: 'x', prefer: 'exa' })).status).toBe(400);
      expect((await post({ query: 'x', prefer: [''] })).status).toBe(400);
      expect((await post({ query: 'x', weight_preset: 'nope' })).status).toBe(400);
      expect((await post({ query: 'x', weights: { rank: -1, consensus: 1, trust: 0, freshness: 0 } })).status).toBe(400);
      expect((await post({ query: 'x', weights: { rank: 0, consensus: 0, trust: 0, freshness: 0 } })).status).toBe(400);

      const ok = await post({
        query: 'x',
        prefer: ['exa'],
        max_providers: 5,
        weight_preset: 'fresh',
        weights: { rank: 0.5, consensus: 0.2, trust: 0.2, freshness: 0.1 },
      });
      expect(ok.status).toBe(200);
      expect(seen).toMatchObject({
        prefer: ['exa'],
        maxProviders: 5,
        weightPreset: 'fresh',
        weights: { rank: 0.5, consensus: 0.2, trust: 0.2, freshness: 0.1 },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('POST /api/search 拒绝非字符串 time_range/freshness，合法 time_range 透传 days', async () => {
    const app = fakeApp('0.0.0.0', 'secret-token') as unknown as Record<string, unknown>;
    let seen: Record<string, unknown> | null = null;
    app.engine = {
      search: async (req: Record<string, unknown>) => {
        seen = req;
        return { ok: true };
      },
    };
    const server = await startHttpServer(app as never);
    const port = (server.address() as AddressInfo).port;
    const post = (body: unknown) =>
      fetch(`http://127.0.0.1:${port}/api/search`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    try {
      // 数组会被 String() 转成合法窗口，不先做类型判断就会静默生效
      expect((await post({ query: 'x', time_range: ['1d'] })).status).toBe(400);
      expect((await post({ query: 'x', time_range: 123 })).status).toBe(400);
      expect((await post({ query: 'x', freshness: ['day'] })).status).toBe(400);

      const ok = await post({ query: 'x', time_range: '3d' });
      expect(ok.status).toBe(200);
      expect(seen).toMatchObject({ days: 3 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('非回环地址只要配了 token 就放行，且受保护路由真的校验 Authorization', async () => {
    // 必须真的用非回环地址，127.0.0.1 会走和上一条相同的分支，测不到 token 判定
    const server = await startHttpServer(fakeApp('0.0.0.0', 'secret-token'));
    const port = (server.address() as AddressInfo).port;
    try {
      // 不带 Authorization：必须 401
      const denied = await fetch(`http://127.0.0.1:${port}/api/status`);
      expect(denied.status).toBe(401);
      // 错误 token 也必须 401：只判断「有没有 Authorization 头」的实现会放行它
      const wrong = await fetch(`http://127.0.0.1:${port}/api/status`, {
        headers: { authorization: 'Bearer wrong-token' },
      });
      expect(wrong.status).toBe(401);
      // 带正确 token：不再是 401（能进 route 就说明鉴权通过）
      const allowed = await fetch(`http://127.0.0.1:${port}/api/status`, {
        headers: { authorization: 'Bearer secret-token' },
      });
      // 不能只写 not 401：buildStatus 崩成 500 也满足。这里要求真的 200
      expect(allowed.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

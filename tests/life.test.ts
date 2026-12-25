import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { QuotaLedger } from '../src/core/quota.js';
import { detectLifeIntent } from '../src/layers/life/intent.js';
import {
  LIFE_PYTHON_DEFAULT,
  LIFE_QUOTAS,
  defaultLifeRunner,
  executeLifeService,
  lifeKeyConfigured,
  lifeKeyEnvFromConfig,
  lifeQuotaFor,
  lifeRunOptionsFromConfig,
} from '../src/layers/life/index.js';
import {
  LIFE_OUTPUT,
  LIFE_SOURCE_DESCRIPTORS,
  formatLife,
  lifeEnvFromConfig,
  lifeFail,
  runLifeService,
  validateLifeInput,
  type LifeResult,
} from '../src/layers/life/index.js';

const ROOT = join(import.meta.dirname, '..');
import { SOURCE_CATALOG_OUTPUT, buildSourceCatalog } from '../src/layers/catalog.js';
import type { App } from '../src/app.js';

describe('生活服务源注册与校验', () => {
  it('注册表有 8 个生活服务源：train/中转/起售/选车/taxi/nearby/location/route', () => {
    expect(LIFE_SOURCE_DESCRIPTORS.map((s) => s.service)).toEqual([
      'train',
      'train_transfers',
      'train_sale_time',
      'train_decide',
      'taxi',
      'nearby',
      'location',
      'route',
    ]);
    for (const d of LIFE_SOURCE_DESCRIPTORS) {
      expect(d.kind).toBe('life');
      expect(d.tier).toBe('first');
      expect(d.default_enabled).toBe(true);
      expect(d.default_egress).toBe('cn');
    }
    const catalog = buildSourceCatalog({ providers: () => [] } as unknown as App, {
      community: { platforms: [], warnings: [] },
    });
    expect(catalog.summary.life).toBe(8);
    expect(catalog.sources.filter((s) => s.source === 'life').map((s) => s.id)).toEqual([
      'life-train',
      'life-train-transfers',
      'life-train-sale-time',
      'life-train-decide',
      'life-taxi',
      'life-nearby',
      'life-location',
      'life-route',
    ]);
    expect(z.object(SOURCE_CATALOG_OUTPUT).strict().safeParse(catalog).success).toBe(true);
  });

  it('validateLifeInput：train 需要 from/to，limit 1–50', () => {
    expect(validateLifeInput({ service: 'train' }).ok).toBe(false);
    expect(validateLifeInput({ service: 'train', from: '广州南' }).ok).toBe(false);
    const ok = validateLifeInput({ service: 'train', from: '广州南', to: '深圳北', limit: 5 });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.payload).toMatchObject({ service: 'train', from: '广州南', to: '深圳北', limit: 5 });
    expect(validateLifeInput({ service: 'train', from: 'a', to: 'b', limit: 0 }).ok).toBe(false);
    expect(validateLifeInput({ service: 'train', from: 'a', to: 'b', limit: 51 }).ok).toBe(false);
    expect(validateLifeInput({ service: 'train', from: 'a', to: 'b', limit: 1.5 }).ok).toBe(false);
  });

  it('validateLifeInput：taxi 需要四个数字坐标', () => {
    expect(validateLifeInput({ service: 'taxi', from_lng: 1, from_lat: 2 }).ok).toBe(false);
    expect(
      validateLifeInput({ service: 'taxi', from_lng: 'x', from_lat: 2, to_lng: 3, to_lat: 4 }).ok,
    ).toBe(false);
    const ok = validateLifeInput({
      service: 'taxi',
      from_lng: 113.3,
      from_lat: 23.2,
      to_lng: 113.4,
      to_lat: 23.1,
      city: '广州',
    });
    expect(ok.ok).toBe(true);
  });

  it('validateLifeInput：nearby 坐标成对、半径/品类/条数合法', () => {
    expect(validateLifeInput({ service: 'nearby', lat: 23 }).ok).toBe(false);
    expect(validateLifeInput({ service: 'nearby', radius: 10 }).ok).toBe(false);
    expect(validateLifeInput({ service: 'nearby', radius: 6000 }).ok).toBe(false);
    expect(validateLifeInput({ service: 'nearby', category: '电影' }).ok).toBe(false);
    expect(validateLifeInput({ service: 'nearby', limit: 99 }).ok).toBe(false);
    const ok = validateLifeInput({ service: 'nearby', category: '玩乐', radius: 800, limit: 5 });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.payload).toMatchObject({ service: 'nearby', cat: '玩乐', radius: 800, limit: 5 });
  });

  it('validateLifeInput：location current 默认 / geocode 需要 address', () => {
    const cur = validateLifeInput({ service: 'location' });
    expect(cur.ok).toBe(true);
    if (cur.ok) expect(cur.payload).toEqual({ service: 'location', mode: 'current' });
    expect(validateLifeInput({ service: 'location', mode: 'geocode' }).ok).toBe(false);
    expect(validateLifeInput({ service: 'location', mode: 'nope' }).ok).toBe(false);
    const geo = validateLifeInput({ service: 'location', mode: 'geocode', address: '广州塔', city: '广州' });
    expect(geo.ok).toBe(true);
  });

  it('未知 service 返回统一失败形状', () => {
    const bad = validateLifeInput({ service: 'fly' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('service 只能是');
  });
});

describe('runLifeService 与 formatLife', () => {
  const sample: LifeResult = {
    service: 'train',
    ok: true,
    source: '12306',
    note: '',
    summary: '广州南 → 深圳北 共 1 趟',
    items: [
      {
        train: 'G1',
        depart: '07:00',
        arrive: '07:40',
        from_station: '广州南',
        to_station: '深圳北',
        duration: '00:40',
        seats: { 二等座: '有' },
        prices: { 二等座: { price: 74.5, list_price: 80 } },
      },
    ],
    meta: { count: 1 },
  };

  it('正常返回经 zod 校验并原样透出', async () => {
    const out = await runLifeService(
      { service: 'train', from: '广州南', to: '深圳北' } as { service: 'train' } & Record<string, unknown>,
      async () => JSON.stringify(sample),
    );
    expect(out.ok).toBe(true);
    expect(out.service).toBe('train');
    expect(out.items[0]!.train).toBe('G1');
    expect(z.object(LIFE_OUTPUT).safeParse(out).success).toBe(true);
  });

  it('runner 抛错 / 返回非 JSON / 结构不合法 → ok=false 且仍是合法契约', async () => {
    const err = await runLifeService(
      { service: 'nearby' } as { service: 'nearby' } & Record<string, unknown>,
      async () => {
        throw new Error('脚本超时');
      },
    );
    expect(err.ok).toBe(false);
    expect(err.note).toContain('脚本超时');
    expect(z.object(LIFE_OUTPUT).safeParse(err).success).toBe(true);

    const badJson = await runLifeService(
      { service: 'taxi' } as { service: 'taxi' } & Record<string, unknown>,
      async () => 'not json',
    );
    expect(badJson.ok).toBe(false);

    const badShape = await runLifeService(
      { service: 'location' } as { service: 'location' } & Record<string, unknown>,
      async () => JSON.stringify({ service: 'location', ok: true }),
    );
    expect(badShape.ok).toBe(false);
    expect(badShape.note).toContain('结构不合法');
  });

  it('formatLife 各服务关键字段可读', () => {
    expect(formatLife(sample)).toContain('G1 07:00→07:40');
    expect(formatLife(sample)).toContain('二等座 有 ¥74.5（公布 ¥80）');
    expect(
      formatLife({
        ...sample,
        service: 'taxi',
        items: [{ product: '快车', category: '快车', price_text: '约 40 元', price: 40 }],
      }),
    ).toContain('快车（快车） 约 40 元');
    expect(
      formatLife({
        ...sample,
        service: 'nearby',
        items: [{ name: '咖啡店', distance_m: 120, rating: '4.5', open_now: true, address: '某路' }],
      }),
    ).toContain('咖啡店 ｜ 120m ｜ 评分 4.5 ｜ 营业中 ｜ 某路');
    expect(
      formatLife({
        ...sample,
        service: 'location',
        items: [{ name: '永平', city: '广州', lat: 23.2, lon: 113.3, stale: true, note: '过期' }],
      }),
    ).toContain('永平 ｜ 23.2, 113.3 ｜ 广州 ｜ 定位可能过期 ｜ 过期');
    expect(formatLife(lifeFail('train', '缺少 from/to'))).toContain('失败');
  });
});

describe('生活服务内置化与打包（一个包）', () => {
  it('lifeEnvFromConfig 把非空配置映射为桥接环境变量与 pythonPath', () => {
    expect(lifeEnvFromConfig(undefined)).toEqual({});
    expect(
      lifeEnvFromConfig({
        pythonPath: 'python3',
        locationDb: 'D:/data/location.db',
        nearbyDb: 'D:/data/nearby.db',
        stationCache: 'D:/data/stations.json',
      }),
    ).toEqual({
      python: 'python3',
      env: {
        SUPER_LIFE_LOCATION_DB: 'D:/data/location.db',
        SUPER_LIFE_NEARBY_DB: 'D:/data/nearby.db',
        SUPER_LIFE_STATION_CACHE: 'D:/data/stations.json',
      },
    });
    expect(lifeEnvFromConfig({ pythonPath: '', locationDb: '' })).toEqual({});
    // 安全：配置里的任意可执行路径/命令不允许透传给 spawn
    expect(lifeEnvFromConfig({ pythonPath: 'C:/Windows/System32/cmd.exe' })).toEqual({});
    expect(lifeEnvFromConfig({ pythonPath: 'python.exe' })).toEqual({ python: 'python.exe' });
  });

  it('默认 Python 不再写死个人路径；内置脚本不含个人目录引用', async () => {
    const { readFileSync, existsSync, readdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { LIFE_PYTHON_DEFAULT, LIFE_BRIDGE_SCRIPT } = await import('../src/layers/life/index.js');
    expect(LIFE_PYTHON_DEFAULT).not.toMatch(/(?:[A-Za-z]:[\\/]|Users[\\/])/i);
    const bridge = readFileSync(LIFE_BRIDGE_SCRIPT, 'utf8');
    // 守卫个人绝对路径：不写入具体用户名/目录名，只匹配盘符 Services 与 Users 形态
    const personalPath = /[A-Za-z]:[\\/]Services|Users[\\/]/i;
    expect(bridge).not.toMatch(personalPath);
    const coreDir = join(LIFE_BRIDGE_SCRIPT, '..', 'life_core');
    expect(existsSync(coreDir)).toBe(true);
    const names = readdirSync(coreDir);
    for (const required of ['__init__.py', 'train.py', 'amap.py', 'amap_ext.py', 'db.py', 'didi.py', 'creds.py']) {
      expect(names, required).toContain(required);
    }
    for (const name of names.filter((n) => n.endsWith('.py'))) {
      const src = readFileSync(join(coreDir, name), 'utf8');
      expect(src, name).not.toMatch(personalPath);
    }
    // 打包清单必须带上桥接脚本与内置模块，否则 npm pack 出来的包跑不了生活服务
    // 内置 Python 现在位于 src/layers/life/python（src 整体在 npm 打包清单里）
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { files?: string[]; dependencies?: Record<string, string> };
    expect(pkg.files).toContain('src');
    expect(existsSync(join(ROOT, 'src', 'layers', 'life', 'python', 'life_bridge.py'))).toBe(true);
    expect(existsSync(join(ROOT, 'src', 'layers', 'community', 'python', 'search.py'))).toBe(true);
    expect(pkg.dependencies?.['open-websearch']).toBeUndefined();
  });
});


describe('生活服务扩展：新服务校验与按意图自动识别', () => {
  it('validateLifeInput：中转/起售/选车/路线参数校验', () => {
    expect(validateLifeInput({ service: 'train_transfers', from: '广州南', to: '北京西', limit: 5 }).ok).toBe(true);
    expect(validateLifeInput({ service: 'train_transfers', from: '广州南', to: '北京西', limit: 21 }).ok).toBe(false);
    expect(validateLifeInput({ service: 'train_sale_time' }).ok).toBe(false);
    expect(validateLifeInput({ service: 'train_sale_time', station: '广州南' }).ok).toBe(true);
    expect(validateLifeInput({ service: 'train_decide', from: 'a', to: 'b', prefer: 'fast' }).ok).toBe(false);
    expect(validateLifeInput({ service: 'train_decide', from: 'a', to: 'b', prefer: 'time', seat: '一等座' }).ok).toBe(true);
    expect(validateLifeInput({ service: 'route', mode: 'driving' }).ok).toBe(false);
    expect(validateLifeInput({ service: 'route', from: '广州塔', to: '珠江新城', mode: 'walking' }).ok).toBe(true);
    expect(validateLifeInput({ service: 'route', from_lng: 113.3, from_lat: 23.1, to_lng: 113.4, to_lat: 23.2 }).ok).toBe(true);
    expect(validateLifeInput({ service: 'route', mode: 'transit', from: 'a', to: 'b' }).ok).toBe(false);
    expect(validateLifeInput({ service: 'route', mode: 'transit', from: 'a', to: 'b', city: '广州' }).ok).toBe(true);
  });

  it('detectLifeIntent：识别查票/中转/选车/起售/附近/定位，不误伤普通搜索', () => {
    const train = detectLifeIntent('帮我查广州南到深圳北的高铁 明天');
    expect(train).toMatchObject({ matched: true, service: 'train', payload: { service: 'train', from: '广州南', to: '深圳北' } });
    expect(train.payload?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const transfer = detectLifeIntent('从广州南到北京西中转怎么走');
    expect(transfer.service).toBe('train_transfers');
    expect(transfer.payload).toMatchObject({ from: '广州南', to: '北京西' });

    const decide = detectLifeIntent('广州南到深圳北坐哪趟最快');
    expect(decide.service).toBe('train_decide');
    expect(decide.payload?.prefer).toBe('time');

    const sale = detectLifeIntent('广州南站几点起售');
    expect(sale.service).toBe('train_sale_time');
    expect(sale.payload?.station).toBe('广州南');

    const nearby = detectLifeIntent('附近有什么好吃的');
    expect(nearby.service).toBe('nearby');
    expect(nearby.payload?.category).toBe('吃');

    const loc = detectLifeIntent('我现在在哪');
    expect(loc.service).toBe('location');

    // 句首多个客套/动词要连续剥掉：一次只剥一个会得到「一下广州南」，或被 ^.*? 吃掉站名首字
    expect(detectLifeIntent('帮我看一下广州南到深圳北的高铁').payload).toMatchObject({
      from: '广州南',
      to: '深圳北',
    });
    expect(detectLifeIntent('我想查广州南到深圳北的高铁').payload).toMatchObject({
      from: '广州南',
      to: '深圳北',
    });
    expect(detectLifeIntent('查一下广州南到深圳北的高铁').payload).toMatchObject({ from: '广州南' });
    // 触发词在句尾（不紧贴到达站）也应命中
    expect(detectLifeIntent('广州南到深圳北的高铁，怎么买票查一下').payload).toMatchObject({
      from: '广州南',
      to: '深圳北',
    });

    expect(detectLifeIntent('附近的新闻').matched).toBe(false);
    expect(detectLifeIntent('Super Search 架构').matched).toBe(false);
  });
});


describe('生活服务额度/计费与状态记账', () => {
  it('lifeQuotaFor：官网配额与单价（高德个人认证 100/5000/5000，¥0.003/次）可被配置覆盖', () => {
    expect(LIFE_QUOTAS.nearby.freeDaily).toBe(100);
    expect(LIFE_QUOTAS.location.freeDaily).toBe(5000);
    expect(LIFE_QUOTAS.route.freeDaily).toBe(5000);
    expect(LIFE_QUOTAS.nearby.unitPriceCny).toBe(0.003);
    const near = lifeQuotaFor('nearby');
    expect(near.quota).toMatchObject({ kind: 'free', limitDaily: 100 });
    expect(near.requiresKey).toBe(true);
    const custom = lifeQuotaFor('nearby', { limitDaily: 20, limitMonthly: 300 });
    expect(custom.quota).toMatchObject({ limitDaily: 20, limitMonthly: 300 });
    expect(lifeQuotaFor('train').quota.limitDaily).toBeUndefined();
  });

  it('executeLifeService：关闭/超限时返回 ok=false；成功才记次数并结算预占', async () => {
    let calls = 0;
    const run = async (payload: string): Promise<string> => {
      calls += 1;
      return JSON.stringify({ service: 'nearby', ok: true, source: 'amap', note: '', summary: 'ok', items: [], meta: {} });
    };
    const disabled = await executeLifeService({ service: 'nearby' }, { providerConfig: { enabled: false }, run });
    expect(disabled.ok).toBe(false);
    expect(disabled.note).toContain('关闭');
    expect(calls).toBe(0);

    const ledger = {
      reserve: () => 'quota_exhausted' as const,
      settle: () => {},
      record: () => {},
      snapshot: () => ({ used: 0, dayCalls: 0, monthCalls: 0, totalCalls: 0, daySpentCny: 0, monthSpentCny: 0, spentCny: 0 }),
    };
    const blocked = await executeLifeService({ service: 'nearby' }, { ledger: ledger as never, run });
    expect(blocked.ok).toBe(false);
    expect(blocked.note).toContain('次数上限已用尽');
    expect(calls).toBe(0);

    const recorded: unknown[] = [];
    let settled = 0;
    let reservedQuota: unknown;
    const okLedger = {
      reserve: (_id: string, quota: unknown) => { reservedQuota = quota; return true as const; },
      settle: () => { settled += 1; },
      record: (id: string, quota: unknown, usage: unknown) => { recorded.push({ id, quota, usage }); },
      snapshot: () => ({ used: 0, dayCalls: 100, monthCalls: 0, totalCalls: 0, daySpentCny: 0, monthSpentCny: 0, spentCny: 0 }),
    };
    const health = { recordSuccess: () => {}, recordFailure: () => {} };
    const okRes = await executeLifeService({ service: 'nearby' }, { ledger: okLedger as never, health: health as never, run });
    expect(okRes.ok).toBe(true);
    expect(settled).toBe(1);
    expect(recorded).toHaveLength(1);
    // 当天已到免费额度 100：超出的这次按官网单价 ¥0.003 记账，且额度按 paid 走（受免费优先/预算闸门约束）；
    // 默认 baseQuota.limitDaily=100 只是官方免费额，转付费时必须去掉，否则付费路径会被它自己拒掉
    expect(reservedQuota).toMatchObject({ kind: 'paid', unitPriceCny: 0.003 });
    expect(reservedQuota).not.toHaveProperty('limitDaily');
    expect(recorded[0]).toMatchObject({ id: 'life-nearby', usage: { costCny: 0.003 } });
  });
});


describe('生活服务 KEY 配置（高德/滴滴）', () => {
  it('lifeKeyEnvFromConfig：providers.life-amap.key → SUPER_LIFE_AMAP_KEY，providers.life-taxi.key → DIDI_MCP_KEY', () => {
    expect(lifeKeyEnvFromConfig({
      providers: { 'life-amap': { key: 'amap-123' }, 'life-taxi': { key: 'didi-456' } },
    })).toEqual({ SUPER_LIFE_AMAP_KEY: 'amap-123', DIDI_MCP_KEY: 'didi-456' });
    // 空白 key 不能写进子进程环境，否则 Python 侧会误判「已配置」
    expect(lifeKeyEnvFromConfig({
      providers: { 'life-amap': { key: '   ' }, 'life-taxi': { key: '\t' } },
    })).toEqual({});
    const opts = lifeRunOptionsFromConfig({
      life: { locationDb: 'C:/db/loc.db' },
      providers: { 'life-amap': { key: 'amap-123' } },
    });
    expect(opts.env).toMatchObject({ SUPER_LIFE_LOCATION_DB: 'C:/db/loc.db', SUPER_LIFE_AMAP_KEY: 'amap-123' });
  });

  it('lifeKeyConfigured：train 无需 key；配置里的 key 视为已配置', () => {
    expect(lifeKeyConfigured('train', {})).toBe(true);
    expect(lifeKeyConfigured('nearby', { providers: { 'life-amap': { key: 'k' } } })).toBe(true);
    expect(lifeKeyConfigured('taxi', { providers: { 'life-taxi': { key: 'k' } } })).toBe(true);
  });

  it('lifeKeyConfigured：环境变量命中即视为已配置（不依赖注册表）', () => {
    vi.stubEnv('SUPER_LIFE_AMAP_KEY', 'env-amap');
    vi.stubEnv('DIDI_MCP_KEY', 'env-didi');
    try {
      expect(lifeKeyConfigured('nearby', {})).toBe(true);
      expect(lifeKeyConfigured('taxi', {})).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('生活服务超额计费（真实 QuotaLedger）', () => {
  const dirs: string[] = [];
  const ledgers: QuotaLedger[] = [];

  /** 建一个临时账本并登记清理。输入策略与总闸；输出账本。 */
  function makeLedger(policy: 'allow-paid' | 'free-only', totalCny = 50): QuotaLedger {
    const dir = mkdtempSync(join(tmpdir(), 'life-ledger-'));
    dirs.push(dir);
    const ledger = new QuotaLedger(join(dir, 'usage.json'), { policy, totalCny });
    ledgers.push(ledger);
    return ledger;
  }

  /** 预置当日已调用次数。输入账本、服务 id、额度与次数；无输出。 */
  function seedCalls(ledger: QuotaLedger, id: string, quota: ReturnType<typeof lifeQuotaFor>['quota'], count: number): void {
    for (let i = 0; i < count; i++) ledger.record(id, quota, { units: 1, costCny: 0 });
  }

  const okJson = JSON.stringify({
    service: 'nearby', ok: true, source: 'amap', note: '', summary: 'ok', items: [], meta: {},
  });

  afterEach(async () => {
    // 先等排队写盘落完再删临时目录，避免 ENOENT 噪声
    await Promise.all(ledgers.splice(0).map((ledger) => ledger.flush().catch(() => {})));
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('free-only：到 100 次后给「已超出免费额度」而不是「次数上限已用尽」，且不启动脚本', async () => {
    const ledger = makeLedger('free-only');
    const base = lifeQuotaFor('nearby').quota;
    seedCalls(ledger, 'life-nearby', base, 100);
    let calls = 0;
    const out = await executeLifeService(
      { service: 'nearby' },
      { ledger, run: async () => { calls += 1; return okJson; } },
    );
    expect(out.ok).toBe(false);
    expect(out.note).toContain('已超出免费额度');
    expect(out.note).toContain('paid_disabled');
    expect(calls).toBe(0);
  });

  it('allow-paid：到 100 次后自动按 ¥0.003/次记账并放行', async () => {
    const ledger = makeLedger('allow-paid');
    const base = lifeQuotaFor('nearby').quota;
    seedCalls(ledger, 'life-nearby', base, 100);
    const out = await executeLifeService(
      { service: 'nearby' },
      { ledger, run: async () => okJson },
    );
    expect(out.ok).toBe(true);
    const snap = ledger.snapshot('life-nearby', base);
    expect(snap.dayCalls).toBe(101);
    expect(snap.daySpentCny).toBeCloseTo(0.003, 6);
  });

  it('allow-paid：用户显式 limitDaily 仍是总次数硬上限', async () => {
    const ledger = makeLedger('allow-paid');
    const base = lifeQuotaFor('nearby').quota;
    seedCalls(ledger, 'life-nearby', base, 100);
    let calls = 0;
    const capped = await executeLifeService(
      { service: 'nearby' },
      { ledger, providerConfig: { limitDaily: 100 }, run: async () => { calls += 1; return okJson; } },
    );
    expect(capped.ok).toBe(false);
    expect(capped.note).toContain('次数上限已用尽');
    expect(calls).toBe(0);

    const raised = await executeLifeService(
      { service: 'nearby' },
      { ledger, providerConfig: { limitDaily: 150 }, run: async () => okJson },
    );
    expect(raised.ok).toBe(true);
    expect(ledger.snapshot('life-nearby', base).dayCalls).toBe(101);
  });

  it('并发边界：第 99 次已成功时同时进来的两笔，一笔免费一笔按付费', async () => {
    const ledger = makeLedger('allow-paid');
    const base = lifeQuotaFor('nearby').quota;
    seedCalls(ledger, 'life-nearby', base, 99);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = 0;
    const run = async (): Promise<string> => {
      started += 1;
      if (started === 1) await gate;
      return okJson;
    };
    const first = executeLifeService({ service: 'nearby' }, { ledger, run });
    // 第一笔已同步完成预占并停在 run 的 gate 上；第二笔此刻进来应识别出免费名额只剩 0
    const second = executeLifeService({ service: 'nearby' }, { ledger, run });
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    const snap = ledger.snapshot('life-nearby', base);
    expect(snap.dayCalls).toBe(101);
    expect(snap.daySpentCny).toBeCloseTo(0.003, 6);
  });
});

describe('defaultLifeRunner 进程错误处理', () => {
  it('非 0 退出时即使 stdout 有内容也按失败报出 exit code', async () => {
    try {
      execFileSync(LIFE_PYTHON_DEFAULT, ['--version'], { stdio: 'ignore' });
    } catch {
      return; // 本机没有 python 时跳过，不让打包/校验环境因缺解释器误报
    }
    const dir = mkdtempSync(join(tmpdir(), 'life-runner-'));
    try {
      // sitecustomize 在桥接脚本结束时把已打印的 stdout 保留下来，但以 exit 1 退出，
      // 模拟「stdout 有残留 JSON、解释器却异常退出」的现场
      writeFileSync(
        join(dir, 'sitecustomize.py'),
        [
          'import builtins, sys',
          '_orig = builtins.print',
          'def _p(*a, **k):',
          '    _orig(*a, **k)',
          '    sys.stdout.flush()',
          '    raise SystemExit(1)',
          'builtins.print = _p',
          '',
        ].join('\n'),
        'utf8',
      );
      await expect(
        defaultLifeRunner(JSON.stringify({ service: 'unknown' }), {
          python: LIFE_PYTHON_DEFAULT,
          env: { PYTHONPATH: dir },
          timeoutMs: 10000,
        }),
      ).rejects.toThrow(/异常退出.*exit 1/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

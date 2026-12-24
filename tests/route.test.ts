import { describe, expect, it } from 'vitest';
import { langVector, scoreProvider } from '../src/core/lang.js';
import {
  MAX_PROVIDERS_CAP,
  clampMaxProviders,
  reachability,
  routeProviders,
  type NetworkState,
  type RouteOptions,
  type RoutableProvider,
} from '../src/core/route.js';

function mk(
  id: string,
  lang: RoutableProvider['lang'],
  egress: RoutableProvider['egress'],
  extra: Partial<RoutableProvider> = {},
): RoutableProvider {
  return {
    id,
    lang,
    egress,
    priority: 5,
    trust: 0.85,
    ...extra,
  };
}

const P: RoutableProvider[] = [
  mk('bocha', { zh: 'strong', en: 'weak' }, 'cn', {
    priority: 10,
    trust: 0.9,
    quota: { kind: 'paid', unitPriceCny: 0.036 },
  }),
  mk('qianfan', { zh: 'strong', en: 'weak' }, 'cn', {
    priority: 9,
    trust: 0.85,
    quota: { kind: 'free' },
  }),
  mk('deepseek', { zh: 'strong', en: 'strong' }, 'cn', {
    priority: 8,
    trust: 0.85,
    quota: { kind: 'paid', unitPriceCny: 0.0054 },
  }),
  mk('exa', { zh: 'weak', en: 'strong' }, 'global', {
    priority: 9,
    trust: 0.95,
    quota: { kind: 'monthly', limit: 2500 },
  }),
  mk('tavily', { zh: 'medium', en: 'strong' }, 'global', {
    priority: 8,
    trust: 0.9,
    quota: { kind: 'monthly', limit: 1000 },
  }),
  mk('serper', { zh: 'medium', en: 'strong' }, 'global', {
    priority: 6,
    trust: 0.85,
    quota: { kind: 'one-time', limit: 2500 },
  }),
];

const ALL_UP: NetworkState = { direct: true, proxy: true };
const NO_PROXY: NetworkState = { direct: true, proxy: false };

const allowPaid: RouteOptions = {
  maxProviders: 3,
  secondaryPick: true,
  policy: 'allow-paid',
  networkMode: 'auto',
};

const deps = {
  quotaAllows: () => true,
  inCooldown: () => false,
  budgetExhausted: () => false,
};

describe('langVector', () => {
  it('纯中文', () => {
    const q = langVector('今天的金价');
    expect(q.zh).toBe(1);
    expect(q.primary).toBe('zh');
  });

  it('纯英文', () => {
    const q = langVector('rust async runtime 2026');
    expect(q.en).toBe(1);
    expect(q.primary).toBe('en');
  });

  it('中英混排不会误判为英文', () => {
    const q = langVector('iPhone 15 评测');
    expect(q.zh).toBeCloseTo(0.5);
    expect(q.primary).toBe('zh');
  });

  it('无字母数字时给中性向量', () => {
    const q = langVector('   ');
    expect(q.zh).toBe(0.5);
    expect(q.en).toBe(0.5);
  });
});

describe('scoreProvider', () => {
  it('中文 query 下中文强引擎得分高于英文强引擎', () => {
    const q = langVector('今天的金价');
    const zhStrong = scoreProvider(q, { zh: 'strong', en: 'weak' }, 0.85);
    const enStrong = scoreProvider(q, { zh: 'weak', en: 'strong' }, 0.95);
    expect(zhStrong).toBeGreaterThan(enStrong);
  });
});

describe('reachability', () => {
  it('代理关闭时境外引擎不可达', () => {
    expect(reachability('global', NO_PROXY, 'auto')).toBe('proxy_unreachable');
    expect(reachability('cn', NO_PROXY, 'auto')).toBe(true);
  });

  it('direct-only 模式屏蔽所有境外出口（按策略关闭，不是探测失败）', () => {
    expect(reachability('global', ALL_UP, 'direct-only')).toBe('egress_disabled');
    expect(reachability('cn', ALL_UP, 'proxy-only')).toBe('egress_disabled');
  });

  it('显式代理地址单独探活', () => {
    const net: NetworkState = {
      direct: true,
      proxy: false,
      proxies: { 'http://127.0.0.1:7891': true },
    };
    expect(reachability({ proxy: 'http://127.0.0.1:7891' }, net, 'auto')).toBe(true);
    expect(reachability({ proxy: 'http://127.0.0.1:9999' }, net, 'auto')).toBe(
      'proxy_unreachable',
    );
  });
});

describe('两层路由：四格决策表', () => {
  it('中文 + 梯子开 → 选中文链', () => {
    const q = langVector('今天的金价');
    const r = routeProviders(P, q, ALL_UP, allowPaid, deps);
    expect(r.primary).toBe('zh');
    expect(r.chosen.map((p) => p.id)).toEqual(['bocha', 'qianfan', 'deepseek']);
    expect(r.chosen.every((p) => p.egress === 'cn')).toBe(true);
    expect(r.offshoreBlocked).toBe(0);
  });

  it('中文 + 梯子关 → 结果与梯子开时一致（中文链本来就直连）', () => {
    const q = langVector('今天的金价');
    const r = routeProviders(P, q, NO_PROXY, allowPaid, deps);
    expect(r.chosen.map((p) => p.id)).toEqual(['bocha', 'qianfan', 'deepseek']);
    expect(r.chosen.every((p) => p.egress === 'cn')).toBe(true);
  });

  it('英文 + 梯子开 → 选英文链，包含境外引擎', () => {
    const q = langVector('rust async runtime 2026');
    const r = routeProviders(P, q, ALL_UP, allowPaid, deps);
    expect(r.primary).toBe('en');
    expect(r.chosen.map((p) => p.id)).toEqual(['exa', 'tavily', 'deepseek']);
    expect(r.chosen.some((p) => p.egress === 'global')).toBe(true);
  });

  it('英文 + 梯子关 → 只剩直连引擎，且必须报告境外缺席', () => {
    const q = langVector('rust async runtime 2026');
    const r = routeProviders(P, q, NO_PROXY, allowPaid, deps);
    expect(r.primary).toBe('en');
    expect(r.chosen.every((p) => p.egress === 'cn')).toBe(true);
    expect(r.chosen.map((p) => p.id)).toContain('deepseek');
    expect(r.offshoreBlocked).toBe(3);
    expect(r.fallback).toBe(false);
  });
});

describe('第三层：额度、健康、策略', () => {
  it('free-only 下付费引擎被剔除', () => {
    const q = langVector('今天的金价');
    const r = routeProviders(P, q, ALL_UP, { ...allowPaid, policy: 'free-only' }, deps);
    const ids = r.chosen.map((p) => p.id);
    expect(ids).not.toContain('bocha');
    expect(ids).not.toContain('deepseek');
    expect(r.skipped.find((s) => s.id === 'bocha')?.reason).toBe('paid_disabled');
  });

  it('额度耗尽与冷却都会跳过', () => {
    const q = langVector('今天的金价');
    const r = routeProviders(P, q, ALL_UP, allowPaid, {
      quotaAllows: (id) => id !== 'bocha',
      inCooldown: (id) => id === 'qianfan',
      budgetExhausted: () => false,
    });
    expect(r.skipped.find((s) => s.id === 'bocha')?.reason).toBe('quota_exhausted');
    expect(r.skipped.find((s) => s.id === 'qianfan')?.reason).toBe('cooldown');
  });

  // 真实 ledger 在 free-only 下会直接拒绝付费引擎，不能让这个拒绝抢先报成额度耗尽
  it('free-only 下即便 ledger 也拒绝，原因仍是 paid_disabled', () => {
    const q = langVector('今天的金价');
    const r = routeProviders(P, q, ALL_UP, { ...allowPaid, policy: 'free-only' }, {
      quotaAllows: (id) => !['bocha', 'deepseek'].includes(id),
      inCooldown: () => false,
      budgetExhausted: () => false,
    });
    expect(r.skipped.find((s) => s.id === 'bocha')?.reason).toBe('paid_disabled');
    expect(r.skipped.find((s) => s.id === 'deepseek')?.reason).toBe('paid_disabled');
  });

  it('总闸撞上时所有付费引擎一起报 budget_exhausted，免费引擎照常', () => {
    const q = langVector('今天的金价');
    const r = routeProviders(P, q, ALL_UP, allowPaid, {
      quotaAllows: () => true,
      inCooldown: () => false,
      budgetExhausted: () => true,
    });
    const paid = P.filter((p) => p.quota?.kind === 'paid').map((p) => p.id);
    for (const id of paid) {
      expect(r.skipped.find((s) => s.id === id)?.reason).toBe('budget_exhausted');
    }
    expect(r.chosen.some((p) => p.quota?.kind === 'paid')).toBe(false);
    expect(r.chosen.length).toBeGreaterThan(0);
  });

  it('两种语言都弱的引擎直接出局', () => {
    const q = [...P, mk('nope', { zh: 'weak', en: 'weak' }, 'cn')];
    const r = routeProviders(q, langVector('今天的金价'), ALL_UP, allowPaid, deps);
    expect(r.skipped.find((s) => s.id === 'nope')?.reason).toBe('lang_mismatch');
  });

  it('显式指定引擎仍受网络层约束', () => {
    const q = langVector('rust async runtime');
    const r = routeProviders(
      P,
      q,
      NO_PROXY,
      { ...allowPaid, selectedIds: ['exa'] },
      deps,
    );
    expect(r.chosen).toHaveLength(0);
    expect(r.skipped.find((s) => s.id === 'exa')?.reason).toBe('proxy_unreachable');
  });

  it('未知引擎 id 会被标注', () => {
    const r = routeProviders(
      P,
      langVector('x'),
      ALL_UP,
      { ...allowPaid, selectedIds: ['ghost'] },
      deps,
    );
    expect(r.skipped.find((s) => s.id === 'ghost')?.reason).toBe('unknown_provider');
  });

  it('主语言组不足时补一条副语言，且只补一条', () => {
    const local = [
      mk('bocha', { zh: 'strong', en: 'weak' }, 'cn', {
        priority: 10,
        trust: 0.9,
        quota: { kind: 'free' },
      }),
      mk('exa', { zh: 'weak', en: 'strong' }, 'global', {
        priority: 9,
        trust: 0.95,
        quota: { kind: 'monthly', limit: 2500 },
      }),
      mk('brave', { zh: 'weak', en: 'strong' }, 'global', {
        priority: 7,
        trust: 0.7,
        quota: { kind: 'monthly', limit: 1000 },
      }),
    ];
    const r = routeProviders(
      local,
      langVector('今天的金价'),
      ALL_UP,
      { ...allowPaid, maxProviders: 3 },
      deps,
    );
    expect(r.chosen).toHaveLength(2);
    expect(r.chosen[0]?.id).toBe('bocha');
    expect(r.chosen[1]?.id).toBe('exa');
  });

  it('主语言组为空时用副语言组补满 maxProviders', () => {
    // 只启用英文引擎却搜中文：旧逻辑只补 1 个，3 个槽位只用 1 个，
    // 融合多样性直接减半
    const local = [
      mk('exa', { zh: 'weak', en: 'strong' }, 'global', {
        priority: 9,
        trust: 0.95,
        quota: { kind: 'monthly', limit: 2500 },
      }),
      mk('brave', { zh: 'weak', en: 'strong' }, 'global', {
        priority: 7,
        trust: 0.7,
        quota: { kind: 'monthly', limit: 1000 },
      }),
      mk('serper', { zh: 'weak', en: 'strong' }, 'global', {
        priority: 6,
        trust: 0.85,
        quota: { kind: 'one-time', limit: 2500 },
      }),
    ];
    const r = routeProviders(
      local,
      langVector('今天的金价'),
      ALL_UP,
      { ...allowPaid, maxProviders: 3 },
      deps,
    );
    expect(r.chosen).toHaveLength(3);
    expect(new Set(r.chosen.map((p) => p.id))).toEqual(new Set(['exa', 'brave', 'serper']));
    expect(r.fallback).toBe(false);
  });
});

describe('prefer 优先引擎与并发上限', () => {
  const qZh = langVector('中文查询');
  const opts = { ...allowPaid };

  it('prefer 引擎按给定顺序排在前面，不吃默认路由排序', () => {
    const r = routeProviders(P, qZh, ALL_UP, { ...opts, preferIds: ['tavily', 'exa'] }, deps);
    expect(r.chosen.slice(0, 2).map((p) => p.id)).toEqual(['tavily', 'exa']);
    expect(r.chosen.length).toBeLessThanOrEqual(3);
  });

  it('prefer 可以保住双弱语言引擎（其余情况下会被 lang_mismatch 剔除）', () => {
    const dualWeak = mk('dualweak', { zh: 'weak', en: 'weak' }, 'cn');
    const list = [...P, dualWeak];
    const normal = routeProviders(list, qZh, ALL_UP, opts, deps);
    expect(normal.chosen.some((p) => p.id === 'dualweak')).toBe(false);
    expect(normal.skipped.find((s) => s.id === 'dualweak')?.reason).toBe('lang_mismatch');

    const preferred = routeProviders(
      list,
      qZh,
      ALL_UP,
      { ...opts, preferIds: ['dualweak'] },
      deps,
    );
    expect(preferred.chosen[0]?.id).toBe('dualweak');
  });

  it('prefer 仍受出口可达约束：代理不可达时跳过并写原因', () => {
    const r = routeProviders(
      P,
      qZh,
      NO_PROXY,
      { ...opts, preferIds: ['exa'] },
      deps,
    );
    expect(r.chosen.some((p) => p.id === 'exa')).toBe(false);
    expect(r.skipped.find((s) => s.id === 'exa')?.reason).toBe('proxy_unreachable');
  });

  it('prefer 仍受冷却 / 额度 / 付费策略约束', () => {
    const cool = routeProviders(P, qZh, ALL_UP, { ...opts, preferIds: ['exa'] }, {
      ...deps,
      inCooldown: (id) => id === 'exa',
    });
    expect(cool.chosen.some((p) => p.id === 'exa')).toBe(false);
    expect(cool.skipped.find((s) => s.id === 'exa')?.reason).toBe('cooldown');

    const noQuota = routeProviders(P, qZh, ALL_UP, { ...opts, preferIds: ['exa'] }, {
      ...deps,
      quotaAllows: (id) => id !== 'exa',
    });
    expect(noQuota.chosen.some((p) => p.id === 'exa')).toBe(false);
    expect(noQuota.skipped.find((s) => s.id === 'exa')?.reason).toBe('quota_exhausted');

    const freeOnly = routeProviders(
      P,
      qZh,
      ALL_UP,
      { ...opts, policy: 'free-only', preferIds: ['bocha'] },
      deps,
    );
    expect(freeOnly.chosen.some((p) => p.id === 'bocha')).toBe(false);
    expect(freeOnly.skipped.find((s) => s.id === 'bocha')?.reason).toBe('paid_disabled');
  });

  it('未知的 prefer id 写入 skipped unknown_provider', () => {
    const r = routeProviders(P, qZh, ALL_UP, { ...opts, preferIds: ['nope'] }, deps);
    expect(r.skipped.find((s) => s.id === 'nope')?.reason).toBe('unknown_provider');
  });

  it('maxProviders=1 时 prefer 只占唯一槽位', () => {
    const r = routeProviders(
      P,
      qZh,
      ALL_UP,
      { ...opts, maxProviders: 1, preferIds: ['exa'] },
      deps,
    );
    expect(r.chosen.map((p) => p.id)).toEqual(['exa']);
  });

  it('clampMaxProviders 把非法/越界值夹到 [1, 8]', () => {
    expect(clampMaxProviders(undefined, 3)).toBe(3);
    expect(clampMaxProviders(5, 3)).toBe(5);
    expect(clampMaxProviders(99, 3)).toBe(MAX_PROVIDERS_CAP);
    expect(clampMaxProviders(0, 3)).toBe(1);
    expect(clampMaxProviders(Number.NaN, 3)).toBe(3);
  });
});

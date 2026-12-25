import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCommunityCatalog } from '../src/layers/community/catalog.js';
import { routeCommunityPlatforms } from '../src/layers/community/router.js';

const catalog = loadCommunityCatalog();

describe('社区判断层（router）', () => {
  it('小米14 口碑：多类别权威度下小红书与酷安前二（小红书必须登录被匿名跳过）', () => {
    const r = routeCommunityPlatforms('小米14 口碑怎么样', catalog.platforms, { limit: 4, login: 'no' });
    expect(r.topics).toEqual(expect.arrayContaining(['手机/数码', '测评/口碑']));
    // 小红书：生活/消费 1.0 + 数码/硬件 0.6 + 测评/种草标签；酷安：数码/硬件 1.0 + 手机/安卓/ROM 标签
    expect(r.ranked.slice(0, 2).map((c) => c.id)).toEqual(['xiaohongshu', 'coolapk']);
    const xhs = r.ranked.find((c) => c.id === 'xiaohongshu')!;
    expect(xhs.reasons.join(' ')).toContain('生活/消费');
    expect(xhs.reasons.join(' ')).toContain('权威 0.6');
    expect(xhs.skipped).toBe('required_login');
    expect(r.selected).toContain('coolapk');
    expect(r.selected).not.toContain('xiaohongshu');
    expect(r.selected.length).toBeGreaterThanOrEqual(2);
  });

  it('VPS 推荐：主机/服务器主题选中 hostloc/nodeseek/lowendtalk，不选豆瓣', () => {
    const r = routeCommunityPlatforms('VPS 推荐 避坑', catalog.platforms, { limit: 4 });
    expect(r.topics).toContain('主机/服务器');
    expect(r.selected.slice(0, 3).sort()).toEqual(['hostloc', 'lowendtalk', 'nodeseek']);
    expect(r.selected).not.toContain('douban');
  });

  it('开源 AI 项目：开发者/开源 + AI 主题，linuxdo 第一', () => {
    const r = routeCommunityPlatforms('开源 AI 项目', catalog.platforms, { limit: 4 });
    expect(r.topics).toEqual(expect.arrayContaining(['开发/开源', 'AI/大模型']));
    expect(r.ranked[0]!.id).toBe('linuxdo');
    expect(r.selected).toContain('github');
  });

  it('禁用的平台被跳过；梯子关闭时默认走代理的平台被跳过；未识别主题返回空 selected', () => {
    const r = routeCommunityPlatforms('小米14 口碑怎么样', catalog.platforms, {
      limit: 4,
      disabled: new Set(['coolapk']),
      proxyOff: true,
    });
    expect(r.ranked.find((c) => c.id === 'coolapk')?.skipped).toBe('disabled');
    expect(r.ranked.find((c) => c.id === 'xda')?.skipped).toBe('proxy_off');
    expect(r.selected).not.toContain('coolapk');
    expect(r.selected).not.toContain('xda');

    const none = routeCommunityPlatforms('随便看看', catalog.platforms, { limit: 4 });
    expect(none.topics).toEqual([]);
    expect(none.selected).toEqual([]);
    // 未识别主题时不标 low_score，reason 明确标成兜底，是否用默认池交给调用方决定
    expect(none.ranked.every((c) => c.reasons.includes('兜底（未识别主题）'))).toBe(true);
    expect(none.ranked.some((c) => c.skipped === 'low_score')).toBe(false);
  });

  it('改平台分类/地区/出口会改变判断结果（分类真的参与路由，且不会重复计分）', () => {
    const base = routeCommunityPlatforms('路由器 推荐', catalog.platforms, { limit: 4 });
    expect(base.ranked[0]!.id).toBe('enshan');
    const overrides = { enshan: { primary_category: '学术/论文' } };
    const overridden = routeCommunityPlatforms('路由器 推荐', catalog.platforms, {
      limit: 4,
      overrides,
    });
    const enshan = overridden.ranked.find((c) => c.id === 'enshan')!;
    // 改主分类后应失去数码/硬件类别分，头部不再是 enshan，而不是只掉几分仍居首
    expect(overridden.ranked[0]!.id).not.toBe('enshan');
    expect(enshan.score).toBeLessThan(base.ranked[0]!.score);
    // server.ts 同时把 overrides 展开进 candidatePlatforms 又传 opts.overrides，不能二次计分/替换出错
    const spread = catalog.platforms.map((p) =>
      p.id === 'enshan' ? { ...p, primary_category: '学术/论文' } : p,
    );
    const twice = routeCommunityPlatforms('路由器 推荐', spread, { limit: 4, overrides });
    expect(twice.ranked.find((c) => c.id === 'enshan')!.score).toBe(enshan.score);

    // region 覆盖参与地区加分：xda 默认 global，覆盖成 cn 后对中文查询 +3
    const regionBase = routeCommunityPlatforms('小米14 口碑怎么样', catalog.platforms, { limit: 4 });
    const regionOverridden = routeCommunityPlatforms('小米14 口碑怎么样', catalog.platforms, {
      limit: 4,
      overrides: { xda: { region: 'cn' } },
    });
    expect(regionOverridden.ranked.find((c) => c.id === 'xda')!.score).toBe(
      regionBase.ranked.find((c) => c.id === 'xda')!.score + 3,
    );

    // default_egress 覆盖参与 proxyOff 跳过判定：global 会被跳过，覆盖成 cn 后不再 proxy_off
    const egressOff = routeCommunityPlatforms('小米14 口碑怎么样', catalog.platforms, {
      limit: 4,
      proxyOff: true,
    });
    expect(egressOff.ranked.find((c) => c.id === 'xda')?.skipped).toBe('proxy_off');
    const egressOn = routeCommunityPlatforms('小米14 口碑怎么样', catalog.platforms, {
      limit: 4,
      proxyOff: true,
      overrides: { xda: { default_egress: 'cn' } },
    });
    expect(egressOn.ranked.find((c) => c.id === 'xda')?.skipped).not.toBe('proxy_off');
  });

  it('权威度超出 0–1 的 platforms.json 条目被校验拒绝并记 warning', () => {
    const dir = mkdtempSync(join(tmpdir(), 'community-catalog-'));
    try {
      const file = join(dir, 'platforms.json');
      writeFileSync(
        file,
        JSON.stringify({
          platforms: [
            {
              id: 'bad',
              name: 'Bad',
              category: 'x',
              domains: ['example.com'],
              search: { method: 'site' },
              read: { method: 'web_fetch' },
              categories: [{ name: 'x', authority: 1.5 }],
            },
          ],
        }),
        'utf8',
      );
      const cat = loadCommunityCatalog(file);
      expect(cat.platforms).toEqual([]);
      expect(cat.warnings.join(' ')).toContain('authority');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('多类别 + 权威度分类', () => {
  it('全部 55 平台都有多类别与 0–1 权威度，primary_category 是权威最高项', () => {
    expect(catalog.platforms.length).toBe(55);
    for (const p of catalog.platforms) {
      expect(Array.isArray(p.categories), p.id).toBe(true);
      expect(p.categories!.length, p.id).toBeGreaterThanOrEqual(1);
      for (const c of p.categories!) {
        expect(c.authority).toBeGreaterThan(0);
        expect(c.authority).toBeLessThanOrEqual(1);
      }
      const top = [...p.categories!].sort((a, b) => b.authority - a.authority)[0]!;
      expect(p.primary_category, p.id).toBe(top.name);
    }
    const gh = catalog.platforms.find((p) => p.id === 'github')!;
    expect(gh.categories!.map((c) => c.name)).toEqual(expect.arrayContaining(['开发者/开源', 'AI/大模型']));
    expect(gh.categories!.find((c) => c.name === '开发者/开源')!.authority).toBe(1);
    expect(gh.categories!.find((c) => c.name === 'AI/大模型')!.authority).toBeLessThan(1);
  });

  it('AI 查询会同时命中 GitHub 的 AI 次要类别（单类别分类会被低估）', () => {
    const r = routeCommunityPlatforms('AI 大模型 开源', catalog.platforms, { limit: 5 });
    const gh = r.ranked.find((c) => c.id === 'github')!;
    expect(gh.reasons.join(' ')).toContain('AI/大模型（权威 0.9）');
    expect(gh.reasons.join(' ')).toContain('开发者/开源（权威 1）');
  });
});

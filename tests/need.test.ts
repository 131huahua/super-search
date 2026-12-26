import { describe, expect, it } from 'vitest';
import { NEED_TYPES, detectQueryNeed, profileFor } from '../src/core/need.js';

describe('detectQueryNeed', () => {
  it('普通事实查询回落到 fact，且不带权重', () => {
    const p = detectQueryNeed('rust async runtime');
    expect(p.type).toBe('fact');
    expect(p.weights).toBeUndefined();
    expect(p.preferCommunity).toBe(false);
    expect(p.keepAlternatives).toBe(false);
  });

  it('排障优先于推荐与教程：带「报错」「怎么」的查询判为 troubleshoot', () => {
    const p = detectQueryNeed('docker 启动报错 permission denied 怎么修复');
    expect(p.type).toBe('troubleshoot');
    expect(p.keywords.length).toBeGreaterThan(0);
    expect(p.preferCommunity).toBe(true);
    expect(p.keepAlternatives).toBe(false);
  });

  it('对比优先于推荐：A vs B 与「哪个好」判为 compare 并保留多个候选', () => {
    expect(detectQueryNeed('postgres vs mysql performance').type).toBe('compare');
    const zh = detectQueryNeed('小米14 和 小米15 哪个好');
    expect(zh.type).toBe('compare');
    expect(zh.keepAlternatives).toBe(true);
  });

  it('vscode 不会被误判成 vs 对比', () => {
    const p = detectQueryNeed('vscode 插件 推荐 开源');
    expect(p.type).toBe('recommend');
  });

  it('教程、学术、新闻各自命中', () => {
    expect(detectQueryNeed('如何配置 nginx 反向代理').type).toBe('howto');
    expect(detectQueryNeed('transformer 论文 综述').type).toBe('academic');
    expect(detectQueryNeed('苹果 最新 发布 会').type).toBe('news');
  });

  it('推荐类带找工具词时 seekTools=true；只说 best 时为 false', () => {
    const tool = detectQueryNeed('网页 划词翻译 插件 开源 免费 推荐');
    expect(tool.type).toBe('recommend');
    expect(tool.seekTools).toBe(true);
    const plain = detectQueryNeed('best mechanical keyboard');
    expect(plain.type).toBe('recommend');
    expect(plain.seekTools).toBe(false);
  });

  it('显式覆盖强制类型且不保留自动命中词/seekTools', () => {
    const p = detectQueryNeed('网页翻译插件 推荐', 'howto');
    expect(p.type).toBe('howto');
    expect(p.keywords).toEqual([]);
    expect(p.seekTools).toBe(false);
  });

  it('auto 覆盖等同自动判断', () => {
    expect(detectQueryNeed('postgres vs mysql performance', 'auto').type).toBe('compare');
  });

  it('每种类型都有标签，非 fact 有权重且权重总和 > 0', () => {
    for (const type of NEED_TYPES) {
      const p = profileFor(type);
      expect(p.type).toBe(type);
      expect(p.label.length).toBeGreaterThan(0);
      if (type !== 'fact') {
        const w = p.weights!;
        expect(w.rank + w.consensus + w.trust + w.freshness).toBeGreaterThan(0);
      }
    }
  });

  it('返回的 profile 是副本：修改不会污染后续检测', () => {
    const a = profileFor('compare');
    a.weights!.rank = 999;
    const b = profileFor('compare');
    expect(b.weights!.rank).not.toBe(999);
  });
});

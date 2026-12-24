import { afterEach, describe, expect, it, vi } from 'vitest';
import { Metrics } from '../src/core/metrics.js';

describe('指标', () => {
  it('按用途累加搜索计数', () => {
    const m = new Metrics();
    m.recordSearch({});
    m.recordSearch({ cached: true });
    m.recordSearch({ coalesced: true, degraded: true });

    const snap = m.snapshot();
    expect(snap.searches).toEqual({ total: 3, degraded: 1, cached: 1, coalesced: 1 });
  });

  it('按引擎记成功失败与延迟分位（nearest-rank：p50 取第 ceil(p*n) 个样本）', () => {
    const m = new Metrics();
    m.recordProvider('x', true, 100);
    m.recordProvider('x', true, 300);
    m.recordProvider('x', false, 200);

    const stats = m.snapshot().providers.x;
    expect(stats).toBeDefined();
    expect(stats?.attempts).toBe(3);
    expect(stats?.ok).toBe(2);
    expect(stats?.failed).toBe(1);
    // 只有成功调用进延迟样本：失败也计进去的话，「秒回的死 key」会看起来最快
    expect(stats?.latency.samples).toBe(2);
    expect(stats?.latency.max).toBe(300);
    expect(stats?.latency.avg).toBe(200);
    expect(stats?.latency.p50).toBe(100);
    expect(stats?.latency.p99).toBe(300);
  });

  it('全部失败时没有延迟样本，但 attempts/failed 照实记', () => {
    const m = new Metrics();
    m.recordProvider('dead', false, 12);
    m.recordProvider('dead', false, 15);

    const stats = m.snapshot().providers.dead;
    expect(stats?.attempts).toBe(2);
    expect(stats?.failed).toBe(2);
    expect(stats?.latency.samples).toBe(0);
  });

  it('延迟样本有上界，长跑不会无限增长', () => {
    const m = new Metrics();
    for (let i = 0; i < 500; i += 1) m.recordProvider('y', true, i);

    const stats = m.snapshot().providers.y;
    expect(stats?.attempts).toBe(500);
    // 断言有界性而不是硬编码私有常量 200：为了多观测分位调大上限不应让测试变红
    expect(stats!.latency.samples).toBeGreaterThan(0);
    expect(stats!.latency.samples).toBeLessThan(stats!.attempts);
  });

  it('跳过原因按类别计数', () => {
    const m = new Metrics();
    m.recordSkip('cooldown');
    m.recordSkip('cooldown');
    m.recordSkip('not_selected');

    expect(m.snapshot().skips).toEqual({ cooldown: 2, not_selected: 1 });
  });

  it('没数据时返回空结构而不是抛错', () => {
    const snap = new Metrics().snapshot();
    expect(snap.providers).toEqual({});
    expect(snap.skips).toEqual({});
    expect(snap.searches.total).toBe(0);
    // 用假时钟推进 4 秒：写成 >= 0 的话，uptimeSec 恒为 0 的错误实现也能过
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const m = new Metrics();
      vi.setSystemTime(1_004_000);
      expect(m.snapshot().uptimeSec).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

import { describe, expect, it } from 'vitest';
import { parseTimeRange } from '../src/core/timefilter.js';
import { bucketForDays, effectiveBucket } from '../src/layers/web/providers/types.js';

describe('time_range 解析', () => {
  it('四个固定档原样传', () => {
    for (const v of ['day', 'week', 'month', 'year'] as const) {
      expect(parseTimeRange(v)).toEqual({ ok: true, value: { freshness: v } });
    }
  });

  it('相对值换算成天数', () => {
    expect(parseTimeRange('3d')).toEqual({ ok: true, value: { days: 3 } });
    expect(parseTimeRange('2w')).toEqual({ ok: true, value: { days: 14 } });
    expect(parseTimeRange('6mo')).toEqual({ ok: true, value: { days: 180 } });
    expect(parseTimeRange('1y')).toEqual({ ok: true, value: { days: 365 } });
    // 不足一天按 1 天：传 0 会被多数引擎理解成「不限」
    expect(parseTimeRange('12h')).toEqual({ ok: true, value: { days: 1 } });
  });

  it('绝对日期原样保留', () => {
    expect(parseTimeRange('2026-07-01')).toEqual({ ok: true, value: { after: '2026-07-01' } });
  });

  it('不存在的日期被拒（2026-02-31 不能被滚到 3 月）', () => {
    const r = parseTimeRange('2026-02-31');
    expect(r.ok).toBe(false);
  });

  it('空值 / off 表示不过滤', () => {
    expect(parseTimeRange('')).toEqual({ ok: true, value: {} });
    expect(parseTimeRange(undefined)).toEqual({ ok: true, value: {} });
    expect(parseTimeRange('off')).toEqual({ ok: true, value: {} });
  });

  it('看不懂的写法给出明确错误，而不是静默忽略', () => {
    const r = parseTimeRange('last tuesday');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('无法识别');
  });
});

describe('days / freshness 折算成固定档', () => {
  it('按天数落到最近的固定档（每个分界两侧都要测）', () => {
    expect(bucketForDays(1)).toBe('day');
    // 分界：2 还是 day，3 已经只能近似成 week
    expect(bucketForDays(2)).toBe('day');
    expect(bucketForDays(3)).toBe('week');
    expect(bucketForDays(7)).toBe('week');
    expect(bucketForDays(14)).toBe('week');
    expect(bucketForDays(15)).toBe('month');
    expect(bucketForDays(90)).toBe('month');
    expect(bucketForDays(91)).toBe('year');
  });

  it('days 优先于 freshness', () => {
    expect(effectiveBucket({ query: 'q', maxResults: 1, freshness: 'year', days: 2 })).toBe('day');
    expect(effectiveBucket({ query: 'q', maxResults: 1, freshness: 'week' })).toBe('week');
    expect(effectiveBucket({ query: 'q', maxResults: 1 })).toBeUndefined();
  });
});

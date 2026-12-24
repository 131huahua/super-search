import { describe, expect, it } from 'vitest';
import { warnUnsupported } from '../src/layers/web/providers/helpers.js';
import type { ProviderCtx, SearchQuery } from '../src/layers/web/providers/types.js';

function make(warn = true): { ctx: ProviderCtx; warnings: string[] } {
  const warnings: string[] = [];
  const ctx: ProviderCtx = {
    timeoutMs: 1000,
    config: {},
    http: async () => {
      throw new Error('unused');
    },
    ...(warn ? { warn: (m: string) => warnings.push(m) } : {}),
  };
  return { ctx, warnings };
}

const q: SearchQuery = {
  query: 'test',
  maxResults: 5,
  includeDomains: ['a.com', 'b.com'],
  excludeDomains: ['c.com'],
  freshness: 'week',
};

describe('warnUnsupported', () => {
  it('三项都支持时一句都不说', () => {
    const { ctx, warnings } = make();
    warnUnsupported(q, ctx, { include: true, exclude: true, freshness: true });
    expect(warnings).toEqual([]);
  });

  it('不支持的条件要点名报出来', () => {
    const { ctx, warnings } = make();
    warnUnsupported(q, ctx, {});
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('include_domains');
    expect(warnings[0]).toContain('exclude_domains');
    expect(warnings[0]).toContain('freshness');
    // 查询里没有 after / days 时不能报「不支持」：退化成无条件全报会被这条抓住
    expect(warnings[0]).not.toContain('after');
    expect(warnings[0]).not.toContain('days');
  });

  it('只认第一个 include_domains 时单独说明', () => {
    const { ctx, warnings } = make();
    warnUnsupported(q, ctx, { include: true, includeOnlyFirst: true });
    expect(warnings.some((w) => w.includes('第一个 include_domains'))).toBe(true);
  });

  it('查询没有过滤条件时完全安静', () => {
    const { ctx, warnings } = make();
    warnUnsupported({ query: 'test', maxResults: 5 }, ctx, {});
    expect(warnings).toEqual([]);
  });

  it('没有 warn 回调时安静跳过，有回调时同样的输入仍产出告警', () => {
    const silent = make(false);
    expect(() => warnUnsupported(q, silent.ctx, {})).not.toThrow();
    // 对照组：同一份输入在带回调时必须报警，才能区分「安静丢弃」和「没走到报告逻辑」
    const loud = make();
    warnUnsupported(q, loud.ctx, {});
    expect(loud.warnings.length).toBeGreaterThan(0);
  });
});

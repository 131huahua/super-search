import { describe, expect, it } from 'vitest';
import {
  HARD_QUESTIONS,
  aggregateOutcomes,
  evaluateQuestion,
  hostOf,
  type EvalResponseLike,
  type HardQuestion,
} from '../src/core/eval-suite.js';

describe('HARD_QUESTIONS 题库', () => {
  it('至少 20 题，中英各至少 10 题，id 唯一', () => {
    expect(HARD_QUESTIONS.length).toBeGreaterThanOrEqual(20);
    expect(HARD_QUESTIONS.filter((q) => q.lang === 'zh').length).toBeGreaterThanOrEqual(10);
    expect(HARD_QUESTIONS.filter((q) => q.lang === 'en').length).toBeGreaterThanOrEqual(10);
    expect(new Set(HARD_QUESTIONS.map((q) => q.id)).size).toBe(HARD_QUESTIONS.length);
  });

  it('每题都有约束、信号组与非空别名', () => {
    for (const q of HARD_QUESTIONS) {
      expect(q.query.length).toBeGreaterThan(5);
      expect(q.category.length).toBeGreaterThan(0);
      expect(q.constraints.length).toBeGreaterThanOrEqual(3);
      expect(q.signals.length).toBeGreaterThanOrEqual(3);
      for (const group of q.signals) {
        expect(group.length).toBeGreaterThanOrEqual(1);
        expect(group.every((alias) => alias.trim().length > 0)).toBe(true);
      }
    }
  });
});

describe('hostOf', () => {
  it('去 www. 并小写，非法 URL 返回空串', () => {
    expect(hostOf('https://WWW.Example.com/a')).toBe('example.com');
    expect(hostOf('not a url')).toBe('');
  });
});

const Q: HardQuestion = {
  id: 'q',
  query: 'test',
  lang: 'zh',
  category: '工具选型',
  constraints: ['a', 'b', 'c'],
  signals: [
    ['Immich', 'PhotoPrism'],
    ['人脸', 'face'],
    ['NAS'],
  ],
};

const RES: EvalResponseLike = {
  providers_used: ['exa', 'tavily'],
  degraded: false,
  degraded_reasons: [],
  cost_cny: 0.02,
  results: [
    {
      title: 'Immich 自建相册',
      snippet: '支持人脸识别，适合 NAS',
      url: 'https://www.example.com/immich',
      sources: [{ provider: 'exa', rank: 0 }],
    },
    {
      title: 'PhotoPrism review',
      snippet: 'face recognition for self hosted photos',
      url: 'https://other.org/photoprism',
      sources: [
        { provider: 'exa', rank: 1 },
        { provider: 'tavily', rank: 0 },
      ],
    },
    {
      title: 'Unrelated cooking',
      snippet: 'pasta recipe',
      url: 'https://cook.net/pasta',
      sources: [{ provider: 'tavily', rank: 2 }],
    },
  ],
};

describe('evaluateQuestion', () => {
  it('统计信号覆盖、域名多样性与每条命中组', () => {
    const out = evaluateQuestion(Q, RES, 123);
    expect(out.signalGroupsHit).toBe(3);
    expect(out.coverage).toBe(1);
    expect(out.uniqueDomains).toBe(3);
    expect(out.count).toBe(3);
    expect(out.latencyMs).toBe(123);
    expect(out.providersUsed).toEqual(['exa', 'tavily']);
    expect(out.items[0]).toMatchObject({
      domain: 'example.com',
      top5: true,
      providers: ['exa'],
      matchedGroups: 3,
    });
    expect(out.items[2]!.matchedGroups).toBe(0);
    expect(out.missedSignals).toEqual([]);
  });

  it('缺信号时记录 missedSignals 且覆盖率下降', () => {
    const partial: EvalResponseLike = {
      ...RES,
      results: [RES.results[2]!],
    };
    const out = evaluateQuestion(Q, partial, 10);
    expect(out.signalGroupsHit).toBe(0);
    expect(out.coverage).toBe(0);
    expect(out.missedSignals).toEqual(['Immich', '人脸', 'NAS']);
  });

  it('短英文别名按词边界匹配：NAS 不命中 pasta', () => {
    const res: EvalResponseLike = {
      ...RES,
      results: [
        {
          title: 'pasta',
          snippet: 'pasta recipe',
          url: 'https://x.com/a',
          sources: [{ provider: 'exa', rank: 0 }],
        },
      ],
    };
    const out = evaluateQuestion(Q, res, 1);
    expect(out.items[0]!.matchedSignals).not.toContain('NAS');
  });
});

describe('aggregateOutcomes', () => {
  it('按引擎聚合调用/贡献/前5/独家前5/信号组（同题去重）', () => {
    const a = evaluateQuestion(Q, RES, 100);
    const b = evaluateQuestion(
      Q,
      {
        ...RES,
        providers_used: ['exa'],
        results: [
          {
            title: 'Immich only',
            snippet: 'NAS 人脸',
            url: 'https://only.example/x',
            sources: [{ provider: 'exa', rank: 0 }],
          },
        ],
      },
      300,
    );
    const agg = aggregateOutcomes([a, b], { exa: 200, tavily: 400 });
    expect(agg.questions).toBe(2);
    expect(agg.avgLatencyMs).toBe(200);
    expect(agg.totalCostCny).toBe(0.04);
    const exa = agg.byProvider.find((r) => r.id === 'exa')!;
    const tavily = agg.byProvider.find((r) => r.id === 'tavily')!;
    expect(exa.calls).toBe(2);
    expect(exa.contributed).toBe(2);
    // a: exa top5 两条（rank0 独家 + rank1 与 tavily 共享）；b: 一条独家
    expect(exa.top5).toBe(3);
    expect(exa.exclusiveTop5).toBe(2);
    expect(exa.signalHits).toBe(6);
    expect(exa.avgLatencyMs).toBe(200);
    expect(tavily.calls).toBe(1);
    expect(tavily.contributed).toBe(1);
    expect(tavily.top5).toBe(2);
    // RES 第 3 条只有 tavily 返回，算一次独家前 5
    expect(tavily.exclusiveTop5).toBe(1);
    // a 的第 2 条只含「Immich/PhotoPrism」与「人脸/face」两组（不含 NAS），各算一次
    expect(tavily.signalHits).toBe(2);
    // 按信号贡献排序：exa 在前
    expect(agg.byProvider[0]!.id).toBe('exa');
  });

  it('空结果列表不除零', () => {
    const agg = aggregateOutcomes([]);
    expect(agg.questions).toBe(0);
    expect(agg.avgCoverage).toBe(0);
    expect(agg.byProvider).toEqual([]);
  });
});

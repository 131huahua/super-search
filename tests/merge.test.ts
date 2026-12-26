import { describe, expect, it } from 'vitest';
import { mergeResults, normalizeUrl, type ProviderBatch } from '../src/core/merge.js';
import type { RawResult } from '../src/layers/web/providers/types.js';

const W = { rank: 0.55, consensus: 0.25, trust: 0.15, freshness: 0.05 };

function r(url: string, rank: number, snippet = 'x', title = 't'): RawResult {
  return { title, url, snippet, rank };
}

function batch(
  provider: string,
  trust: number,
  results: RawResult[],
  relevance = 1,
): ProviderBatch {
  return { provider, trust, relevance, results };
}

describe('normalizeUrl', () => {
  it('去掉追踪参数并排序', () => {
    expect(normalizeUrl('https://Example.com/a?utm_source=x&b=2&a=1#frag')).toBe(
      'https://example.com/a?a=1&b=2',
    );
  });

  it('去掉末尾单个斜杠但保留根路径', () => {
    expect(normalizeUrl('https://a.com/path/')).toBe('https://a.com/path');
    expect(normalizeUrl('https://a.com/')).toBe('https://a.com/');
  });

  it('不把 m. 改成 www.', () => {
    expect(normalizeUrl('https://m.example.com/x')).toBe('https://m.example.com/x');
  });

  it('不同路径不合并', () => {
    expect(normalizeUrl('https://a.com/a')).not.toBe(normalizeUrl('https://a.com/b'));
  });

  it('拒绝非 http(s)', () => {
    expect(normalizeUrl('ftp://a.com/x')).toBeNull();
    expect(normalizeUrl('file:///etc/passwd')).toBeNull();
    expect(normalizeUrl('not a url')).toBeNull();
  });
});

describe('mergeResults', () => {
  it('同一 URL 去重，并累加共识分', () => {
    const merged = mergeResults(
      [
        batch('a', 0.9, [r('https://x.com/p?utm_source=1', 0)]),
        batch('b', 0.8, [r('https://x.com/p', 1)]),
      ],
      W,
      10,
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.sources.map((s) => s.provider)).toEqual(['a', 'b']);
  });

  it('同一 provider 的重复来源只保留更优名次', () => {
    const merged = mergeResults(
      [
        batch('ow', 0.65, [
          // 更优的名次必须后到：先到 0 时「保留先到的那条」和 Math.min 都会通过
          r('https://x.com/p', 4),
          r('https://x.com/p', 0),
        ]),
      ],
      W,
      10,
    );
    expect(merged[0]?.sources).toHaveLength(1);
    expect(merged[0]?.sources[0]?.rank).toBe(0);
  });

  it('副语言引擎的结果会被打折', () => {
    // 中文引擎 #0 vs 英文引擎 #1，但中文引擎对英文查询相关度低
    const merged = mergeResults(
      [
        batch('zh-engine', 0.9, [r('https://zh.com/0', 0)], 0.28),
        batch('en-engine', 0.9, [r('https://en.com/1', 1)], 0.95),
      ],
      W,
      10,
    );
    expect(merged[0]?.url).toBe('https://en.com/1');
    expect(merged[1]?.url).toBe('https://zh.com/0');
  });

  it('当前权重下 rank 第一名压过多源共鸣（共识单独占权重时能反超）', () => {
    const merged = mergeResults(
      [
        batch('a', 0.9, [r('https://single.com/1', 0), r('https://shared.com/1', 1)]),
        batch('b', 0.8, [r('https://shared.com/1', 3)]),
        batch('c', 0.7, [r('https://shared.com/1', 2)]),
      ],
      W,
      10,
    );
    const shared = merged.find((m) => m.url === 'https://shared.com/1');
    expect(shared?.sources).toHaveLength(3);
    // 默认权重里 rank 0.55 远大于 consensus 0.25，单引擎第一名胜出是预期行为
    expect(merged[0]?.url).toBe('https://single.com/1');

    // 把权重全部给 consensus 时，三源共鸣必须反超——否则说明共识权重根本没生效
    const consensusOnly = { rank: 0, consensus: 1, trust: 0, freshness: 0 };
    const merged2 = mergeResults(
      [
        batch('a', 0.9, [r('https://single.com/1', 0), r('https://shared.com/1', 1)]),
        batch('b', 0.8, [r('https://shared.com/1', 3)]),
        batch('c', 0.7, [r('https://shared.com/1', 2)]),
      ],
      consensusOnly,
      10,
    );
    expect(merged2[0]?.url).toBe('https://shared.com/1');
  });

  it('保留最长摘要，日期取最新（与「按最高新鲜度打分」同口径）', () => {
    // 用相对当前时间的日期：写死 2026-10-01 会在一年后跌到同一新鲜度档，
    // 断言在没有任何代码改动的情况下自己变红
    const recentIso = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const oldIso = new Date(Date.now() - 800 * 86_400_000).toISOString();
    const freshIso = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const merged = mergeResults(
      [
        batch('a', 0.9, [r('https://x.com/p', 0, 'short')]),
        batch('b', 0.8, [
          {
            title: 't',
            url: 'https://x.com/p',
            snippet: 'a much longer snippet',
            publishedAt: recentIso,
            rank: 1,
          },
        ]),
      ],
      W,
      10,
    );
    expect(merged[0]?.snippet).toBe('a much longer snippet');
    expect(merged[0]?.publishedAt).toBe(recentIso);

    // 两份都带日期且旧的后到：最终必须是更新的那份
    const older = {
      title: 't',
      url: 'https://y.com/p',
      snippet: 'short',
      publishedAt: oldIso,
      rank: 2,
    };
    const newer = { ...older, publishedAt: freshIso, rank: 3 };
    const merged2 = mergeResults([batch('a', 0.9, [older]), batch('b', 0.8, [newer])], W, 5);
    expect(merged2[0]?.publishedAt).toBe(freshIso);
  });

  it('共识随来源数线性累加（上限 3）', () => {
    // 只看 consensus：两个来源的分数必须严格大于一个来源
    const consensusOnly = { rank: 0, consensus: 1, trust: 0, freshness: 0 };
    const one = mergeResults([batch('a', 0.9, [r('https://c.com/x', 0)])], consensusOnly, 5);
    const two = mergeResults(
      [
        batch('a', 0.9, [r('https://c.com/x', 0)]),
        batch('b', 0.8, [r('https://c.com/x', 1)]),
      ],
      consensusOnly,
      5,
    );
    const three = mergeResults(
      [
        batch('a', 0.9, [r('https://c.com/x', 0)]),
        batch('b', 0.8, [r('https://c.com/x', 1)]),
        batch('c', 0.8, [r('https://c.com/x', 2)]),
      ],
      consensusOnly,
      5,
    );
    const four = mergeResults(
      [
        batch('a', 0.9, [r('https://c.com/x', 0)]),
        batch('b', 0.8, [r('https://c.com/x', 1)]),
        batch('c', 0.8, [r('https://c.com/x', 2)]),
        batch('d', 0.8, [r('https://c.com/x', 3)]),
      ],
      consensusOnly,
      5,
    );
    expect(two[0]!.score).toBeGreaterThan(one[0]!.score);
    expect(three[0]!.score).toBeGreaterThan(two[0]!.score);
    // 封顶 3：第 4 个来源不能再加分，否则「线性不封顶」的实现也能通过前两条
    expect(four[0]!.score).toBe(three[0]!.score);
  });

  it('按 max 截断并保持分数降序', () => {
    // rank 故意打乱：按顺序输入时即使排序完全失效，断言也会通过
    const ranks = [7, 0, 19, 3, 11, 1, 15, 5, 9, 2, 13, 17, 4, 8, 6, 12, 18, 10, 16, 14];
    const results = ranks.map((rank, i) => r(`https://x.com/${i}`, rank, 's'.repeat(20)));
    const merged = mergeResults([batch('a', 0.9, results)], W, 5);
    expect(merged).toHaveLength(5);
    const scores = merged.map((m) => m.score);
    const sorted = [...scores].sort((a, b) => b - a);
    expect(scores).toEqual(sorted);
    // 前 5 名必须是 rank 0..4 的结果（rankScore 降序）
    const topUrls = new Set(merged.map((m) => m.url));
    for (const rank of [0, 1, 2, 3, 4]) {
      expect(topUrls.has(`https://x.com/${ranks.indexOf(rank)}`)).toBe(true);
    }
  });

  it('两份日期都在 7 天内（新鲜度同分）时仍取更新的日期，标题取更完整的那份', () => {
    const olderIso = new Date(Date.now() - 6 * 86_400_000).toISOString();
    const newerIso = new Date(Date.now() - 1 * 86_400_000).toISOString();
    const base = { url: 'https://z.com/p', snippet: 's', rank: 0 };

    // 旧的先到、新的后到：新鲜度都饱和在 1，仍必须取新日期
    const merged = mergeResults(
      [
        batch('a', 0.8, [{ ...base, title: '短标题', publishedAt: olderIso }]),
        batch('b', 0.8, [
          { ...base, title: '更完整的标题 包含站点名 与栏目', publishedAt: newerIso },
        ]),
      ],
      W,
      5,
    );
    expect(merged[0]?.publishedAt).toBe(newerIso);
    expect(merged[0]?.title).toBe('更完整的标题 包含站点名 与栏目');

    // 反向顺序同样取更新日期（旧日期后到不能覆盖新日期）
    const reversed = mergeResults(
      [
        batch('a', 0.8, [{ ...base, title: 't', publishedAt: newerIso }]),
        batch('b', 0.8, [{ ...base, title: 't', publishedAt: olderIso }]),
      ],
      W,
      5,
    );
    expect(reversed[0]?.publishedAt).toBe(newerIso);
  });

  it('publishedAt 跟着最高新鲜度的那份副本走，不会显示旧日期却按新日期打分', () => {
    const old = { ...r('https://a.com/x', 0), publishedAt: '2020-01-01T00:00:00Z' };
    const fresh = { ...r('https://a.com/x', 1), publishedAt: new Date().toISOString() };

    const merged = mergeResults(
      [batch('exa', 0.8, [old]), batch('tavily', 0.8, [fresh])],
      W,
      5,
    );

    expect(merged).toHaveLength(1);
    // 打分用的是最新鲜的那份，展示的日期也必须是同一份
    expect(merged[0]?.publishedAt).toBe(fresh.publishedAt);

    // 反过来到达（新副本先到、旧副本后到）也不能被旧日期覆盖
    const reversed = mergeResults(
      [batch('tavily', 0.8, [fresh]), batch('exa', 0.8, [old])],
      W,
      5,
    );
    expect(reversed[0]?.publishedAt).toBe(fresh.publishedAt);
  });

  it('keepAlternatives 保留跨站近重复候选，同站相同标题仍合并', () => {
    const title = 'Open Source Note Taking App';
    const crossSite = [
      batch('exa', 0.8, [r('https://a.example/list', 0, 'same summary text', title)]),
      batch('tavily', 0.8, [r('https://b.example/list', 0, 'same summary text', title)]),
    ];
    const normal = mergeResults(crossSite, W, 5);
    expect(normal).toHaveLength(1);

    const kept = mergeResults(crossSite, W, 5, { keepAlternatives: true });
    expect(kept).toHaveLength(2);

    const sameSite = [
      batch('exa', 0.8, [r('https://a.example/list', 0, 'same summary text', title)]),
      batch('tavily', 0.8, [r('https://a.example/list-2', 0, 'same summary text', title)]),
    ];
    const stillMerged = mergeResults(sameSite, W, 5, { keepAlternatives: true });
    expect(stillMerged).toHaveLength(1);
  });
});

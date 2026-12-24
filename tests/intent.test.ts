import { describe, expect, it } from 'vitest';
import { detectCommunityIntent } from '../src/layers/community/intent.js';

describe('按意图带社区（关键词规则）', () => {
  it('口碑 / 评价 / 避坑 / 推荐 / 真实体验类查询命中', () => {
    for (const q of ['小米14 口碑怎么样', '求推荐 一款路由器', '这个产品避坑指南', 'iPhone 使用体验 真实体验']) {
      const r = detectCommunityIntent(q);
      expect(r.matched, q).toBe(true);
      expect(r.keywords.length).toBeGreaterThan(0);
    }
    expect(detectCommunityIntent('耳机 评测 优缺点').keywords).toEqual(['评测', '优缺点']);
  });

  it('英文 review / recommend / worth it 也能命中，且不误伤 preview', () => {
    expect(detectCommunityIntent('Best laptop review 2026').matched).toBe(true);
    expect(detectCommunityIntent('recommend a NAS').matched).toBe(true);
    expect(detectCommunityIntent('is it worth it').matched).toBe(true);
    expect(detectCommunityIntent('preview of new GPU').matched).toBe(false);
  });

  it('纯事实/新闻类查询不命中', () => {
    expect(detectCommunityIntent('OpenAI latest news').matched).toBe(false);
    expect(detectCommunityIntent('2026年12月24日 北京天气').matched).toBe(false);
    expect(detectCommunityIntent('').matched).toBe(false);
  });
});

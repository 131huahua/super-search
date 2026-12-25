import { describe, expect, it } from 'vitest';
import { cleanSnippet, cleanText, cleanTitle, decodeEntities, extractResultMeta } from '../src/core/clean.js';
import { mergeResults } from '../src/core/merge.js';

describe('结果清洗 clean.ts', () => {
  it('去 HTML 标签、实体、零宽与控制字符并压空白', () => {
    expect(cleanText('  <b>你好</b>&amp;世界\u200b\u00a0  \n  第二行\x07  ')).toBe('你好 &世界 第二行');
    expect(decodeEntities('&#x4f60;&#22909;&quot;')).toBe('你好"');
    expect(cleanText(null)).toBe('');
    expect(cleanTitle('<em>标题</em>')).toBe('标题');
    // 先解实体再剥标签：编码后的标签不能以真标签形态留在「清洗后」的纯文本里
    expect(cleanSnippet('摘要 &lt;tag&gt;')).toBe('摘要');
    expect(cleanSnippet('摘要 &lt;img src=x onerror=alert(1)&gt;')).toBe('摘要');
  });

  it('超长文本按 maxChars 截断，尽量落在句末标点', () => {
    const out = cleanText('第一句。第二句很长很长。第三句', 12);
    expect(out.endsWith('…')).toBe(true);
    expect(out).toContain('第一句。');
  });

  it('融合入口清洗标题与摘要，再进入去重/排序', () => {
    const merged = mergeResults(
      [
        {
          provider: 'exa',
          trust: 0.9,
          relevance: 1,
          results: [
            {
              title: '<b>标题</b>',
              url: 'https://example.com/a',
              snippet: '摘要&nbsp;<i>带标签</i>\u200b',
              rank: 0,
            },
          ],
        },
      ],
      { rank: 0.55, consensus: 0.25, trust: 0.15, freshness: 0.05 },
      5,
    );
    expect(merged[0]!.title).toBe('标题');
    expect(merged[0]!.snippet).toBe('摘要 带标签');
  });
});


describe('结果元信息与近重复合并', () => {
  it('提取站点/作者/来源/日期，标题丢弃纯导航片段', () => {
    expect(cleanTitle('登录 | 注册 | 正文标题')).toBe('正文标题');
    const meta = extractResultMeta({
      title: '测试文章',
      snippet: '作者：张三 来源：新华社 2026年12月25日 发布',
      url: 'https://www.example.com/a',
    });
    expect(meta).toMatchObject({ site: 'example.com', author: '张三', sourceName: '新华社', publishedAt: '2026-12-25' });
  });

  it('不同 URL 但同站同标题的内容合并为一条，来源合并', () => {
    const merged = mergeResults(
      [
        {
          provider: 'a', trust: 0.8, relevance: 1,
          results: [{ title: '小米 14 评测：影像升级明显', url: 'https://example.com/p/1', snippet: '小米 14 评测 影像 升级 详细内容', rank: 0 }],
        },
        {
          provider: 'b', trust: 0.8, relevance: 1,
          results: [{ title: '小米 14 评测：影像升级明显', url: 'https://example.com/p/2', snippet: '小米 14 评测 影像 升级 详细内容 更全', rank: 0 }],
        },
        {
          provider: 'c', trust: 0.8, relevance: 1,
          results: [{ title: '完全不同的另一篇新闻标题', url: 'https://example.com/p/3', snippet: '别的内容', rank: 1 }],
        },
      ],
      { rank: 0.55, consensus: 0.25, trust: 0.15, freshness: 0.05 },
      10,
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]!.sources.map((s) => s.provider).sort()).toEqual(['a', 'b']);
    expect(merged[0]!.snippet).toContain('更全');
    expect(merged[0]!.site).toBe('example.com');
  });
});

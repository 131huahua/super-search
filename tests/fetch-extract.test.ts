import { describe, expect, it } from 'vitest';
import { extractReadable } from '../src/layers/web/fetch/extract.js';

const articleHtml = [
  '<!doctype html><html><head><title>测试文章</title>',
  '<base href="https://example.com/docs/"></head><body><article>',
  '<h1>示例标题</h1>',
  '<p>这是一个用于测试 Markdown 抽取的正文段落。'.repeat(12) +
    '参考<a href="guide.html">指南</a>。</p>',
  '<ul><li>条目一</li><li>条目二</li></ul>',
  '</article></body></html>',
].join('');

const pageUrl = 'https://example.com/original/page';

describe('extractReadable 的 markdown 选项', () => {
  it('markdown: true 输出真 Markdown，并沿用 <base> 解析相对链接', () => {
    const out = extractReadable(articleHtml, pageUrl, { markdown: true });
    expect(out.via).toBe('readability');
    expect(out.title).toBe('测试文章');
    expect(out.text).toMatch(/^#{1,6} 示例标题$/m);
    expect(out.text).toMatch(/^-\s+条目一$/m);
    expect(out.text).toContain('[指南](<https://example.com/docs/guide.html>)');
    expect(out.links.some((l) => l.href === 'https://example.com/docs/guide.html')).toBe(true);
  });

  it('markdown: false 与不传选项保持原来的纯文本输出和 via', () => {
    const plain = extractReadable(articleHtml, pageUrl, { markdown: false });
    const legacy = extractReadable(articleHtml, pageUrl);
    expect(plain.via).toBe('readability');
    expect(legacy.via).toBe('readability');
    expect(plain.text).not.toMatch(/^# 示例标题$/m);
    expect(plain.text).not.toContain('[指南](');
    expect(plain.text).toContain('示例标题');
    expect(plain.text).toBe(legacy.text);
  });

  it('Readability 抽不出正文时仍走 body-text 兜底，via 不变', () => {
    const out = extractReadable(
      '<html><head><title>空页</title></head><body></body></html>',
      pageUrl,
      { markdown: true },
    );
    expect(out.via).toBe('body-text');
    expect(out.title).toBe('空页');
    expect(out.text).toBe('');
  });
});

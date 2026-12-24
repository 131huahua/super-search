import { describe, expect, it } from 'vitest';
import { singleParagraph, stripJinaPreamble } from '../src/layers/web/fetch/text.js';

describe('web_fetch 文本整形', () => {
  it('text 模式压成单段', () => {
    expect(singleParagraph('第一段\n\n第二段\t\t第三段')).toBe('第一段 第二段 第三段');
  });

  it('剥掉 Jina 的元信息头', () => {
    const jina = [
      'Title: Example Domain',
      '',
      'URL Source: https://example.com',
      '',
      'Markdown Content:',
      '# Example Domain',
      '',
      'This domain is for use in illustrative examples.',
    ].join('\n');

    expect(stripJinaPreamble(jina)).toBe(
      '# Example Domain\n\nThis domain is for use in illustrative examples.',
    );
  });

  it('没有该头时只去首尾空白', () => {
    expect(stripJinaPreamble('  hello  ')).toBe('hello');
  });

  it('剥头与压段组合：只验证两个纯函数衔接，不声称覆盖 fetchPage 的 text 分支', () => {
    const jina = [
      'Title: X',
      '',
      'URL Source: https://x.example',
      '',
      'Markdown Content:',
      '# X',
      '',
      'body text here',
    ].join('\n');

    expect(singleParagraph(stripJinaPreamble(jina))).toBe('# X body text here');
  });
});

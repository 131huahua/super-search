import { describe, expect, it } from 'vitest';
import { htmlToMarkdown } from '../src/layers/web/fetch/markdown.js';

const base = 'https://example.com/docs/page.html';

describe('htmlToMarkdown（super_fetch markdown 模式）', () => {
  it('空输入与纯空白返回空串', () => {
    expect(htmlToMarkdown('', base)).toBe('');
    expect(htmlToMarkdown('   \n\t  ', base)).toBe('');
  });

  it('h1–h6 输出对应级别的 ATX 标题', () => {
    const md = htmlToMarkdown(
      '<h1>一级</h1><h2>二级</h2><h3>三级</h3><h4>四级</h4><h5>五级</h5><h6>六级</h6>',
      base,
    );
    expect(md).toMatch(/^# 一级$/m);
    expect(md).toMatch(/^## 二级$/m);
    expect(md).toMatch(/^### 三级$/m);
    expect(md).toMatch(/^#### 四级$/m);
    expect(md).toMatch(/^##### 五级$/m);
    expect(md).toMatch(/^###### 六级$/m);
  });

  it('段落空行分隔，引用与强调保留 Markdown 语法', () => {
    const md = htmlToMarkdown(
      '<p>第一段</p><p>第二段带<strong>粗体</strong>和<em>斜体</em></p><blockquote><p>引用一句</p></blockquote>',
      base,
    );
    expect(md).toContain('第一段\n\n第二段');
    expect(md).toContain('**粗体**');
    expect(md).toContain('*斜体*');
    expect(md).toMatch(/^> 引用一句$/m);
  });

  it('有序、无序与至少两层嵌套列表', () => {
    const md = htmlToMarkdown(
      '<ol><li>第一项</li><li>第二项</li></ol>' +
        '<ul><li>父项<ul><li>子项</li></ul></li></ul>',
      base,
    );
    expect(md).toMatch(/^1\.\s+第一项$/m);
    expect(md).toMatch(/^2\.\s+第二项$/m);
    expect(md).toMatch(/^-\s+父项$/m);
    expect(md).toMatch(/^\s{2,}-\s+子项$/m);
  });

  it('行内代码与带语言标记的围栏代码块', () => {
    const md = htmlToMarkdown(
      '<p>用 <code>npm test</code> 跑测试</p>' +
        '<pre><code class="language-ts">const x = 1 &lt; 2;\nconsole.log(x);</code></pre>',
      base,
    );
    expect(md).toContain('`npm test`');
    expect(md).toContain('```ts\nconst x = 1 < 2;\nconsole.log(x);\n```');
  });

  it('GFM 表格输出表头分隔行与数据行', () => {
    const md = htmlToMarkdown(
      '<table><thead><tr><th>名称</th><th>值</th></tr></thead>' +
        '<tbody><tr><td>A</td><td>1</td></tr><tr><td>B</td><td>2</td></tr></tbody></table>',
      base,
    );
    expect(md).toContain('| 名称 | 值 |');
    expect(md).toContain('| --- | --- |');
    expect(md).toContain('| A | 1 |');
    expect(md).toContain('| B | 2 |');
  });

  it('相对链接与图片按 baseUrl 转成绝对 http(s) 地址', () => {
    const md = htmlToMarkdown(
      '<p><a href="/a/b">根路径</a> <a href="sub.html?x=1&amp;y=2">相对页</a> ' +
        '<a href="//cdn.example.com/x">协议相对</a></p>' +
        '<p><img src="../img/pic.png" alt="示意图"></p>',
      base,
    );
    expect(md).toContain('[根路径](<https://example.com/a/b>)');
    expect(md).toContain('[相对页](<https://example.com/docs/sub.html?x=1&y=2>)');
    expect(md).toContain('[协议相对](<https://cdn.example.com/x>)');
    expect(md).toContain('![示意图](<https://example.com/img/pic.png>)');
  });

  it('非法协议链接只保留文本，data: 图片丢弃', () => {
    const md = htmlToMarkdown(
      '<p><a href="javascript:alert(1)">危险链接</a> <a href="mailto:a@example.com">邮件</a></p>' +
        '<p><img src="data:image/png;base64,AAAA" alt="内联图"></p>',
      base,
    );
    expect(md).toContain('危险链接');
    expect(md).toContain('邮件');
    expect(md).not.toContain('javascript:');
    expect(md).not.toContain('mailto:');
    expect(md).not.toContain('](/');
    expect(md).not.toContain('data:image');
    expect(md).not.toContain('内联图');
  });

  it('恶意 href 无法闭合链接目标注入第二段 Markdown，标签方括号也被转义', () => {
    const href = 'https://example.com/)[x](javascript:alert(1))';
    const mdHref = htmlToMarkdown(`<p><a href="${href}">点我</a></p>`, base);
    expect(mdHref).not.toContain(')[x](javascript:');
    expect(mdHref).not.toMatch(/(?<!\\)\]\(\s*<?javascript:/i);
    expect(mdHref).toContain('[点我](<https://example.com/%29%5Bx%5D%28javascript:alert%281%29%29>)');

    const mdLabel = htmlToMarkdown(
      '<p><a href="https://example.com/">点](javascript:alert(1))</a></p>',
      base,
    );
    // 链接正文只允许出现一个未转义的 ](，即当前链接自己的目标分隔符
    expect(mdLabel.match(/(?<!\\)\]\(/g)?.length).toBe(1);
    expect(mdLabel).not.toMatch(/(?<!\\)\]\(javascript:/i);
    expect(mdLabel).toContain('[点\\](javascript:alert(1))](<https://example.com/>)');
  });

  it('script/style/noscript/template 噪声不进入输出', () => {
    const md = htmlToMarkdown(
      '<script>alert("bundle")</script><style>.x{color:red}</style>' +
        '<noscript>请启用 JS</noscript><template>模板内容</template>' +
        '<p>真正正文</p>',
      base,
    );
    expect(md).toContain('真正正文');
    expect(md).not.toContain('bundle');
    expect(md).not.toContain('color:red');
    expect(md).not.toContain('请启用 JS');
    expect(md).not.toContain('模板内容');
  });

  it('页面文本与链接标签里的尖括号/原始 HTML 被转义，代码跨内保持字面文本', () => {
    const md = htmlToMarkdown(
      '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p><p>&lt;img src=x onerror=alert(1)&gt;</p>',
      base,
    );
    expect(md).toContain('\\<script\\>alert(1)\\</script\\>');
    expect(md).toContain('\\<img src=x onerror=alert(1)\\>');
    expect(md).not.toMatch(/(?<!\\)<script>/);
    expect(md).not.toMatch(/(?<!\\)<img /);

    const mdLink = htmlToMarkdown(
      '<p><a href="https://example.com/">&lt;img src=x onerror=alert(1)&gt;</a></p>',
      base,
    );
    expect(mdLink).toContain('\\<img src=x onerror=alert(1)\\>');
    expect(mdLink).not.toMatch(/(?<!\\)<img /);

    // 代码跨本身就按字面文本渲染，不应在里面塞反斜杠
    const mdCode = htmlToMarkdown(
      '<p><a href="https://example.com/"><code>&lt;b&gt;</code></a></p>',
      base,
    );
    expect(mdCode).toContain('`<b>`');
    expect(mdCode).not.toContain('`\\<b\\>`');
  });

  it('无表头表格与 caption/colgroup/tfoot 变体不保留原始 HTML，单元格内容按纯文本表格行输出', () => {
    const md = htmlToMarkdown(
      '<table><tbody><tr><td onclick="alert(1)"><img src=x onerror=alert(1)></td><td>值</td></tr></tbody></table>',
      base,
    );
    expect(md).not.toContain('<table');
    expect(md).not.toContain('onclick');
    expect(md).not.toContain('onerror');
    expect(md).toContain('值');
    expect(md).toContain('|');

    const variants = [
      '<table><caption>标题</caption><colgroup><col></colgroup><tbody><tr><td onclick="x">单元格</td></tr></tbody></table>',
      '<table><tfoot><tr><td onerror="x">表尾</td></tr></tfoot><tbody><tr><td>正文</td></tr></tbody></table>',
      '<table><thead><tr><th>A</th></tr></thead><colgroup><col></colgroup><tbody><tr><td onclick="x">1</td></tr></tbody></table>',
    ];
    for (const html of variants) {
      const out = htmlToMarkdown(html, base);
      expect(out).not.toContain('<table');
      expect(out).not.toContain('<caption');
      expect(out).not.toContain('<colgroup');
      expect(out).not.toContain('<tfoot');
      expect(out).not.toContain('onclick');
      expect(out).not.toContain('onerror');
    }
    expect(htmlToMarkdown(variants[2]!, base)).toContain('| A |');
    expect(htmlToMarkdown(variants[2]!, base)).toContain('| --- |');
  });

  it('带表头表格仍输出 GFM 表格，且不保留单元格属性', () => {
    const md = htmlToMarkdown(
      '<table><thead><tr><th>名称</th><th>值</th></tr></thead><tbody><tr><td onclick="x">A</td><td onerror="y">1</td></tr></tbody></table>',
      base,
    );
    expect(md).toContain('| 名称 | 值 |');
    expect(md).toContain('| --- | --- |');
    expect(md).toContain('| A | 1 |');
    expect(md).not.toContain('onclick');
    expect(md).not.toContain('onerror');
  });

  it('HTML 实体与中文正确解码，NBSP 归一为普通空格', () => {
    const md = htmlToMarkdown("<p>Tom &amp; Jerry&nbsp;中文 &lt;ok&gt; &#39;x&#39;</p>", base);
    expect(md).toBe("Tom & Jerry 中文 \\<ok\\> 'x'");
    expect(md).not.toContain('\u00a0');
  });

  it('折叠 3 个以上连续换行为最多 2 个', () => {
    const md = htmlToMarkdown('<p>a</p><p></p><p></p><p></p><p>b</p>', base);
    expect(md).toContain('a');
    expect(md).toContain('b');
    expect(md).not.toMatch(/\n{3,}/);
  });
});

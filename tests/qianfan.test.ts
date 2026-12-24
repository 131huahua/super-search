import { describe, expect, it } from 'vitest';
import { parseQianfanText, qianfan } from '../src/layers/web/providers/qianfan.js';
import type { ProviderCtx } from '../src/layers/web/providers/types.js';

describe('parseQianfanText', () => {
  it('解析 details/Title/Content/URL 文本块', () => {
    const text = [
      'details:',
      'Title:第一篇文章',
      'Content:这是第一段摘要',
      'URL:https://a.example/1',
      '',
      'details:',
      'Title:第二篇文章',
      'Content:第二段摘要',
      'URL:https://b.example/2',
    ].join('\n');

    const items = parseQianfanText(text);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      title: '第一篇文章',
      snippet: '这是第一段摘要',
      url: 'https://a.example/1',
    });
    expect(items[1]?.url).toBe('https://b.example/2');
  });

  it('保留跨行的 Content', () => {
    const text = [
      'details:',
      'Title:T',
      'Content:第一行',
      '第二行',
      '第三行',
      'URL:https://x.example/',
    ].join('\n');

    const items = parseQianfanText(text);
    expect(items[0]?.snippet).toBe('第一行\n第二行\n第三行');
  });

  it('空文本返回空数组', () => {
    expect(parseQianfanText('')).toEqual([]);
  });
});

describe('qianfan 会话处理', () => {
  interface Call {
    body: string;
    headers: Record<string, string>;
  }

  function makeCtx(calls: Call[], key: string): ProviderCtx {
    return {
      key,
      timeoutMs: 1000,
      config: {},
      http: async (_url: string, init: { headers: Record<string, string>; body: string }) => {
        calls.push({ body: init.body, headers: init.headers });
        if (init.body.includes('"initialize"')) {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
            status: 200,
            headers: { 'mcp-session-id': 'S1' },
          });
        }
        if (init.body.includes('notifications/initialized')) {
          return new Response('', { status: 202 });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            result: {
              content: [{ type: 'text', text: 'details:\nTitle:T\nURL:https://a.example/\n' }],
            },
          }),
          { status: 200 },
        );
      },
    } as unknown as ProviderCtx;
  }

  it('initialize 下发的 session id 会带到 tools/call 上', async () => {
    const calls: Call[] = [];
    const ctx = makeCtx(calls, 'session-key-1');

    await qianfan.search({ query: 'q', maxResults: 3 }, ctx);

    expect(calls[0]?.body).toContain('initialize');
    const toolCall = calls.find((call) => call.body.includes('tools/call'));
    expect(toolCall?.headers['mcp-session-id']).toBe('S1');
  });

  it('同一个 key 只 initialize 一次', async () => {
    const calls: Call[] = [];
    const ctx = makeCtx(calls, 'session-key-2');

    await qianfan.search({ query: 'q1', maxResults: 3 }, ctx);
    await qianfan.search({ query: 'q2', maxResults: 3 }, ctx);

    expect(calls.filter((call) => call.body.includes('"initialize"'))).toHaveLength(1);
  });

  it('并发的首次调用只 initialize 一次', async () => {
    const calls: Call[] = [];
    const ctx = makeCtx(calls, 'session-key-concurrent');
    // 串行 await 只能证明结果缓存；并发才能命中「在途去重」这段逻辑
    await Promise.all([
      qianfan.search({ query: 'q1', maxResults: 3 }, ctx),
      qianfan.search({ query: 'q2', maxResults: 3 }, ctx),
    ]);
    expect(calls.filter((call) => call.body.includes('"initialize"'))).toHaveLength(1);
  });

  it('换个 key 会重新 initialize', async () => {
    const calls: Call[] = [];
    await qianfan.search({ query: 'q1', maxResults: 3 }, makeCtx(calls, 'session-key-3a'));
    await qianfan.search({ query: 'q2', maxResults: 3 }, makeCtx(calls, 'session-key-3b'));

    expect(calls.filter((call) => call.body.includes('"initialize"'))).toHaveLength(2);
  });
});

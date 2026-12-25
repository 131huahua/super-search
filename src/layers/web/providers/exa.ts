import { classifyHttp, ProviderError } from '../../../core/errors.js';
import { parseJson, toRanked, warnUnsupported, type DraftResult } from './helpers.js';
import { daysForBucket, isoDaysAgo, requireKey, type Provider } from './types.js';

interface ExaResponse {
  results?: Array<{
    title?: string;
    url?: string;
    text?: string;
    summary?: string;
    publishedDate?: string;
  }>;
}

/** 匿名档用的公开 MCP 端点；配 key 后走 REST，额度和字段都更完整 */
const EXA_MCP_URL = 'https://mcp.exa.ai/mcp';

/**
 * 解析公开 MCP 返回的文本块。
 *
 * 输入：`exa mcp` 的 content[0].text，形如
 *   Title: ...\nURL: ...\nPublished: ...\nAuthor: ...\nHighlights:\n...\n---\nTitle: ...
 * 输出：可以直接交给 toRanked 的草稿结果。
 *
 * 为什么不用 JSON：这条通道返回的是渲染好的纯文本，没有结构化字段；
 * 按固定前缀逐行取比正则整段匹配稳，遇到引擎加字段也不会整条丢掉。
 */
export function parseExaMcpText(text: string, limit: number): DraftResult[] {
  const out: DraftResult[] = [];
  // 分隔线独占一行；有些返回会写成 `--- ` 带尾随空格
  // 正文里独占一行的 `---` 是 Markdown 分隔线，不是结果分隔符；
  // 没有 URL 的块并回上一块，避免把正文切断、后续片段被丢掉
  const blocks: string[] = [];
  for (const part of text.split(/^---+\s*$/m)) {
    if (blocks.length > 0 && !/^URL:/m.test(part)) blocks[blocks.length - 1] += `
${part}`;
    else blocks.push(part);
  }
  for (const block of blocks) {
    const url = /^URL:\s*(\S+)\s*$/m.exec(block)?.[1];
    if (!url) continue;
    const title = /^Title:\s*(.+)$/m.exec(block)?.[1];
    const published = /^Published:\s*(.+)$/m.exec(block)?.[1];
    const marker = /^Highlights:\s*$/m.exec(block);
    const snippet =
      marker && marker.index !== undefined
        ? block.slice(marker.index + marker[0].length).trim()
        : '';
    out.push({
      title: title?.trim() || null,
      url,
      snippet: snippet || null,
      // "N/A" 是它表示「没有发布日期」的写法，不能当成一个真日期塞给融合层
      publishedAt: published && published.trim() !== 'N/A' ? published.trim() : null,
    });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 公开 MCP 端点是 SSE 流：`event: message` + `data: {...}`。
 * 也接受纯 JSON（有些网关会退化成一次性响应），两种都试。
 */
function readSseJson(body: string): unknown {
  const text = body.trim();
  // 纯 JSON 网关（或非 SSE 的 MCP 端点）直接按 JSON 解
  if (text.startsWith('{')) return JSON.parse(text);

  // SSE 以空行分隔事件：把所有 data 行拼在一起会得到 `{...}\n{...}` 这种非法 JSON，
  // 把一条带心跳/通知帧的合法响应误判成引擎故障
  const events = text.split(/\r?\n\r?\n/);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const payload = (events[i] ?? '')
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((line) => line && line !== '[DONE]')
      .join('\n');
    if (!payload) continue;
    try {
      const parsed: unknown = JSON.parse(payload);
      // 只接受真正的 JSON-RPC 响应帧（带 result 或 error）：多帧流里最后一条可能是
      // 进度/心跳通知（只有 method），把它当响应会误报「匿名档没有返回内容」
      if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
        return parsed;
      }
    } catch {
      // 这一帧不是 JSON，继续往前找
    }
  }
  throw new Error('exa: 没有可解析的 SSE 事件');
}

interface McpEnvelope {
  result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
  error?: { code?: number; message?: string };
}

const provider: Provider = {
  id: 'exa',
  label: 'Exa',
  kind: 'rest',
  requiresKey: true,
  keyless: {
    label: '公开 MCP 匿名额度',
    note: '不配 key 时走 mcp.exa.ai 的匿名额度；配 key 后改走 REST，额度更高',
  },
  supportsTime: 'exact',
  lang: { zh: 'weak', en: 'strong' },
  egress: 'global',
  priority: 9,
  trust: 0.95,
  quota: { kind: 'monthly', limit: 2500 },
  signup: 'https://dashboard.exa.ai/api-keys',

  async search(q, ctx) {
    // 匿名档的 MCP 工具只认 query / numResults，域名过滤和时间过滤都传不过去。
    // 与其静默丢掉条件让模型以为生效了，不如明确报一条 warning
    if (!ctx.key) return searchKeyless(q, ctx);

    // exa 三种时间口径都支持：after 原样传，days / 固定档折成 N 天前的 ISO 日期
    warnUnsupported(q, ctx, {
      include: true,
      exclude: true,
      freshness: true,
      after: true,
      days: true,
    });
    const key = requireKey('exa', ctx);
    const startPublishedDate =
      q.after ??
      (q.days !== undefined
        ? isoDaysAgo(q.days)
        : q.freshness
          ? isoDaysAgo(daysForBucket(q.freshness))
          : undefined);
    const res = await ctx.http('https://api.exa.ai/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
      },
      body: JSON.stringify({
        query: q.query,
        type: 'auto',
        numResults: q.maxResults,
        contents: { text: { maxCharacters: 800 } },
        ...(startPublishedDate ? { startPublishedDate } : {}),
        ...(q.includeDomains?.length ? { includeDomains: q.includeDomains } : {}),
        ...(q.excludeDomains?.length ? { excludeDomains: q.excludeDomains } : {}),
      }),
    });

    const body = await res.text();
    if (!res.ok) throw classifyHttp('exa', res.status, body, res.headers.get('retry-after'));

    const json = parseJson<ExaResponse>('exa', body);
    return toRanked(
      (json.results ?? []).map((r) => ({
        title: r.title,
        url: r.url,
        snippet: r.summary ?? r.text,
        publishedAt: r.publishedDate,
      })),
      q.maxResults,
    );
  },
};

/**
 * 无 key 的匿名档。
 * 输入：查询 + ctx（不带 key）；输出：同样格式的结果数组。
 * 这条路径不会花用户的钱，但它也有匿名速率限制——失败时照常抛
 * ProviderError，让冷却和回退链按普通失败处理。
 */
async function searchKeyless(
  q: Parameters<Provider['search']>[0],
  ctx: Parameters<Provider['search']>[1],
) {
  // 匿名 MCP 只认 query / numResults：域名与时间条件一个都传不过去，
  // 这里全部报「忽略」，不能沿用配 key 那条路径的能力声明
  warnUnsupported(q, ctx, {});
  const res = await ctx.http(EXA_MCP_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'web_search_exa',
        arguments: { query: q.query, numResults: Math.min(q.maxResults, 10) },
      },
    }),
  });

  const body = await res.text();
  if (!res.ok) throw classifyHttp('exa', res.status, body, res.headers.get('retry-after'));

  let envelope: McpEnvelope;
  try {
    envelope = readSseJson(body) as McpEnvelope;
  } catch {
    throw new ProviderError('schema', 'exa: 匿名档返回的不是合法 JSON/SSE');
  }
  if (envelope.error) {
    throw new ProviderError('bad_request', `exa: ${envelope.error.message ?? 'MCP error'}`);
  }
  if (envelope.result?.isError) {
    // 业务错误在 content[].text 里；丢掉正文就只剩一句「调用失败」，
    // 既看不到额度耗尽的提示，也让 parseResetFromText 解析不出恢复时间
    const detail = envelope.result.content
      ?.filter((part) => part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text ?? '')
      .join('\n')
      .trim();
    const kind = /(?:rate.?limit|quota|cap|limit|exceed|too many|429)/i.test(detail ?? '')
      ? 'rate_limit'
      : 'bad_request';
    throw new ProviderError(kind, `exa 匿名档：${detail || '调用失败'}`);
  }
  const text = envelope.result?.content
    ?.filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text ?? '')
    .join('\n');
  if (!text) throw new ProviderError('schema', 'exa: 匿名档没有返回内容');

  return toRanked(parseExaMcpText(text, q.maxResults), q.maxResults);
}

export const exa = provider;

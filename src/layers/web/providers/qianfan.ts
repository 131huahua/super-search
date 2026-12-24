import { classifyHttp, ProviderError } from '../../../core/errors.js';
import { parseJson, toRanked, type DraftResult, warnUnsupported } from './helpers.js';
import { effectiveBucket, requireKey, type Provider, type ProviderCtx } from './types.js';

interface RpcResponse {
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  error?: { code?: number | string; message?: string };
}

interface Session {
  /** 服务端下发的 Mcp-Session-Id；没下发就是 null（无状态端点） */
  sessionId: string | null;
}

const sessions = new Map<string, Session>();
/** 正在 initialize 的会话：并发请求共用同一次握手，避免重复建会话 */
const initializing = new Map<string, Promise<Session>>();
let rpcId = 1;

/** 会话缓存键：url + key 指纹。只用 url 时，A/B 两把 key 轮换会每次都重新 initialize */
function fingerprint(key: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}
function cacheKey(url: string, key: string): string {
  return `${url}#${fingerprint(key)}`;
}

function headersFor(key: string, sessionId?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${key}`,
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  return headers;
}

/** initialize 之后按规范补一条 initialized 通知；失败不影响后续调用。 */
async function notifyInitialized(
  url: string,
  key: string,
  sessionId: string | null,
  ctx: ProviderCtx,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const res = await ctx.http(url, {
      method: 'POST',
      headers: headersFor(key, sessionId),
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      ...(signal ? { signal } : {}),
    });
    await res.text();
  } catch {
    // 通知失败不阻塞后续调用
  }
}

/** 只有带 result/error 的帧才是真正的 RPC 响应；保活/通知帧不能当结果 */
function isRpcResponse(value: unknown): value is RpcResponse {
  if (!value || typeof value !== 'object') return false;
  const frame = value as RpcResponse;
  return frame.result !== undefined || frame.error !== undefined;
}

/** MCP 允许结果拆成多个 text 块；只取第一块会静默丢掉其余结果 */
function contentText(result: RpcResponse['result']): string {
  return (result?.content ?? [])
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text ?? '')
    .join('\n')
    .trim();
}

async function ensureInitialized(
  url: string,
  key: string,
  ctx: ProviderCtx,
  signal?: AbortSignal,
): Promise<Session> {
  const id = cacheKey(url, key);
  const existing = sessions.get(id);
  if (existing) return existing;
  const inflight = initializing.get(id);
  if (inflight) return inflight;

  // 并发首次调用只握手一次：两边都 miss 会各 POST 一次 initialize，
  // 后完成的覆盖 Map 条目，先完成的 tools/call 可能打在一个已被顶掉的会话上
  const task = initializeSession(url, key, ctx, id, signal).finally(() => initializing.delete(id));
  initializing.set(id, task);
  return task;
}

async function initializeSession(
  url: string,
  key: string,
  ctx: ProviderCtx,
  cacheId: string,
  signal?: AbortSignal,
): Promise<Session> {
  const res = await ctx.http(url, {
    method: 'POST',
    headers: headersFor(key),
    ...(signal ? { signal } : {}),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId++,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'super-search', version: '0.1.0' },
      },
    }),
  });
  const body = await res.text();
  if (!res.ok) {
    sessions.delete(cacheId);
    throw classifyHttp('qianfan', res.status, body, res.headers.get('retry-after'));
  }
  // 200 也可能是 JSON-RPC 错误体；以前直接标成「已初始化」，
  // 之后就再也不会重试 initialize
  // initialize 的头里同样声明了 text/event-stream，服务端有权回 SSE；
  // 只用 JSON.parse 会把合规的 SSE 握手当成「没有错误」继续往下走
  const parsedError = ((): string | null => {
    try {
      const parsed = parseRpcBody(body);
      return parsed.error ? (parsed.error.message ?? 'unknown error') : null;
    } catch {
      return null; // 既不是 JSON 也不是 SSE：交给后续调用暴露问题
    }
  })();
  if (parsedError) {
    sessions.delete(cacheId);
    throw new ProviderError('bad_request', `qianfan initialize: ${parsedError}`);
  }

  const session: Session = { sessionId: res.headers.get('mcp-session-id') };
  sessions.set(cacheId, session);
  // 简单的容量上限：key 轮换/配置热更新时条目只增不减，长时间运行会无限涨
  if (sessions.size > 16) {
    const oldest = sessions.keys().next().value;
    if (typeof oldest === 'string' && oldest !== cacheId) sessions.delete(oldest);
  }
  // 规范要求 initialized 先于后续请求；不 await 时，严格的实现会拒绝紧接着的
  // tools/call（400/404），一次正常首查就把引擎送进 10 分钟冷却
  await notifyInitialized(url, key, session.sessionId, ctx, signal);
  return session;
}

/** 会话失效时丢掉缓存；下一次调用会重新握手 */
function dropSession(url: string, key: string): void {
  sessions.delete(cacheKey(url, key));
}

/**
 * 请求头声明了 `accept: application/json, text/event-stream`，服务端就有权回 SSE。
 * 只按 JSON 解的话，一次合规的 SSE 响应会被判成 schema 错误，进而关 10 分钟冷却。
 */
function parseRpcBody(body: string): RpcResponse {
  const text = body.trim();
  if (text.startsWith('{')) {
    const parsed = parseJson<unknown>('qianfan', text);
    if (!isRpcResponse(parsed)) {
      throw new ProviderError('schema', 'qianfan: JSON 响应既没有 result 也没有 error');
    }
    return parsed;
  }

  // SSE 事件以空行分隔；一个事件的多行 data 必须先拼起来再解析，
  // 逐行单独 JSON.parse 会把合规的多行响应全部判成 schema 错误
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
      const parsed = JSON.parse(payload) as unknown;
      // progress / `data: {}` 保活帧也能 parse 成功；只要它排在结果帧之后，
      // 就会把真实结果丢掉，所以必须是带 result/error 的帧
      if (isRpcResponse(parsed)) return parsed;
    } catch {
      // 这一帧不是 JSON，继续往上找
    }
  }
  throw new ProviderError('schema', 'qianfan: 返回既不是 JSON，也不是可解析的 SSE');
}

/** 千帆返回的是 details/Title/Content/URL 的纯文本块，不是 JSON。 */
export function parseQianfanText(text: string): DraftResult[] {
  const items: DraftResult[] = [];
  let current: DraftResult | null = null;
  let field: 'title' | 'snippet' | 'url' | null = null;

  for (const raw of text.split(/\r?\n/)) {
    if (/^details:\s*$/.test(raw)) {
      if (current) items.push(current);
      current = {};
      field = null;
      continue;
    }
    const m = raw.match(/^(Title|Content|URL):\s?(.*)$/);
    if (m && current) {
      field = m[1] === 'Title' ? 'title' : m[1] === 'Content' ? 'snippet' : 'url';
      current[field] = m[2] ?? '';
      continue;
    }
    if (current && field) {
      // URL 一定是单行，后续空行/说明不能拼进链接
      if (field === 'url') continue;
      const prev = current[field];
      current[field] = prev ? `${prev}\n${raw}` : raw;
    }
  }
  if (current) items.push(current);

  return items.map((item) => {
    const title = (item.title ?? '').trim();
    const snippet = (item.snippet ?? '').trim();
    const url = (item.url ?? '').trim();
    return {
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
      ...(url ? { url } : {}),
    };
  });
}

const FRESHNESS = { day: 'pd', week: 'pw', month: 'pm', year: 'py' } as const;

export const qianfan: Provider = {
  id: 'qianfan',
  label: '百度千帆',
  kind: 'mcp-http',
  requiresKey: true,
  // 百度索引，中文强；英文只能靠中文引擎的跨语检索
  lang: { zh: 'strong', en: 'weak' },
  egress: 'cn',
  priority: 9,
  trust: 0.85,
  quota: { kind: 'free' },
  signup: "https://console.bce.baidu.com/qianfan/",

  async search(q, ctx) {
    warnUnsupported(q, ctx, { freshness: true, days: true });
    const key = requireKey('qianfan', ctx);
    const url =
      typeof ctx.config.url === 'string'
        ? ctx.config.url
        : 'https://qianfan.baidubce.com/v2/tools/web-search/mcp';

    const send = async (session: Session, signal?: AbortSignal) =>
      ctx.http(url, {
        method: 'POST',
        headers: headersFor(key, session.sessionId),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: rpcId++,
          method: 'tools/call',
          params: {
            name: 'webSearch',
            arguments: {
              query: q.query,
              count: Math.min(q.maxResults, 50),
              ...(effectiveBucket(q) ? { freshness: FRESHNESS[effectiveBucket(q)!] } : {}),
            },
          },
        }),
      });

    // 一次 search 至少要串行两次请求，命中会话失效重试是四次；每次各自用满
    // ctx.timeoutMs 会把整条引擎拖到 12–24 秒。这里让它们共享同一份预算
    const deadlineAt = Date.now() + ctx.timeoutMs;
    const signalLeft = (): AbortSignal => {
      const left = deadlineAt - Date.now();
      if (left <= 0) throw new ProviderError('transient', 'qianfan: 请求超时');
      return AbortSignal.timeout(left);
    };

    let session = await ensureInitialized(url, key, ctx, signalLeft());
    let res = await send(session, signalLeft());
    if ((res.status === 400 || res.status === 404) && session.sessionId) {
      // 会话失效（服务端重启 / Mcp-Session-Id 过期）：丢掉缓存、重新握手并重试一次。
      // 直接按 bad_request 抛会让一次正常的会话过期把引擎关 10 分钟
      // 先把失败的响应体读掉，否则这条连接不会归还连接池
      await res.text().catch(() => {});
      dropSession(url, key);
      session = await ensureInitialized(url, key, ctx, signalLeft());
      res = await send(session, signalLeft());
    }

    const body = await res.text();
    if (!res.ok) throw classifyHttp('qianfan', res.status, body, res.headers.get('retry-after'));

    const json = parseRpcBody(body);
    if (json.error) {
      throw new ProviderError(
        'bad_request',
        `qianfan: ${String(json.error.code ?? '')} ${json.error.message ?? ''}`,
      );
    }
    if (json.result?.isError) {
      // 工具是 200 + isError 报错的，真正的原因在 content 里。
      // 丢掉它就只剩一句「tool returned isError」，还会被当成瞬时故障反复退避
      const detail = contentText(json.result);
      throw new ProviderError('bad_request', `qianfan: ${detail || 'tool returned isError'}`);
    }

    const text = contentText(json.result);
    if (!text) {
      // 空内容可能是「没有结果」，也可能是错误体被吞了：至少留一条可见的提示
      ctx.warn?.('qianfan 返回里没有文本内容，按 0 条结果处理');
      return [];
    }
    return toRanked(parseQianfanText(text), q.maxResults);
  },
};

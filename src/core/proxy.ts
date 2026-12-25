import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import type { Egress } from './route.js';
import type { HttpFn, HttpInit, HttpResponse } from '../layers/web/providers/types.js';
import { ProviderError } from './errors.js';
import { redactProxyUrl } from './network.js';

const agents = new Map<string, Dispatcher>();

/** 单次响应体的硬上限。super_fetch 那条路径有 5MB 流式封顶，provider 这条路以前没有 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** 同源重定向最多跟几跳 */
const MAX_REDIRECTS = 3;

export function dispatcherKey(egress: Egress, proxyUrl: string): string {
  return keyOf(egress, proxyUrl);
}

function keyOf(egress: Egress, proxyUrl: string): string {
  if (egress === 'cn') return 'direct';
  if (egress === 'global') return `proxy:${proxyUrl}`;
  return `proxy:${egress.proxy}`;
}

function urlOf(egress: Egress, proxyUrl: string): string {
  if (egress === 'cn') return '';
  return egress === 'global' ? proxyUrl : egress.proxy;
}

/** 同一出口复用同一个 Dispatcher——undici 内部按 origin 建连接池，不能每请求 new。 */
export function dispatcherFor(egress: Egress, proxyUrl: string): Dispatcher {
  const key = keyOf(egress, proxyUrl);
  const existing = agents.get(key);
  if (existing) return existing;

  const url = urlOf(egress, proxyUrl);
  let created: Dispatcher;
  if (url) {
    // ProxyAgent 构造时会解析 URL；配置里写成非法值（缺 scheme、拼错）会直接抛，
    // 之前没有任何包装，异常类型对上层来说无法归类
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      // 代理 URL 可能带 user:pass；message 会进 warnings / HTTP 响应 / 状态页
      throw new ProviderError('bad_request', `代理地址非法：${redactProxyUrl(url)}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ProviderError('bad_request', `代理只支持 http/https：${redactProxyUrl(url)}`);
    }
    created = new ProxyAgent({ uri: url });
  } else {
    created = new Agent({ connect: { timeout: 10_000 } });
  }

  agents.set(key, created);
  return created;
}

/**
 * 流式读取响应体并设硬上限。
 * 直接 `res.text()` 时，一个返回几百 MB 的上游（或中间人）就能把常驻进程读爆，
 * 而这条路径上的调用都已经计过费了。
 */
async function readCapped(res: Response, maxBytes = MAX_BODY_BYTES): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    // 超限是上游/中间人给的数据问题，不是我们解析不了：按 schema 记会冷却 10 分钟，
    // 一次偶发的大响应就把引擎关十分钟
    throw new ProviderError('transient', `响应体 ${declared} 字节，超过 ${maxBytes} 上限`);
  }
  if (!res.body) return '';

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ProviderError('transient', `响应体超过 ${maxBytes} 字节上限`);
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

/**
 * 把 undici 的 Response 包成 HttpResponse。
 * 两个目的：`text()` 走带上限的读取；顺带不把 `body` 暴露出去，避免绕过上限。
 */
function wrap(res: Response, maxBytes: number): HttpResponse {
  return {
    ok: res.ok,
    status: res.status,
    headers: res.headers,
    text: () => readCapped(res, maxBytes),
    json: async () => JSON.parse(await readCapped(res, maxBytes)) as unknown,
  };
}

/** 判断目标是不是本机地址；本地守护进程走代理会被 ProxyAgent 直接拒或绕远 */
function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host);
  } catch {
    return false;
  }
}

export function makeHttp(
  egress: Egress,
  proxyUrl: string,
  timeoutMs: number,
  maxBytes = MAX_BODY_BYTES,
): HttpFn {
  const dispatcher = dispatcherFor(egress, proxyUrl);

  return async (url: string, init: HttpInit = {}): Promise<HttpResponse> => {
    // 调用方传了 signal 也要保留超时：`??` 会让整条请求只剩调用方的取消信号，
    // 上游不回包时这次 MCP 调用会永久挂住
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    // 方法/头/body 会随 303 跳转改写，所以单独持有可变副本；
    // 不能直接改调用方传入的 init.headers 对象
    let method = init.method ?? 'GET';
    let body = init.body;
    let headers = init.headers ? { ...init.headers } : undefined;

    let currentUrl = url;
    // 每一跳按目标地址选 dispatcher：provider 的 egress 是给远端引擎用的，
    // 打到 127.0.0.1 的本机服务必须直连（不走代理）
    const pickDispatcher = (target: string) =>
      isLoopbackUrl(target) ? dispatcherFor('cn', '') : dispatcher;
    // 用当前生效的方法/头/body 发一跳；redirect=manual 是因为跨源跳转要手动拒绝，
    // undici 只在跨源时剥 Authorization/Cookie，自定义凭证头会被原样带走
    const fetchHop = (target: string) =>
      undiciFetch(target, {
        method,
        ...(headers ? { headers } : {}),
        ...(body !== undefined ? { body } : {}),
        dispatcher: pickDispatcher(target),
        signal,
        redirect: 'manual' as const,
      });
    let res = await fetchHop(currentUrl);

    // 调用方要自己读 Location（例如还原搜狗/360 的 /link?url= 中间页）时不跟随跳转
    if (init.redirect === 'manual') return wrap(res, maxBytes);

    for (let hop = 0; hop < MAX_REDIRECTS; hop += 1) {
      if (res.status < 300 || res.status >= 400) break;
      const location = res.headers.get('location');
      if (!location) break;

      const from = new URL(currentUrl);
      const to = new URL(location, currentUrl);
      if (to.origin !== from.origin) {
        await res.body?.cancel().catch(() => {});
        throw new ProviderError(
          'bad_request',
          `${from.origin} 要求跳转到 ${to.origin}，拒绝跨源携带凭证跟随`,
        );
      }

      await res.body?.cancel().catch(() => {});
      // 303 See Other 按 HTTP 语义下一跳必须是 GET 且不带 body；
      // 继续原样重放 POST+body 到新地址既不符合规范，也可能重复触发计费/副作用
      if (res.status === 303 && method !== 'GET' && method !== 'HEAD') {
        method = 'GET';
        body = undefined;
        if (headers) {
          for (const key of Object.keys(headers)) {
            const lower = key.toLowerCase();
            if (lower === 'content-length' || lower === 'content-type') delete headers[key];
          }
        }
      }
      currentUrl = to.toString();
      res = await fetchHop(currentUrl);
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new ProviderError('transient', `重定向超过 ${MAX_REDIRECTS} 跳，已放弃`);
    }
    return wrap(res, maxBytes);
  };
}

/**
 * 回收不再被任何引擎使用的 Dispatcher。
 * `close()` 会等在途请求结束再断，不会打断它们；不回收的话，每改一次代理地址
 * 就多留一整套连接池，直到进程退出。
 */
export async function sweepDispatchers(keepKeys: Set<string>): Promise<void> {
  const stale = [...agents.entries()].filter(([key]) => !keepKeys.has(key));
  for (const [key] of stale) agents.delete(key);
  await Promise.allSettled(stale.map(([, agent]) => agent.close()));
}

export async function closeDispatchers(): Promise<void> {
  const all = [...agents.values()];
  agents.clear();
  await Promise.allSettled(all.map((a) => a.close()));
}

import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';
import type { NetworkState } from './route.js';
import type { Config } from '../config/types.js';

const TTL_UP_MS = 30_000;
const TTL_DOWN_MS = 5_000;

let cached: { at: number; ttl: number; mode: string; state: NetworkState } | null = null;

/** 最近一次双路探活的耗时/结果（仅用于状态展示，不参与路由判断）。 */
export interface ProbeInfo {
  direct: { url: string; ok: boolean; latencyMs: number };
  proxy: { url: string; ok: boolean; latencyMs: number };
}
let lastProbeInfo: ProbeInfo | null = null;

/** 取最近一次探活信息（副本）；还没探过返回 null。输入无；输出 ProbeInfo|null。 */
export function getProbeInfo(): ProbeInfo | null {
  return lastProbeInfo ? structuredClone(lastProbeInfo) : null;
}

/**
 * 构造 ProxyAgent；URL 不合法就返回 null。
 * ProxyAgent 内部会 `new URL(uri)`，手写地址漏掉 scheme 时直接抛 —— 而这个函数
 * 在 createApp 里是被 await 的，一次笔误就等于服务起不来。坏地址当作「代理不可用」。
 */
function safeProxyAgent(url: string): ProxyAgent | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return new ProxyAgent({ uri: url });
  } catch {
    return null;
  }
}

async function reachableOnce(
  url: string,
  dispatcher: Agent | ProxyAgent,
  timeoutMs: number,
  outer?: AbortSignal,
): Promise<{ ok: boolean; latencyMs: number }> {
  const started = Date.now();
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await undiciFetch(url, {
      dispatcher,
      // 启动探活最长要 10 秒 ×2，期间 Ctrl-C 应该立刻生效
      signal: outer ? AbortSignal.any([timeout, outer]) : timeout,
      redirect: 'manual',
    });
    // 不消费也不 cancel 的话，undici 里这条连接会一直挂着，
    // 后面的 agent.close() 要等它超时，探活整体变慢
    await res.body?.cancel().catch(() => {});
    return { ok: res.status > 0 && res.status < 400, latencyMs: Date.now() - started };
  } catch {
    return { ok: false, latencyMs: Date.now() - started };
  }
}

/**
 * 代理地址脱敏：去掉 userinfo（http://user:pass@host）。
 * 输入：任意 URL 字符串；输出：可安全出现在状态/诊断输出里的同一地址。
 * 为什么要脱敏：/api/status 与 doctor 的输出经常被贴到工单和聊天里。
 */
export function redactProxyUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
    }
    return url.toString();
  } catch {
    return raw.replace(/\/\/[^@/]+@/, '//');
  }
}

/** 把 NetworkState.proxies 的键脱敏后再给外部；值（可达性）不变 */
export function redactedNetwork(net: NetworkState): NetworkState {
  if (!net.proxies) return net;
  const proxies: Record<string, boolean> = {};
  for (const [url, ok] of Object.entries(net.proxies)) proxies[redactProxyUrl(url)] = ok;
  return { ...net, proxies };
}

/**
 * 可被 signal 打断的等待。
 * 输入：毫秒数与可选 AbortSignal；输出：到点或 abort 时 resolve 的 Promise。
 * 为什么不用 setTimeout 裸等：启动探活要能被 Ctrl-C 立刻打断，400ms 重试间隔
 * 也该一起取消，否则 abort 之后还要白等一轮再退出。
 */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (signal) signal.addEventListener('abort', finish, { once: true });
  });
}

/** 单次失败可能只是握手抖动，重试一次再判死。返回最后一次的 ok 与耗时。 */
async function reachable(
  url: string,
  dispatcher: Agent | ProxyAgent,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; latencyMs: number }> {
  const first = await reachableOnce(url, dispatcher, timeoutMs, signal);
  if (first.ok) return first;
  if (signal?.aborted) return first;
  await abortableDelay(400, signal);
  if (signal?.aborted) return first;
  return reachableOnce(url, dispatcher, timeoutMs, signal);
}

export interface ProbeOptions {
  force?: boolean;
  extraProxies?: string[];
  timeoutMs?: number;
  /** 外部中止信号：启动阶段的探活要能被 Ctrl-C 打断 */
  signal?: AbortSignal;
}

/**
 * 双出口探活。梯子开关是瞬时的，但 30 秒缓存足够——
 * 真需要立刻切换时由面板或 super_search 传 force。
 */
export async function probeNetwork(
  cfg: Config,
  opts: ProbeOptions = {},
): Promise<NetworkState> {
  if (
    !opts.force &&
    cached &&
    cached.mode === cfg.network.mode &&
    Date.now() - cached.at < cached.ttl
  ) {
    return cached.state;
  }

  // force 也要有个下限：面板每次刷新状态都会 force，代理若是黑洞，
  // 连着刷新几次就是几秒起步的等待。真实切换梯子远慢于 3 秒
  if (
    opts.force &&
    cached &&
    cached.mode === cfg.network.mode &&
    Date.now() - cached.at < 3_000
  ) {
    return cached.state;
  }

  const timeoutMs = opts.timeoutMs ?? 3000;
  const mode = cfg.network.mode;
  const directAgent = new Agent({ connect: { timeout: timeoutMs } });
  const proxyUrl = cfg.network.proxyUrl;
  // ProxyAgent 内部就是 new URL(uri)：手写一个没有 scheme 的地址（"127.0.0.1:7897"）
  // 会抛 ERR_INVALID_URL，而这里在 createApp 里是被 await 的——启动直接失败。
  // 探活失败的代价只是「当作没有代理」，绝不该把整个进程带走
  const proxyAgent = proxyUrl ? safeProxyAgent(proxyUrl) : null;

  // 模式已经否掉的那条腿不必探：direct-only 下还去探代理，代理地址若是黑洞
  // 就要白等两轮超时，而结果反正会被丢弃
  const [directRes, proxyRes] = await Promise.all([
    mode === 'proxy-only'
      ? Promise.resolve({ ok: false, latencyMs: 0 })
      : reachable(cfg.network.probe.direct, directAgent, timeoutMs, opts.signal),
    proxyAgent && mode !== 'direct-only'
      ? reachable(cfg.network.probe.proxy, proxyAgent, timeoutMs, opts.signal)
      : Promise.resolve({ ok: false, latencyMs: 0 }),
  ]);
  const directOk = directRes.ok;
  const proxyOk = proxyRes.ok;
  lastProbeInfo = {
    direct: { url: cfg.network.probe.direct, ok: directOk, latencyMs: directRes.latencyMs },
    proxy: { url: cfg.network.probe.proxy, ok: proxyOk, latencyMs: proxyRes.latencyMs },
  };

  const proxies: Record<string, boolean> = {};
  // 并行探：串行时每个黑洞代理要吃掉一次超时，三个自定义代理就能把首次搜索拖过 6 秒
  await Promise.all(
    [...new Set(opts.extraProxies ?? [])]
      // direct-only 下所有非 cn 出口都会被路由判为不可用，探它们只浪费时间
      .filter((url) => Boolean(url) && mode !== 'direct-only')
      .map(async (url) => {
        const agent = safeProxyAgent(url);
        if (!agent) {
          proxies[url] = false;
          return;
        }
        try {
          proxies[url] = (await reachable(cfg.network.probe.proxy, agent, timeoutMs, opts.signal)).ok;
        } finally {
          await agent.close().catch(() => {});
        }
      }),
  );

  await Promise.allSettled([directAgent.close(), proxyAgent?.close()]);

  const state: NetworkState = {
    direct: mode === 'proxy-only' ? false : directOk,
    proxy: mode === 'direct-only' ? false : proxyOk,
    proxies,
  };

  // 缓存期限只看这个模式实际用到的那条腿：direct-only 下 proxy 恒为 false，
  // 拿它参与判断会让成功探活也永远只缓存 5 秒
  const usedDirect = mode !== 'proxy-only';
  const usedProxy = mode !== 'direct-only' && proxyAgent !== null;
  const allUp = (!usedDirect || directOk) && (!usedProxy || proxyOk);

  cached = {
    at: Date.now(),
    // 失败结果只信 5 秒，避免一次抖动把梯子判死半分钟
    ttl: allUp ? TTL_UP_MS : TTL_DOWN_MS,
    mode: cfg.network.mode,
    state,
  };
  return state;
}

export function invalidateProbe(): void {
  cached = null;
}

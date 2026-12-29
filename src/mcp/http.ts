import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, dirname, isAbsolute, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream';
import http from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { App } from '../app.js';
import { createMcpServer } from './server.js';
import { parseTimeRange } from '../core/timefilter.js';
import { getProbeInfo, redactProxyUrl, redactedNetwork } from '../core/network.js';
import { mergeConfig, normalizeKeyPasted, normalizePastedKeys } from '../config/load.js';
import { saveRawConfig, readRawForWrite } from '../config/store.js';
import { DEFAULT_CONFIG } from '../config/types.js';
import { ProviderError } from '../core/errors.js';
import { MAX_PROVIDERS_CAP } from '../core/route.js';
import { detectBrowserCapabilities } from '../layers/browser/index.js';
import { listLayers } from '../layers/registry.js';
import { effectiveRoutingWeights, isWeightPresetValue, isValidWeights, presetList } from '../core/weights.js';
import {
  defaultLifeRunner,
  LIFE_KEY_PROVIDER,
  LIFE_QUOTAS,
  LIFE_SERVICE_ID,
  LIFE_SERVICES,
  LIFE_SOURCE_DESCRIPTORS,
  executeLifeService,
  lifeKeyConfigured,
  lifeQuotaFor,
  lifeRunOptionsFromConfig,
  validateLifeInput,
  type LifeService,
} from '../layers/life/index.js';
import { buildSourceCatalog } from '../layers/catalog.js';
import {
  runCommunitySearch,
  runCommunityTrending,
  type CommunityPlatform,
} from '../layers/community/index.js';
import { loadCommunityCatalog, loadCommunityPlatformIds } from '../layers/community/catalog.js';
import { openLoginPage } from '../layers/browser/login.js';
import { clearCommunitySession, probeCommunitySessions } from '../layers/browser/session.js';
import { ACCESS_SCOPES, isAccessScope, parseScopes, type AccessKeyPublic, type AccessScope } from '../core/accessKeys.js';
import { withActor } from '../core/actor.js';
import { normalizeResetRule, type QuotaCheckPatch, type QuotaWatchSnapshot } from '../core/quotaWatch.js';

const PANEL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'panel');

/** 读取 package.json 版本号；读不到就回落 0.1.0（状态页只做展示，不该因版本文件缺失而失败）。 */
const APP_VERSION = (() => {
  try {
    const raw = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown };
    return typeof raw.version === 'string' && raw.version ? raw.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
})();

/**
 * FreeSearch 子引擎的免费官网地址（来源站）；非免费引擎用适配器的 signup（官方控制台/官网）。
 * 面板引擎列表/详情里的「官网」就取这里，避免前端硬编码。
 */
/** 部分 free 类引擎的官方免费额度文案（后端只给 kind=free 表达不了具体数量）；中英双语由前端按界面语言取。 */
const OFFICIAL_QUOTA_LABEL: Record<string, { zh: string; en: string }> = {
  jina: { zh: '10M 词元', en: '10M tokens' },
  exa: { zh: '$10 credits/月', en: '$10 credits/mo' },
  tavily: { zh: '1,000 credits/月', en: '1,000 credits/mo' },
  firecrawl: { zh: '1,000 credits/月', en: '1,000 credits/mo' },
  brave: { zh: '$5/月（约 1,000 次）', en: '$5/mo (~1,000 calls)' },
  qianfan: { zh: '50 次/日（每日赠送）', en: '50 calls/day (daily grant)' },
};

const FREE_WEBSITE: Record<string, string> = {
  'freesearch-cn-bing': 'https://www.bing.com/',
  'freesearch-cn-baidu': 'https://www.baidu.com/',
  'freesearch-cn-sogou': 'https://www.sogou.com/',
  'freesearch-cn-so360': 'https://www.so.com/',
  'freesearch-cn-csdn': 'https://www.csdn.net/',
  'freesearch-cn-juejin': 'https://juejin.cn/',
  'freesearch-cn-toutiao': 'https://www.toutiao.com/',
  'freesearch-cn-wechat': 'https://weixin.sogou.com/',
  'freesearch-global-duckduckgo': 'https://duckduckgo.com/',
  'freesearch-global-bing': 'https://www.bing.com/',
  'freesearch-global-hackernews': 'https://news.ycombinator.com/',
  'freesearch-global-startpage': 'https://www.startpage.com/',
  'freesearch-global-anysearch': 'https://www.anysearch.com/',
};

/** 只返回密钥掩码（前 4 + **** + 后 4）；绝不把完整 key 放进状态响应。 */
function maskKey(key: string | undefined): string | null {
  if (!key) return null;
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}****${key.slice(-4)}`;
}

/** 生活服务给控制台展示的静态元数据（鉴权环境变量名、参数签名、示例结果、衣食住行分类）。 */
const LIFE_UI_META: Record<string, { auth: string; params: string; sample: string; domain: string }> = {
  train: {
    auth: 'none',
    params: 'from, to, date?, limit?',
    sample: 'G6207 广州南 08:15 → 深圳北 08:44 · 二等座 ¥74.5 有票',
    domain: 'move',
  },
  train_transfers: {
    auth: 'none',
    params: 'from, to, date?, middle_station?, limit?',
    sample: '广州南 → 长沙南 → 北京西 · 总耗时 10h05m · 换乘 45m',
    domain: 'move',
  },
  train_sale_time: {
    auth: 'none',
    params: 'station',
    sample: '广州南 · 起售时间 11:00（按车站与日期）',
    domain: 'move',
  },
  train_decide: {
    auth: 'none',
    params: 'from, to, date?, prefer?, seat?, depart_after?, depart_before?, arrive_before?',
    sample: '最快 G100 / 最省 G6207 / 最稳 G80 三档结论',
    domain: 'move',
  },
  taxi: {
    auth: 'DIDI_MCP_KEY',
    params: 'from_lng, from_lat, to_lng, to_lat, city?, from_name?, to_name?',
    sample: '约 12.4 km · 预计 28 分钟 · ¥46.5（只读估价）',
    domain: 'move',
  },
  nearby: {
    auth: 'AMAP_KEY',
    params: 'lat?, lon?, radius?, category?, keyword?, limit?',
    sample: '示例咖啡馆 · 餐饮 · 320m · 示例路 1 号',
    domain: 'food',
  },
  location: {
    auth: 'AMAP_KEY',
    params: 'mode=current|geocode, address?, city?',
    sample: '广州市 · 23.2587, 113.3176 · 城市级定位',
    domain: 'move',
  },
  route: {
    auth: 'AMAP_KEY',
    params: 'from_lng/from_lat/to_lng/to_lat 或 from/to, mode?',
    sample: '驾车 · 12.4 km · 28 分钟 · 经示例大道',
    domain: 'move',
  },
};

/** 把监听地址换成客户端能连的地址：0.0.0.0 → 127.0.0.1，:: → [::1] */
function clientHost(host: string): string {
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::' || host === '[::]') return '[::1]';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}
const MAX_BODY = 2 * 1024 * 1024;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/** 带状态码的请求错误：客户端问题不该被统一报成 500。 */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > MAX_BODY) throw new HttpError(413, '请求体过大');
      chunks.push(buf);
    }
  } catch (err) {
    // 客户端中途断开时异步迭代器会销毁 socket；这里归类成 400，
    // 不让原始异常冒到请求处理器外面
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, '请求体读取中断');
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new HttpError(400, `请求体不是合法 JSON：${detail}`);
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  // socket 可能已经因为客户端断开被销毁；写失败不该变成未捕获异常
  if (res.destroyed || res.writableEnded) return;
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  } catch {
    // 连接已断，忽略
  }
}

/** 调用方身份：open=无鉴权本机回环旧模式；master=server.authToken；key=长期 API key。 */
type Caller = { kind: 'open' } | { kind: 'master' } | { kind: 'key'; key: AccessKeyPublic };

type AuthOutcome =
  | { ok: true; caller: Caller }
  | { ok: false; status: 401 | 429; error: string; retryAfterSec?: number };

/** 从 Authorization: Bearer 或 X-API-Key 取候选 token；没有返回 undefined。 */
function presentedToken(req: http.IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m?.[1]) return m[1].trim();
  }
  const x = req.headers['x-api-key'];
  if (typeof x === 'string' && x.trim()) return x.trim();
  return undefined;
}

/** 工具名 → 需要的 API key 作用域（只有 tools/call 校验；initialize/list 只需 key 有效）。 */
const MCP_TOOL_SCOPE: Record<string, AccessScope> = {
  super_search: 'mcp:search',
  super_fetch: 'mcp:fetch',
  super_community_search: 'mcp:community',
  super_community_trending: 'mcp:community',
  super_life: 'mcp:life',
  super_status: 'mcp:status',
  super_sources: 'mcp:status',
};

/**
 * 解析并校验本次请求的调用方。
 * 规则：
 * - 配置了 server.authToken（主令牌）：必须带 token；匹配主令牌=master，否则按 API key 校验；
 * - 未配置主令牌：非回环绑定一律 401（与旧逻辑一致）；回环且不带 token=open（兼容旧面板）；
 *   回环带了 token 但无效同样 401（不把错误凭证悄悄当匿名放行）。
 * API key 每次请求校验状态 + RPM 限流 + 记录调用计数。
 */
function resolveCaller(req: http.IncomingMessage, app: App): AuthOutcome {
  const cfg = app.config();
  const master = cfg.server.authToken;
  const presented = presentedToken(req);
  if (master) {
    if (presented && presented === master) return { ok: true, caller: { kind: 'master' } };
    if (!presented) return { ok: false, status: 401, error: 'unauthorized' };
  } else {
    if (!presented) {
      return isLoopbackHost(cfg.server.host)
        ? { ok: true, caller: { kind: 'open' } }
        : { ok: false, status: 401, error: 'unauthorized' };
    }
  }
  // 测试替身可能没有 accessKeys：按无有效密钥处理，不能把鉴权失败炸成 500
  const store = app.accessKeys;
  if (!store) return { ok: false, status: 401, error: 'unauthorized' };
  const verified = store.verify(presented!);
  if (!verified.ok) {
    return {
      ok: false,
      status: 401,
      error: verified.reason === 'revoked' ? 'API key revoked' : 'unauthorized',
    };
  }
  // 限流与计数放到作用域检查通过之后（admitKey），403 的越权尝试不该消耗 key 的 RPM
  return { ok: true, caller: { kind: 'key', key: verified.key } };
}

/**
 * 已通过作用域检查的 API key 请求：扣减 RPM 窗口并记一次调用。
 * 输入：响应对象、App、调用方；输出：是否放行（限流时已写 429 与 Retry-After）。
 */
function admitKey(res: http.ServerResponse, app: App, caller: Caller): boolean {
  if (caller.kind !== 'key') return true;
  const store = app.accessKeys;
  if (!store) return true;
  const rate = store.consumeRate(caller.key.id, caller.key.limitRpm);
  if (!rate.ok) {
    if (rate.retryAfterSec) res.setHeader('Retry-After', String(rate.retryAfterSec));
    sendJson(res, 429, { error: 'rate limit exceeded' });
    return false;
  }
  store.recordUse(caller.key.id);
  return true;
}

/** API 路径 → 允许访问的 API key 作用域；返回空数组表示不走 key 作用域限制。 */
function scopesForApi(pathname: string, method: string | undefined): AccessScope[] {
  if (
    pathname === '/api/config' ||
    pathname === '/api/cache/clear' ||
    pathname === '/api/keys' ||
    pathname.startsWith('/api/keys/')
  ) {
    return ['config'];
  }
  if (
    pathname === '/api/community/sessions' ||
    pathname === '/api/community/login' ||
    pathname === '/api/community/login/confirm' ||
    pathname === '/api/community/logout'
  ) {
    return ['mcp:community', 'config'];
  }
  if (pathname.startsWith('/api/community')) return ['mcp:community', 'api:read'];
  if (pathname === '/api/search') return ['mcp:search', 'api:read'];
  if (pathname === '/api/life') return ['mcp:life', 'api:read'];
  if (pathname === '/api/fetch') return ['mcp:fetch', 'api:read'];
  if (pathname === '/api/provider/test' || pathname === '/api/provider/test-all') {
    return ['config', 'mcp:status', 'api:read'];
  }
  if (method === 'GET' || method === 'HEAD') return ['api:read', 'mcp:status'];
  return ['config'];
}

/** 检查调用方是否具备任一所需作用域；key 不满足则写 403 并返回 false。 */
function requireScope(
  res: http.ServerResponse,
  caller: Caller,
  scopes: readonly AccessScope[],
): boolean {
  if (caller.kind !== 'key') return true;
  if (caller.key.scopes.some((s) => scopes.includes(s))) return true;
  sendJson(res, 403, {
    error: `forbidden: key "${caller.key.name}" lacks scope ${scopes.join(' or ')}`,
  });
  return false;
}

function servePanel(pathname: string, res: http.ServerResponse): void {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = normalize(join(PANEL_DIR, rel));
  const inside = relative(PANEL_DIR, file);
  if (inside.startsWith('..') || isAbsolute(inside) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
  // pipeline 而不是 pipe：读流出错（文件刚好被删、磁盘报错）时 pipe 会抛出
  // 未捕获的 'error' 直接带走进程；另外客户端中断时它会把两侧都销毁，不留 fd
  pipeline(createReadStream(file), res, () => {});
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** 127.0.0.0/8 整段都是回环，不能只认 127.0.0.1 */
function isLoopbackHost(host: string): boolean {
  const name = host.toLowerCase();
  if (LOOPBACK.has(name)) return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name);
}

/**
 * 只绑回环时强制 Host 必须是本机名。
 * 这是防 DNS rebinding 的那一道：恶意页面把自己的域名解析到 127.0.0.1 后，
 * 同源请求仍然带着自己的 Host 头，名字对不上就挡住。
 */
function hostAllowed(req: http.IncomingMessage, app: App): boolean {
  const bound = app.config().server.host.toLowerCase();
  // 用 isLoopbackHost 而不是 LOOPBACK：绑 127.0.0.2 时前者认得出是回环，
  // 后者会让这道防 DNS rebinding 的检查形同虚设
  if (!isLoopbackHost(bound)) return true;
  const name = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
  // 和 bound 用同一套判定：绑 127.0.0.2 时 Host: 127.0.0.2 也应放行，
  // 否则浏览器访问 http://127.0.0.2:8787 会被自己的 Host 检查挡掉
  return isLoopbackHost(name);
}

/** 浏览器发的跨源请求一定带 Origin；非浏览器客户端（curl / MCP）不带，放行。 */
function originAllowed(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host.toLowerCase() === (req.headers.host ?? '').toLowerCase();
  } catch {
    return false;
  }
}

/**
 * 改状态的接口只收 JSON。
 * 不加这条的话，任意网页可以用 text/plain 发一个「简单请求」绕过预检，
 * 直接往 /api/config 写配置——CSRF 的全部前提就是这个。
 */
function requireJson(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const ct = (req.headers['content-type'] ?? '').toLowerCase();
  if (ct.startsWith('application/json')) return true;
  sendJson(res, 415, { error: 'Content-Type 必须是 application/json' });
  return false;
}

export function startHttpServer(app: App): Promise<http.Server> {
  const cfg = app.config();

  // 绑到非回环地址 + 空 token = 把 POST /api/config 无认证地开放给整个局域网，
  // 而那个接口能改任意 provider 的 key / url / proxy。这个组合必须在启动时拒绝。
  if (!isLoopbackHost(cfg.server.host) && !cfg.server.authToken) {
    throw new Error(
      `server.host=${cfg.server.host} 不是回环地址，但 server.authToken 为空：` +
        `这会让 /api/config 对局域网无认证开放。请先设置 authToken，或改回 127.0.0.1。`,
    );
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const pathname = url.pathname;

      if (!hostAllowed(req, app)) {
        sendJson(res, 403, { error: 'unexpected host' });
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD' && !originAllowed(req)) {
        sendJson(res, 403, { error: 'cross-origin request rejected' });
        return;
      }
      if (pathname.startsWith('/api/') && req.method === 'POST' && !requireJson(req, res)) {
        return;
      }

      // 鉴权：/api/* 与 /mcp 统一走 resolveCaller（主令牌 / API key / 本机回环开放模式）
      let caller: Caller = { kind: 'open' };
      if (pathname.startsWith('/api/') || pathname === '/mcp') {
        const auth = resolveCaller(req, app);
        if (!auth.ok) {
          if (auth.retryAfterSec) res.setHeader('Retry-After', String(auth.retryAfterSec));
          sendJson(res, auth.status, { error: auth.error });
          return;
        }
        caller = auth.caller;
      }
      // API key 作用域检查（主令牌 / 本机回环开放模式不受限），通过后再扣 RPM 与计数
      if (caller.kind === 'key' && pathname.startsWith('/api/')) {
        if (!requireScope(res, caller, scopesForApi(pathname, req.method))) return;
        if (!admitKey(res, app, caller)) return;
      }
      /** 写入搜索日志 keyName 的调用方名称（匿名 open 模式为 undefined） */
      const actorName =
        caller.kind === 'key' ? caller.key.name : caller.kind === 'master' ? 'master' : undefined;

      if (pathname === '/mcp') {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }

        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            error: { code: -32700, message: String(err) },
            id: null,
          });
          return;
        }

        // API key 的 MCP 工具作用域：只拦 tools/call；initialize/tools/list 只要求 key 有效。
        // 必须 fail-closed：未在映射表里的工具名（新加工具忘了登记）或缺失名称一律拒绝，
        // 不能 `if (needed && ...)` 放过未知工具；同时逐个检查 JSON-RPC 批量数组里的每条，
        // 防止把无权限的 tools/call 塞进 batch 绕过单条检查。
        if (caller.kind === 'key') {
          const messages: unknown[] = Array.isArray(body) ? body : [body];
          for (const raw of messages) {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
            const rpc = raw as { method?: unknown; params?: { name?: unknown }; id?: unknown };
            if (rpc.method !== 'tools/call') continue;
            const toolName = typeof rpc.params?.name === 'string' ? rpc.params.name.trim() : '';
            const needed = toolName ? MCP_TOOL_SCOPE[toolName] : undefined;
            if (!needed) {
              sendJson(res, 403, {
                jsonrpc: '2.0',
                id: rpc.id ?? null,
                error: {
                  code: -32003,
                  message: `forbidden: no scope mapping for tool ${toolName || '(missing)'}`,
                },
              });
              return;
            }
            if (!caller.key.scopes.includes(needed)) {
              sendJson(res, 403, {
                jsonrpc: '2.0',
                id: rpc.id ?? null,
                error: { code: -32003, message: `forbidden: key lacks scope ${needed}` },
              });
              return;
            }
          }
          // 作用域检查通过后才计 RPM/调用次数
          if (!admitKey(res, app, caller)) return;
        }

        const mcp = createMcpServer(app);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });

        res.on('close', () => {
          void transport.close();
          void mcp.close();
        });

        await mcp.connect(transport);
        // 把调用方名称带进 SearchEngine 的日志上下文（keyName）
        await withActor(actorName, () => transport.handleRequest(req, res, body));
        return;
      }

      if (pathname === '/api/status' && req.method === 'GET') {
        sendJson(res, 200, await buildStatus(app));
        return;
      }

      if (pathname === '/api/layers' && req.method === 'GET') {
        // 源层目录（web/community/life/browser + 插件层），供面板/外部按类别分层展示
        const catalog = buildSourceCatalog(app);
        const counts = catalog.summary.by_source ?? {};
        sendJson(res, 200, {
          layers: listLayers().map((layer) => ({
            ...layer,
            source_count: counts[layer.id] ?? 0,
          })),
          warnings: catalog.warnings,
        });
        return;
      }

      if (pathname === '/api/sources' && req.method === 'GET') {
        // 统一源目录（web 引擎 + 社区/社交/视频平台）：只读元数据，直接读本机 platforms.json。
        // 支持 ?kind=video 与 ?only_enabled=1 过滤；参数写错不报 400，按无匹配返回空列表即可。
        const kind = url.searchParams.get('kind')?.trim() || undefined;
        const onlyEnabled = ['1', 'true', 'yes'].includes(
          (url.searchParams.get('only_enabled') ?? '').toLowerCase(),
        );
        try {
          sendJson(
            res,
            200,
            buildSourceCatalog(app, {
              ...(kind ? { kind } : {}),
              onlyEnabled,
            }),
          );
        } catch (err) {
          // 源目录读盘/解析出现非预期异常时也要回 500 JSON，不能让异步处理函数挂起请求。
          const message = err instanceof Error ? err.message : String(err);
          sendJson(res, 500, { error: `源目录读取失败：${message}` });
        }
        return;
      }

      if (pathname === '/api/cache' && req.method === 'GET') {
        const s = app.cache.stats();
        const total = s.hits + s.misses;
        sendJson(res, 200, {
          ...s,
          hitRate: total > 0 ? Math.round((s.hits / total) * 1000) / 10 : 0,
        });
        return;
      }

      if (pathname === '/api/cache/clear' && req.method === 'POST') {
        const removed = app.cache.clear();
        const s = app.cache.stats();
        sendJson(res, 200, { ok: true, removed, cache: s });
        return;
      }

      if (pathname === '/api/quota-watch' && req.method === 'GET') {
        if (!app.quotaWatch) {
          sendJson(res, 503, { error: '官方额度刷新记录不可用' });
          return;
        }
        sendJson(res, 200, app.quotaWatch.snapshot());
        return;
      }

      if (pathname === '/api/quota-watch/check' && req.method === 'POST') {
        if (!app.quotaWatch) {
          sendJson(res, 503, { error: '官方额度刷新记录不可用' });
          return;
        }
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new HttpError(400, '请求体必须是 JSON 对象');
        }
        const b = body as Record<string, unknown>;
        const provider = typeof b.provider === 'string' ? b.provider.trim() : '';
        if (!provider) throw new HttpError(400, 'provider 必须是非空字符串');
        const patch: QuotaCheckPatch = { provider };
        if (b.cycle !== undefined) patch.cycle = b.cycle as QuotaCheckPatch['cycle'];
        if (b.accountScope !== undefined) patch.accountScope = b.accountScope as QuotaCheckPatch['accountScope'];
        if (b.resetRule !== undefined) {
          if (b.resetRule === null) patch.resetRule = null;
          else {
            try {
              patch.resetRule = normalizeResetRule(b.resetRule);
            } catch (err) {
              throw new HttpError(400, err instanceof Error ? err.message : String(err));
            }
          }
        } else if (b.resetDay !== undefined) {
          // 便捷写法：只报「每月几号 + 可选时区/时刻」，由后端组成标准 resetRule
          try {
            patch.resetRule = normalizeResetRule({
              type: 'monthly-day',
              day: b.resetDay,
              hour: b.resetHour ?? 0,
              minute: b.resetMinute ?? 0,
              timeZone: b.timeZone ?? 'UTC',
            });
          } catch (err) {
            throw new HttpError(400, err instanceof Error ? err.message : String(err));
          }
        }
        if (b.resetLabel !== undefined) patch.resetLabel = b.resetLabel as QuotaCheckPatch['resetLabel'];
        if (b.note !== undefined) patch.note = b.note as QuotaCheckPatch['note'];
        if (b.source !== undefined) patch.source = typeof b.source === 'string' ? b.source : String(b.source ?? '');
        if (b.remaining !== undefined) patch.remaining = b.remaining as QuotaCheckPatch['remaining'];
        if (b.lastKnownRemaining !== undefined && b.remaining === undefined) {
          patch.remaining = b.lastKnownRemaining as QuotaCheckPatch['remaining'];
        }
        try {
          const entry = app.quotaWatch.recordCheck(patch);
          const quotaWatch: QuotaWatchSnapshot = app.quotaWatch.snapshot();
          sendJson(res, 200, { ok: true, entry, quotaWatch });
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (pathname === '/api/stats/usage' && req.method === 'GET') {
        const rawDays = Number(url.searchParams.get('days') ?? 30);
        const days = Number.isFinite(rawDays) ? Math.max(1, Math.min(90, Math.trunc(rawDays))) : 30;
        sendJson(res, 200, app.stats.usage(days));
        return;
      }

      if (pathname === '/api/search' && req.method === 'POST') {
        const body = (await readJsonBody(req)) as {
          query?: string;
          lang?: 'zh' | 'en';
          max_results?: number;
          freshness?: 'day' | 'week' | 'month' | 'year';
          /** 精确时间过滤：day/week/month/year、12h/3d/2w/6mo/1y、2026-07-01 */
          time_range?: string;
          providers?: unknown;
          prefer?: unknown;
          max_providers?: unknown;
          weight_preset?: unknown;
          weights?: unknown;
        };
        // 只判真假不够：`{"query":123}` 会让 langVector 里的 normalize 炸成 500
        if (typeof body?.query !== 'string' || body.query.trim() === '') {
          sendJson(res, 400, { error: 'query 必须是非空字符串' });
          return;
        }
        if (body.lang !== undefined && body.lang !== 'zh' && body.lang !== 'en') {
          sendJson(res, 400, { error: 'lang 只能是 zh 或 en' });
          return;
        }
        // 这条路由没有 zod 把关：'abc' 会变成 slice(0, NaN) 得到空数组，
        // -1 会变成 slice(0, -1) 悄悄丢掉最后一条
        const maxResults = body.max_results ?? 10;
        if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 30) {
          sendJson(res, 400, { error: 'max_results 必须是 1-30 的整数' });
          return;
        }
        if (
          body.freshness !== undefined &&
          (typeof body.freshness !== 'string' ||
            !['day', 'week', 'month', 'year'].includes(body.freshness))
        ) {
          sendJson(res, 400, { error: 'freshness 只能是 day / week / month / year' });
          return;
        }
        // time_range 必须是字符串：parseTimeRange 内部会 String() 转换，
        // 不先挡住的话 ["1d"] 这类数组会被静默当成合法窗口
        if (body.time_range !== undefined && typeof body.time_range !== 'string') {
          sendJson(res, 400, { error: 'time_range 必须是字符串' });
          return;
        }
        // time_range 与 MCP 工具共用同一个解析器：两条入口的时间语义必须一致，
        // 否则面板/curl 调通了、模型调用却不生效
        const time = body.time_range ? parseTimeRange(body.time_range) : null;
        if (time && !time.ok) {
          sendJson(res, 400, { error: time.error });
          return;
        }
        const isIdList = (v: unknown): v is string[] =>
          Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim() !== '');
        if (body.providers !== undefined && !isIdList(body.providers)) {
          sendJson(res, 400, { error: 'providers 必须是非空字符串数组' });
          return;
        }
        if (body.prefer !== undefined && !isIdList(body.prefer)) {
          sendJson(res, 400, { error: 'prefer 必须是非空字符串数组' });
          return;
        }
        if (
          body.max_providers !== undefined &&
          (typeof body.max_providers !== 'number' ||
            !Number.isInteger(body.max_providers) ||
            body.max_providers < 1 ||
            body.max_providers > MAX_PROVIDERS_CAP)
        ) {
          sendJson(res, 400, {
            error: `max_providers 必须是 1-${MAX_PROVIDERS_CAP} 的整数`,
          });
          return;
        }
        if (body.weight_preset !== undefined && !isWeightPresetValue(body.weight_preset)) {
          sendJson(res, 400, {
            error: 'weight_preset 只能是 balanced / authority / fresh / consensus / custom',
          });
          return;
        }
        if (body.weights !== undefined && !isValidWeights(body.weights)) {
          sendJson(res, 400, {
            error: 'weights 必须是 {rank, consensus, trust, freshness} 四个非负数且总和大于 0',
          });
          return;
        }
        // 请求对象在闭包外组装：TS 对闭包内属性收窄会失效（providers/prefer 变回 {}）
        const searchArgs = {
          query: body.query,
          maxResults,
          ...(body.lang ? { lang: body.lang } : {}),
          ...(time ? time.value : body.freshness ? { freshness: body.freshness } : {}),
          ...(body.providers ? { providers: body.providers } : {}),
          ...(body.prefer ? { prefer: body.prefer } : {}),
          ...(body.max_providers !== undefined ? { maxProviders: body.max_providers } : {}),
          ...(body.weight_preset && body.weight_preset !== 'custom'
            ? { weightPreset: body.weight_preset }
            : {}),
          ...(body.weights ? { weights: body.weights as never } : {}),
        };
        const result = await withActor(actorName, () => app.engine.search(searchArgs));
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/community/search' && req.method === 'POST') {
        // 面板的「社区 / 社交搜索」入口：转发给 community-search 的 Python 编排器（作用域锁定 +
        // 每动作有序工具链 + 浏览器兜底）。这里只做请求形状校验，平台 id 合法性由 Python 注册表判断。
        const body = (await readJsonBody(req)) as {
          query?: unknown;
          platforms?: unknown;
          limit?: unknown;
          read_top?: unknown;
          live?: unknown;
          login?: unknown;
          search_method?: unknown;
        };
        if (typeof body?.query !== 'string' || body.query.trim() === '') {
          sendJson(res, 400, { error: 'query 必须是非空字符串' });
          return;
        }
        if (body.query.length > 500) {
          sendJson(res, 400, { error: 'query 过长（最多 500 字符）' });
          return;
        }
        let platforms: string[] | undefined;
        if (body.platforms !== undefined) {
          if (
            !Array.isArray(body.platforms) ||
            body.platforms.length === 0 ||
            !body.platforms.every((p) => typeof p === 'string' && p.trim() !== '')
          ) {
            sendJson(res, 400, { error: 'platforms 必须是非空字符串数组（不传＝默认池）' });
            return;
          }
          const trimmed = body.platforms.map((p) => String(p).trim());
          // 在本层先做白名单校验：既防止含逗号/-- 的 id 被拼进 --platforms 参数后
          // 被 argparse 拆开，也把参数错误稳定归为 400，不依赖下游 Python 报错文案。
          const allowed = new Set(loadCommunityPlatformIds());
          const invalid = trimmed.filter((id) => !allowed.has(id));
          if (invalid.length > 0) {
            sendJson(res, 400, { error: `未知平台 id：${invalid.join(', ')}` });
            return;
          }
          platforms = [...new Set(trimmed)];
        }
        const limit = body.limit ?? 10;
        if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 30) {
          sendJson(res, 400, { error: 'limit 必须是 1–30 的整数' });
          return;
        }
        const readTop = body.read_top ?? 3;
        if (!Number.isInteger(readTop) || (readTop as number) < 0 || (readTop as number) > 10) {
          sendJson(res, 400, { error: 'read_top 必须是 0–10 的整数' });
          return;
        }
        if (body.live !== undefined && typeof body.live !== 'boolean') {
          sendJson(res, 400, { error: 'live 必须是布尔值' });
          return;
        }
        if (body.login !== undefined && body.login !== 'no' && body.login !== 'yes') {
          sendJson(res, 400, { error: 'login 只能是 no 或 yes' });
          return;
        }
        if (
          body.search_method !== undefined &&
          !['auto', 'direct', 'browser'].includes(String(body.search_method))
        ) {
          sendJson(res, 400, { error: 'search_method 只能是 auto / direct / browser' });
          return;
        }
        // 客户端中途断开（关页/取消请求）时中止子进程，别让 Python 编排器空跑到 10 分钟超时。
        const abort = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) abort.abort();
        });
        try {
          const cfg = app.config();
          const communityCfg = cfg.community ?? {
            intentAuto: true,
            intentPlatforms: [],
            disabled: [],
          };
          const result = await runCommunitySearch({
            query: body.query,
            ...(platforms ? { platforms: platforms as CommunityPlatform[] } : {}),
            limit: limit as number,
            readTop: readTop as number,
            live: Boolean(body.live),
            login: (body.login as 'no' | 'yes' | undefined) ?? 'no',
            searchMethod: (body.search_method as 'auto' | 'direct' | 'browser' | undefined) ?? 'auto',
            disabledPlatforms: communityCfg.disabled ?? [],
            proxyOff: cfg.network?.mode === 'direct-only',
            signal: abort.signal,
          });
          sendJson(res, 200, result);
        } catch (err) {
          // 参数错误已在上面用白名单/范围校验挡掉；走到这里基本都是子进程/脚本/环境异常，
          // 统一按 502 返回，不再靠正则猜下游中文文案。
          const message = err instanceof Error ? err.message : String(err);
          sendJson(res, 502, { error: message });
        }
        return;
      }

      if (pathname === '/api/community/trending' && req.method === 'GET') {
        // 社区热榜（跨平台同频热点）：GET ?topic=&sources=v2ex,douyin&limit=10
        const topic = url.searchParams.get('topic')?.trim() || undefined;
        const rawSources = url.searchParams.get('sources')?.trim() || '';
        const sources = rawSources
          ? rawSources.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
        if (rawSources && (!sources || sources.length === 0)) {
          sendJson(res, 400, { error: 'sources 不能为空' });
          return;
        }
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit === null || rawLimit === '' ? 10 : Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
          sendJson(res, 400, { error: 'limit 必须是 1–50 的整数' });
          return;
        }
        const abort = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) abort.abort();
        });
        try {
          const result = await runCommunityTrending({
            ...(topic ? { topic } : {}),
            ...(sources ? { sources } : {}),
            limit,
            signal: abort.signal,
          });
          sendJson(res, 200, result);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // 未知热榜源是请求参数问题；子进程/超时是服务端问题。
          const status = message.includes('未知热榜源') ? 400 : 502;
          sendJson(res, status, { error: message });
        }
        return;
      }

      if (pathname === '/api/provider/test' && req.method === 'POST') {
        const body = (await readJsonBody(req)) as { id?: string; query?: unknown; key?: unknown };
        if (!body?.id || typeof body.id !== 'string') {
          sendJson(res, 400, { error: 'id is required' });
          return;
        }
        // testProvider 内部会 queryOverride?.trim()：对象/数字会变成 500 而不是 400
        if (body.query !== undefined && typeof body.query !== 'string') {
          sendJson(res, 400, { error: 'query 必须是字符串' });
          return;
        }
        // 面板/curl 可能贴整行 `EXA_API_KEY=xxx`；和保存路径用同一套清洗。
        // 清洗后为空串视同上没提供：不能让它顶掉配置里已经可用的 key
        const key =
          typeof body.key === 'string' ? normalizeKeyPasted(body.key) || undefined : undefined;
        sendJson(
          res,
          200,
          await app.engine.testProvider(body.id, body.query as string | undefined, key),
        );
        return;
      }

      if (pathname === '/api/community/sessions' && req.method === 'GET') {
        const catalog = loadCommunityCatalog();
        const result = await probeCommunitySessions(
          catalog.platforms.map((p) => ({ id: p.id, name: p.name, domains: p.domains })),
        );
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/community/login/confirm' && req.method === 'POST') {
        const body = (await readJsonBody(req)) as { platform?: unknown } | null;
        const pid = typeof body?.platform === 'string' ? body.platform.trim() : '';
        if (!pid) {
          sendJson(res, 400, { error: 'platform 必须是非空字符串' });
          return;
        }
        const platform = loadCommunityCatalog().platforms.find((p) => p.id === pid);
        if (!platform) {
          sendJson(res, 404, { error: `未知社区平台：${pid}` });
          return;
        }
        const result = await probeCommunitySessions([
          { id: platform.id, name: platform.name, domains: platform.domains },
        ]);
        const session = result.platforms[platform.id];
        if (session?.logged_in === true) {
          sendJson(res, 200, { ok: true, platform: pid, logged_in: true, session, checked_at: result.checked_at });
        } else {
          sendJson(res, 200, {
            ok: false,
            platform: pid,
            logged_in: session?.logged_in ?? null,
            session,
            error: session?.note || '尚未检测到该平台登录态，请完成登录后再试',
          });
        }
        return;
      }

      if (pathname === '/api/community/logout' && req.method === 'POST') {
        const body = (await readJsonBody(req)) as { platform?: unknown } | null;
        const pid = typeof body?.platform === 'string' ? body.platform.trim() : '';
        if (!pid) {
          sendJson(res, 400, { error: 'platform 必须是非空字符串' });
          return;
        }
        const platform = loadCommunityCatalog().platforms.find((p) => p.id === pid);
        if (!platform) {
          sendJson(res, 404, { error: `未知社区平台：${pid}` });
          return;
        }
        const domain = platform.domains[0];
        if (!domain) {
          sendJson(res, 400, { error: `平台 ${pid} 没有配置域名，无法退出会话` });
          return;
        }
        const origin = `https://${domain}`;
        const cleared = await clearCommunitySession(origin);
        if (!cleared.ok) {
          sendJson(res, 502, { error: cleared.error || '退出会话失败' });
          return;
        }
        sendJson(res, 200, { ok: true, platform: pid, origin });
        return;
      }

      if (pathname === '/api/community/login' && req.method === 'POST') {
        // 社区平台「去登录」：在 ego lite（优先）或系统浏览器弹出平台登录页，交给用户手动登录
        const body = (await readJsonBody(req)) as { platform?: unknown };
        const pid = typeof body?.platform === 'string' ? body.platform.trim() : '';
        if (!pid) {
          sendJson(res, 400, { error: 'platform 必须是非空字符串' });
          return;
        }
        const platform = loadCommunityCatalog().platforms.find((p) => p.id === pid);
        if (!platform) {
          sendJson(res, 404, { error: `未知社区平台：${pid}` });
          return;
        }
        const domain = platform.domains[0];
        if (!domain) {
          sendJson(res, 400, { error: `平台 ${pid} 没有配置域名，无法生成登录地址` });
          return;
        }
        const url = `https://${domain}/`;
        const opened = await openLoginPage(pid, url);
        if (!opened.opened) {
          sendJson(res, 502, { error: opened.error || '浏览器打开失败' });
          return;
        }
        sendJson(res, 200, { ok: true, platform: pid, url, via: opened.via });
        return;
      }

      if (pathname === '/api/life' && req.method === 'POST') {
        // 生活服务源 HTTP 入口（与 MCP super_life 共用校验与桥接）
        const body = (await readJsonBody(req)) as unknown;
        const checked = validateLifeInput(body);
        if (!checked.ok) {
          sendJson(res, 400, { error: checked.error });
          return;
        }
        const cfg = app.config();
        const service = checked.payload.service as LifeService;
        const result = await executeLifeService(
          checked.payload as { service: LifeService } & Record<string, unknown>,
          {
            ledger: app.ledger,
            health: app.health,
            providerConfig: cfg.providers[LIFE_SERVICE_ID[service]],
            opts: lifeRunOptionsFromConfig(cfg),
          },
        );
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/fetch' && req.method === 'POST') {
        const body = (await readJsonBody(req)) as { url?: unknown };
        if (typeof body?.url !== 'string' || body.url.trim() === '') {
          sendJson(res, 400, { error: 'url 必须是非空字符串' });
          return;
        }
        const net = await app.network();
        const { fetchPage } = await import('../layers/web/fetch/index.js');
        const page = await fetchPage(body.url, app.fetchOptions(net));
        sendJson(res, 200, page);
        return;
      }

      if (pathname === '/api/metrics' && req.method === 'GET') {
        // 保留原有进程内指标字段，同时附带 30 天持久化汇总（新控制台总览直接消费）
        const snap = app.metrics.snapshot();
        const usage = app.stats.usage(30);
        sendJson(res, 200, {
          ...snap,
          requests30d: usage.summary.requests,
          cacheHitRate: usage.summary.cacheHitRate,
          avgLatencyMs: usage.summary.avgLatencyMs,
          p95LatencyMs: usage.summary.p95LatencyMs,
          errorRate: usage.summary.errorRate,
          freeShare: usage.summary.freeShare,
          savingsCny: usage.summary.savingsCny,
          usage30d: usage.usage,
          heatmap: usage.heatmap,
        });
        return;
      }

      if (pathname === '/api/logs' && req.method === 'GET') {
        let list = app.logs.list();
        const tool = (url.searchParams.get('tool') ?? '').trim();
        const status = (url.searchParams.get('status') ?? '').trim();
        const sinceRaw = Number(url.searchParams.get('since') ?? NaN);
        const limitRaw = Number(url.searchParams.get('limit') ?? NaN);
        if (tool && tool !== 'all') list = list.filter((l) => l.tool === tool);
        if (status && status !== 'all') list = list.filter((l) => String(l.status) === status);
        if (Number.isFinite(sinceRaw) && sinceRaw > 0) {
          // 兼容毫秒时间戳与秒（前端大概率传毫秒；<1e12 视作秒）
          const since = sinceRaw < 1e12 ? sinceRaw * 1000 : sinceRaw;
          list = list.filter((l) => l.at >= since);
        }
        if (Number.isFinite(limitRaw) && limitRaw > 0) {
          list = list.slice(0, Math.max(1, Math.min(500, Math.trunc(limitRaw))));
        }
        sendJson(res, 200, { logs: list });
        return;
      }

      if (pathname === '/api/keys' && req.method === 'GET') {
        sendJson(res, 200, { keys: app.accessKeys.list() });
        return;
      }

      if (pathname === '/api/keys' && req.method === 'POST') {
        const body = (await readJsonBody(req)) as {
          name?: unknown;
          scopes?: unknown;
          limitRpm?: unknown;
        } | null;
        const scopes = parseScopes(body?.scopes);
        if (!scopes) {
          sendJson(res, 400, {
            error: `scopes 必须是 ${ACCESS_SCOPES.join(' / ')} 的非空子集`,
          });
          return;
        }
        let limitRpm: number | null = null;
        if (body?.limitRpm !== undefined && body.limitRpm !== null) {
          const n = Number(body.limitRpm);
          if (!Number.isInteger(n) || n < 1 || n > 100_000) {
            sendJson(res, 400, { error: 'limitRpm 必须是 1–100000 的整数或 null' });
            return;
          }
          limitRpm = n;
        }
        try {
          const created = app.accessKeys.create({
            ...(typeof body?.name === 'string' ? { name: body.name } : {}),
            scopes,
            limitRpm,
          });
          sendJson(res, 200, { ok: true, key: created.key, secret: created.secret });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const keyAction = /^\/api\/keys\/([^/]+)\/(revoke|restore)$/.exec(pathname);
      if (keyAction && req.method === 'POST') {
        const id = decodeURIComponent(keyAction[1] ?? '');
        const updated =
          keyAction[2] === 'revoke' ? app.accessKeys.revoke(id) : app.accessKeys.restore(id);
        if (!updated) {
          sendJson(res, 404, { error: '没有这个密钥' });
          return;
        }
        sendJson(res, 200, { ok: true, key: updated });
        return;
      }

      if (pathname === '/api/config' && req.method === 'POST') {
        // 空 body 是 undefined：直接当对象用会在 normalizePastedKeys 里抛成 500
        const patch = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
        // 先剥粘贴外壳再校验：`EXA_API_KEY=xxx` 这种整行粘进来的得先救回来
        const normalized = normalizePastedKeys(patch);
        const error = validatePatch(patch);
        if (error) {
          sendJson(res, 400, { error });
          return;
        }

        // 以磁盘上的当前内容为底稿合并，而不是上次加载的内存快照：
        // 用户手改配置（甚至改坏了语法）之后点保存，用旧快照整份写回会把他的改动抹掉
        const loaded = app.loaded();
        let base = loaded.raw;
        if (loaded.exists) {
          try {
            base = readRawForWrite(loaded.path);
          } catch (err) {
            sendJson(res, 409, {
              error: `配置文件当前无法解析，先修好再保存：${err instanceof Error ? err.message : String(err)}`,
            });
            return;
          }
        }
        const next = mergeConfig(base, patch);
        // 启动时的守门只能挡首次加载。运行期把 host 改成非回环、同时把 token 清空，
        // 等于把能改任意 provider key 的 /api/config 无认证开放给局域网——合并后再验一次
        const nextServer = (next as { server?: Record<string, unknown> }).server;
        if (
          typeof nextServer?.host === 'string' &&
          !isLoopbackHost(nextServer.host) &&
          !nextServer.authToken
        ) {
          sendJson(res, 400, {
            error:
              'server.host 不是回环地址时必须设置 server.authToken，' +
              '否则 /api/config 会对局域网无认证开放',
          });
          return;
        }
        saveRawConfig(loaded.path, next);
        try {
          app.reload();
        } catch (err) {
          sendJson(res, 500, {
            error: `配置已写入磁盘，但重新加载失败：${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }
        sendJson(res, 200, { ok: true, path: loaded.path, normalized });
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }

      servePanel(pathname, res);
    })().catch((err) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      // 客户端造成的错误（坏 JSON、超大 body）按真实状态码回，别一律 500
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      // SSRF 拦截、非法 URL 这类是调用方的问题，不该报成 500
      if (err instanceof ProviderError) {
        // 客户端错误 400；上游/网络/超时是 502——不能把「目标站太大/连不上」说成「你的请求非法」
        const status = err.kind === 'bad_request' ? 400 : 502;
        sendJson(res, status, { error: err.message });
        return;
      }
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });

  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once('error', onError);
    server.listen(cfg.server.port, cfg.server.host, () => {
      server.removeListener('error', onError);
      server.on('error', (err) => {
        process.stderr.write(`[http] ${err.message}\n`);
      });
      resolve(server);
    });
  });
}

function checkHttpUrl(value: unknown, field: string): string | null {
  if (typeof value !== 'string') return `${field} 必须是字符串`;
  // 空串是合法取值：表示「不配置代理」。把它判成非法 URL 会让用户没法关掉代理
  if (value.trim() === '') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? null : `${field} 只允许 http/https`;
  } catch {
    return `${field} 不是合法 URL`;
  }
}

function validatePatch(patch: unknown): string | null {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return '配置补丁必须是对象';
  }
  const p = patch as Record<string, unknown>;

  // 段落必须是对象。写成 null 会让 mergeConfig 整段替换掉，把配置文件毒成重启后起不来的样子
  for (const key of ['server', 'network', 'policy', 'routing', 'cache', 'integrations', 'providers']) {
    const value = p[key];
    if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) {
      return `${key} 必须是对象`;
    }
  }

  // configVersion 改了就是整份配置不兼容，写进磁盘下次启动直接起不来
  if (p.configVersion !== undefined && p.configVersion !== DEFAULT_CONFIG.configVersion) {
    return `configVersion 只能保持为 ${DEFAULT_CONFIG.configVersion}`;
  }

  const serverPatch = p.server as Record<string, unknown> | undefined;
  if (serverPatch && (serverPatch.host !== undefined || serverPatch.port !== undefined)) {
    // 监听器只在启动时绑定；接受运行期改动会让 /api/status 报一个没人监听的地址
    return 'server.host / server.port 只能改配置文件后重启生效';
  }

  const policy = p.policy as Record<string, unknown> | undefined;
  if (
    policy?.budget !== undefined &&
    (policy.budget === null || typeof policy.budget !== 'object' || Array.isArray(policy.budget))
  ) {
    return 'policy.budget 必须是对象';
  }
  if (policy?.mode !== undefined && !['free-only', 'allow-paid'].includes(String(policy.mode))) {
    return 'policy.mode 只能是 free-only 或 allow-paid';
  }

  const budget = policy?.budget as Record<string, unknown> | undefined;
  if (budget?.totalCny !== undefined) {
    const n = budget.totalCny;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
      return 'policy.budget.totalCny 必须是大于等于 0 的数字';
    }
  }
  if (budget?.monthlyCny !== undefined) {
    const n = budget.monthlyCny;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
      return 'policy.budget.monthlyCny 必须是大于等于 0 的数字';
    }
  }
  if (budget?.timeoutMs !== undefined) {
    const n = budget.timeoutMs;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 500) {
      return 'policy.budget.timeoutMs 必须是大于等于 500 的数字';
    }
  }
  if (budget?.perSearchMaxProviders !== undefined) {
    const n = budget.perSearchMaxProviders;
    if (
      typeof n !== 'number' ||
      !Number.isInteger(n) ||
      n < 1 ||
      n > MAX_PROVIDERS_CAP
    ) {
      return `policy.budget.perSearchMaxProviders 必须是 1-${MAX_PROVIDERS_CAP} 的整数`;
    }
  }

  const network = p.network as Record<string, unknown> | undefined;
  if (
    network?.mode !== undefined &&
    !['auto', 'direct-only', 'proxy-only'].includes(String(network.mode))
  ) {
    return 'network.mode 只能是 auto / direct-only / proxy-only';
  }
  if (network?.proxyUrl !== undefined) {
    const err = checkHttpUrl(network.proxyUrl, 'network.proxyUrl');
    if (err) return err;
  }
  // probe 会被 probeNetwork 直接解引用；允许 null 就等于允许把服务改崩
  if (network?.probe !== undefined) {
    const probe = network.probe as Record<string, unknown> | null;
    if (
      !probe ||
      typeof probe !== 'object' ||
      Array.isArray(probe) ||
      typeof probe.direct !== 'string' ||
      typeof probe.proxy !== 'string'
    ) {
      return 'network.probe 必须是含 direct / proxy 字符串的对象';
    }
    const directErr = checkHttpUrl(probe.direct, 'network.probe.direct');
    if (directErr) return directErr;
    const proxyErr = checkHttpUrl(probe.proxy, 'network.probe.proxy');
    if (proxyErr) return proxyErr;
  }

  const server = p.server as Record<string, unknown> | undefined;
  // host / port 在函数前面已经直接返回「必须重启生效」，这里的类型校验永远不可达；
  // 只保留真正能走到这里的 authToken
  if (server?.authToken !== undefined && typeof server.authToken !== 'string') {
    return 'server.authToken 必须是字符串';
  }

  // routing / cache 以前完全没有校验：面板或 curl 传个 null 就能写进磁盘，
  // 而 mergeConfig 对非普通对象是整体替换，写进去之后 mergeResults 会直接抛异常
  const routing = p.routing as Record<string, unknown> | undefined;
  if (routing) {
    if (routing.secondaryPick !== undefined && typeof routing.secondaryPick !== 'boolean') {
      return 'routing.secondaryPick 必须是布尔值';
    }
    if (routing.weightPreset !== undefined && !isWeightPresetValue(routing.weightPreset)) {
      return 'routing.weightPreset 只能是 balanced / authority / fresh / consensus / custom';
    }
    if (routing.prefer !== undefined) {
      if (
        !Array.isArray(routing.prefer) ||
        routing.prefer.some((id) => typeof id !== 'string' || id.trim() === '')
      ) {
        return 'routing.prefer 必须是非空字符串数组';
      }
    }
    if (routing.mergeWeights !== undefined) {
      const weights = routing.mergeWeights;
      if (!weights || typeof weights !== 'object' || Array.isArray(weights)) {
        return 'routing.mergeWeights 必须是对象';
      }
      for (const key of ['rank', 'consensus', 'trust', 'freshness']) {
        const value = (weights as Record<string, unknown>)[key];
        if (value === undefined) continue;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          return `routing.mergeWeights.${key} 必须是大于等于 0 的数字`;
        }
      }
    }
  }

  const communityPatch = p.community as Record<string, unknown> | undefined;
  if (communityPatch) {
    if (
      communityPatch.intentAuto !== undefined &&
      typeof communityPatch.intentAuto !== 'boolean'
    ) {
      return 'community.intentAuto 必须是布尔值';
    }
    for (const key of ['intentPlatforms', 'disabled'] as const) {
      const value = communityPatch[key];
      if (value !== undefined) {
        if (
          !Array.isArray(value) ||
          value.some((id) => typeof id !== 'string' || id.trim() === '')
        ) {
          return `community.${key} 必须是非空字符串数组`;
        }
      }
    }
  }

  const communityOverridePatch = p.community as Record<string, unknown> | undefined;
  if (communityOverridePatch?.overrides !== undefined) {
    const ovs = communityOverridePatch.overrides;
    if (!ovs || typeof ovs !== 'object' || Array.isArray(ovs)) {
      return 'community.overrides 必须是对象';
    }
    for (const [pid, raw] of Object.entries(ovs as Record<string, unknown>)) {
      // null 表示清掉该平台的覆盖（恢复默认）
      if (raw === null) continue;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return `community.overrides.${pid} 必须是对象或 null`;
      }
      const o = raw as Record<string, unknown>;
      if (o.primary_category !== undefined && (typeof o.primary_category !== 'string' || !o.primary_category.trim())) {
        return `community.overrides.${pid}.primary_category 必须是非空字符串`;
      }
      for (const key of ['region', 'default_egress'] as const) {
        if (o[key] !== undefined && o[key] !== 'cn' && o[key] !== 'global') {
          return `community.overrides.${pid}.${key} 只能是 cn 或 global`;
        }
      }
    }
  }

  const lifePatch = p.life as Record<string, unknown> | undefined;
  if (lifePatch) {
    for (const key of ['pythonPath', 'locationDb', 'nearbyDb', 'stationCache']) {
      if (lifePatch[key] !== undefined && typeof lifePatch[key] !== 'string') {
        return `life.${key} 必须是字符串`;
      }
    }
    if (typeof lifePatch.pythonPath === 'string' && lifePatch.pythonPath.trim()) {
      if (!/^(?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?$/i.test(lifePatch.pythonPath.trim())) {
        return 'life.pythonPath 只能是 python / python3 / py 之类的解释器名（不允许路径或命令）';
      }
    }
    for (const key of ['locationDb', 'nearbyDb', 'stationCache']) {
      if (typeof lifePatch[key] === 'string' && /(^|[\\/])\.\.([\\/]|$)/.test(lifePatch[key] as string)) {
        return `life.${key} 不允许包含 .. 路径段`;
      }
    }
  }

  const cachePatch = p.cache as Record<string, unknown> | undefined;
  if (cachePatch?.ttlSec !== undefined) {
    const n = cachePatch.ttlSec;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
      return 'cache.ttlSec 必须是非负整数';
    }
  }

  const providers = p.providers as Record<string, unknown> | undefined;
  if (providers) {
    for (const [id, value] of Object.entries(providers)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return `providers.${id} 必须是对象`;
      }
      const enabled = (value as Record<string, unknown>).enabled;
      if (enabled !== undefined && typeof enabled !== 'boolean') {
        return `providers.${id}.enabled 必须是布尔值`;
      }
      const limit = (value as Record<string, unknown>).limit;
      if (limit !== undefined && limit !== null) {
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0) {
          return `providers.${id}.limit 必须是非负整数，或 null 表示用默认`;
        }
      }
      for (const key of ['limitDaily', 'limitMonthly'] as const) {
        const cap = (value as Record<string, unknown>)[key];
        if (cap !== undefined && cap !== null) {
          if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 0) {
            return `providers.${id}.${key} 必须是非负整数，或 null 表示不设`;
          }
        }
      }
      const proxy = (value as Record<string, unknown>).proxy;
      if (proxy !== undefined) {
        const ok =
          proxy === null ||
          proxy === 'cn' ||
          proxy === 'global' ||
          (typeof proxy === 'object' &&
            proxy !== null &&
            checkHttpUrl((proxy as Record<string, unknown>).proxy, `providers.${id}.proxy.proxy`) === null);
        if (!ok) {
          return `providers.${id}.proxy 只能是 cn / global / {"proxy":"http://..."}`;
        }
      }
    }
  }

  return null;
}

/** 生活服务状态：与引擎同样的 enabled / quota / quotaDef / health / 限额配置 + 官网配额计费元信息，供面板生活页渲染。 */
function buildLifeStatus(app: App) {
  const cfg = app.config();
  return LIFE_SERVICES.map((service) => {
    const meta = LIFE_QUOTAS[service];
    const id = meta.id;
    const pc = cfg.providers?.[id];
    const info = lifeQuotaFor(service, pc);
    const desc = LIFE_SOURCE_DESCRIPTORS.find((d) => d.service === service);
    const ui = LIFE_UI_META[service];
    const override = (pc ?? {}) as Record<string, unknown>;
    const keyProvider = LIFE_KEY_PROVIDER[service] ?? null;
    // 与当前服务共用同一把 key 的其它服务 id（高德：周边/定位/路线）；自定义上限仍按服务各自独立
    const sharedKeyWith = keyProvider
      ? LIFE_SERVICES.filter((s) => s !== service && LIFE_KEY_PROVIDER[s] === keyProvider).map(
          (s) => LIFE_SERVICE_ID[s],
        )
      : [];
    return {
      id,
      service,
      label: desc?.name ?? service,
      name: desc?.name ?? service,
      category: desc?.category ?? '',
      /** 衣食住行分类（供新控制台分组：nearby=food，其余=move） */
      domain: ui?.domain ?? 'move',
      enabled: pc?.enabled !== false,
      egress: 'cn',
      quota: app.ledger.snapshot(id, info.quota),
      quotaDef: info.quota,
      /** 官方默认额度（未叠加用户上限覆盖；面板输入框占位/官方免费额展示用） */
      officialQuota: { ...meta.baseQuota },
      health: app.health.snapshot(id),
      requiresKey: info.requiresKey,
      key_provider: keyProvider,
      /** 共用同一把 key 的其它服务（仅共享密钥；用量账本/上限仍按服务 id 独立） */
      sharedKeyWith,
      /** 环境变量/密钥名（新控制台「鉴权依赖」显示：AMAP_KEY / DIDI_MCP_KEY / none） */
      auth: info.requiresKey ? (ui?.auth ?? 'none') : 'none',
      hasKey: lifeKeyConfigured(service, cfg),
      config: {
        ...(pc?.enabled === false ? { enabled: false } : {}),
        ...(typeof pc?.limitDaily === 'number' ? { limitDaily: pc.limitDaily } : {}),
        ...(typeof pc?.limitMonthly === 'number' ? { limitMonthly: pc.limitMonthly } : {}),
      },
      /** 用户自定义上限覆盖项（null/缺省=官方默认） */
      quotaOverride: {
        ...(typeof override.limit === 'number' ? { limit: override.limit } : {}),
        ...(typeof override.limitDaily === 'number' ? { limitDaily: override.limitDaily } : {}),
        ...(typeof override.limitMonthly === 'number' ? { limitMonthly: override.limitMonthly } : {}),
      },
      /** 月次数上限展示值：优先用户 limitMonthly/limit，其次官方 limitMonthly/freeDaily */
      limitMonth:
        typeof override.limitMonthly === 'number'
          ? override.limitMonthly
          : typeof override.limit === 'number'
            ? override.limit
            : (info.quota.limitMonthly ?? info.freeDaily ?? null),
      params: ui?.params ?? '',
      sample: ui?.sample ?? '',
      latencyMs: 0,
      pricing: {
        ...(info.freeDaily !== undefined ? { freeDaily: info.freeDaily } : {}),
        ...(info.unitPriceCny !== undefined ? { unitPriceCny: info.unitPriceCny } : {}),
        officialSource: info.officialSource,
        pricingNote: info.pricingNote,
      },
      notes: desc?.notes ?? '',
    };
  });
}

/** 把额度计费类型映射成控制台显示用的计费档。 */
function billingOf(quota: { kind?: string } | undefined): string {
  const kind = quota?.kind;
  return kind === 'monthly' || kind === 'one-time' || kind === 'paid' ? kind : 'free';
}

async function buildStatus(app: App): Promise<unknown> {
  const cfg = app.config();
  const net = await app.network(true);
  // 测试替身可能没有 metrics/cache：状态接口仍要返回 200，缺的统计给零值
  const metricsSnap = app.metrics?.snapshot?.() ?? {
    since: new Date().toISOString(),
    uptimeSec: 0,
    searches: { total: 0, degraded: 0, cached: 0, coalesced: 0 },
    skips: {},
    providers: {},
  };
  const probeInfo = getProbeInfo();
  const providers = app.providers().map((rt) => {
    const p = rt.provider;
    const health = app.health.snapshot(p.id);
    const m = metricsSnap.providers[p.id];
    const pc = (cfg.providers[p.id] ?? {}) as Record<string, unknown>;
    const healthStatus = !rt.enabled
      ? 'paused'
      : health.coolForMs > 0
        ? 'cooldown'
        : health.lastError || health.failures > 0
          ? 'degraded'
          : 'healthy';
    const successRate =
      m && m.attempts > 0 ? Math.round((m.ok / m.attempts) * 1000) / 10 : null;
    const subMatch = /^(freesearch-(?:cn|global))-/.exec(p.id);
    return {
      id: p.id,
      label: p.label,
      enabled: rt.enabled,
      lang: p.lang,
      // 自定义代理 URL 可能带 user:pass；面板会直接渲染这一格
      egress:
        typeof p.egress === 'string' ? p.egress : { proxy: redactProxyUrl(p.egress.proxy) },
      quota: app.ledger.snapshot(p.id, p.quota),
      quotaDef: p.quota,
      /** 适配器内置的官方免费/计费额度（未被用户 limit 覆盖） */
      officialQuota: rt.officialQuota ?? p.quota ?? { kind: 'free' },
      /** 官网：FreeSearch 子引擎用来源站，其它引擎用适配器的 signup 控制台地址 */
      ...((FREE_WEBSITE[p.id] || p.signup) ? { website: FREE_WEBSITE[p.id] || p.signup } : {}),
      /** 官方免费额度的具体文案（覆盖 free 类的通用「免费额度（官网）」） */
      ...(OFFICIAL_QUOTA_LABEL[p.id] ? { officialQuotaLabel: OFFICIAL_QUOTA_LABEL[p.id] } : {}),
      /** 用户自定义次数上限覆盖（来自配置 providers.<id>.limit*） */
      quotaOverride: {
        ...(typeof pc.limit === 'number' ? { limit: pc.limit } : {}),
        ...(typeof pc.limitDaily === 'number' ? { limitDaily: pc.limitDaily } : {}),
        ...(typeof pc.limitMonthly === 'number' ? { limitMonthly: pc.limitMonthly } : {}),
      },
      health,
      healthStatus,
      requiresKey: p.requiresKey,
      hasKey: Boolean(rt.key) || (rt.keys?.length ?? 0) > 0,
      /** 只回掩码，绝不回完整 key；多 key 池显示首个并带数量 */
      keyMasked: maskKey(rt.key ?? rt.keys?.[0]),
      keysCount: rt.keys?.length ?? (rt.key ? 1 : 0),
      // 面板要据此决定「测一下」是否禁用：keyless 引擎没有 key 也能测
      keyless: p.keyless !== undefined,
      keylessMode:
        p.keyless === undefined
          ? 'off'
          : pc.keyless === 'off' || pc.keyless === 'only'
            ? pc.keyless
            : 'auto',
      keyMode: rt.keyMode,
      priority: p.priority,
      trust: p.trust,
      billing: billingOf(p.quota),
      latencyMs: m?.latency.avg ?? 0,
      successRate,
      attempts: m?.attempts ?? 0,
      ok: m?.ok ?? 0,
      failed: m?.failed ?? 0,
      signup: p.signup,
      details: p.details,
      ...(subMatch?.[1] ? { parent: subMatch[1] } : {}),
      // 只回面板真正要用的字段。rt.config 是展开过 ${ENV} 的整份 provider 配置，
      // 里面带着明文 key——整份吐出去等于把 key 广播给任何能打到这个端口的东西
      config: {
        ...(typeof rt.config.limit === 'number' ? { limit: rt.config.limit } : {}),
        ...(typeof rt.config.limitDaily === 'number' ? { limitDaily: rt.config.limitDaily } : {}),
        ...(typeof rt.config.limitMonthly === 'number' ? { limitMonthly: rt.config.limitMonthly } : {}),
      },
    };
  });

  const routingCfg = cfg.routing ?? DEFAULT_CONFIG.routing;
  const cacheStats = app.cache?.stats
    ? app.cache.stats()
    : { ttlSec: 0, enabled: false, entries: 0, bytes: 0, hits: 0, misses: 0 };
  const lookupTotal = cacheStats.hits + cacheStats.misses;
  const cacheHitRate =
    lookupTotal > 0 ? Math.round((cacheStats.hits / lookupTotal) * 1000) / 10 : 0;
  return {
    gateway: { online: true, version: APP_VERSION, uptimeSec: metricsSnap.uptimeSec },
    network: {
      ...redactedNetwork(net),
      mode: cfg.network.mode,
      proxyUrl: redactProxyUrl(cfg.network.proxyUrl).replace(/\/$/, ''),
      probe: probeInfo
        ? {
            direct: {
              url: redactProxyUrl(probeInfo.direct.url),
              ok: probeInfo.direct.ok,
              latencyMs: probeInfo.direct.latencyMs,
            },
            proxy: {
              url: redactProxyUrl(probeInfo.proxy.url),
              ok: probeInfo.proxy.ok,
              latencyMs: probeInfo.proxy.latencyMs,
            },
          }
        : {
            direct: { url: redactProxyUrl(cfg.network.probe.direct), ok: net.direct, latencyMs: 0 },
            proxy: { url: redactProxyUrl(cfg.network.probe.proxy), ok: net.proxy, latencyMs: 0 },
          },
    },
    policy: cfg.policy,
    networkMode: cfg.network.mode,
    cache: { ...cacheStats, hitRate: cacheHitRate },
    // 面板「搜索偏好」区需要：社区意图/禁用平台开关
    community: cfg.community ?? DEFAULT_CONFIG.community,
    lifeConfig: cfg.life ?? DEFAULT_CONFIG.life,
    // 官方额度刷新规则 / 下次刷新时间 / 待核对提醒（与本地账本的月窗口分开）
    quotaWatch: app.quotaWatch?.snapshot() ?? {
      generatedAt: new Date().toISOString(),
      entries: [],
      reminders: [],
    },
    // 浏览器能力层与源层目录（面板概览/源目录分组使用）
    browser: detectBrowserCapabilities(),
    layers: listLayers(),
    // 面板「搜索偏好」区需要：权重预设清单、当前预设/自定义权重、默认优先引擎
    routing: {
      weightPreset: routingCfg.weightPreset ?? 'balanced',
      mergeWeights: routingCfg.mergeWeights,
      effectiveWeights: effectiveRoutingWeights(routingCfg),
      prefer: routingCfg.prefer ?? [],
      weightPresets: presetList(),
      secondaryPick: routingCfg.secondaryPick ?? DEFAULT_CONFIG.routing.secondaryPick,
    },
    spentToday: app.ledger.dailySpentCny(),
    spentMonth: app.ledger.monthSpentCny(),
    spentTotal: app.ledger.totalSpentCny(),
    budgetExhausted: app.ledger.budgetExhausted(),
    config: { path: app.loaded().path, exists: app.loaded().exists },
    providers,
    life: buildLifeStatus(app),
    instances: [],
    endpoint: {
      // 绑 0.0.0.0 / :: 时 host 本身不能拿去连，给客户端一个真实可用地址
      url: `http://${clientHost(cfg.server.host)}:${cfg.server.port}/mcp`,
      authRequired: Boolean(cfg.server.authToken),
      // stdio 客户端要的是绝对路径，直接从当前 dist 位置反推，面板上的片段才是能直接贴的
      stdioArgs: [join(PANEL_DIR, '..', 'dist', 'main.js'), '--stdio'],
      // 用当前跑着服务的那个 node：GUI 客户端（不继承 shell 的 PATH）里
      // 直接写 "node" 经常 spawn 不起来
      nodePath: process.execPath,
    },
  };
}

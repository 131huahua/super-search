import { Agent, fetch as undiciFetch } from 'undici';
import { assertSafeUrl, guardedLookup } from './guard.js';
import { extractReadable } from './extract.js';
import { jinaTitle, singleParagraph, stripJinaPreamble } from './text.js';
import { dispatcherFor } from '../../../core/proxy.js';
import { isAbortError, ProviderError } from '../../../core/errors.js';
import type { Egress, NetworkState } from '../../../core/route.js';
import type { FetchedPage } from '../providers/types.js';

export type FetchMode = 'markdown' | 'text' | 'links';

export interface FetchOptions {
  mode: FetchMode;
  maxChars: number;
  proxyUrl: string;
  net: NetworkState;
  timeoutMs: number;
  jinaKey?: string;
}

const MAX_REDIRECTS = 5;
const MAX_BYTES = 5 * 1024 * 1024;

// 直连抓取走这个 agent：它的 lookup 会在建连时再校验一次地址，
// 关掉「校验时解析一次、建连时再解析一次」之间的 rebinding 窗口
let directAgent: Agent | null = null;
function directDispatcher(): Agent {
  directAgent ??= new Agent({ connect: { lookup: guardedLookup as never } });
  return directAgent;
}

const CN_HOSTS = [
  'baidu.com',
  'zhihu.com',
  'bilibili.com',
  'qq.com',
  'weixin.qq.com',
  '163.com',
  'sina.com.cn',
  'sohu.com',
  'jd.com',
  'taobao.com',
  'tmall.com',
  'csdn.net',
  'juejin.cn',
  '36kr.com',
  'douban.com',
  'weibo.com',
  'xiaohongshu.com',
  'douyin.com',
  'aliyun.com',
  'tencent.com',
];

/** 国内站点直连，其余按代理可用性决定出口。 */
export function egressForUrl(rawUrl: string, net: NetworkState): Egress {
  let host = '';
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return net.proxy ? 'global' : 'cn';
  }
  const isCn =
    host.endsWith('.cn') ||
    CN_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  // 国内站默认直连，但直连本身不可达（proxy-only / 断网探活失败）时必须改走代理，
  // 否则 super_fetch 抓任何 .cn 域名都会因为「选了死掉的直连腿」而失败
  if (isCn) return net.direct || !net.proxy ? 'cn' : 'global';
  return net.proxy ? 'global' : 'cn';
}

interface RawResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
}

/**
 * 边读边数，超限立刻掐断。
 * 先 arrayBuffer() 再比长度等于没有上限：对方分块传输、不给 Content-Length，
 * 就能在超时窗口里一路灌到内存耗尽，把这个常驻进程直接打掉。
 */
async function readCapped(res: RawResponse, limit: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => {});
    throw new ProviderError('transient', '响应体过大');
  }
  if (!res.body) return new Uint8Array(0);

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new ProviderError('transient', '响应体过大');
    }
    chunks.push(value);
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * 读响应体并归一化异常。
 * 输入：响应对象；输出：字节数组。
 * 为什么单独包一层：readCapped 的异常会从 fetchPage 裸穿出去，上层拿不到类别。
 */
async function readBody(res: RawResponse): Promise<Uint8Array> {
  try {
    return await readCapped(res, MAX_BYTES);
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (isAbortError(err)) throw new ProviderError('transient', '抓取超时');
    throw new ProviderError(
      'network',
      `读取响应失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function safeGet(
  rawUrl: string,
  opts: FetchOptions,
  deadline: number,
): Promise<{ res: RawResponse; finalUrl: string }> {
  let current = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    // 整体预算：每一跳都吃同一份 deadline，跳转链不会把总耗时放大成 N 倍
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ProviderError('transient', '抓取超时');

    // 出口要先算出来：走代理时真正解析域名的是代理，本地解析失败不该拦
    const egress = egressForUrl(current, opts.net);
    // 每一跳都重新解析并校验，防 DNS rebinding。
    // 解析本身也要吃进整体预算：DNS/VPN/TUN 黑洞时 getaddrinfo 可能挂几十秒，
    // 没有上限的话 super_fetch 会远超 timeoutMs
    const safe = await withTimeout(
      assertSafeUrl(current, { allowUnresolved: egress !== 'cn' }),
      remaining,
      '抓取超时',
    );

    let res: RawResponse;
    try {
      res = (await undiciFetch(safe, {
        dispatcher: egress === 'cn' ? directDispatcher() : dispatcherFor(egress, opts.proxyUrl),
        signal: AbortSignal.timeout(Math.max(500, remaining)),
        redirect: 'manual',
        headers: {
          'user-agent':
            'Mozilla/5.0 (compatible; super-search/0.1; +https://github.com/)',
          accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      })) as unknown as RawResponse;
    } catch (err) {
      // undici 的原始异常（TypeError: fetch failed / TimeoutError）对上层没有类别，
      // 统一包成 ProviderError，/api/fetch 才能给出可读原因
      if (isAbortError(err)) throw new ProviderError('transient', '抓取超时');
      throw new ProviderError(
        'network',
        `抓取失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      // 不排空响应体，undici 就收不回这条连接；跳转链一长连接池会被占满
      await res.body?.cancel().catch(() => {});
      if (!location) throw new ProviderError('bad_request', '重定向缺少 Location');
      try {
        current = new URL(location, safe).toString();
      } catch {
        // Location 是服务器可控的；畸形值不能让原生 TypeError 穿透
        throw new ProviderError('bad_request', `重定向 Location 非法：${location.slice(0, 120)}`);
      }
      continue;
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new ProviderError('network', `抓取失败 HTTP ${res.status}: ${safe.toString()}`);
    }
    return { res, finalUrl: safe.toString() };
  }

  throw new ProviderError('bad_request', '重定向次数过多');
}

/**
 * 字符集探测顺序：BOM > HTTP 头 > `<meta charset>`。
 * 中文站很常见的一种坏法是响应头不带 charset、只在页面里声明 GBK，
 * 那种页面按 UTF-8 解出来全是乱码，还会连累「正文太短」的判断去做 Jina 回退。
 */
function sniffCharset(bytes: Uint8Array, contentType: string | null): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';

  const fromHeader = contentType?.match(/charset=["']?([\w-]+)/i)?.[1]?.toLowerCase();
  if (fromHeader) return fromHeader;

  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
  return head.match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1]?.toLowerCase();
}

function decode(bytes: Uint8Array, contentType: string | null): string {
  const charset = sniffCharset(bytes, contentType);
  try {
    return new TextDecoder(charset ?? 'utf-8', { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

const TRUNCATE_SUFFIX = '\n\n…（已截断）';

/** 输出长度必须 ≤ maxChars：截断标记占用预算内的额度，而不是超出去 12 个字符 */
function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, maxChars - TRUNCATE_SUFFIX.length);
  return `${text.slice(0, keep)}${TRUNCATE_SUFFIX}`;
}

/** Promise 级超时：DNS 解析这类底层调用不认 AbortSignal 时，靠它守住整体预算 */
async function withTimeout<T>(task: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ProviderError('transient', message)), Math.max(1, ms));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 二进制类型不能按 UTF-8 解码：那会得到满屏 U+FFFD，再原样当成正文返回。
 * 只拦明确是二进制的类型，JSON / 纯文本 / XML 都还按文本处理。
 */
function isBinaryContentType(contentType: string): boolean {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!type) return false;
  if (/^(?:image|audio|video|font)\//.test(type)) return true;
  return /^application\/(?:pdf|zip|x-zip(?:-compressed)?|gzip|x-gzip|octet-stream|epub\+zip)$/.test(
    type,
  );
}

async function viaJinaReader(
  url: string,
  opts: FetchOptions,
  deadline: number,
): Promise<string | null> {
  try {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const egress: Egress = opts.net.proxy ? 'global' : 'cn';
    const headers: Record<string, string> = { accept: 'text/plain' };
    if (opts.jinaKey) headers.authorization = `Bearer ${opts.jinaKey}`;

    const res = (await undiciFetch(`https://r.jina.ai/${url}`, {
      dispatcher: dispatcherFor(egress, opts.proxyUrl),
      signal: AbortSignal.timeout(Math.max(500, remaining)),
      headers,
    })) as unknown as RawResponse;

    if (!res.ok) {
      // 不 cancel 的话这条连接不会归还连接池（dispatcher 是全局共享的）
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const text = decode(await readBody(res), res.headers.get('content-type'));
    // 2xx 不等于「拿到了正文」：限流/错误页同样是 2xx。成功响应的固定标记是
    // `Markdown Content:`，没有它就别拿这段文本去和 Readability 比长度
    if (!/Markdown Content:/i.test(text)) return null;
    return text.trim() || null;
  } catch {
    return null;
  }
}

export async function fetchPage(rawUrl: string, opts: FetchOptions): Promise<FetchedPage> {
  // 整次抓取（重定向 + 响应体 + Jina 回退）共享一份预算
  const deadline = Date.now() + opts.timeoutMs;
  const { res, finalUrl } = await safeGet(rawUrl, opts, deadline);
  const contentType = res.headers.get('content-type') ?? '';
  const buffer = await readBody(res);

  // content-type 缺失时按内容嗅探：否则整页 HTML 会走「纯文本」分支，
  // 把 <script>/<style> 原样塞给模型
  if (isBinaryContentType(contentType)) {
    throw new ProviderError('bad_request', `不支持抓取二进制内容（${contentType.split(';')[0]}）`);
  }
  const sniffedHtml = !contentType && decode(buffer, null).trimStart().startsWith('<');
  const isHtml = contentType.includes('html') || contentType.includes('xml') || sniffedHtml;
  const raw = decode(buffer, contentType);

  if (!isHtml) {
    const text = raw.trim();
    if (opts.mode === 'links') {
      return { url: finalUrl, text: '', links: [], via: 'plain-text' };
    }
    const shaped = opts.mode === 'text' ? singleParagraph(text) : text;
    return { url: finalUrl, text: truncate(shaped, opts.maxChars), via: 'plain-text' };
  }

  const extracted = extractReadable(raw, finalUrl, { markdown: opts.mode === 'markdown' });

  // links 模式只需要链接；Jina 分支产出的仍是同一份 links，纯属白跑一趟
  if (opts.mode !== 'links' && extracted.text.length < 200) {
    const jina = await viaJinaReader(finalUrl, opts, deadline);
    // 先剥掉 Jina 自己的 Title/URL Source 头，再比长度：
    // 不剥的话那段元信息会让 Jina 在任何页面上都"更长"，比较失去意义
    const jinaBody = jina ? stripJinaPreamble(jina) : '';
    if (jinaBody.length > extracted.text.length) {
      // 返回的是 Jina 抓到的正文，标题优先用它头里的 Title（SPA 壳页 <title> 常是
      // 「加载中…」这类占位）；Jina 没给 Title 时再退回 Readability 抽到的标题
      const title = (jina ? jinaTitle(jina) : undefined) ?? extracted.title;
      return {
        url: finalUrl,
        ...(title ? { title } : {}),
        text:
          opts.mode === 'text'
            ? truncate(singleParagraph(jinaBody), opts.maxChars)
            : truncate(jinaBody, opts.maxChars),
        links: extracted.links,
        via: 'jina-reader',
      };
    }
  }

  if (opts.mode === 'links') {
    return {
      url: finalUrl,
      ...(extracted.title ? { title: extracted.title } : {}),
      text: truncate(formatLinks(extracted.links), opts.maxChars),
      links: extracted.links,
      via: extracted.via,
    };
  }

  const text = opts.mode === 'markdown' ? extracted.text : singleParagraph(extracted.text);

  return {
    url: finalUrl,
    ...(extracted.title ? { title: extracted.title } : {}),
    text: truncate(text, opts.maxChars),
    links: extracted.links,
    via: extracted.via,
  };
}

function formatLinks(links: { text: string; href: string }[]): string {
  if (links.length === 0) return '（本页没有可提取的链接）';
  return links.map((l) => `- [${l.text || l.href}](${l.href})`).join('\n');
}

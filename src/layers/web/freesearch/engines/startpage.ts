/**
 * Startpage 免费引擎：先取首页表单里的 sc token，再 POST /sp/search，解析 result-link 卡片。
 * 输入：FreeEngineCtx；输出：FreeHit[]；遇 Anubis/验证码页抛 ProviderError('rate_limit')。
 * 为什么先取 token：Startpage 的搜索表单必须带一次性 sc 值，直接拼 q 参数会被拒。
 */
import { ProviderError } from '../../../../core/errors.js';
import type { FreeEngine, FreeEngineCtx, FreeHit } from '../types.js';
import { attrOf, htmlHeaders, parseDoc, parseGenericAnchors, textOf } from '../utils.js';

const BASE = 'https://www.startpage.com';
const TOKEN_TTL_MS = 30 * 60 * 1000;
/**
 * 判断是不是 Startpage 的验证/挑战页。输入 HTML；输出布尔值。
 * 为什么不直接用 detectChallenge 扫全文：正常首页的脚本里也带 Anubis 字样，
 * 扫全文会误判；这里只认标题、/sp/captcha 与明确的拦截文案。
 */
function isChallenge(html: string): boolean {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').toLowerCase();
  if (/verif|captcha|attention required|security check/.test(title)) return true;
  if (html.includes('/sp/captcha') || /anubis could not load/i.test(html)) return true;
  return /verify you are human|human verification|security check/i.test(html);
}

let cachedToken: { value: string; at: number } | null = null;

/** 测试用：清空内存里的 sc token 缓存。输入无；输出无。 */
export function resetStartpageTokenCache(): void {
  cachedToken = null;
}

/** 从首页 HTML 提取 sc token。输入 HTML；输出 token 或空串（兼容属性顺序不同的两种写法）。 */
function extractSc(html: string): string {
  const doc = parseDoc(html);
  const inputs = doc.querySelectorAll('form[action="/sp/search"] input[name="sc"], input[name="sc"]');
  for (let i = 0; i < inputs.length; i += 1) {
    const v = attrOf(inputs[i], 'value');
    if (v) return v;
  }
  return '';
}

/** 取首页 sc token（内存缓存 30 分钟）。输入 ctx；输出 token；拿不到抛 rate_limit。 */
async function getToken(ctx: FreeEngineCtx): Promise<string> {
  if (cachedToken && Date.now() - cachedToken.at < TOKEN_TTL_MS) return cachedToken.value;
  const res = await ctx.http(`${BASE}/`, { method: 'GET', headers: htmlHeaders(ctx.lang) });
  const html = await res.text();
  if (!res.ok) throw new ProviderError('network', `startpage: 取 token HTTP ${res.status}`);
  if (isChallenge(html)) throw new ProviderError('rate_limit', 'startpage: 首页命中验证页');
  const token = extractSc(html);
  if (!token) throw new ProviderError('schema', 'startpage: 首页未找到 sc token');
  cachedToken = { value: token, at: Date.now() };
  return token;
}

/** 解析结果页锚点：跳过 /clev 等站内跟踪链接；摘要取链接后面的 p.description。输入 HTML；输出 FreeHit[]。 */
function parseResults(html: string, limit: number): FreeHit[] {
  const doc = parseDoc(html);
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  const links = doc.querySelectorAll('a.result-title.result-link, a.result-link');
  for (let i = 0; i < links.length && out.length < limit; i += 1) {
    const a = links[i]!;
    const href = attrOf(a, 'href');
    if (!/^https?:\/\//i.test(href) || seen.has(href)) continue;
    const title = textOf(a.querySelector('h2')) || textOf(a);
    if (!title) continue;
    // 摘要一般紧跟在锚点后面；结构偶尔包了一层，向下找 3 个兄弟节点足够
    let sib = a.nextElementSibling ?? null;
    let snippet = '';
    for (let step = 0; step < 3 && sib; step += 1) {
      if (/description/.test(attrOf(sib, 'class'))) {
        snippet = textOf(sib);
        break;
      }
      sib = sib.nextElementSibling ?? null;
    }
    seen.add(href);
    out.push({ title, url: href, snippet });
  }
  return out;
}

async function search(ctx: FreeEngineCtx): Promise<FreeHit[]> {
  const headers = htmlHeaders('en');
  const token = await getToken(ctx);
  const form = new URLSearchParams({
    query: ctx.query,
    cat: 'web',
    t: 'device',
    sc: token,
    abp: '1',
    abd: '1',
    abe: '1',
  });
  const post = async (body: string, referer: string): Promise<string> => {
    const res = await ctx.http(`${BASE}/sp/search`, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: BASE,
        Referer: referer,
      },
      body,
    });
    const html = await res.text();
    if (!res.ok) throw new ProviderError('network', `startpage: HTTP ${res.status}`);
    return html;
  };
  let html = await post(form.toString(), `${BASE}/`);
  // 新会话偶尔先返回一个带 sgt 的中间表单，跟着提交一次才给结果页
  const interstitial = html.match(/var data = (\{[\s\S]*?\});/);
  if (interstitial) {
    try {
      const payload = JSON.parse(interstitial[1]!) as Record<string, unknown>;
      if (typeof payload.query === 'string' && typeof payload.sgt === 'string') {
        const follow: Record<string, string> = {};
        for (const [k, v] of Object.entries(payload)) if (typeof v === 'string') follow[k] = v;
        html = await post(new URLSearchParams(follow).toString(), `${BASE}/sp/search`);
      }
    } catch {
      // 中间表单解析失败就按当前页面继续判断
    }
  }
  if (isChallenge(html)) throw new ProviderError('rate_limit', 'startpage: 命中验证页');
  const hits = parseResults(html, ctx.limit);
  if (hits.length > 0) return hits;
  return parseGenericAnchors(html, { ignoreHosts: ['startpage.com'], origin: BASE, limit: ctx.limit });
}

export const startpageEngine: FreeEngine = { id: 'startpage', label: 'Startpage', lang: 'both', search };

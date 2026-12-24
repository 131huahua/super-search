/**
 * DuckDuckGo 免费引擎：优先 lite 端点、失败再试 html 端点；解析结果链接与摘要。
 * 输入：FreeEngineCtx；输出：FreeHit[]；被 bot 挑战拦截时抛 ProviderError('rate_limit')。
 */
import { ProviderError } from '../../../../core/errors.js';
import type { FreeEngine, FreeEngineCtx, FreeHit } from '../types.js';
import { attrOf, browserRenderIfAvailable, decodeDuckUrl, detectChallenge, parseDoc, textOf } from '../utils.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';
const CHALLENGE = ['bots use duckduckgo', 'complete the following challenge', 'captcha'];
/** 时间粗档映射到 DuckDuckGo 的 df 参数（d/w/m/y）。 */
const DF: Record<string, string> = { day: 'd', week: 'w', month: 'm', year: 'y' };

function parseLite(html: string, limit: number): FreeHit[] {
  const doc = parseDoc(html);
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  const links = doc.querySelectorAll('a.result-link');
  const snippets = doc.querySelectorAll('.result-snippet');
  for (let i = 0; i < links.length && out.length < limit; i += 1) {
    const a = links[i]!;
    const url = decodeDuckUrl(attrOf(a, 'href'));
    const title = textOf(a);
    if (!url || !title || seen.has(url)) continue;
    const snippet = textOf(snippets[i] ?? null);
    seen.add(url);
    out.push({ title, url, snippet });
  }
  return out;
}

function parseHtml(html: string, limit: number): FreeHit[] {
  const doc = parseDoc(html);
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  const cards = doc.querySelectorAll('div.result');
  for (let i = 0; i < cards.length && out.length < limit; i += 1) {
    const card = cards[i]!;
    if (/\bresult--ad\b/.test(attrOf(card, 'class'))) continue;
    const a = card.querySelector('a.result__a');
    const url = decodeDuckUrl(attrOf(a, 'href'));
    const title = textOf(a);
    if (!url || !title || seen.has(url)) continue;
    const snippet = textOf(card.querySelector('.result__snippet'));
    seen.add(url);
    out.push({ title, url, snippet });
  }
  return out;
}

async function search(ctx: FreeEngineCtx): Promise<FreeHit[]> {
  const headers = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': ctx.lang === 'zh' ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'en-US,en;q=0.9',
    Referer: 'https://duckduckgo.com/',
  };
  // 1) lite 端点（GET）
  const df = ctx.freshness ? DF[ctx.freshness] : undefined;
  const liteUrl = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(ctx.query)}${df ? `&df=${df}` : ''}`;
  try {
    const res = await ctx.http(liteUrl, { method: 'GET', headers });
    const html = await res.text();
    if (res.ok) {
      const hits = parseLite(html, ctx.limit);
      if (hits.length > 0) return hits;
      if (detectChallenge(html, CHALLENGE)) {
        // 落到下面继续试 html 端点
      } else if (!detectChallenge(html, CHALLENGE)) {
        // 正常页面但 0 条：可能是无结果，直接返回空
        if (!/challenge|captcha/i.test(html)) return [];
      }
    }
  } catch {
    // 换 html 端点再试
  }
  // 2) html 端点（POST 表单）
  const res = await ctx.http('https://html.duckduckgo.com/html/', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ q: ctx.query, ...(df ? { df } : {}) }).toString(),
  });
  let html = await res.text();
  if (!res.ok && ctx.browser) {
    // 403 在部分出口很常见：交给浏览器渲染一次（仍受当前出口约束）
    const rendered = await browserRenderIfAvailable(ctx, `https://html.duckduckgo.com/html/?q=${encodeURIComponent(ctx.query)}`, 3000);
    if (rendered) html = rendered;
  }
  if (!res.ok && !(ctx.browser && html)) throw new ProviderError('network', `duckduckgo: HTTP ${res.status}`);
  const hits = parseHtml(html, ctx.limit);
  if (hits.length > 0) return hits;
  const hit = detectChallenge(html, CHALLENGE);
  if (hit) throw new ProviderError('rate_limit', `duckduckgo: 命中 bot 验证页（${hit}）`);
  return [];
}

export const duckduckgoEngine: FreeEngine = {
  id: 'duckduckgo',
  label: 'DuckDuckGo',
  lang: 'both',
  search,
};

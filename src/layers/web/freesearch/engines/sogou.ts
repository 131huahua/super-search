/**
 * 搜狗免费 HTML 引擎：抓取 sogou.com/web 搜索结果页，解析 vrwrap/rb/result 卡片并还原跳转链接。
 * 输入：FreeEngineCtx；输出：FreeHit[]；验证码/反爬页抛 ProviderError('rate_limit')。
 */
import { ProviderError } from '../../../../core/errors.js';
import type { FreeEngine, FreeEngineCtx, FreeHit } from '../types.js';
import { attrOf, browserRenderIfAvailable, detectChallenge, htmlHeaders, parseDoc, parseGenericAnchors, textOf } from '../utils.js';

const CHALLENGE = ['antispider', '请输入验证码', '访问过于频繁', '搜狗搜索验证', 'captcha'];

function resolveSogouUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const abs = new URL(trimmed, 'https://www.sogou.com/web');
    const target = abs.searchParams.get('url') || abs.searchParams.get('u') || abs.searchParams.get('link');
    if (target && /^https?:\/\//i.test(target)) return target;
    if (abs.protocol === 'http:' || abs.protocol === 'https:') return abs.toString();
  } catch {
    return '';
  }
  return '';
}

async function search(ctx: FreeEngineCtx): Promise<FreeHit[]> {
  const url = `https://www.sogou.com/web?query=${encodeURIComponent(ctx.query)}&page=1&ie=utf8`;
  const res = await ctx.http(url, {
    method: 'GET',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Referer: 'https://www.sogou.com/',
    },
  });
  let html = await res.text();
  if (!res.ok) throw new ProviderError('network', `sogou: HTTP ${res.status}`);
  if (detectChallenge(html, CHALLENGE) && ctx.browser) {
    const rendered = await browserRenderIfAvailable(ctx, url, 3000);
    if (rendered) html = rendered;
  }
  const doc = parseDoc(html);
  const titleTag = textOf(doc.querySelector('title'));
  if (/搜狗搜索验证|验证码/.test(titleTag)) throw new ProviderError('rate_limit', `sogou: 命中验证页（${titleTag}）`);
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  const cards = doc.querySelectorAll('#main .vrwrap, #main .rb, #main .result, #results .vrwrap, .results .vrwrap, .results .rb');
  for (let i = 0; i < cards.length && out.length < ctx.limit; i += 1) {
    const card = cards[i]!;
    const link = card.querySelector('h3 a[href], h2 a[href], .vr-title a[href], .pt a[href]') ?? card.querySelector('a[href]');
    const href = resolveSogouUrl(attrOf(link, 'href'));
    const title = textOf(link);
    if (!title || !href || seen.has(href)) continue;
    const snippetRaw =
      textOf(card.querySelector('.str_info')) ||
      textOf(card.querySelector('.ft')) ||
      textOf(card.querySelector('.text-layout')) ||
      textOf(card.querySelector('.fz-mid')) ||
      textOf(card.querySelector('p'));
    seen.add(href);
    out.push({ title, url: href, snippet: snippetRaw });
  }
  if (out.length === 0) {
    const hit = detectChallenge(html, CHALLENGE);
    if (hit) throw new ProviderError('rate_limit', `sogou: 命中验证页（${hit}）`);
    return parseGenericAnchors(html, { ignoreHosts: ['sogou.com', 'sogoucdn.com'], origin: 'https://www.sogou.com', limit: ctx.limit });
  }
  return out;
}

export const sogouEngine: FreeEngine = { id: 'sogou', label: '搜狗', lang: 'zh', search };

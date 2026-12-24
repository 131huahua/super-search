/**
 * 微信文章免费引擎（搜狗微信搜索）：抓 wx.sogou.com/weixin?type=2 解析公众号文章。
 * 输入：FreeEngineCtx；输出：FreeHit[]；反爬页抛 ProviderError('rate_limit')。
 * 为什么不预解 /link 跳转：它是单次签名，提前访问会烧掉 token 并把用户挡在反爬页外，保留原链。
 */
import { ProviderError } from '../../../../core/errors.js';
import type { FreeEngine, FreeEngineCtx, FreeHit } from '../types.js';
import { attrOf, browserRenderIfAvailable, detectChallenge, htmlHeaders, parseDoc, parseGenericAnchors, textOf } from '../utils.js';

const CHALLENGE = ['antispider', '请输入验证码', '访问过于频繁', '搜狗搜索验证', 'captcha'];

async function search(ctx: FreeEngineCtx): Promise<FreeHit[]> {
  const url = `https://wx.sogou.com/weixin?type=2&query=${encodeURIComponent(ctx.query)}`;
  const res = await ctx.http(url, { method: 'GET', headers: { ...htmlHeaders('zh'), Referer: 'https://weixin.sogou.com/' } });
  let html = await res.text();
  if (!res.ok) throw new ProviderError('network', `wechat: HTTP ${res.status}`);
  // 实测 wx.sogou.com 在无浏览器 cookie 时直接回 200 + 空正文；有浏览器能力时先渲染一次再判断
  if ((html.trim() === '' || detectChallenge(html, CHALLENGE)) && ctx.browser) {
    const rendered = await browserRenderIfAvailable(ctx, url, 3500);
    if (rendered) html = rendered;
  }
  if (html.trim() === '') throw new ProviderError('rate_limit', 'wechat: 返回空正文（被反爬拦截，需要浏览器 cookie）');
  if (detectChallenge(html, CHALLENGE)) throw new ProviderError('rate_limit', `wechat: 命中验证页`);
  const doc = parseDoc(html);
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  const cards = doc.querySelectorAll('li[id^="sogou_vr_11002601_box"], .news-list li, .news-box li');
  for (let i = 0; i < cards.length && out.length < ctx.limit; i += 1) {
    const card = cards[i]!;
    const link = card.querySelector('h3 a[href]') ?? card.querySelector('a[href]');
    if (!link) continue;
    let href = attrOf(link, 'href');
    if (href.startsWith('/')) href = `https://weixin.sogou.com${href}`;
    if (!/^https?:\/\//i.test(href)) continue;
    const title = textOf(link.querySelector('h3')) || textOf(link);
    if (!title || seen.has(href)) continue;
    const snippet =
      textOf(card.querySelector('p.txt-info')) ||
      textOf(card.querySelector('.txt-info')) ||
      textOf(card.querySelector('p'));
    seen.add(href);
    out.push({ title, url: href, snippet });
  }
  if (out.length > 0) return out;
  // 老版页面直接给 mp.weixin.qq.com 绝对链接
  const fallback = parseGenericAnchors(html, { ignoreHosts: ['sogou.com', 'sogoucdn.com'], origin: 'https://weixin.sogou.com', limit: ctx.limit });
  return fallback.filter((h) => /mp\.weixin\.qq\.com$|weixin\.sogou\.com$/i.test(new URL(h.url).hostname));
}

export const wechatEngine: FreeEngine = { id: 'wechat', label: '微信文章（搜狗）', lang: 'zh', search };

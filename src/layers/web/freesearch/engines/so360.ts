/**
 * 360 搜索免费 HTML 引擎：抓取 www.so.com/s 结果页，解析 li.res-list 卡片。
 * 输入：FreeEngineCtx；输出：FreeHit[]；验证页抛 ProviderError('rate_limit')。
 */
import { ProviderError } from '../../../../core/errors.js';
import type { FreeEngine, FreeEngineCtx, FreeHit } from '../types.js';
import { attrOf, browserRenderIfAvailable, detectChallenge, parseDoc, parseGenericAnchors, textOf } from '../utils.js';

const CHALLENGE = ['安全验证', 'captcha', '验证码', 'antispider'];

async function search(ctx: FreeEngineCtx): Promise<FreeHit[]> {
  const url = `https://www.so.com/s?q=${encodeURIComponent(ctx.query)}&pn=1`;
  const res = await ctx.http(url, {
    method: 'GET',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  });
  let html = await res.text();
  if (!res.ok) throw new ProviderError('network', `so360: HTTP ${res.status}`);
  if (detectChallenge(html, CHALLENGE) && ctx.browser) {
    const rendered = await browserRenderIfAvailable(ctx, url, 3000);
    if (rendered) html = rendered;
  }
  const doc = parseDoc(html);
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  const cards = doc.querySelectorAll('li.res-list');
  for (let i = 0; i < cards.length && out.length < ctx.limit; i += 1) {
    const card = cards[i]!;
    const link = card.querySelector('h3.res-title a') ?? card.querySelector('h3 a');
    const mdurl = attrOf(link, 'data-mdurl');
    const href = attrOf(link, 'href');
    let target = mdurl || href;
    // 没有 data-mdurl 时保留 /link?url= 中间页，交给 searchFreeEngines 的 resolveSignedLinks 还原
    if (target.startsWith('//')) target = `https:${target}`;
    if (!/^https?:\/\//i.test(target)) continue;
    const title = textOf(link);
    if (!title || seen.has(target)) continue;
    const snippet = textOf(card.querySelector('.res-desc')) || textOf(card.querySelector('p'));
    seen.add(target);
    out.push({ title, url: target, snippet });
  }
  if (out.length === 0) {
    const hit = detectChallenge(html, CHALLENGE);
    if (hit) throw new ProviderError('rate_limit', `so360: 命中验证页（${hit}）`);
    return parseGenericAnchors(html, { ignoreHosts: ['so.com', '360.cn', 'qhimg.com'], origin: 'https://www.so.com', limit: ctx.limit });
  }
  return out;
}

export const so360Engine: FreeEngine = { id: 'so360', label: '360搜索', lang: 'zh', search };

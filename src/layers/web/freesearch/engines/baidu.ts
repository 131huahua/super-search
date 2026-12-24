/**
 * 百度免费 HTML 引擎：带 hao123 客户端 tn 请求 www.baidu.com/s，解析 #content_left 卡片。
 * 输入：FreeEngineCtx；输出：FreeHit[]；命中安全验证页时抛 ProviderError('rate_limit')。
 */
import { ProviderError } from '../../../../core/errors.js';
import type { FreeEngine, FreeEngineCtx, FreeHit } from '../types.js';
import { attrOf, browserRenderIfAvailable, detectChallenge, parseDoc, parseGenericAnchors, textOf } from '../utils.js';

const TN = '88093251_62_hao_pg';
const CHALLENGE = ['百度安全验证', '请输入验证码', 'wappass', 'antispider', '安全验证码'];

async function search(ctx: FreeEngineCtx): Promise<FreeHit[]> {
  // rn=20：一页多拿几条，减少翻页请求（百度对高频翻页更敏感）
  const url = `https://www.baidu.com/s?wd=${encodeURIComponent(ctx.query)}&tn=${TN}&ie=utf-8&pn=0&rn=20`;
  const res = await ctx.http(url, {
    method: 'GET',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  });
  let html = await res.text();
  if (!res.ok) throw new ProviderError('network', `baidu: HTTP ${res.status}`);
  // HTTP 命中安全验证时，有浏览器能力就改用真实渲染页面再解析一次
  if (detectChallenge(html, CHALLENGE) && ctx.browser) {
    const rendered = await browserRenderIfAvailable(ctx, url, 3000);
    if (rendered) html = rendered;
  }
  const doc = parseDoc(html);
  const titleTag = textOf(doc.querySelector('title'));
  if (/安全验证|验证码/.test(titleTag)) throw new ProviderError('rate_limit', `baidu: 命中安全验证页（${titleTag}）`);
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  const content = doc.querySelector('#content_left');
  const kids = content?.children ?? [];
  for (let i = 0; i < kids.length && out.length < ctx.limit; i += 1) {
    const card = kids[i]!;
    const h3 = card.querySelector('h3');
    const link = h3?.querySelector('a') ?? card.querySelector('a');
    const href = attrOf(link, 'href');
    if (!/^https?:\/\//i.test(href)) continue;
    const title = textOf(h3) || textOf(link);
    if (!title || seen.has(href)) continue;
    const snippet =
      textOf(card.querySelector('.cos-row')) ||
      textOf(card.querySelector('.c-font-normal.c-color-text')) ||
      textOf(card.querySelector('.c-abstract')) ||
      textOf(card.querySelector('p'));
    seen.add(href);
    out.push({ title, url: href, snippet });
  }
  if (out.length === 0) {
    const hit = detectChallenge(html, CHALLENGE);
    if (hit) throw new ProviderError('rate_limit', `baidu: 命中安全验证页（${hit}）`);
    return parseGenericAnchors(html, { ignoreHosts: ['baidu.com', 'bdstatic.com', 'bcebos.com'], origin: 'https://www.baidu.com', limit: ctx.limit });
  }
  return out;
}

export const baiduEngine: FreeEngine = { id: 'baidu', label: '百度', lang: 'zh', search };

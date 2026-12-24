/**
 * Bing 免费 HTML 引擎：抓取 www.bing.com 搜索结果页并解析 #b_results li.b_algo。
 * 输入：FreeEngineCtx；输出：FreeHit[]；被验证码/封锁时抛 ProviderError('rate_limit')。
 */
import { ProviderError } from '../../../../core/errors.js';
import type { FreeEngine, FreeEngineCtx, FreeHit } from '../types.js';
import { attrOf, decodeBingUrl, detectChallenge, parseDoc, parseGenericAnchors, textOf } from '../utils.js';

const CHALLENGE = ['captcha', 'verify you are human', '请验证', '验证码', '人机验证', 'access denied'];
/** 时间粗档折算成 Bing qft 的分钟数（Bing 只认「最近 N 分钟」）。 */
const AGE_MINUTES: Record<string, number> = { day: 1440, week: 10080, month: 43200, year: 525600 };

async function search(ctx: FreeEngineCtx): Promise<FreeHit[]> {
  // qft 是 Bing 的筛选参数：age-lt<分钟> 表示只看该时间窗内的结果；不传则不限时间
  const age = ctx.freshness ? AGE_MINUTES[ctx.freshness] : undefined;
  const qft = age ? `&qft=+filterui:age-lt${age}` : '';
  const url = `https://www.bing.com/search?q=${encodeURIComponent(ctx.query)}&setlang=${ctx.lang === 'en' ? 'en' : 'zh-hans'}&count=${Math.min(30, ctx.limit)}${qft}`;
  const res = await ctx.http(url, {
    method: 'GET',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': ctx.lang === 'en' ? 'en-US,en;q=0.9' : 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  });
  const html = await res.text();
  if (!res.ok) throw new ProviderError('network', `bing: HTTP ${res.status}`);
  const doc = parseDoc(html);
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  const cards = doc.querySelectorAll('#b_results > li.b_algo, #b_results > li.b_ans, .b_algo');
  for (let i = 0; i < cards.length && out.length < ctx.limit; i += 1) {
    const card = cards[i]!;
    const cls = attrOf(card, 'class');
    if (/\bb_ad\b/.test(cls)) continue;
    const link = card.querySelector('h2 a') ?? card.querySelector('.b_title a') ?? card.querySelector('a');
    const href = attrOf(link, 'href') || attrOf(card.querySelector('a'), 'href');
    const url2 = decodeBingUrl(href);
    if (!url2 || seen.has(url2)) continue;
    const title = textOf(link) || textOf(card.querySelector('h2')) || url2;
    const snippet =
      textOf(card.querySelector('.b_caption p')) ||
      textOf(card.querySelector('.b_caption')) ||
      textOf(card.querySelector('.b_snippet, .b_lineclamp2, .b_lineclamp3')) ||
      textOf(card.querySelector('p'));
    seen.add(url2);
    out.push({ title, url: url2, snippet });
  }
  if (out.length === 0) {
    const hit = detectChallenge(html, CHALLENGE);
    if (hit) throw new ProviderError('rate_limit', `bing: 返回验证页（命中「${hit}」）`);
    const title = textOf(doc.querySelector('title'));
    if (/验证|captcha/i.test(title)) throw new ProviderError('rate_limit', `bing: 返回验证页（${title}）`);
  }
  if (out.length > 0) return out;
  return parseGenericAnchors(html, { ignoreHosts: ['bing.com', 'microsoft.com', 'msn.com', 'live.com'], origin: 'https://www.bing.com', limit: ctx.limit });
}

export const bingEngine: FreeEngine = { id: 'bing', label: 'Bing', lang: 'both', search };

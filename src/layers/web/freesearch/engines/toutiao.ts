/**
 * 今日头条免费引擎：抓 so.toutiao.com/search，从页面内嵌 JSON 里取 article_url + title。
 * 输入：FreeEngineCtx；输出：FreeHit[]；验证页抛 ProviderError('rate_limit')。
 * 为什么解析 JSON 岛而不是锚点：头条结果页的锚点是作者主页跳转（profile.zjurl.cn），
 *     真正文章地址只在 script 的 `"article_url":"https://toutiao.com/group/<id>"` 里。
 */
import { ProviderError } from '../../../../core/errors.js';
import type { FreeEngine, FreeEngineCtx, FreeHit } from '../types.js';
import { detectChallenge, htmlHeaders, parseGenericAnchors } from '../utils.js';

const CHALLENGE = ['captcha', '验证码', '安全验证', '访问过于频繁', 'verify you are human'];

/** 清理 JSON 岛里的转义与高亮标签。输入原始 title 值；输出干净标题。 */
function cleanJsonTitle(raw: string): string {
  return raw
    // 高亮标签有两种形态：JSON 转义的 \u003cem\u003e 与已经被解析成真实标签的 <em>
    .replace(/\\u003c\/?em\\u003e|<\/?em>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\\u002f/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\"/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 从 HTML 里的 `"title"` 与 `"article_url"` 配对提取结果。输入 HTML 与上限；输出 FreeHit[]。 */
function parseIsland(html: string, limit: number): FreeHit[] {
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  const add = (title: string, id: string) => {
    const t = cleanJsonTitle(title);
    if (!t || seen.has(id)) return;
    seen.add(id);
    out.push({ title: t, url: `https://www.toutiao.com/group/${id}/`, snippet: '' });
  };
  for (const m of html.matchAll(/"title":"((?:[^"\\]|\\.)*)"[\s\S]{0,4000}?"article_url":"https?:\/\/(?:m\.)?toutiao\.com\/group\/(\d+)/g)) {
    add(m[1]!, m[2]!);
    if (out.length >= limit) break;
  }
  if (out.length < limit) {
    for (const m of html.matchAll(/"article_url":"https?:\/\/(?:m\.)?toutiao\.com\/group\/(\d+)[^"]*"[\s\S]{0,2000}?"title":"((?:[^"\\]|\\.)*)"/g)) {
      add(m[2]!, m[1]!);
      if (out.length >= limit) break;
    }
  }
  return out;
}

async function search(ctx: FreeEngineCtx): Promise<FreeHit[]> {
  const url = `https://so.toutiao.com/search?keyword=${encodeURIComponent(ctx.query)}`;
  const res = await ctx.http(url, { method: 'GET', headers: htmlHeaders('zh') });
  const html = await res.text();
  if (!res.ok) throw new ProviderError('network', `toutiao: HTTP ${res.status}`);
  // 200 但空正文基本是反爬拦截页：不抛错的话会被当成「正常 0 命中」，既进不了子引擎冷却
  // 也不会让上层看到失败，只能每次查询都白打一次
  if (html.trim() === '') throw new ProviderError('rate_limit', 'toutiao: 返回空正文（可能被反爬拦截）');
  const hits = parseIsland(html, ctx.limit);
  if (hits.length > 0) return hits;
  // 挑战页可能没有 article_url 岛；先判挑战再走通用兜底，避免从验证页里捞出一堆噪声锚点
  const challenge = detectChallenge(html, CHALLENGE);
  if (challenge) throw new ProviderError('rate_limit', `toutiao: 命中验证页（${challenge}）`);
  return parseGenericAnchors(html, { ignoreHosts: ['toutiao.com', 'zjurl.cn', 'bytedance.com', 'snssdk.com'], origin: 'https://so.toutiao.com', limit: ctx.limit });
}

export const toutiaoEngine: FreeEngine = { id: 'toutiao', label: '今日头条', lang: 'zh', search };

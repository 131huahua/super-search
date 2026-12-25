/**
 * Hacker News 免费引擎：走 Algolia 公开接口（免 key），返回 story 列表与讨论元信息。
 * 输入：FreeEngineCtx；输出：FreeHit[]（带 publishedAt）；结构异常抛 ProviderError('schema')。
 */
import { ProviderError } from '../../../../core/errors.js';
import { cleanText } from '../../../../core/clean.js';
import type { FreeEngine, FreeEngineCtx, FreeHit } from '../types.js';

interface HnHit {
  objectID?: string;
  title?: string;
  url?: string;
  author?: string;
  points?: number;
  num_comments?: number;
  created_at?: string;
  story_text?: string;
}

async function search(ctx: FreeEngineCtx): Promise<FreeHit[]> {
  const n = Math.max(1, Math.min(50, ctx.limit));
  const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(ctx.query)}&tags=story&hitsPerPage=${n}`;
  const res = await ctx.http(url, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': 'super-search-freesearch' },
  });
  const body = await res.text();
  if (!res.ok) throw new ProviderError('network', `hackernews: HTTP ${res.status}`);
  let data: { hits?: unknown };
  try {
    data = JSON.parse(body) as { hits?: unknown };
  } catch {
    throw new ProviderError('schema', 'hackernews: 返回不是合法 JSON');
  }
  if (!Array.isArray(data.hits)) throw new ProviderError('schema', 'hackernews: 缺少 hits 数组');
  const out: FreeHit[] = [];
  for (const raw of data.hits as HnHit[]) {
    if (!raw || typeof raw !== 'object') continue;
    const title = cleanText(raw.title);
    if (!title) continue;
    // Algolia 的 objectID 只认纯数字 HN item id：先校验再拼讨论页链接，
    // 不能把「123abc」剥成「123」拼出一条指向别的帖子的链接
    const rawId = String(raw.objectID ?? '').trim();
    const id = /^\d+$/.test(rawId) ? rawId : '';
    let target = '';
    if (typeof raw.url === 'string' && /^https?:\/\//i.test(raw.url)) {
      try {
        const u = new URL(raw.url);
        if (!u.username && !u.password) target = u.toString();
      } catch {
        target = '';
      }
    }
    if (!target && id) target = `https://news.ycombinator.com/item?id=${id}`;
    if (!target) continue;
    const meta: string[] = [];
    if (raw.author) meta.push(`By ${cleanText(raw.author)}`);
    if (typeof raw.points === 'number') meta.push(`${raw.points} points`);
    if (typeof raw.num_comments === 'number') meta.push(`${raw.num_comments} comments`);
    const story = cleanText(raw.story_text ?? '').slice(0, 400);
    const snippet = [story, ...meta].filter(Boolean).join(' | ');
    const publishedAt =
      typeof raw.created_at === 'string' && Number.isFinite(Date.parse(raw.created_at))
        ? raw.created_at
        : undefined;
    out.push({ title, url: target, snippet, ...(publishedAt ? { publishedAt } : {}) });
    if (out.length >= ctx.limit) break;
  }
  return out;
}

export const hackernewsEngine: FreeEngine = {
  id: 'hackernews',
  label: 'Hacker News',
  lang: 'en',
  search,
};

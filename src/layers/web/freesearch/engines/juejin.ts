/**
 * 掘金免费引擎：走 api.juejin.cn 公开搜索接口，解析文章条目。
 * 输入：FreeEngineCtx；输出：FreeHit[]；接口报错抛 ProviderError。
 */
import { ProviderError } from '../../../../core/errors.js';
import { cleanText } from '../../../../core/clean.js';
import type { FreeEngine, FreeEngineCtx, FreeHit } from '../types.js';

interface JuejinItem {
  title_highlight?: string;
  content_highlight?: string;
  result_model?: {
    article_id?: string;
    article_info?: { article_id?: string; digg_count?: number; view_count?: number };
    author_user_info?: { user_name?: string };
    category?: { category_name?: string };
    tags?: Array<{ tag_name?: string }>;
  };
}

async function search(ctx: FreeEngineCtx): Promise<FreeHit[]> {
  const limit = Math.max(1, Math.min(20, ctx.limit));
  const params = new URLSearchParams({
    aid: '2608',
    uuid: '7259393293459605051',
    spider: '0',
    query: ctx.query,
    id_type: '0',
    cursor: '0',
    limit: String(limit),
    search_type: '0',
    sort_type: '0',
    version: '1',
  });
  const res = await ctx.http(`https://api.juejin.cn/search_api/v1/search?${params.toString()}`, {
    method: 'GET',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Safari/537.36',
      Accept: '*/*',
    },
  });
  const body = await res.text();
  if (!res.ok) throw new ProviderError('network', `juejin: HTTP ${res.status}`);
  let data: { err_no?: number; err_msg?: string; data?: unknown };
  try {
    data = JSON.parse(body) as { err_no?: number; err_msg?: string; data?: unknown };
  } catch {
    throw new ProviderError('schema', 'juejin: 返回不是合法 JSON');
  }
  if (data.err_no !== 0 || !Array.isArray(data.data)) {
    throw new ProviderError('schema', `juejin: 接口错误 ${data.err_no ?? '?'} ${cleanText(data.err_msg)}`);
  }
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  for (const raw of data.data as JuejinItem[]) {
    if (!raw || typeof raw !== 'object') continue;
    const rm = raw.result_model;
    const id = rm?.article_info?.article_id ?? rm?.article_id;
    if (!id) continue;
    const url = `https://juejin.cn/post/${id}`;
    if (seen.has(url)) continue;
    const title = cleanText(raw.title_highlight);
    const content = cleanText(raw.content_highlight);
    if (!title) continue;
    const author = cleanText(rm?.author_user_info?.user_name);
    const category = cleanText(rm?.category?.category_name);
    const bits = [
      content,
      category ? `分类：${category}` : '',
      author ? `作者：${author}` : '',
      typeof rm?.article_info?.digg_count === 'number' ? `赞 ${rm.article_info.digg_count}` : '',
      typeof rm?.article_info?.view_count === 'number' ? `阅读 ${rm.article_info.view_count}` : '',
    ].filter(Boolean);
    seen.add(url);
    out.push({ title, url, snippet: bits.join(' | ') });
    if (out.length >= limit) break;
  }
  return out;
}

export const juejinEngine: FreeEngine = { id: 'juejin', label: '掘金', lang: 'zh', search };

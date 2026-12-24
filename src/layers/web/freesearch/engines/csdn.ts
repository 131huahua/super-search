/**
 * CSDN 免费引擎：走 so.csdn.net 公开搜索接口，返回文章/下载条目。
 * 输入：FreeEngineCtx；输出：FreeHit[]；结构异常抛 ProviderError('schema')。
 */
import { ProviderError } from '../../../../core/errors.js';
import { cleanText } from '../../../../core/clean.js';
import type { FreeEngine, FreeEngineCtx, FreeHit } from '../types.js';

interface CsdnRow {
  title?: string;
  url_location?: string;
  digest?: string;
  nickname?: string;
  create_time?: string;
}

async function search(ctx: FreeEngineCtx): Promise<FreeHit[]> {
  const url = `https://so.csdn.net/api/v3/search?q=${encodeURIComponent(ctx.query)}&p=1`;
  const res = await ctx.http(url, {
    method: 'GET',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
      Accept: '*/*',
      Referer: 'https://so.csdn.net/',
    },
  });
  const body = await res.text();
  if (!res.ok) throw new ProviderError('network', `csdn: HTTP ${res.status}`);
  let data: { result_vos?: unknown };
  try {
    data = JSON.parse(body) as { result_vos?: unknown };
  } catch {
    throw new ProviderError('schema', 'csdn: 返回不是合法 JSON');
  }
  if (!Array.isArray(data.result_vos)) throw new ProviderError('schema', 'csdn: 缺少 result_vos 数组');
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  for (const raw of data.result_vos as CsdnRow[]) {
    if (!raw || typeof raw !== 'object') continue;
    const link = cleanText(raw.url_location);
    const title = cleanText(raw.title);
    if (!/^https?:\/\//i.test(link) || !title || seen.has(link)) continue;
    const digest = cleanText(raw.digest);
    const author = cleanText(raw.nickname);
    const snippet = [digest, author ? `作者：${author}` : ''].filter(Boolean).join(' | ');
    const publishedAt =
      typeof raw.create_time === 'string' && Number.isFinite(Date.parse(raw.create_time))
        ? raw.create_time
        : undefined;
    seen.add(link);
    out.push({ title, url: link, snippet, ...(publishedAt ? { publishedAt } : {}) });
    if (out.length >= ctx.limit) break;
  }
  return out;
}

export const csdnEngine: FreeEngine = { id: 'csdn', label: 'CSDN', lang: 'zh', search };

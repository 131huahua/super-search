/**
 * AnySearch 免 key JSON 引擎：匿名档直接 POST /v1/search，不需要 API key。
 * 输入：FreeEngineCtx；输出：FreeHit[]；非 0 code 或 HTTP 异常抛 ProviderError。
 * 为什么加它：它是 dsh-free-search 的免 key 档之一，返回 JSON 比解析 HTML 稳，英文/中文都能查。
 */
import { ProviderError } from '../../../../core/errors.js';
import type { FreeEngine, FreeEngineCtx, FreeHit } from '../types.js';

const ENDPOINT = 'https://api.anysearch.com/v1/search';

/** 判断是不是 Google 的加密跳转链（/goto?url=CAES... 无法直接还原真实地址，留着只会污染结果）。输入 URL；输出布尔值。 */
function isGoogleGoto(url: string): boolean {
  try {
    const u = new URL(url);
    return /(^|\.)google\.com$/i.test(u.hostname) && u.pathname.startsWith('/goto');
  } catch {
    return false;
  }
}

interface AnySearchItem {
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
  content?: unknown;
  published_at?: unknown;
}

async function search(ctx: FreeEngineCtx): Promise<FreeHit[]> {
  const res = await ctx.http(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query: ctx.query, max_results: ctx.limit }),
  });
  const text = await res.text();
  if (!res.ok) throw new ProviderError('network', `anysearch: HTTP ${res.status}`);
  let data: { code?: number; message?: string; data?: { results?: AnySearchItem[] } };
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    throw new ProviderError('schema', 'anysearch: 返回不是合法 JSON');
  }
  if (data.code !== 0) throw new ProviderError('network', `anysearch: ${data.message ?? `code ${data.code}`}`);
  const out: FreeHit[] = [];
  const seen = new Set<string>();
  for (const raw of data.data?.results ?? []) {
    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    if (!/^https?:\/\//i.test(url) || isGoogleGoto(url) || seen.has(url)) continue;
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (!title) continue;
    const snippet = String(raw.snippet ?? raw.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
    const pub = typeof raw.published_at === 'string' && raw.published_at ? raw.published_at : undefined;
    seen.add(url);
    out.push({ title, url, snippet, ...(pub ? { publishedAt: pub } : {}) });
    if (out.length >= ctx.limit) break;
  }
  return out;
}

export const anysearchEngine: FreeEngine = { id: 'anysearch', label: 'AnySearch', lang: 'both', search };

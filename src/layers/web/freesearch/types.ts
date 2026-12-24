/**
 * FreeSearch 引擎接口：我们自研的免 key 搜索后端（模仿 open-websearch / dsh-free-search 的免费引擎思路）。
 * 做什么：统一定义子引擎输入输出，供 provider 与上层融合复用。
 * 输入：查询、limit、语言与已绑定出口的 http 函数；输出：标准化命中列表。
 */
import type { HttpFn } from '../providers/types.js';

export interface FreeEngineCtx {
  http: HttpFn;
  query: string;
  limit: number;
  lang?: 'zh' | 'en';
  /** 时间粗档（day/week/month/year）：只有部分引擎认（Bing 的 qft、DuckDuckGo 的 df） */
  freshness?: 'day' | 'week' | 'month' | 'year';
  /** 浏览器兜底：把 URL 交给系统浏览器/ego 渲染后返回页面纯文本；没有浏览器能力时不提供 */
  browser?: (url: string, waitMs?: number) => Promise<string>;
}

export interface FreeHit {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
}

export interface FreeEngine {
  id: string;
  label: string;
  /** 该子引擎适合的查询语言：zh 中文 / en 英文 / both 双语 */
  lang: 'zh' | 'en' | 'both';
  search(ctx: FreeEngineCtx): Promise<FreeHit[]>;
}

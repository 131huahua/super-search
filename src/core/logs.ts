/** 请求链路阶段耗时（监控页瀑布图用）。start 相对请求开始毫秒。 */
export interface CallLogSpan {
  /** guardrails / cache / probe / route / upstream / fail / fallback / merge / billing */
  stage: string;
  label: string;
  start: number;
  dur: number;
  /** ok / hit / miss / skip / fail / warn */
  status: string;
}

export interface CallLog {
  /** 跟踪号（tr_ 前缀） */
  id: string;
  /** 调用工具名（super_search / super_community_search / …） */
  tool: string;
  at: number;
  query: string;
  lang: string;
  used: string[];
  skipped: { id: string; reason: string }[];
  cost: number;
  /** 缓存命中带来的节省（原费用）；无命中时不写 */
  savedCost?: number;
  ms: number;
  degraded: string[];
  cached: boolean;
  /** HTTP 风格状态码（200 / 400 / 429 / 5xx） */
  status: number;
  /** 返回结果条数 */
  results: number;
  /** 调用凭证名（API key 名称；未鉴权调用缺省） */
  keyName?: string;
  spans: CallLogSpan[];
}

/** 面板用的调用日志；只在内存里留最近 N 条。 */
export class RingLog {
  private items: CallLog[] = [];

  constructor(private readonly cap = 200) {}

  push(item: CallLog): void {
    this.items.push(item);
    if (this.items.length > this.cap) this.items.shift();
  }

  list(): CallLog[] {
    return [...this.items].reverse();
  }
}

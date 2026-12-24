export interface CallLog {
  at: number;
  query: string;
  lang: string;
  used: string[];
  skipped: { id: string; reason: string }[];
  cost: number;
  ms: number;
  degraded: string[];
  cached: boolean;
}

/** 面板用的调用日志；只在内存里留最近 N 条。 */
export class RingLog {
  private items: CallLog[] = [];

  constructor(private readonly cap = 50) {}

  push(item: CallLog): void {
    this.items.push(item);
    if (this.items.length > this.cap) this.items.shift();
  }

  list(): CallLog[] {
    return [...this.items].reverse();
  }
}

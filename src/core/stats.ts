/**
 * 持久化使用统计（供总览的 30 天用量 / 成本 / 热力图使用）。
 *
 * 做什么：每次搜索结束追加一条 JSONL 事件到 `~/.websearch/stats/events-YYYY-MM-DD.jsonl`，
 * 读取时按本地日期聚合出逐日用量、星期×小时热力图与总体汇总。
 * 输入：StatsEvent（at/cacheHit/savedCny/costCny/paid/latencyMs/error/resultCount/degraded）。
 * 输出：UsagePayload（usage / heatmap / summary）。
 *
 * 为什么不用现有 Metrics：Metrics 是纯进程内计数，重启即清零，也不分天/分小时；
 * 为什么用 JSONL 追加而不是锁内改 JSON：HTTP 守护进程与 stdio 子进程都可能同时写，
 * 追加小行（O_APPEND）天然不互斥覆盖，部分写坏的行读取时跳过即可，不需要额外锁协议。
 * 失败必须吞掉：统计写失败不能把已经付费成功的搜索变成 500。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export interface StatsEvent {
  /** 事件时刻（毫秒时间戳） */
  at: number;
  /** 本次是否命中搜索缓存 */
  cacheHit: boolean;
  /** 缓存命中省下的原费用（人民币） */
  savedCny: number;
  /** 本次实际花费（人民币；缓存命中为 0） */
  costCny: number;
  /** 本次是否用了付费引擎（至少一个付费引擎被调用） */
  paid: boolean;
  /** 搜索耗时（毫秒） */
  latencyMs: number;
  /** 是否降级/失败（与服务响应 degraded 同口径） */
  error: boolean;
  /** 返回结果条数 */
  resultCount: number;
  /** 是否降级（保留独立字段，便于以后与 HTTP 错误分开统计） */
  degraded: boolean;
}

export interface DailyUsage {
  /** MM-DD（本地日期，便于前端图轴） */
  date: string;
  /** 当日请求数 */
  requests: number;
  /** 付费请求数（用了至少一个付费引擎） */
  paid: number;
  /** 免费请求数（requests - paid，含缓存命中） */
  free: number;
  /** 缓存命中次数 */
  cacheHit: number;
  /** 当日实际花费（元） */
  cost: number;
  /** 平均耗时（毫秒，四舍五入） */
  latencyMs: number;
  /** 降级/失败次数 */
  errors: number;
}

export interface HeatmapRow {
  /** 周一…周日 */
  day: string;
  /** 08:00–23:00 共 16 个槽位的调用次数 */
  slots: number[];
}

export interface UsageSummary {
  requests: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  /** 降级请求占比（0–100，一位小数） */
  errorRate: number;
  /** 免费请求占比（0–100，一位小数；requests=0 时为 0） */
  freeShare: number;
  /** 缓存命中率（0–100，一位小数） */
  cacheHitRate: number;
  /** 缓存节省合计（元） */
  savingsCny: number;
  costCny: number;
  cacheHits: number;
  paid: number;
  free: number;
}

export interface UsagePayload {
  days: number;
  usage: DailyUsage[];
  heatmap: HeatmapRow[];
  summary: UsageSummary;
}

/** 本地日期键 YYYY-MM-DD（按运行机器的本地时区，与用户看到的日期一致）。 */
function dayKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 本地日期 MM-DD 标签。 */
function dayLabel(d: Date): string {
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 取整数百分位（排序后按 ceil(p/100*n)-1）。输入已排序数组与 0-100 分位；输出原值。 */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

/** 星期显示名：周一为 0（与前端热力图行顺序一致）。 */
const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

export class StatsStore {
  constructor(private readonly dir: string) {}

  /**
   * 追加一条事件。输入：事件对象；输出：无。
   * 任何 I/O/序列化异常都被吞掉——统计失败不能影响搜索结果。
   */
  record(event: StatsEvent): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      const file = join(this.dir, `events-${dayKey(new Date(event.at))}.jsonl`);
      appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8');
      this.pruneOld(35);
    } catch {
      // 统计不是关键路径，失败静默
    }
  }

  /** 删除超过保留天数的旧事件文件；每次 record 调一次 readdir 可接受（目录很小）。 */
  pruneOld(keepDays: number): void {
    try {
      if (!existsSync(this.dir)) return;
      const cutoff = Date.now() - keepDays * 86_400_000;
      for (const name of readdirSync(this.dir)) {
        if (!/^events-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
        const datePart = name.slice('events-'.length, -'.jsonl'.length);
        const t = Date.parse(`${datePart}T00:00:00`);
        if (Number.isFinite(t) && t < cutoff) {
          try {
            unlinkSync(join(this.dir, name));
          } catch {
            // 另一进程删了/占用：下次再删
          }
        }
      }
    } catch {
      // 清理失败不影响记录
    }
  }

  /** 读取某日事件；文件不存在/损坏行直接跳过。输入日期键；输出事件数组。 */
  private readDay(key: string): StatsEvent[] {
    const file = join(this.dir, `events-${key}.jsonl`);
    if (!existsSync(file)) return [];
    const out: StatsEvent[] = [];
    try {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Partial<StatsEvent>;
          if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) continue;
          out.push({
            at: parsed.at,
            cacheHit: Boolean(parsed.cacheHit),
            savedCny: typeof parsed.savedCny === 'number' ? parsed.savedCny : 0,
            costCny: typeof parsed.costCny === 'number' ? parsed.costCny : 0,
            paid: Boolean(parsed.paid),
            latencyMs: typeof parsed.latencyMs === 'number' ? parsed.latencyMs : 0,
            error: Boolean(parsed.error),
            resultCount: typeof parsed.resultCount === 'number' ? parsed.resultCount : 0,
            degraded: Boolean(parsed.degraded ?? parsed.error),
          });
        } catch {
          // 部分写坏的行（进程被杀）跳过，不影响其它记录
        }
      }
    } catch {
      // 读失败按无数据处理
    }
    return out;
  }

  /**
   * 聚合最近 N 天（含今天）的用量。输入天数（默认 30）；输出 UsagePayload。
   * usage 从旧到新包含区间内每一天（无调用也补 0 行），方便前端画连续日期轴；
   * heatmap 固定 7×16（周一–周日 × 08:00–23:00），与 A 版界面的槽位一致。
   */
  usage(days = 30, now = Date.now()): UsagePayload {
    const n = Number.isFinite(days) ? Math.trunc(days) : 30;
    const span = Math.max(1, Math.min(90, n));
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const usage: DailyUsage[] = [];
    const heatmap: HeatmapRow[] = WEEKDAYS.map((day) => ({
      day,
      slots: new Array(16).fill(0) as number[],
    }));
    const latencies: number[] = [];
    let totalRequests = 0;
    let totalPaid = 0;
    let totalCacheHit = 0;
    let totalCost = 0;
    let totalSavings = 0;
    let totalErrors = 0;

    for (let i = span - 1; i >= 0; i -= 1) {
      const d = new Date(today.getTime() - i * 86_400_000);
      const key = dayKey(d);
      const events = this.readDay(key);
      let requests = 0;
      let paid = 0;
      let cacheHit = 0;
      let cost = 0;
      let latencyTotal = 0;
      let errors = 0;
      for (const ev of events) {
        requests += 1;
        if (ev.paid) paid += 1;
        if (ev.cacheHit) cacheHit += 1;
        cost += ev.costCny;
        latencyTotal += ev.latencyMs;
        if (ev.error) errors += 1;
        totalSavings += ev.savedCny;
        latencies.push(ev.latencyMs);
        // 热力图按事件本地时间落格：08:00–23:59 共 16 槽，夜间 00–07 不计
        const hour = new Date(ev.at).getHours();
        if (hour >= 8 && hour <= 23) {
          const wd = (new Date(ev.at).getDay() + 6) % 7;
          const row = heatmap[wd];
          if (row) row.slots[hour - 8] = (row.slots[hour - 8] ?? 0) + 1;
        }
      }
      usage.push({
        date: dayLabel(d),
        requests,
        paid,
        free: requests - paid,
        cacheHit,
        cost: Math.round(cost * 10_000) / 10_000,
        latencyMs: requests > 0 ? Math.round(latencyTotal / requests) : 0,
        errors,
      });
      totalRequests += requests;
      totalPaid += paid;
      totalCacheHit += cacheHit;
      totalCost += cost;
      totalErrors += errors;
    }

    latencies.sort((a, b) => a - b);
    const avgLatencyMs =
      latencies.length > 0
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : 0;
    const pct = (n: number, d: number): number => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);
    return {
      days: span,
      usage,
      heatmap,
      summary: {
        requests: totalRequests,
        avgLatencyMs,
        p95LatencyMs: Math.round(percentile(latencies, 95)),
        errorRate: pct(totalErrors, totalRequests),
        freeShare: pct(totalRequests - totalPaid, totalRequests),
        cacheHitRate: pct(totalCacheHit, totalRequests),
        savingsCny: Math.round(totalSavings * 10_000) / 10_000,
        costCny: Math.round(totalCost * 10_000) / 10_000,
        cacheHits: totalCacheHit,
        paid: totalPaid,
        free: totalRequests - totalPaid,
      },
    };
  }
}

/**
 * 进程内的轻量指标。
 *
 * 只回答「谁在成功、谁在失败、多快」——这些是 RingLog 的 50 条流水看不出来的。
 * 刻意不引 Prometheus 客户端：这是个单机常驻服务，一份 JSON 就够。
 */

/** 每个引擎只留最近这么多个延迟样本，避免长跑之后内存无界增长 */
const LATENCY_SAMPLES = 200;

export interface ProviderStats {
  attempts: number;
  ok: number;
  failed: number;
  latency: {
    samples: number;
    p50: number;
    p90: number;
    p99: number;
    max: number;
    avg: number;
  };
}

export interface MetricsSnapshot {
  since: string;
  uptimeSec: number;
  searches: { total: number; degraded: number; cached: number; coalesced: number };
  skips: Record<string, number>;
  providers: Record<string, ProviderStats>;
}

interface ProviderAccumulator {
  attempts: number;
  ok: number;
  failed: number;
  samples: number[];
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[index] ?? 0);
}

export class Metrics {
  private readonly startedAt = Date.now();
  private readonly searches = { total: 0, degraded: 0, cached: 0, coalesced: 0 };
  private readonly skips = new Map<string, number>();
  private readonly perProvider = new Map<string, ProviderAccumulator>();

  recordSearch(kind: { degraded?: boolean; cached?: boolean; coalesced?: boolean }): void {
    this.searches.total += 1;
    if (kind.degraded) this.searches.degraded += 1;
    if (kind.cached) this.searches.cached += 1;
    if (kind.coalesced) this.searches.coalesced += 1;
  }

  recordProvider(id: string, ok: boolean, ms: number): void {
    const entry = this.entry(id);
    entry.attempts += 1;
    if (ok) entry.ok += 1;
    else entry.failed += 1;
    // 只统计成功调用的延迟。把失败也算进来会让「401 秒回的死 key」看起来是最快的引擎，
    // 而看 attempts/ok/failed 就能知道成功样本为 0 意味着什么
    if (ok) {
      entry.samples.push(ms);
      if (entry.samples.length > LATENCY_SAMPLES) entry.samples.shift();
    }
  }

  recordSkip(reason: string): void {
    this.skips.set(reason, (this.skips.get(reason) ?? 0) + 1);
  }

  snapshot(): MetricsSnapshot {
    const providers: Record<string, ProviderStats> = {};
    for (const [id, entry] of this.perProvider) {
      const sorted = [...entry.samples].sort((a, b) => a - b);
      const total = sorted.reduce((sum, v) => sum + v, 0);
      providers[id] = {
        attempts: entry.attempts,
        ok: entry.ok,
        failed: entry.failed,
        latency: {
          samples: sorted.length,
          p50: percentile(sorted, 50),
          p90: percentile(sorted, 90),
          p99: percentile(sorted, 99),
          max: sorted.length > 0 ? (sorted[sorted.length - 1] ?? 0) : 0,
          avg: sorted.length > 0 ? Math.round(total / sorted.length) : 0,
        },
      };
    }

    return {
      since: new Date(this.startedAt).toISOString(),
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      searches: { ...this.searches },
      skips: Object.fromEntries(this.skips),
      providers,
    };
  }

  private entry(id: string): ProviderAccumulator {
    const existing = this.perProvider.get(id);
    if (existing) return existing;
    const fresh: ProviderAccumulator = { attempts: 0, ok: 0, failed: 0, samples: [] };
    this.perProvider.set(id, fresh);
    return fresh;
  }
}

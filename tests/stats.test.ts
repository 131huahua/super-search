import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StatsStore, type StatsEvent } from '../src/core/stats.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function store(): { s: StatsStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'wsstats-'));
  dirs.push(dir);
  return { s: new StatsStore(dir), dir };
}

function ev(overrides: Partial<StatsEvent> = {}): StatsEvent {
  return {
    at: Date.now(),
    cacheHit: false,
    savedCny: 0,
    costCny: 0.01,
    paid: true,
    latencyMs: 200,
    error: false,
    resultCount: 3,
    degraded: false,
    ...overrides,
  };
}

describe('StatsStore', () => {
  it('记录事件并聚合逐日用量、热力图与汇总', () => {
    const { s } = store();
    const now = Date.now();
    s.record(ev({ at: now, costCny: 0.02, paid: true, latencyMs: 100 }));
    s.record(ev({ at: now, cacheHit: true, savedCny: 0.02, costCny: 0, paid: false, latencyMs: 300, error: true, degraded: true }));
    s.record(ev({ at: now, costCny: 0, paid: false, latencyMs: 500 }));
    const usage = s.usage(30, now);
    expect(usage.days).toBe(30);
    expect(usage.usage).toHaveLength(30);
    const today = usage.usage[usage.usage.length - 1]!;
    expect(today.requests).toBe(3);
    expect(today.paid).toBe(1);
    expect(today.free).toBe(2);
    expect(today.cacheHit).toBe(1);
    expect(today.cost).toBe(0.02);
    expect(today.errors).toBe(1);
    expect(today.latencyMs).toBe(300);

    expect(usage.summary.requests).toBe(3);
    expect(usage.summary.avgLatencyMs).toBe(300);
    expect(usage.summary.p95LatencyMs).toBe(500);
    expect(usage.summary.errorRate).toBe(33.3);
    expect(usage.summary.freeShare).toBe(66.7);
    expect(usage.summary.cacheHitRate).toBe(33.3);
    expect(usage.summary.savingsCny).toBeCloseTo(0.02);
    expect(usage.summary.cacheHits).toBe(1);

    // 热力图：7 行 × 16 槽；今天当前小时（08–23 之间）应计入对应槽
    expect(usage.heatmap).toHaveLength(7);
    expect(usage.heatmap.every((r) => r.slots.length === 16)).toBe(true);
    const hour = new Date(now).getHours();
    if (hour >= 8 && hour <= 23) {
      const totalSlots = usage.heatmap.flatMap((r) => r.slots).reduce((a, b) => a + b, 0);
      expect(totalSlots).toBe(3);
    }
  });

  it('跨天聚合与旧日期补零行', () => {
    const { s } = store();
    const now = Date.now();
    const yesterday = now - 86_400_000;
    s.record(ev({ at: yesterday, paid: false, costCny: 0 }));
    s.record(ev({ at: now, paid: true, costCny: 0.05 }));
    const usage = s.usage(2, now);
    expect(usage.usage).toHaveLength(2);
    expect(usage.usage[0]!.requests).toBe(1);
    expect(usage.usage[0]!.paid).toBe(0);
    expect(usage.usage[1]!.requests).toBe(1);
    expect(usage.usage[1]!.paid).toBe(1);
    expect(usage.summary.requests).toBe(2);
  });

  it('损坏行与非事件行被跳过', () => {
    const { s, dir } = store();
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    s.record(ev({ at: now.getTime() }));
    appendFileSync(join(dir, `events-${day}.jsonl`), '{bad json\n{"at":"x"}\n', 'utf8');
    const usage = s.usage(1, now.getTime());
    expect(usage.usage[0]!.requests).toBe(1);
  });

  it('usage 天数夹到 1..90，空目录返回零值', () => {
    const { s, dir } = store();
    expect(s.usage(0).days).toBe(1);
    expect(s.usage(999).days).toBe(90);
    const empty = new StatsStore(join(dir, 'not-yet'));
    const u = empty.usage(3);
    expect(u.usage).toHaveLength(3);
    expect(u.summary.requests).toBe(0);
    expect(u.summary.avgLatencyMs).toBe(0);
  });
});

import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiskCache } from '../src/core/cache.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wscache-'));
  dirs.push(dir);
  return dir;
}

describe('磁盘缓存', () => {
  it('写入后能读回', () => {
    const cache = new DiskCache<{ a: number }>(makeDir(), 600);
    cache.set('k', { a: 1 });
    expect(cache.get('k')).toEqual({ a: 1 });
  });

  it('目录位置不是目录时 prune 不抛异常（ENOTDIR）', () => {
    // 删掉目录会先命中 existsSync 早退，测不到 try/catch；这里让路径存在但是普通文件，
    // readdirSync 才会真的抛错——这正是「清理失败不能把已计费的搜索变成 500」要守的路径
    const parent = makeDir();
    const dir = join(parent, 'not-a-dir');
    writeFileSync(dir, 'x', 'utf8');

    const cache = new DiskCache<{ a: number }>(dir, 600);
    expect(() => cache.prune()).not.toThrow();
  });

  it('ttlSec 为 0 时整体关闭：不写也不读', () => {
    const dir = makeDir();
    const cache = new DiskCache<{ a: number }>(dir, 0);
    cache.set('k', { a: 1 });

    expect(cache.get('k')).toBeUndefined();
    // 关掉缓存就不该再往磁盘上堆文件
    expect(readdirSync(dir)).toEqual([]);
  });

  it('过期条目读取时被丢弃', () => {
    // ttl=0 会把 get() 直接短路，测不到过期判定；这里用 ttl=1 秒并把 mtime 拨老
    const dir = makeDir();
    const cache = new DiskCache<{ a: number }>(dir, 1);
    cache.set('k', { a: 1 });
    const past = new Date(Date.now() - 5000);
    for (const name of readdirSync(dir)) utimesSync(join(dir, name), past, past);
    expect(cache.get('k')).toBeUndefined();
  });

  it('未过期条目正常命中', () => {
    const dir = makeDir();
    const cache = new DiskCache<{ a: number }>(dir, 60);
    cache.set('k', { a: 2 });
    expect(cache.get('k')).toEqual({ a: 2 });
  });

  it('第 100 次 set 触发的异步 pruneAsync 会清掉过期文件', async () => {
    const dir = makeDir();
    const cache = new DiskCache<{ a: number }>(dir, 60);
    cache.set('old', { a: 1 });
    const past = new Date(Date.now() - 120_000);
    utimesSync(join(dir, 'old.json'), past, past);

    // set('old') 已是第 1 次写入；再写 98 次到 99，等一小会确认没有清理发生
    for (let i = 0; i < 98; i += 1) cache.set(`k${i}`, { a: i });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readdirSync(dir)).toContain('old.json');
    // 第 100 次写入才触发
    cache.set('k98', { a: 98 });

    // pruneAsync 走 fs/promises：轮询等它落地，避免固定 sleep 引发偶发失败
    const deadline = Date.now() + 2000;
    while (readdirSync(dir).includes('old.json') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(readdirSync(dir)).not.toContain('old.json');
    // 新鲜条目不能被连带删掉
    expect(cache.get('k98')).toEqual({ a: 98 });
  });

  it('stats 只统计未过期条目并记录命中/未命中；clear 清空条目', () => {
    const dir = makeDir();
    const cache = new DiskCache<{ a: number }>(dir, 60);
    cache.set('fresh', { a: 1 });
    cache.set('old', { a: 2 });
    const past = new Date(Date.now() - 120_000);
    utimesSync(join(dir, 'old.json'), past, past);
    cache.set('k.tmp-ish', { a: 3 });
    // 临时残留文件不应计入条目，但 clear 应把它清掉
    writeFileSync(join(dir, 'leftover.tmp'), 'x', 'utf8');

    const before = cache.stats();
    expect(before.enabled).toBe(true);
    expect(before.entries).toBe(2);
    expect(before.bytes).toBeGreaterThan(0);
    expect(before.hits).toBe(0);
    expect(before.misses).toBe(0);

    expect(cache.get('fresh')).toEqual({ a: 1 });
    expect(cache.get('missing')).toBeUndefined();
    // 读过期条目算 miss
    expect(cache.get('old')).toBeUndefined();
    const after = cache.stats();
    expect(after.hits).toBe(1);
    expect(after.misses).toBe(2);

    const removed = cache.clear();
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(readdirSync(dir).filter((n) => n.endsWith('.json') || n.endsWith('.tmp'))).toEqual([]);
    const cleared = cache.stats();
    expect(cleared.entries).toBe(0);
    expect(cleared.bytes).toBe(0);
  });

  it('set 支持更短的条目级 TTL（expiresAt），到期按 now 判定过期', () => {
    const dir = makeDir();
    const cache = new DiskCache<{ a: number }>(dir, 600);
    cache.set('short', { a: 1 }, 60);
    const file = join(dir, 'short.json');
    const env = JSON.parse(readFileSync(file, 'utf8')) as { expiresAt?: number };
    expect(env.expiresAt).toBeDefined();
    // 全局 TTL 远未到，但条目级 expiresAt 已过 → 过期
    expect(cache.get('short', (env.expiresAt ?? 0) + 1)).toBeUndefined();
    cache.set('normal', { a: 2 });
    const normalEnv = JSON.parse(readFileSync(join(dir, 'normal.json'), 'utf8')) as { expiresAt?: number };
    expect(normalEnv.expiresAt).toBeUndefined();
  });

  it('ttlSec=0 时 stats 显示关闭且不计数', () => {
    const cache = new DiskCache<{ a: number }>(makeDir(), 0);
    expect(cache.get('x')).toBeUndefined();
    const stats = cache.stats();
    expect(stats.enabled).toBe(false);
    expect(stats.entries).toBe(0);
    expect(stats.hits).toBe(0);
    expect(stats.misses).toBe(0);
  });

  it('prune 删除过期文件、保留新鲜文件', () => {
    const dir = makeDir();
    const cache = new DiskCache<{ a: number }>(dir, 60);
    cache.set('old', { a: 1 });
    const oldFile = join(dir, 'old.json');
    const past = new Date(Date.now() - 120_000);
    utimesSync(oldFile, past, past);
    cache.set('fresh', { a: 2 });

    cache.prune();
    const names = readdirSync(dir).sort();
    expect(names).toEqual(['fresh.json']);
    expect(cache.get('fresh')).toEqual({ a: 2 });
  });
});

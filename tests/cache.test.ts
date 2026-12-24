import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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

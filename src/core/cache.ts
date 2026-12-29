import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

interface Envelope<T> {
  at: number;
  value: T;
  /** 短 TTL 条目的绝对过期时刻（毫秒）；缺省表示按全局 ttlSec + mtime 判定 */
  expiresAt?: number;
}

export interface CacheStats {
  /** 当前生效的 TTL（秒）；0 表示缓存关闭 */
  ttlSec: number;
  enabled: boolean;
  /** 未过期的 .json 条目数 */
  entries: number;
  /** 未过期条目占用的字节数 */
  bytes: number;
  /** 本进程启动以来的命中 / 未命中次数 */
  hits: number;
  misses: number;
}

export class DiskCache<T> {
  private writes = 0;
  /** 进程内命中/未命中计数；跨进程的逐日命中由 stats 事件负责 */
  private hits = 0;
  private misses = 0;
  /** 目录扫描节流：/api/status 会被面板频繁轮询，不能每次都 readdir+stat */
  private statsCache: { at: number; entries: number; bytes: number } | null = null;

  constructor(
    private readonly dir: string,
    private ttlSec: number,
  ) {}

  configure(ttlSec: number): void {
    this.ttlSec = ttlSec;
    // TTL 改变后旧的扫描结果不再可信，下一次 stats() 重新算
    this.statsCache = null;
  }

  /**
   * 统计当前有效缓存条目与占用字节数。
   * 输入：无；输出：CacheStats。
   * 为什么按 mtime 再判一次 TTL：prune 每 100 次写入才跑一次，目录里会躺着已过期但还没被清的文件，
   * 直接数文件会把「过期残留」算成有效条目，前端看到的条目数永远偏大。
   */
  stats(now = Date.now()): CacheStats {
    const enabled = this.enabled;
    let entries = 0;
    let bytes = 0;
    if (enabled) {
      if (this.statsCache && now - this.statsCache.at < 2000) {
        entries = this.statsCache.entries;
        bytes = this.statsCache.bytes;
      } else {
        try {
          if (existsSync(this.dir)) {
            const cutoff = now - this.ttlSec * 1000;
            for (const name of readdirSync(this.dir)) {
              if (!name.endsWith('.json')) continue;
              const file = join(this.dir, name);
              try {
                const st = statSync(file);
                if (st.mtimeMs >= cutoff) {
                  entries += 1;
                  bytes += st.size;
                }
              } catch {
                // 单个文件在扫描时被另一进程删掉/换掉：跳过即可
              }
            }
          }
        } catch {
          // 目录不可读时按 0 处理，不影响 /api/status 其它字段
        }
        this.statsCache = { at: now, entries, bytes };
      }
    }
    return { ttlSec: this.ttlSec, enabled, entries, bytes, hits: this.hits, misses: this.misses };
  }

  /**
   * 清空缓存目录里的所有条目与残留临时文件。
   * 输入：无；输出：删除的 .json 条目数。
   * 为什么不直接 rm -rf 目录：目录可能被另一进程正在写入，保留目录只删条目更安全。
   */
  clear(): number {
    let removed = 0;
    try {
      if (!existsSync(this.dir)) return 0;
      for (const name of readdirSync(this.dir)) {
        if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue;
        try {
          unlinkSync(join(this.dir, name));
          if (name.endsWith('.json')) removed += 1;
        } catch {
          // 已被别人删掉 / 被占用：跳过，下一次清空再处理
        }
      }
    } catch {
      // 目录不可读：按删除 0 条返回，不把清空接口变成 500
    }
    this.statsCache = null;
    return removed;
  }

  static keyOf(parts: unknown): string {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  }

  /** ttlSec <= 0 表示「关掉缓存」：不读也不写，而不是写满再全部过期 */
  private get enabled(): boolean {
    return this.ttlSec > 0;
  }

  get(key: string, now = Date.now()): T | undefined {
    if (!this.enabled) return undefined;
    const file = join(this.dir, `${key}.json`);
    if (!existsSync(file)) {
      this.misses += 1;
      return undefined;
    }
    try {
      const seen = statSync(file).mtimeMs;
      if (now - seen > this.ttlSec * 1000) {
        // 复核一次：另一个进程可能刚重写刷新了 mtime，直接删会把新值删掉
        try {
          if (statSync(file).mtimeMs === seen) unlinkSync(file);
        } catch {
          // 已被别人删/换掉
        }
        this.misses += 1;
        return undefined;
      }
      const env = JSON.parse(readFileSync(file, 'utf8')) as Envelope<T>;
      // 短 TTL 条目（降级结果）按自己的过期时刻判定；不能按全局 600s 缓存
      if (env.expiresAt !== undefined && now > env.expiresAt) {
        try {
          unlinkSync(file);
        } catch {
          // 已被删/占用
        }
        this.misses += 1;
        return undefined;
      }
      this.hits += 1;
      return env.value;
    } catch {
      // 半写 / 损坏的条目：删掉让它自愈，否则 TTL 内每次都解析失败、每次重打引擎
      try {
        unlinkSync(file);
      } catch {
        // 删不掉就下次再说
      }
      this.misses += 1;
      return undefined;
    }
  }

  set(key: string, value: T, ttlSecOverride?: number): void {
    if (!this.enabled) return;
    try {
      mkdirSync(this.dir, { recursive: true });
      const now = Date.now();
      // 只有比全局 TTL 更短才有必要写 expiresAt；更长的会被全局 mtime 检查截断
      const expiresAt =
        ttlSecOverride !== undefined && ttlSecOverride < this.ttlSec
          ? now + Math.max(0, ttlSecOverride) * 1000
          : undefined;
      const env: Envelope<T> = { at: now, value, ...(expiresAt !== undefined ? { expiresAt } : {}) };
      // 先写临时文件再 rename：另一进程同一 key 的 get() 不会读到半截 JSON
      const target = join(this.dir, `${key}.json`);
      const tmp = `${target}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(env), 'utf8');
      renameSync(tmp, target);
    } catch {
      // 写失败时把临时文件也清掉：rename 在 Windows 上被占用而失败时，
      // .tmp 会永久残留，而 prune 只扫 .json，长期运行会无界累积
      try {
        unlinkSync(join(this.dir, `${key}.json.${process.pid}.tmp`));
      } catch {
        // 没有残留或删不掉
      }
    }
    // 一个 query 一个文件，常驻进程长期跑会无限堆积。每写一批顺手清过期文件；
    // 只在启动时 prune 一次的话，跑上几周磁盘就全是再也不会读到的陈旧条目。
    // 走异步：同步 readdir + 逐文件 stat 会阻塞事件循环，而这里在计费之后
    this.writes += 1;
    // 新增条目后下次 stats() 需重新扫描目录
    this.statsCache = null;
    if (this.writes % 100 === 0) void this.pruneAsync();
  }

  /** prune 的异步版，供 set() 调用，不阻塞请求路径 */
  async pruneAsync(): Promise<void> {
    try {
      // ttl=0 表示关闭缓存，不是「全部过期」：否则会把整个目录删光
      if (!this.enabled) return;
      if (!existsSync(this.dir)) return;
      const cutoff = Date.now() - this.ttlSec * 1000;
      const names = await readdir(this.dir);
      await Promise.all(
        names
          // .tmp 是 set() 写到一半的残留（进程被杀 / rename 失败），按 mtime 一并清
          .filter((name) => name.endsWith('.json') || name.endsWith('.tmp'))
          .map(async (name) => {
            try {
              const file = join(this.dir, name);
              if ((await stat(file)).mtimeMs < cutoff) await unlink(file);
            } catch {
              // 单个文件失败无所谓，下一轮还会再扫到
            }
          }),
      );
    } catch {
      // 目录级别失败（ENOENT / EACCES）放弃这一轮
    }
  }

  prune(): void {
    // 整个函数都必须兜住异常：它由 set() 顺带调用，而 set() 发生在引擎已经
    // 调用并计费之后。缓存目录被删掉/被同步盘临时拿走时抛出去，会把一次
    // 本来成功的搜索变成 500，代价和收益完全不对称
    try {
      if (!this.enabled) return;
      if (!existsSync(this.dir)) return;
      const cutoff = Date.now() - this.ttlSec * 1000;
      for (const name of readdirSync(this.dir)) {
        if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue;
        const file = join(this.dir, name);
        try {
          if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
        } catch {
          // 单个文件stat/删除失败无所谓，下一轮还会再扫到
        }
      }
    } catch {
      // 目录级别失败（ENOENT / EACCES / 网络盘掉线）直接放弃这一轮清理
    }
  }
}

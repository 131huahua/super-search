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
}

export class DiskCache<T> {
  private writes = 0;

  constructor(
    private readonly dir: string,
    private ttlSec: number,
  ) {}

  configure(ttlSec: number): void {
    this.ttlSec = ttlSec;
  }

  static keyOf(parts: unknown): string {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  }

  /** ttlSec <= 0 表示「关掉缓存」：不读也不写，而不是写满再全部过期 */
  private get enabled(): boolean {
    return this.ttlSec > 0;
  }

  get(key: string): T | undefined {
    if (!this.enabled) return undefined;
    const file = join(this.dir, `${key}.json`);
    if (!existsSync(file)) return undefined;
    try {
      const seen = statSync(file).mtimeMs;
      if (Date.now() - seen > this.ttlSec * 1000) {
        // 复核一次：另一个进程可能刚重写刷新了 mtime，直接删会把新值删掉
        try {
          if (statSync(file).mtimeMs === seen) unlinkSync(file);
        } catch {
          // 已被别人删/换掉
        }
        return undefined;
      }
      const env = JSON.parse(readFileSync(file, 'utf8')) as Envelope<T>;
      return env.value;
    } catch {
      // 半写 / 损坏的条目：删掉让它自愈，否则 TTL 内每次都解析失败、每次重打引擎
      try {
        unlinkSync(file);
      } catch {
        // 删不掉就下次再说
      }
      return undefined;
    }
  }

  set(key: string, value: T): void {
    if (!this.enabled) return;
    try {
      mkdirSync(this.dir, { recursive: true });
      const env: Envelope<T> = { at: Date.now(), value };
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

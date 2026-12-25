import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { redactSecrets, type ErrorKind } from './errors.js';

const BASE_COOLDOWN_MS: Record<ErrorKind, number> = {
  auth: 60 * 60_000,
  rate_limit: 60_000,
  quota: 60 * 60_000,
  transient: 30_000,
  schema: 10 * 60_000,
  network: 30_000,
  bad_request: 10 * 60_000,
};

const MAX_TRANSIENT_COOLDOWN_MS = 10 * 60_000;
/** 默认冷却的上限；再长就当作对方给了个不可信的值 */
const MAX_COOLDOWN_MS = 2 * 60 * 60_000;
/** 但上游明确说了「几小时/某天之后恢复」时，按它来，只兜一个 7 天的天花板 */
const MAX_EXPLICIT_RESET_MS = 7 * 24 * 60 * 60_000;

export interface ProviderHealth {
  id: string;
  coolForMs: number;
  failures: number;
  lastError?: { kind: ErrorKind; message: string; at: number };
}

/**
 * key 指纹：用来区分同一引擎的多把 key，同时避免把 key 本身写进冷却文件。
 * 输入：任意 key 字符串；输出：`<32 位 hash>:<长度>`。
 * 带长度是为了降低 32 位哈希的碰撞概率——两把不同的 key 撞成同一个指纹，
 * 会让你换上的新 key 顶着一把坏 key 的冷却。
 */
export function keyFingerprint(key: string): string {
  const text = String(key ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${hash.toString(16).padStart(8, '0')}:${text.length}`;
}

/**
 * 从错误文本里读「什么时候恢复」。HTTP 的 Retry-After 头已经由 classifyHttp 解析，
 * 这里兜的是响应体里的自然语言：`reset in 3 hours`、
 * `reset at 2026-11-15T00:00:00Z`、`monthly quota`。
 *
 * 输入：错误消息；输出：毫秒数或 undefined。
 */
export function parseResetFromText(message: string): number | undefined {
  const text = String(message ?? '');
  if (text === '') return undefined;

  const retry =
    /retry[- ]?after[:\s]+(\d{1,7})\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hours?|d|days?)?/i.exec(
      text,
    );
  if (retry) return clampExplicit(Number(retry[1]) * unitScale(retry[2] ?? 's'));

  const inMatch =
    /reset[s]?\s+in\s+(\d{1,4})\s*(second|sec|minute|min|hour|hr|day)s?/i.exec(text);
  if (inMatch) return clampExplicit(Number(inMatch[1]) * unitScale(inMatch[2] ?? 's'));

  // 时间戳可能带 Z / 时区偏移（上游常见 2026-11-15T00:00:00+08:00）；
  // 不把偏移吃进捕获组的话，Date.parse 会按本地时区解释，非 +08 机器上整体偏几小时
  const atMatch =
    /reset[s]?\s+(?:at|on)\s+(\d{4}-\d{2}-\d{2}[T ][\d:]{5,8}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(text);
  if (atMatch) {
    const stamp = Date.parse(atMatch[1]!.replace(' ', 'T'));
    if (Number.isFinite(stamp)) return clampExplicit(stamp - Date.now());
  }

  // 「日额度」按一小时算：tavily 的匿名档回的就是 daily_cap_reached，
  // 按 60 秒冷却会让它在额度耗尽的一整天里每分钟都白撞一次
  if (/daily/i.test(text) && /(cap|limit|quota)/i.test(text)) return 60 * 60_000;
  if (/per day/i.test(text)) return 60 * 60_000;

  // 「月度额度」这类没有具体时刻的：按一天算，既不清得比真实早，
  // 也不会把引擎关满一个月
  if (/monthly|per month|monthly quota/i.test(text)) return 24 * 60 * 60_000;
  return undefined;
}

function unitScale(unit: string): number {
  const u = unit.toLowerCase();
  // 'milliseconds' 以 mi 开头，只判 startsWith('ms') 会漏到下面的 m（分钟）分支
  if (u === 'ms' || u.startsWith('milli')) return 1;
  if (u.startsWith('msec')) return 1;
  if (u.startsWith('h')) return 3_600_000;
  if (u.startsWith('m')) return 60_000;
  if (u.startsWith('d')) return 86_400_000;
  return 1_000;
}

function clampExplicit(ms: number): number {
  if (!Number.isFinite(ms)) return MAX_EXPLICIT_RESET_MS;
  return Math.min(MAX_EXPLICIT_RESET_MS, Math.max(5_000, ms));
}

interface Entry {
  until: number;
  cls: ErrorKind;
  reason: string;
  /** 这条冷却是什么时候写下的；跨进程合并时用来判断「谁更新」 */
  at: number;
}

interface PersistedFile {
  version: 1;
  entries: Record<string, { until: number; cls: string; reason: string; at?: number }>;
  /**
   * 清除记录：id → 清除时刻。
   * 另一个进程内存里可能还留着这条冷却（它启动更早），合并时用 cleared 压掉，
   * 否则「刚解冻」会被对方的下一次 persist 重新写回磁盘。
   */
  cleared?: Record<string, number>;
}

/** 文件 mtime（毫秒）；不存在或读不到返回 0 */
function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

export interface HealthOptions {
  /** 冷却落盘路径；不传就是纯内存（测试与 stdio 子进程都走这条） */
  statePath?: string | null;
  now?: () => number;
}

/**
 * 引擎健康表。
 *
 * 与旧版的区别只有一处，但影响很大：冷却可以按 **引擎 × key** 记，
 * 一把 key 撞了 429 不会连累同一引擎的另一把；同时把有限时长的冷却落盘，
 * 进程重启后仍然生效——否则每次重启都等于把「这个 key 已经废了」这件事忘掉。
 */
export class HealthRegistry {
  /** key: 引擎 id，或 `引擎 id#<key 指纹>` */
  private readonly entries = new Map<string, Entry>();
  private readonly failures = new Map<string, number>();
  private readonly lastError = new Map<string, { kind: ErrorKind; message: string; at: number }>();
  /** 每个引擎当前登记的 key 指纹；只有登记过才能判断「是不是所有 key 都在冷却」 */
  private readonly keys = new Map<string, string[]>();
  /** 本进程主动清掉的条目：id → 清除时刻；persist 时既跳过磁盘旧条目，也写进 cleared */
  private readonly removed = new Map<string, number>();
  /** 最近一次从磁盘读入的 mtime，用来做跨进程同步 */
  private lastLoadMtime = 0;
  private readonly now: () => number;
  private readonly statePath: string | null;
  private persistFailed = false;

  constructor(opts: HealthOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.statePath = opts.statePath ?? null;
    this.load();
  }

  /** 配置重载时同步 key 池：只存指纹，内存里不保留 key 本身 */
  registerKeys(providerId: string, keys: string[]): void {
    this.keys.set(providerId, keys.map(keyFingerprint));
  }

  /** 只判「引擎级」冷却，忽略各 key 自己的冷却；给「有匿名档可降级」的调用方用 */
  providerWideCooldown(providerId: string): boolean {
    return this.cooling(providerId);
  }

  /** 该引擎的这一把 key 是否正在冷却 */
  keyInCooldown(providerId: string, key: string): boolean {
    const id = `${providerId}#${keyFingerprint(key)}`;
    return this.cooling(id);
  }

  /**
   * 引擎整体是否不可用。
   * 判定顺序：provider 级冷却 → 没登记 key（单 key 时代的旧语义）→
   * 登记过的 key 是不是**全部**在冷却。
   * 只要还有一把可用 key，这个引擎就该继续参与路由，而不是被跳过。
   */
  inCooldown(id: string): boolean {
    if (this.cooling(id)) return true;
    const keys = this.keys.get(id);
    if (!keys || keys.length === 0) return false;
    return keys.every((fp) => this.cooling(`${id}#${fp}`));
  }

  recordSuccess(id: string, key?: string): void {
    const target = key === undefined ? id : `${id}#${keyFingerprint(key)}`;
    // 每次搜索成功都会走到这里；没有东西可清时不该落盘。
    // 之前无条件 persist()，一次三引擎搜索会写三遍文件，纯属放大写盘
    let changed = false;
    if (this.entries.delete(target)) {
      // 记墓碑：persist() 会先读盘再合并，不跳过的话磁盘上那条没到期的冷却会被原样并回来
      this.removed.set(target, this.now());
      changed = true;
    }
    if (this.failures.delete(target)) changed = true;
    // 不清掉的话，面板和 super_status 会在恢复之后继续挂着一条旧的「最后错误」
    if (this.lastError.delete(target)) changed = true;
    if (key === undefined) {
      // 引擎级成功也顺带清掉所有 key 的失败计数与旧错误；
      // 但保留各自的冷却——成功的是某一把，不代表别的 key 也好了
      for (const fp of this.keys.get(id) ?? []) {
        if (this.failures.delete(`${id}#${fp}`)) changed = true;
        if (this.lastError.delete(`${id}#${fp}`)) changed = true;
      }
    }
    if (changed) this.persist();
  }

  /**
   * 记一次失败。
   * @param key 如果失败只归因于某一把 key（401/429/额度），传它；否则留空记到引擎上
   */
  recordFailure(
    id: string,
    kind: ErrorKind,
    message: string,
    retryAfterMs?: number,
    key?: string,
  ): void {
    const target = key === undefined ? id : `${id}#${keyFingerprint(key)}`;
    this.removed.delete(target);
    const count = (this.failures.get(target) ?? 0) + 1;
    this.failures.set(target, count);

    const base = BASE_COOLDOWN_MS[kind];
    // 上游明确给了恢复时间就用它；没给时只有瞬时故障做指数退避。
    // 正文里的 "monthly"/"per day" 只对额度/限流可信：5xx 错误页恰好含这些词时，
    // 不能把一个本应 30 秒恢复的引擎关成 7 天
    const fromText =
      kind === 'quota' || kind === 'rate_limit' ? parseResetFromText(message) : undefined;
    const explicit = retryAfterMs ?? fromText;
    const cooldown =
      kind === 'transient'
        ? Math.max(
            Math.min(MAX_TRANSIENT_COOLDOWN_MS, base * Math.min(2 ** (count - 1), 8)),
            Math.min(explicit ?? 0, MAX_EXPLICIT_RESET_MS),
          )
        : Math.max(base, explicit ?? 0);

    // auth 是「这个 key 现在就是不能用」的强结论，别被一个荒谬的 Retry-After 拖成一整天
    const bounded = kind === 'auth' ? Math.min(cooldown, MAX_COOLDOWN_MS) : Math.min(cooldown, MAX_EXPLICIT_RESET_MS);
    const at = this.now();
    const until = at + bounded;
    const existing = this.entries.get(target);
    // 冷却单调不减：同一目标上一条还没到期且更长时（如 1h auth 冷却期间
    // 并发的 429 只给 60s）不能被一次更轻的失败把期限「洗白」缩短
    const keepExisting = existing !== undefined && existing.until > at && existing.until > until;
    this.entries.set(
      target,
      keepExisting
        ? // 保留更长的期限/类别，但刷新 at：这是一次新的失败，不能被更早的 cleared 墓碑压掉
          { ...existing, at }
        : {
            until,
            cls: kind,
            reason: kind,
            at,
          },
    );
    // 上游错误体可能原样回显 key；lastError 会出现在 /api/status 与 super_status 里
    this.lastError.set(target, { kind, message: redactSecrets(message), at });
    this.persist();
  }

  /** 聚合视图：面板与 super_status 只需要「这个引擎最坏的情况」 */
  snapshot(id: string): ProviderHealth {
    let coolForMs = 0;
    let failures = 0;
    let latest: { kind: ErrorKind; message: string; at: number } | undefined;

    const consider = (target: string): void => {
      const until = this.entries.get(target)?.until;
      if (until !== undefined) {
        const left = Math.max(0, until - this.now());
        if (left > coolForMs) coolForMs = left;
      }
      failures += this.failures.get(target) ?? 0;
      const err = this.lastError.get(target);
      if (err && (!latest || err.at > latest.at)) latest = err;
    };

    consider(id);
    for (const fp of this.keys.get(id) ?? []) consider(`${id}#${fp}`);

    return {
      id,
      coolForMs,
      failures,
      ...(latest ? { lastError: latest } : {}),
    };
  }

  private cooling(target: string): boolean {
    // 另一个进程（stdio 子进程）可能刚写下冷却：内存不是唯一真相
    this.refreshFromDisk();
    const entry = this.entries.get(target);
    if (!entry) return false;
    if (this.now() >= entry.until) {
      this.entries.delete(target);
      return false;
    }
    return true;
  }

  /** 读盘：损坏或读不到都当「没有历史」，绝不能因此让服务起不来 */
  private load(): void {
    if (this.statePath === null) return;
    this.lastLoadMtime = 0;
    if (!existsSync(this.statePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<PersistedFile>;
      const cleared = parsed?.cleared && typeof parsed.cleared === 'object' ? parsed.cleared : {};
      const list =
        parsed && typeof parsed.entries === 'object' ? (parsed.entries ?? {}) : {};
      for (const [id, raw] of Object.entries(list)) {
        if (!raw || !Number.isFinite(raw.until)) continue;
        if (raw.until <= this.now()) continue;
        // auth 是「本次进程内」的结论（key 改没改只有重启后才知道），不落盘也不读回
        if (raw.cls === 'auth') continue;
        const at = Number.isFinite(raw.at) ? Number(raw.at) : 0;
        // 清除时间不晚于这条冷却 → 它已经被别的进程解冻过
        if ((cleared[id] ?? 0) >= at) continue;
        this.entries.set(id, {
          until: raw.until,
          cls: (raw.cls as ErrorKind) ?? 'quota',
          reason: String(raw.reason ?? ''),
          at,
        });
      }
      for (const [id, stamp] of Object.entries(cleared)) {
        if (!Number.isFinite(stamp)) continue;
        this.removed.set(id, Number(stamp));
        const held = this.entries.get(id);
        if (held && held.at <= Number(stamp)) this.entries.delete(id);
      }
      this.lastLoadMtime = mtimeOf(this.statePath);
    } catch {
      // 文件坏了就丢掉历史；它只是加速恢复的记忆，不是事实来源
    }
  }

  /**
   * 跨进程同步：别处写过就重读。
   * 只合并「磁盘有、内存没有或更晚」的条目；本进程更晚的记录保留，
   * 已清除的条目按 cleared 压掉。
   */
  private refreshFromDisk(): void {
    if (this.statePath === null) return;
    const mtime = mtimeOf(this.statePath);
    if (mtime === 0 || mtime <= this.lastLoadMtime) return;
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<PersistedFile>;
      const cleared = parsed?.cleared && typeof parsed.cleared === 'object' ? parsed.cleared : {};
      for (const [id, raw] of Object.entries(parsed?.entries ?? {})) {
        if (!raw || !Number.isFinite(raw.until)) continue;
        if (raw.until <= this.now()) continue;
        if (raw.cls === 'auth') continue;
        const at = Number.isFinite(raw.at) ? Number(raw.at) : 0;
        if ((cleared[id] ?? 0) >= at) continue;
        if ((this.removed.get(id) ?? 0) >= at) continue;
        const existing = this.entries.get(id);
        if (existing && existing.until >= raw.until) continue;
        this.entries.set(id, {
          until: raw.until,
          cls: (raw.cls as ErrorKind) ?? 'quota',
          reason: String(raw.reason ?? ''),
          at,
        });
      }
      for (const [id, stamp] of Object.entries(cleared)) {
        if (!Number.isFinite(stamp)) continue;
        const local = this.removed.get(id) ?? 0;
        if (Number(stamp) > local) this.removed.set(id, Number(stamp));
        // cleared 的语义是「另一个进程已经解冻」：只记墓碑不够，
        // 本进程内存里那条冷却也要真的撤掉，否则运行期仍会跳过该引擎
        const held = this.entries.get(id);
        if (held && held.at <= Number(stamp)) this.entries.delete(id);
      }
      this.lastLoadMtime = mtime;
    } catch {
      // 读失败沿用内存视图
    }
  }

  /**
   * 落盘。只写「有限时长」的条目：auth 这类 session 冷却属于本次进程的结论，
   * 写进去等于让一次贴错 key 在重启后继续生效。
   */
  private persist(): void {
    const statePath = this.statePath;
    if (statePath === null) return;
    try {
      // 冷启动时 ~/.websearch 可能还不存在：withLock 第一步是 openSync(lock,'wx')，
      // 目录缺失会抛 ENOENT，导致冷却永远落不了盘
      mkdirSync(dirname(statePath), { recursive: true });
      this.withLock(() => {
        const entries: PersistedFile['entries'] = {};
        const cleared: Record<string, number> = {};

        // 先读盘：HTTP 守护进程与 stdio 子进程共用一个文件。合并规则：
        // 1) 本进程刚清掉的（removed）压掉磁盘旧条目；
        // 2) 磁盘上记录的 cleared 也压掉——那是另一个进程已经解冻过的结论；
        // 3) 同一 id 取更晚解冻的那条，保守优先。
        try {
          const disk = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<PersistedFile>;
          for (const [id, stamp] of Object.entries(disk?.cleared ?? {})) {
            if (Number.isFinite(stamp)) cleared[id] = Number(stamp);
          }
          for (const [id, raw] of Object.entries(disk?.entries ?? {})) {
            if (!raw || !Number.isFinite(raw.until)) continue;
            if (raw.until <= this.now()) continue;
            const at = Number.isFinite(raw.at) ? Number(raw.at) : 0;
            if ((this.removed.get(id) ?? 0) >= at) continue;
            if ((cleared[id] ?? 0) >= at) continue;
            entries[id] = {
              until: raw.until,
              cls: raw.cls ?? 'quota',
              reason: String(raw.reason ?? ''),
              at,
            };
          }
        } catch {
          // 读不到 / 文件坏了就以本进程为准
        }

        for (const [id, stamp] of this.removed) {
          if (stamp > (cleared[id] ?? 0)) cleared[id] = stamp;
        }
        // 墓碑只用于抑制「旧条目被写回」；比最长冷却（7 天）还老的清除记录
        // 不可能再压住有效条目，长期运行不能让它们无界增长
        const tombstoneCutoff = this.now() - MAX_EXPLICIT_RESET_MS;
        for (const [id, stamp] of Object.entries(cleared)) {
          if (stamp < tombstoneCutoff) delete cleared[id];
        }

        for (const [id, entry] of this.entries) {
          if (!Number.isFinite(entry.until)) continue;
          if (entry.until <= this.now()) continue;
          if (entry.cls === 'auth') continue;
          // 别处已经解冻过、且清除时间不早于这条 → 不要再写回去
          if ((cleared[id] ?? 0) >= entry.at) continue;
          const existing = entries[id];
          if (existing && existing.until > entry.until) continue;
          entries[id] = { until: entry.until, cls: entry.cls, reason: entry.cls, at: entry.at };
        }

        // 临时文件名带 pid：两个进程用同一个 .tmp 时，rename 的一瞬间会互相截断
        const tmp = `${statePath}.${process.pid}.tmp`;
        try {
          writeFileSync(
            tmp,
            JSON.stringify({ version: 1, entries, cleared } satisfies PersistedFile),
            'utf8',
          );
          renameSync(tmp, statePath);
        } catch (err) {
          // 写失败（磁盘满/Windows 占用）时把本轮临时文件清掉，不让带 pid 的 .tmp 无界残留
          try {
            rmSync(tmp, { force: true });
          } catch {
            // 临时文件可能还没创建出来，或删不掉
          }
          throw err;
        }
        this.lastLoadMtime = mtimeOf(statePath);
        // 写成功之后才清墓碑：写失败时下一次仍要压住这些条目
        this.removed.clear();
      });
    } catch (err) {
      // 冷却写不进去不影响搜索正确性，只影响重启后的记忆；只提示一次，避免刷屏
      if (!this.persistFailed) {
        this.persistFailed = true;
        process.stderr.write(
          `[health] 冷却状态无法落盘：${err instanceof Error ? err.message : String(err)}
`,
        );
      }
    }
  }

  /**
   * 冷却文件的跨进程互斥。
   * 输入：临界区回调；输出：回调返回值。
   * 为什么需要：两个进程同时「读-改-写」会互相覆盖，刚解冻的 key 被写回去、
   * 或者新冷却被丢掉；用 wx 创建的锁文件 + 5 秒过期兜底，等待用同步 Atomics.wait。
   */
  private withLock<T>(fn: () => T): T {
    const lockPath = `${this.statePath}.lock`;
    // 每个持有者的身份标记：只有自己写下的锁才允许自己删
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // 搜索请求路径上会同步进这里，不能等太久：拿不到锁就放弃这次落盘（下次再写）
    const deadline = Date.now() + 250;
    for (;;) {
      let fd: number;
      try {
        fd = openSync(lockPath, 'wx');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        let stale = false;
        try {
          stale = Date.now() - statSync(lockPath).mtimeMs > 5000;
        } catch {
          // 锁刚好被释放：下一轮直接抢
        }
        if (stale) {
          // 直接 rm 有竞态：两个等待者都判 stale，后删的那个会删掉对方刚重建的锁。
          // rename 是原子的，只有一个能把旧锁抢走
          const aside = `${lockPath}.stale-${process.pid}-${Math.random().toString(36).slice(2)}`;
          try {
            renameSync(lockPath, aside);
            rmSync(aside, { force: true });
          } catch {
            // 被别人抢先接管了，下一轮重试
          }
          continue;
        }
        if (Date.now() > deadline) throw new Error('冷却锁超时');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
      // 写 token 失败必须清掉刚建的锁并关 fd，否则异常路径会把锁残留 5 秒
      try {
        writeSync(fd, token);
      } catch (err) {
        try {
          closeSync(fd);
        } catch {
          // fd 已失效
        }
        rmSync(lockPath, { force: true });
        throw err;
      }
      closeSync(fd);
      break;
    }
    try {
      return fn();
    } finally {
      // 只删自己那把：内容对不上说明锁已被别的进程接管重建
      try {
        if (readFileSync(lockPath, 'utf8') === token) rmSync(lockPath, { force: true });
      } catch {
        // 锁已不在
      }
    }
  }
}

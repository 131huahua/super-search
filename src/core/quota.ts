import { mkdirSync, readdirSync, renameSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { PolicyMode, ProviderQuota, SkipReason } from './route.js';
import { resetOccurrences, type QuotaResetRule } from './quotaWatch.js';

interface UsageEntry {
  monthlyKey?: string;
  /** 计入「计费周期次数上限」的用量：monthly / paid / 带 limit 的 free 累加，one-time 不累加 */
  monthlyUsed?: number;
  /** 本月调用次数（所有引擎都记，按自然月重置；与 monthlyUsed 的计费口径分开） */
  monthCalls?: number;
  /** 本月花费；monthlyKey 变了就归零，月限额量的就是它 */
  monthSpentCny?: number;
  oneTimeUsed?: number;
  dayKey?: string;
  dayCalls?: number;
  daySpentCny?: number;
  /** 累计花费，永不归零——只用于展示，不再是默认闸门 */
  spentCny?: number;
  /** 累计调用次数，永不归零（展示用；旧账本升级时从本月次数起算） */
  totalCalls?: number;
  /** 官方额度周期的起点（ISO 时间；用于按官方刷新时间而不是自然月滚零） */
  cycleKey?: string;
  /** 当前官方周期内计入额度的调用次数（自然月规则下与 monthlyUsed 同口径，按天规则每天归零） */
  cycleCalls?: number;
}

interface LedgerFile {
  version: 1;
  providers: Record<string, UsageEntry>;
}

/** 一次记账带来的增量。写成增量而不是绝对值，才能安全地叠到别的进程写下的那份账本上 */
interface Delta {
  monthly: number;
  oneTime: number;
  /** 当日调用次数增量 */
  calls: number;
  /** 本月调用次数增量（所有引擎都记） */
  monthCalls: number;
  /** 累计调用次数增量（所有引擎都记，永不归零） */
  totalCalls: number;
  /** 官方周期内调用次数增量（仅对配置官方刷新规则且实际用了 key 的调用累加） */
  cycleCalls: number;
  dayCost: number;
  /** 本月花费增量；与 totalCost 分开记，月限额与累计展示各用各的 */
  monthCost: number;
  totalCost: number;
  /** 这笔调用的发生时刻：日/月归属按它算，而不是按落盘时刻 */
  at?: number;
}

export interface LedgerSnapshot {
  used: number;
  limit?: number;
  remaining?: number;
  dayCalls: number;
  /** 本月调用次数（自然月重置；旧快照缺失时按 0 兜底） */
  monthCalls: number;
  /** 累计调用次数（永不重置） */
  totalCalls: number;
  /** 官方周期内调用次数（仅在配置了官方刷新规则时返回；按 rules 的重置时刻归零） */
  cycleCalls?: number;
  /** 当前官方周期起点 ISO（规则为固定未来时间时可能缺省） */
  cycleStartAt?: string;
  /** 每日次数上限（配置了才有） */
  limitDaily?: number;
  /** 每月次数上限（配置了才有） */
  limitMonthly?: number;
  daySpentCny: number;
  monthSpentCny: number;
  spentCny: number;
}

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function monthKey(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function dayKey(d = new Date()): string {
  return `${monthKey(d)}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 本地额度账本。引擎自己的额度有三种语义：
 * monthly 按自然月重置，one-time 永不重置，paid 按自然月计次 + 累计花费。
 * 累计花费之上还有一道总闸 totalCny：撞上就一次性停掉所有付费引擎，
 * 且不会自动恢复——只有人去把总闸调高。
 * 写入走单队列 + 临时文件 rename。**但原子写只保证一份文件不被写坏**：
 * HTTP 守护进程和 stdio 子进程会同时写同一个 usage.json，各自持有一份内存快照，
 * 谁后写谁就把对方的记录整段抹掉，累计花费能凭空倒退。所以每次落盘都在锁内
 * 重新读盘、叠加本进程的增量，再写回。
 */
/** 账本可选项：官方周期解析器让同一份账本按各引擎官方刷新规则滚零，而预算仍按自然月。 */
export interface QuotaLedgerOptions {
  monthlyCny?: number;
  totalCny: number;
  policy: PolicyMode;
  /** 输入 provider id，返回官方重置规则；无规则/不刷新返回 undefined（保持自然月口径） */
  cycleResolver?: (providerId: string) => QuotaResetRule | undefined;
  /** 当前时间（毫秒）；测试可注入假时钟验证跨周期，默认 Date.now */
  now?: () => number;
}

export class QuotaLedger {
  private data: LedgerFile;
  private queue: Promise<void> = Promise.resolve();
  private pending = new Map<string, Delta>();
  private queued = false;
  /** 已放出去、还没结算的调用：预占额度用 */
  private inflight = new Map<string, { units: number; costCny: number }>();
  /**
   * 跨进程预占广播：每个进程把自己的 inflight 写进 reservations.<pid>.json。
   * 只靠本进程 inflight 的话，HTTP daemon 与 stdio 子进程会各自认为「额度还够」，
   * 同时放行最后几笔付费调用。写失败只影响精度，不影响正确性。
   */
  private reservationPath(): string {
    return join(dirname(this.filePath), `reservations.${process.pid}.json`);
  }

  private writeReservations(): void {
    try {
      const path = this.reservationPath();
      mkdirSync(dirname(path), { recursive: true });
      const items: Record<string, { units: number; costCny: number }> = {};
      for (const [id, held] of this.inflight) items[id] = { ...held };
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ at: Date.now(), items }), 'utf8');
      renameSync(tmp, path);
    } catch {
      // 预占广播失败：本进程的闸门仍然有效
    }
  }

  /** 其它进程在途预占的花费（过期文件按持有者崩溃处理） */
  private foreignReservedCny(): number {
    const dir = dirname(this.filePath);
    const self = basename(this.reservationPath());
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return 0;
    }
    let total = 0;
    for (const name of names) {
      if (!/^reservations\.\d+\.json$/.test(name) || name === self) continue;
      const file = join(dir, name);
      try {
        const data = JSON.parse(readFileSync(file, 'utf8')) as {
          at?: number;
          items?: Record<string, { costCny?: number }>;
        };
        if (!data?.at || Date.now() - data.at > 120_000) {
          unlinkSync(file);
          continue;
        }
        for (const held of Object.values(data.items ?? {})) {
          total += Number(held?.costCny) || 0;
        }
      } catch {
        // 半写/损坏的广播文件忽略
      }
    }
    return total;
  }

  /** 进程退出时清掉自己的预占文件 */
  private dropReservations(): void {
    try {
      rmSync(this.reservationPath(), { force: true });
    } catch {
      // 忽略
    }
  }
  /** 落盘健康度：失败次数与最后一次错误，doctor / 状态页可读 */
  private writeFailures = 0;
  private lastWriteError: string | null = null;
  /** 上一次从磁盘读入（或写入）时的 mtime，用来判断别的进程有没有改过账本 */
  private lastLoadMtime = 0;

  constructor(
    private readonly filePath: string,
    private opts: QuotaLedgerOptions,
  ) {
    try {
      this.data = this.read();
    } catch (err) {
      // 启动时读不到（权限 / 共享冲突）不该让服务起不来，更不能隔离文件——先用空账本，
      // 写入路径会重新读一次，届时拿到真实数据就叠回去了
      process.stderr.write(
        `[ledger] 账本暂时无法读取：${err instanceof Error ? err.message : String(err)}\n`,
      );
      this.data = { version: 1, providers: {} };
      // 读失败时不要把当前 mtime 记成「已读」：否则 refresh 永远不会再尝试
      this.lastLoadMtime = 0;
      return;
    }
    this.lastLoadMtime = mtimeOf(this.filePath);
  }

  /**
   * 跨进程同步：另一个进程（HTTP 守护进程 / stdio 子进程）改过账本就重新读一遍。
   * 不做这一步，总闸只看得见本进程花出去的钱——两个进程会各自放行最后一份额度。
   */
  refresh(): void {
    const mtime = mtimeOf(this.filePath);
    if (mtime === 0 || mtime <= this.lastLoadMtime) return;
    try {
      const disk = this.read();
      // 内存里还没落盘的增量要叠回去，否则会被磁盘版本覆盖
      for (const [id, delta] of this.pending) this.applyDelta(disk, id, delta);
      this.data = disk;
      this.lastLoadMtime = mtime;
    } catch {
      // 读失败就沿用内存视图，别把这次搜索拖垮
    }
  }

  configure(opts: { monthlyCny?: number; totalCny: number; policy: PolicyMode }): void {
    // 保留构造时注入的 cycleResolver：configure 只改预算/策略，不能顺手把官方周期规则清掉
    this.opts = { ...this.opts, ...opts };
  }

  /** 账本使用的当前时间；独立成方法方便测试注入时钟，不改变生产默认值。 */
  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private read(): LedgerFile {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, providers: {} };
      // 读不到 ≠ 内容坏了。EACCES / EBUSY / 同步盘短暂锁住时若照样隔离账本，
      // 累计花费会被清零，而总闸量的正是它。抛出去让调用方保留内存视图
      throw err;
    }
    try {
      const parsed = JSON.parse(raw) as LedgerFile;
      if (!parsed || typeof parsed !== 'object' || !parsed.providers) {
        throw new Error('结构不对');
      }
      // 旧账本只记当日花费。累计值从它起算——宁可少算历史，也不能把已花的钱当没花过
      const currentMonth = monthKey();
      for (const entry of Object.values(parsed.providers)) {
        // 旧账本没有周期字段；非法类型直接丢弃，下一次 roll 会重新迁移
        if (entry.cycleKey !== undefined && typeof entry.cycleKey !== 'string') delete entry.cycleKey;
        if (
          entry.cycleCalls !== undefined &&
          (typeof entry.cycleCalls !== 'number' || !Number.isFinite(entry.cycleCalls) || entry.cycleCalls < 0)
        ) {
          delete entry.cycleCalls;
        }
        if (entry.spentCny === undefined) entry.spentCny = entry.daySpentCny ?? 0;
        // 旧账本没有「本月调用次数/累计调用次数」：用 monthlyUsed（计费口径）起算，
        // 但同月里当日调用数更大时以当日为准（free 无上限引擎 monthlyUsed 恒为 0，
        // 只看它会把今天刚打过的次数显示成 0）；宁可少算历史也不编造
        const monthFallback = entry.monthlyUsed ?? 0;
        if (entry.monthCalls === undefined) {
          entry.monthCalls =
            entry.monthlyKey === currentMonth
              ? Math.max(monthFallback, entry.dayCalls ?? 0)
              : monthFallback;
        } else if (entry.monthlyKey === currentMonth && entry.monthCalls < (entry.dayCalls ?? 0)) {
          // 修复历史版本迁移后留下的「日 24 / 月 0」倒挂
          entry.monthCalls = entry.dayCalls ?? 0;
        }
        if (entry.totalCalls === undefined || entry.totalCalls < (entry.monthCalls ?? 0)) {
          entry.totalCalls = entry.monthCalls ?? 0;
        }
        // 2026-12-08 之前没有「本月花费」字段。升级当天的账本里只有当日花费，
        // 直接按 0 起步会出现「今日 ¥0.09、本月 ¥0」这种自相矛盾的展示，
        // 所以把同一天、同一月的当日花费一次性补进来；之后再按增量累加，不会重复计。
        if (entry.monthSpentCny === undefined) {
          const sameMonth = entry.monthlyKey === monthKey();
          const sameDay = entry.dayKey === dayKey();
          entry.monthSpentCny = sameMonth && sameDay ? (entry.daySpentCny ?? 0) : 0;
        }
      }
      return parsed;
    } catch {
      // 账本坏了不能静默从零起算：总闸量的就是这里的累计花费。
      // 先挪到一边留证，再从零开始，并在 stderr 上说出来
      const aside = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        renameSync(this.filePath, aside);
      } catch {
        /* 挪不动就算了，下面照样从头算 */
      }
      process.stderr.write(`[ledger] 账本无法解析，已移到 ${aside}，本次按内存视图继续\n`);
      throw new Error('账本损坏，已隔离');
    }
  }

  private entry(id: string): UsageEntry {
    const existing = this.data.providers[id];
    if (existing) return existing;
    const fresh: UsageEntry = {};
    this.data.providers[id] = fresh;
    return fresh;
  }

  private roll(entry: UsageEntry, at: number = Date.now(), id?: string): void {
    // 用「这笔调用发生的时刻」而不是当前时刻：23:59:59 的调用如果等到 00:00:01
    // 才落盘，按落盘时间算就会被记到新的一天 / 新的月
    const when = new Date(at);
    const today = dayKey(when);
    // 只向前翻页：另一进程 00:00 后先写了新日期，此时再把 23:59 的旧增量应用回来，
    // 无条件清零会把新月份的花费抹掉（键是 YYYY-MM-DD/YYYY-MM，字符串可直接比较）
    if (entry.dayKey !== today && (!entry.dayKey || today > entry.dayKey)) {
      entry.dayKey = today;
      entry.dayCalls = 0;
      entry.daySpentCny = 0;
    }
    const thisMonth = monthKey(when);
    if (entry.monthlyKey !== thisMonth && (!entry.monthlyKey || thisMonth > entry.monthlyKey)) {
      entry.monthlyKey = thisMonth;
      entry.monthlyUsed = 0;
      entry.monthCalls = 0;
      // 月限额跟着自然月归零；累计 spentCny / totalCalls 不动
      entry.monthSpentCny = 0;
    }

    // 官方额度周期：预算/统计仍按自然月，但「已用/额度余量」跟引擎自己的官方刷新时刻走
    const rule = id ? this.opts.cycleResolver?.(id) : undefined;
    if (!rule) return;
    const prev = resetOccurrences(rule, at).prev;
    const key = prev !== undefined ? new Date(prev).toISOString() : 'initial';
    if (entry.cycleKey === undefined) {
      // 升级迁移：自然月 1 日规则先沿用本月次数，按天规则沿用当日次数（避免一升级就把已用清零）；
      // 自定义续期日（如 Firecrawl 27 日）没有历史周期数据，不能拿整月次数冒充，只能从 0 起算
      const naturalMonthly = rule.type === 'monthly-day' && rule.day === 1 && (rule.hour ?? 0) === 0 && (rule.minute ?? 0) === 0;
      const naturalDaily = rule.type === 'daily' && (rule.hour ?? 0) === 0 && (rule.minute ?? 0) === 0;
      entry.cycleCalls = naturalMonthly ? (entry.monthCalls ?? 0) : naturalDaily ? (entry.dayCalls ?? 0) : 0;
      entry.cycleKey = key;
    } else if (
      entry.cycleKey !== key &&
      (entry.cycleKey === 'initial' || (key !== 'initial' && key > entry.cycleKey))
    ) {
      // 只向前跨周期归零：多条增量乱序补写时，旧周期事件不能把新周期计数抹掉
      entry.cycleKey = key;
      entry.cycleCalls = 0;
    }
  }

  /** 当前额度口径的已用次数：one-time 只看一次性累计；有官方规则的按官方周期；其余按自然月。 */
  private usedFor(id: string, entry: UsageEntry, quota: ProviderQuota | undefined): number {
    if (quota?.kind === 'one-time') return entry.oneTimeUsed ?? 0;
    return this.opts.cycleResolver?.(id) ? (entry.cycleCalls ?? 0) : (entry.monthlyUsed ?? 0);
  }

  private applyDelta(file: LedgerFile, id: string, d: Delta): void {
    const entry = file.providers[id] ?? (file.providers[id] = {});
    this.roll(entry, d.at, id);
    entry.cycleCalls = (entry.cycleCalls ?? 0) + d.cycleCalls;
    entry.monthlyUsed = (entry.monthlyUsed ?? 0) + d.monthly;
    entry.monthCalls = (entry.monthCalls ?? 0) + d.monthCalls;
    entry.monthSpentCny = (entry.monthSpentCny ?? 0) + d.monthCost;
    entry.oneTimeUsed = (entry.oneTimeUsed ?? 0) + d.oneTime;
    entry.dayCalls = (entry.dayCalls ?? 0) + d.calls;
    entry.daySpentCny = (entry.daySpentCny ?? 0) + d.dayCost;
    entry.spentCny = (entry.spentCny ?? 0) + d.totalCost;
    entry.totalCalls = (entry.totalCalls ?? 0) + d.totalCalls;
  }

  /**
   * 日/月通用次数上限是否已到（含在途预占）。
   * 输入：账本条目、额度配置、额外在途次数；输出：true = 再打一次会超限。
   * 为什么与 limit 分开：limit 跟着计费周期（one-time / monthly / paid），
   * 而 limitDaily / limitMonthly 对所有带 key 引擎都适用，按自然日/自然月重置。
   */
  private overCountCap(entry: UsageEntry, quota: ProviderQuota, extraUnits = 0): boolean {
    if (
      quota.limitDaily !== undefined &&
      (entry.dayCalls ?? 0) + extraUnits >= quota.limitDaily
    ) {
      return true;
    }
    if (
      quota.limitMonthly !== undefined &&
      (entry.monthCalls ?? 0) + extraUnits >= quota.limitMonthly
    ) {
      return true;
    }
    return false;
  }

  canCall(id: string, quota: ProviderQuota | undefined): boolean {
    if (!quota) return true;
    // free 又没有任何次数上限时，根本不用碰账本
    if (
      quota.kind === 'free' &&
      quota.limit === undefined &&
      quota.limitDaily === undefined &&
      quota.limitMonthly === undefined
    ) {
      return true;
    }

    // 只读：不存在就当作空条目，不往 data 里插空壳。
    // 路由会在缓存命中判断之前对每个候选调一次 canCall，
    // 用 entry() 插空壳等于让一次纯读变成写，还会被后续落盘写进账本
    const entry: UsageEntry = this.data.providers[id] ?? {};
    this.roll(entry, this.now(), id);

    // paid：策略 → 总闸 → 次数上限，依次收窄
    if (quota.kind === 'paid') {
      if (this.opts.policy !== 'allow-paid') return false;
      if (this.budgetExhausted()) return false;
    }
    if (this.overCountCap(entry, quota)) return false;
    if (quota.kind === 'one-time') {
      return quota.limit === undefined || this.usedFor(id, entry, quota) < quota.limit;
    }
    if (quota.kind === 'monthly' || quota.kind === 'free' || quota.kind === 'paid') {
      return quota.limit === undefined || this.usedFor(id, entry, quota) < quota.limit;
    }
    return true;
  }

  /**
   * 付费闸门是否已经撞上。
   * 两道闸各自可选：月限额（默认）按自然月归零，累计总闸（默认 0 = 关闭）只涨不降。
   * 哪个配了、撞了它就算撞闸；两个都配时任一撞上即停。
   */
  budgetExhausted(): boolean {
    this.refresh();
    // 在途调用也要算进去：本进程的 inflight + 其它进程广播的预占
    const inflight = this.inflightCostCny() + this.foreignReservedCny();
    const monthly = this.opts.monthlyCny ?? 0;
    if (monthly > 0 && this.monthSpentCny() + inflight >= monthly) {
      return true;
    }
    if (this.opts.totalCny > 0 && this.totalSpentCny() + inflight >= this.opts.totalCny) {
      return true;
    }
    return false;
  }

  /** 本月花费（跨引擎求和）；月度键对不上的条目算作 0 */
  monthSpentCny(): number {
    this.refresh();
    const thisMonth = monthKey();
    let total = 0;
    for (const entry of Object.values(this.data.providers)) {
      if (entry.monthlyKey === thisMonth) total += entry.monthSpentCny ?? 0;
    }
    return Math.round(total * 10000) / 10000;
  }

  private inflightCostCny(): number {
    let total = 0;
    for (const held of this.inflight.values()) total += held.costCny;
    return total;
  }

  /**
   * 派发前预占一次调用。返回 true 表示占到了，否则是被哪一道拦下的。
   * 额度检查和记账之间隔着一次网络往返，不预占的话 N 个并发搜索会同时通过检查再一起记账。
   */
  reserve(id: string, quota: ProviderQuota | undefined, costCny: number): true | SkipReason {
    if (!quota) return true;

    if (quota.kind === 'paid') {
      if (this.opts.policy !== 'allow-paid') return 'paid_disabled';
      // 预占必须和 budgetExhausted() 同口径：月限额与累计总闸都算上，
      // 否则 totalCny=0（月限额模式）时这里会拿「已花 > 0」直接拒掉全部付费调用。
      // 其它进程广播的在途预占也要计入：HTTP 守护进程与 stdio 子进程各自只看
      // 自己的 inflight 时，会同时放行最后一笔额度（双花）
      const inflight = this.inflightCostCny() + this.foreignReservedCny();
      const monthly = this.opts.monthlyCny ?? 0;
      if (monthly > 0 && this.monthSpentCny() + inflight + costCny > monthly) {
        return 'budget_exhausted';
      }
      if (this.opts.totalCny > 0 && this.totalSpentCny() + inflight + costCny > this.opts.totalCny) {
        return 'budget_exhausted';
      }
    }

    // 必须在 monthSpentCny()/totalSpentCny() 之后取：它们内部的 refresh() 会把
    // this.data 整体换成磁盘版本，之前取的 entry 变成孤儿，limit 判断会读到
    // 刷新前的旧用量，跨进程时少算别人刚记的次数并放行
    const entry = this.entry(id);
    this.roll(entry, this.now(), id);
    const held = this.inflight.get(id) ?? { units: 0, costCny: 0 };
    // 日/月次数上限：把本引擎已放出去的在途调用一起算上，防止并发越过上限
    if (this.overCountCap(entry, quota, held.units)) return 'quota_exhausted';
    if (quota.limit !== undefined) {
      const used = this.usedFor(id, entry, quota);
      if (used + held.units + 1 > quota.limit) return 'quota_exhausted';
    }

    this.inflight.set(id, { units: held.units + 1, costCny: held.costCny + costCny });
    this.writeReservations();
    return true;
  }

  /** 结算/释放预占。成功时调用方紧接着 record()，这里只负责把占用减掉。 */
  settle(id: string, costCny: number): void {
    const held = this.inflight.get(id);
    if (!held) return;
    const units = held.units - 1;
    const cost = Math.max(0, held.costCny - costCny);
    if (units <= 0) this.inflight.delete(id);
    else this.inflight.set(id, { units, costCny: cost });
    this.writeReservations();
  }

  record(
    id: string,
    quota: ProviderQuota | undefined,
    usage: { costCny?: number; units?: number } = {},
  ): void {
    const units = usage.units ?? 1;
    const cost = usage.costCny ?? 0;
    // 只有实际用了引擎 key（quota 非 undefined）的调用才计入官方额度周期；匿名兜底不占官方额度
    const cycleCalls = quota !== undefined && this.opts.cycleResolver?.(id) ? units : 0;
    const d: Delta = {
      monthly:
        quota?.kind === 'monthly' ||
        quota?.kind === 'paid' ||
        (quota?.kind === 'free' && quota.limit !== undefined)
          ? units
          : 0,
      oneTime: quota?.kind === 'one-time' ? units : 0,
      // 日/月调用次数与 totalCalls 都按 units 记，不能日次数恒加 1：
      // 否则 units>1 的调用会让 limitDaily 少算（与 limitMonthly 口径分裂）
      calls: units,
      monthCalls: units,
      totalCalls: units,
      cycleCalls,
      dayCost: cost,
      monthCost: cost,
      totalCost: cost,
      at: this.now(),
    };

    this.applyDelta(this.data, id, d);

    const acc = this.pending.get(id);
    if (acc) {
      acc.monthly += d.monthly;
      acc.oneTime += d.oneTime;
      acc.calls += d.calls;
      acc.monthCalls += d.monthCalls;
      acc.totalCalls += d.totalCalls;
      acc.cycleCalls += d.cycleCalls;
      acc.dayCost += d.dayCost;
      acc.monthCost += d.monthCost;
      acc.totalCost += d.totalCost;
      acc.at = Math.max(acc.at ?? 0, d.at ?? this.now());
    } else {
      this.pending.set(id, { ...d });
    }

    this.persist();
  }

  dailySpentCny(): number {
    this.refresh();
    let total = 0;
    const today = dayKey();
    for (const entry of Object.values(this.data.providers)) {
      if (entry.dayKey === today) total += entry.daySpentCny ?? 0;
    }
    return Math.round(total * 10000) / 10000;
  }

  totalSpentCny(): number {
    this.refresh();
    let total = 0;
    for (const entry of Object.values(this.data.providers)) total += entry.spentCny ?? 0;
    return Math.round(total * 10000) / 10000;
  }

  snapshot(id: string, quota: ProviderQuota | undefined): LedgerSnapshot {
    // 同样是只读：super_status / /api/status 会遍历全部引擎，
    // 在这里插空壳会让「看一眼状态」也改动账本
    this.refresh();
    const entry: UsageEntry = this.data.providers[id] ?? {};
    this.roll(entry, this.now(), id);
    const rule = this.opts.cycleResolver?.(id);
    const used = this.usedFor(id, entry, quota);
    const limit = quota?.limit;
    return {
      used,
      limit,
      remaining: limit === undefined ? undefined : Math.max(0, limit - used),
      dayCalls: entry.dayCalls ?? 0,
      monthCalls: entry.monthCalls ?? 0,
      totalCalls: entry.totalCalls ?? 0,
      ...(rule
        ? {
            cycleCalls: entry.cycleCalls ?? 0,
            ...(entry.cycleKey && entry.cycleKey !== 'initial' ? { cycleStartAt: entry.cycleKey } : {}),
          }
        : {}),
      ...(quota?.limitDaily !== undefined ? { limitDaily: quota.limitDaily } : {}),
      ...(quota?.limitMonthly !== undefined ? { limitMonthly: quota.limitMonthly } : {}),
      daySpentCny: Math.round((entry.daySpentCny ?? 0) * 10000) / 10000,
      monthSpentCny: Math.round((entry.monthSpentCny ?? 0) * 10000) / 10000,
      spentCny: Math.round((entry.spentCny ?? 0) * 10000) / 10000,
    };
  }

  async flush(): Promise<void> {
    this.dropReservations();
    await this.queue;
    // 上一次写盘失败时 pending 还留着，而队列已经空了；进程退出前再试一次，
    // 否则这笔增量就跟着进程一起消失（recovery 原本只能等下一条 record）
    if (this.pending.size > 0) {
      this.persist();
      await this.queue;
    }
  }

  /** 写盘健康度：失败次数与最后一次错误，供 doctor / 状态页展示 */
  writeHealth(): { failures: number; lastError: string | null } {
    return { failures: this.writeFailures, lastError: this.lastWriteError };
  }

  private persist(): void {
    // 一次搜索通常连记好几笔，已经排上的那一趟会把增量一起写掉，不必每笔都落一次盘
    if (this.queued) return;
    this.queued = true;
    this.queue = this.queue
      .then(async () => {
        this.queued = false;
        await this.writeMerged();
      })
      .catch((err: unknown) => {
        // 账本写失败不能拖垮搜索；pending 没被消费，下一次写盘会带上这批增量重试。
        // 但失败本身必须留痕——静默重试会让"累计花费少记"完全不可见
        this.queued = false;
        this.writeFailures += 1;
        this.lastWriteError = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[ledger] 写盘失败（累计 ${this.writeFailures} 次），增量已保留待重试：${this.lastWriteError}\n`,
        );
      });
  }

  private async writeMerged(): Promise<void> {
    mkdirSync(dirname(this.filePath), { recursive: true });
    await this.withLock(async () => {
      if (this.pending.size === 0) return;
      // 锁内重读：另一进程这几百毫秒里写的记录必须叠上去，不能被这份快照覆盖
      const disk = this.read();
      // 复制一份再写，**不提前清空 pending**：写盘失败时这批增量必须还在。
      // 之前是先 `this.pending = new Map()` 再写，失败就被 catch 吞掉，
      // 累计花费永久少记——而总闸量的正是这个累计值。
      //
      // 必须是**深拷贝**：`record()` 在写盘期间会就地累加 `this.pending` 里的同名
      // Delta 对象，浅拷贝只复制引用，consumePending 会把这些新到的增量一并减掉。
      const batch = new Map(
        [...this.pending].map(([id, delta]) => [id, { ...delta }] as const),
      );
      for (const [id, d] of batch) this.applyDelta(disk, id, d);

      const tmp = `${this.filePath}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(disk, null, 2), 'utf8');
      await rename(tmp, this.filePath);

      // 确认落盘成功后才消费这批；写盘期间新来的 record() 留在 pending 里等下次
      this.consumePending(batch);
      this.lastLoadMtime = mtimeOf(this.filePath);

      this.data = disk;
      for (const [id, d] of this.pending) this.applyDelta(this.data, id, d);
    });
  }

  /** 从 pending 里扣掉已经写进磁盘的那部分增量，扣空的条目直接移除。 */
  private consumePending(batch: Map<string, Delta>): void {
    for (const [id, d] of batch) {
      const current = this.pending.get(id);
      if (!current) continue;
      current.monthly -= d.monthly;
      current.oneTime -= d.oneTime;
      current.calls -= d.calls;
      current.monthCalls -= d.monthCalls;
      current.totalCalls -= d.totalCalls;
      current.cycleCalls -= d.cycleCalls;
      current.dayCost -= d.dayCost;
      current.monthCost -= d.monthCost;
      current.totalCost -= d.totalCost;
      if (
        current.monthly === 0 &&
        current.oneTime === 0 &&
        current.calls === 0 &&
        current.monthCalls === 0 &&
        current.totalCalls === 0 &&
        current.cycleCalls === 0 &&
        current.dayCost === 0 &&
        current.monthCost === 0 &&
        current.totalCost === 0
      ) {
        this.pending.delete(id);
      }
    }
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockPath = `${this.filePath}.lock`;
    // 每个持有者的身份标记：只有自己写下的锁才允许自己删。
    // 否则锁被超时抢走并重建之后，原持有者退出时会顺手删掉别人的锁。
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const deadline = Date.now() + 3000;
    for (;;) {
      let handle;
      try {
        handle = await open(lockPath, 'wx');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        // 持锁进程崩了会留下死锁文件。判活靠 mtime，而活着的持有者每秒刷一次心跳，
        // 所以「5 秒没动」才等于「它真的死了」——慢写盘不会再被误判成死锁而抢走
        // 判活失败（锁刚好被释放）不能直接 continue：那样会绕开下面的
        // 超时检查与退避等待，同步盘上 stat 持续报错时就会变成忙等空转
        let stale = false;
        try {
          const st = await stat(lockPath);
          stale = Date.now() - st.mtimeMs > 5000;
        } catch {
          stale = false;
        }
        if (stale) {
          // 直接 rm 有竞态：两个等待者都判 stale，后删的那个会删掉对方刚重建的锁。
          // rename 是原子的，只有一个能把旧锁抢走
          const aside = `${lockPath}.stale-${process.pid}-${Math.random().toString(36).slice(2)}`;
          try {
            await rename(lockPath, aside);
            await rm(aside, { force: true });
          } catch {
            // 被别人抢先接管了，下一轮重试
          }
          continue;
        }
        if (Date.now() > deadline) throw new Error('账本锁超时');
        await new Promise((r) => setTimeout(r, 10 + Math.random() * 20));
        continue;
      }

      await handle.writeFile(token, 'utf8').catch(() => {});

      // 心跳：把 mtime 一直保持在新近，避免一次慢写（大账本 / 网络盘 / 休眠恢复）
      // 被另一个进程判死抢锁，两边同时进临界区，后写的把前写的记录覆盖掉
      const heartbeat = setInterval(() => {
        const now = new Date();
        void utimes(lockPath, now, now).catch(() => {});
      }, 1000);
      heartbeat.unref?.();

      try {
        return await fn();
      } finally {
        clearInterval(heartbeat);
        await handle.close().catch(() => {});
        // 只删自己那把：内容对不上说明锁已经被别人重建过
        const current = await readFile(lockPath, 'utf8').catch(() => '');
        if (current === token) await rm(lockPath, { force: true });
      }
    }
  }
}

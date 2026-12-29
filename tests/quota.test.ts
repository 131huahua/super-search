import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { QuotaLedger } from '../src/core/quota.js';
import type { QuotaResetRule } from '../src/core/quotaWatch.js';

const dirs: string[] = [];
const ledgers: QuotaLedger[] = [];

function make(policy: 'free-only' | 'allow-paid' = 'allow-paid', totalCny = 50) {
  const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
  dirs.push(dir);
  const file = join(dir, 'usage.json');
  const ledger = new QuotaLedger(file, { policy, totalCny });
  ledgers.push(ledger);
  return { ledger, file };
}

afterEach(async () => {
  // 排队的写盘要先落完再删目录：否则 record() 之后的异步写会撞上已被删除的目录，
  // 留下一堆 ENOENT 噪声，反而遮住真正的写盘失败
  await Promise.all(ledgers.splice(0).map((ledger) => ledger.flush().catch(() => {})));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('额度账本', () => {
  it('free 没设上限时永远允许', () => {
    const { ledger } = make();
    expect(ledger.canCall('x', { kind: 'free' })).toBe(true);
    expect(ledger.canCall('x', undefined)).toBe(true);
  });

  it('free 一旦被设了次数上限也要拦', () => {
    const { ledger } = make();
    const quota = { kind: 'free' as const, limit: 2 };
    expect(ledger.canCall('x', quota)).toBe(true);
    ledger.record('x', quota);
    ledger.record('x', quota);
    expect(ledger.canCall('x', quota)).toBe(false);
  });

  it('record 的 dayCalls 与 monthCalls/totalCalls 同按 units 累加，limitDaily 不被少算', () => {
    const { ledger } = make();
    const quota = { kind: 'free' as const, limitDaily: 3 };
    ledger.record('x', quota, { units: 2 });
    const snap = ledger.snapshot('x', quota);
    expect(snap.dayCalls).toBe(2);
    expect(snap.monthCalls).toBe(2);
    expect(snap.totalCalls).toBe(2);

    // 已用 2/3：第一笔还在途时第二笔就应被日上限拦住
    expect(ledger.reserve('x', quota, 0)).toBe(true);
    expect(ledger.reserve('x', quota, 0)).toBe('quota_exhausted');
    ledger.settle('x', 0);
  });

  it('monthly 用满后拒绝', () => {
    const { ledger } = make();
    const quota = { kind: 'monthly' as const, limit: 2 };
    expect(ledger.canCall('x', quota)).toBe(true);
    ledger.record('x', quota);
    ledger.record('x', quota);
    expect(ledger.canCall('x', quota)).toBe(false);
    expect(ledger.snapshot('x', quota).used).toBe(2);
  });

  it('one-time 不受月度重置影响', () => {
    // 直接写一份「上个月用过一次」的账本再加载：只 record() 一次测不到跨月重置
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const file = join(dir, 'usage.json');
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        providers: { x: { monthlyKey: '2020-01', monthlyUsed: 1, oneTimeUsed: 1, spentCny: 0 } },
      }),
      'utf8',
    );
    const ledger = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 50 });
    ledgers.push(ledger);

    const quota = { kind: 'one-time' as const, limit: 1 };
    expect(ledger.canCall('x', quota)).toBe(false);
  });

  it('paid 在 free-only 下直接拒绝', () => {
    const { ledger } = make('free-only');
    expect(ledger.canCall('x', { kind: 'paid', unitPriceCny: 0.03 })).toBe(false);
  });

  it('总闸撞上后所有付费引擎一起停，不管单个引擎还剩几次', () => {
    const { ledger } = make('allow-paid', 5);
    const a = { kind: 'paid' as const, unitPriceCny: 3, limit: 999 };
    const b = { kind: 'paid' as const, unitPriceCny: 3, limit: 999 };
    expect(ledger.canCall('a', a)).toBe(true);
    expect(ledger.canCall('b', b)).toBe(true);

    ledger.record('a', a, { costCny: 3 });
    expect(ledger.canCall('b', b)).toBe(true);

    ledger.record('b', b, { costCny: 3 });
    expect(ledger.budgetExhausted()).toBe(true);
    expect(ledger.canCall('a', a)).toBe(false);
    expect(ledger.canCall('b', b)).toBe(false);
    expect(ledger.totalSpentCny()).toBe(6);
  });

  it('提高总闸后立刻恢复，不需要别的动作', () => {
    const { ledger } = make('allow-paid', 5);
    const quota = { kind: 'paid' as const, unitPriceCny: 3 };
    ledger.record('x', quota, { costCny: 6 });
    expect(ledger.canCall('x', quota)).toBe(false);

    ledger.configure({ totalCny: 10, policy: 'allow-paid' });
    expect(ledger.canCall('x', quota)).toBe(true);
  });

  it('总闸不随日期重置——昨天的花费今天照样压着', async () => {
    const { ledger, file } = make('allow-paid', 5);
    ledger.record('x', { kind: 'paid', unitPriceCny: 6 }, { costCny: 6 });
    expect(ledger.budgetExhausted()).toBe(true);
    await ledger.flush();

    // 把当日标记推到很久以前，模拟过了一夜：当日花费清零，累计花费不动
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      providers: Record<string, { dayKey?: string }>;
    };
    parsed.providers.x!.dayKey = '2000-01-01';
    writeFileSync(file, JSON.stringify(parsed), 'utf8');

    const next = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 5 });
    expect(next.dailySpentCny()).toBe(0);
    expect(next.totalSpentCny()).toBe(6);
    expect(next.budgetExhausted()).toBe(true);
  });

  it('付费引擎自己的次数上限独立生效', () => {
    const { ledger } = make('allow-paid', 100);
    const quota = { kind: 'paid' as const, unitPriceCny: 0.03, limit: 2 };
    ledger.record('x', quota, { costCny: 0.03 });
    ledger.record('x', quota, { costCny: 0.03 });
    expect(ledger.canCall('x', quota)).toBe(false);
    // 次数用完不等于总闸断了
    expect(ledger.budgetExhausted()).toBe(false);
  });

  it('旧账本读取时把当日花费迁成累计值', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const file = join(dir, 'usage.json');
    const today = new Date();
    const key = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        providers: { x: { dayKey: key, dayCalls: 3, daySpentCny: 4 } },
      }),
      'utf8',
    );

    const ledger = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 5 });
    expect(ledger.totalSpentCny()).toBe(4);
    expect(ledger.budgetExhausted()).toBe(false);
  });

  it('连续 record 的增量求和正确，且落盘是完整快照（并发交错另见「写盘期间到达的增量」）', async () => {
    const { ledger, file } = make();
    const quota = { kind: 'free' as const };
    for (let i = 0; i < 100; i += 1) ledger.record('x', quota, { costCny: 0.001 });
    await ledger.flush();

    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      providers: Record<string, { dayCalls: number; daySpentCny: number; spentCny: number }>;
    };
    expect(parsed.providers.x?.dayCalls).toBe(100);
    expect(parsed.providers.x?.daySpentCny).toBeCloseTo(0.1);
    expect(parsed.providers.x?.spentCny).toBeCloseTo(0.1);
  });

  it('两个进程写同一个账本不会互相覆盖', async () => {
    const { file } = make();
    const quota = { kind: 'paid' as const, unitPriceCny: 0.5 };
    // 守护进程和 stdio 子进程各自持有一份内存快照，同时往一个文件里写
    const daemon = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 50 });
    const stdio = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 50 });

    daemon.record('bocha', quota, { costCny: 0.5 });
    stdio.record('zhipu', quota, { costCny: 0.5 });
    daemon.record('bocha', quota, { costCny: 0.5 });
    await Promise.all([daemon.flush(), stdio.flush()]);

    const fresh = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 50 });
    expect(fresh.totalSpentCny()).toBeCloseTo(1.5);
    expect(fresh.snapshot('bocha', quota).used).toBe(2);
    expect(fresh.snapshot('zhipu', quota).used).toBe(1);
  });

  it('预占挡住并发超闸：在途花费也算进总闸', () => {
    const { ledger } = make('allow-paid', 2);
    const quota = { kind: 'paid' as const, unitPriceCny: 0.6 };
    expect(ledger.reserve('a', quota, 0.6)).toBe(true);
    expect(ledger.reserve('b', quota, 0.6)).toBe(true);
    expect(ledger.reserve('c', quota, 0.6)).toBe(true);
    // 1.8 已在途，再占一笔就超过 2
    expect(ledger.reserve('d', quota, 0.6)).toBe('budget_exhausted');
    // 记完账释放预占，仍不该放开
    for (const id of ['a', 'b', 'c']) {
      ledger.record(id, quota, { costCny: 0.6 });
      ledger.settle(id, 0.6);
    }
    expect(ledger.totalSpentCny()).toBeCloseTo(1.8);
    expect(ledger.reserve('d', quota, 0.6)).toBe('budget_exhausted');
  });

  it('预占也算进单个引擎的次数上限', () => {
    const { ledger } = make('allow-paid', 100);
    const quota = { kind: 'paid' as const, unitPriceCny: 0.01, limit: 2 };
    expect(ledger.reserve('x', quota, 0.01)).toBe(true);
    expect(ledger.reserve('x', quota, 0.01)).toBe(true);
    expect(ledger.reserve('x', quota, 0.01)).toBe('quota_exhausted');
    // 失败释放后额度回来
    ledger.settle('x', 0.01);
    expect(ledger.reserve('x', quota, 0.01)).toBe(true);
  });

  it('月限额模式下预占按本月花费拦，totalCny=0 不会误拒所有付费调用', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const file = join(dir, 'usage.json');
    const ledger = new QuotaLedger(file, { policy: 'allow-paid', monthlyCny: 1, totalCny: 0 });
    ledgers.push(ledger);
    const paid = { kind: 'paid' as const, unitPriceCny: 0.6 };

    // totalCny=0 表示「不设累计闸」；预占不能拿它当上限，否则第一笔就被拒
    expect(ledger.reserve('x', paid, 0.6)).toBe(true);
    ledger.settle('x', 0.6);
    ledger.record('x', paid, { costCny: 0.6 });

    // 剩余 0.4：0.5 这一笔应当被本月限额拦住
    expect(ledger.reserve('x', paid, 0.5)).toBe('budget_exhausted');
    expect(ledger.reserve('x', paid, 0.3)).toBe(true);
  });

  it('写盘失败时增量不丢，下一次写盘会补上', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    // 把目标文件的父路径先做成一个普通文件：mkdirSync(dirname) 会 ENOTDIR，
    // 写盘必然失败。不依赖实现内部的临时文件名
    const blocker = join(dir, 'blocked');
    writeFileSync(blocker, 'x', 'utf8');
    const file = join(blocker, 'usage.json');
    const ledger = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 5 });
    ledgers.push(ledger);
    const quota = { kind: 'paid' as const, unitPriceCny: 0.5 };

    ledger.record('bocha', quota, { costCny: 0.5, units: 1 });
    await ledger.flush();

    expect(ledger.writeHealth().failures).toBeGreaterThan(0);
    // 失败后内存视图照常有这一笔
    expect(ledger.totalSpentCny()).toBeCloseTo(0.5);

    // 把障碍变成真的目录再记一笔：两笔都必须落到磁盘，而不是只剩后一笔
    rmSync(blocker, { force: true });
    mkdirSync(blocker, { recursive: true });
    ledger.record('bocha', quota, { costCny: 0.5, units: 1 });
    await ledger.flush();

    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      providers: Record<string, { spentCny: number; monthlyUsed: number }>;
    };
    expect(parsed.providers.bocha?.spentCny).toBeCloseTo(1);
    expect(parsed.providers.bocha?.monthlyUsed).toBe(2);
  });

  it('写盘期间到达的增量不会被一起减掉', async () => {
    const { ledger, file } = make('allow-paid', 50);
    const quota = { kind: 'free' as const };

    // 一边记一边 flush，尽量让新的 record() 落在 writeMerged 的 await 窗口里。
    // 若 batch 只是浅拷贝，consumePending 会把这些新到的增量一起减掉。
    const writer = (async () => {
      for (let i = 0; i < 300; i += 1) {
        ledger.record('x', quota, { costCny: 0.001 });
        if (i % 5 === 0) await new Promise((resolve) => setImmediate(resolve));
      }
    })();

    for (let i = 0; i < 60; i += 1) {
      await ledger.flush();
      await new Promise((resolve) => setImmediate(resolve));
    }

    await writer;
    await ledger.flush();

    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      providers: Record<string, { dayCalls: number }>;
    };
    expect(parsed.providers.x?.dayCalls).toBe(300);
  });

  it('refresh 能看到另一个进程花掉的钱', async () => {
    const { file } = make('allow-paid', 1);
    const quota = { kind: 'paid' as const, unitPriceCny: 0.6 };
    const daemon = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 1 });
    const stdio = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 1 });

    daemon.record('x', quota, { costCny: 0.6 });
    await daemon.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));

    // 不做 refresh 的话，stdio 这个进程看不见这笔花费，总闸会被两边各放行一次
    stdio.refresh();
    expect(stdio.totalSpentCny()).toBeCloseTo(0.6);
    expect(stdio.budgetExhausted()).toBe(false);

    daemon.record('x', quota, { costCny: 0.5 });
    await daemon.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    stdio.refresh();
    expect(stdio.budgetExhausted()).toBe(true);
  });

  it('账本损坏时挪到一边留证，而不是静默从零覆盖', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const file = join(dir, 'usage.json');
    writeFileSync(file, '{ 这不是 json', 'utf8');

    const ledger = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 5 });
    expect(ledger.totalSpentCny()).toBe(0);
    expect(readdirSync(dir).some((name) => name.startsWith('usage.json.corrupt-'))).toBe(true);
  });
});   // 额度账本到此结束：月限额是同级 describe，不是嵌套

describe('月限额（2026-12-08）', () => {
  it('本月花费撞上限额就断闸，累计为 0 时不限制', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const file = join(dir, 'usage.json');
    const ledger = new QuotaLedger(file, { policy: 'allow-paid', monthlyCny: 1, totalCny: 0 });
    ledgers.push(ledger);
    const paid = { kind: 'paid' as const, unitPriceCny: 0.6 };

    ledger.record('x', paid, { costCny: 0.6 });
    expect(ledger.budgetExhausted()).toBe(false);
    ledger.record('x', paid, { costCny: 0.5 });
    expect(ledger.monthSpentCny()).toBeCloseTo(1.1);
    expect(ledger.budgetExhausted()).toBe(true);
  });

  it('跨月自动归零：旧月份的 monthSpent 不计入本月，累计仍保留', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const file = join(dir, 'usage.json');
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        providers: { x: { monthlyKey: '2020-01', monthlyUsed: 10, monthSpentCny: 99, spentCny: 5 } },
      }),
      'utf8',
    );

    const ledger = new QuotaLedger(file, { policy: 'allow-paid', monthlyCny: 1, totalCny: 0 });
    ledgers.push(ledger);
    expect(ledger.monthSpentCny()).toBe(0);
    expect(ledger.totalSpentCny()).toBe(5);
    expect(ledger.budgetExhausted()).toBe(false);
  });

  it('旧账本升级当天：本月花费从当日花费回填，不会出现「今日 0.09、本月 0」', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const file = join(dir, 'usage.json');
    const now = new Date();
    const m = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const d = `${m}-${String(now.getDate()).padStart(2, '0')}`;
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        providers: { x: { monthlyKey: m, monthlyUsed: 1, dayKey: d, dayCalls: 2, daySpentCny: 0.09, spentCny: 4 } },
      }),
      'utf8',
    );

    const ledger = new QuotaLedger(file, { policy: 'allow-paid', monthlyCny: 5, totalCny: 0 });
    ledgers.push(ledger);
    expect(ledger.monthSpentCny()).toBeCloseTo(0.09);
    expect(ledger.dailySpentCny()).toBeCloseTo(0.09);
  });
});

describe('调用次数统计（日/月/累计）与日/月次数上限', () => {
  it('所有引擎都记 日/月/累计 调用次数（free 无上限的也记）', async () => {
    const { ledger, file } = make();
    const quota = { kind: 'free' as const };
    ledger.record('jina', quota);
    ledger.record('jina', quota);
    const snap = ledger.snapshot('jina', quota);
    expect(snap.dayCalls).toBe(2);
    expect(snap.monthCalls).toBe(2);
    expect(snap.totalCalls).toBe(2);

    await ledger.flush();
    const disk = JSON.parse(readFileSync(file, 'utf8')) as {
      providers: { jina: { monthCalls: number; totalCalls: number } };
    };
    expect(disk.providers.jina.monthCalls).toBe(2);
    expect(disk.providers.jina.totalCalls).toBe(2);
  });

  it('limitDaily 到达后 canCall 为 false、reserve 返回 quota_exhausted', () => {
    const { ledger } = make();
    const quota = { kind: 'free' as const, limitDaily: 2 };
    expect(ledger.canCall('x', quota)).toBe(true);
    ledger.record('x', quota);
    ledger.record('x', quota);
    expect(ledger.canCall('x', quota)).toBe(false);
    expect(ledger.reserve('x', quota, 0)).toBe('quota_exhausted');
    expect(ledger.snapshot('x', quota).limitDaily).toBe(2);
  });

  it('limitMonthly 按自然月计数拦截（与计费周期 limit 分开）', () => {
    const { ledger } = make();
    const quota = { kind: 'free' as const, limitMonthly: 1 };
    expect(ledger.canCall('x', quota)).toBe(true);
    ledger.record('x', quota);
    expect(ledger.canCall('x', quota)).toBe(false);
    expect(ledger.reserve('x', quota, 0)).toBe('quota_exhausted');
    expect(ledger.snapshot('x', quota).limitMonthly).toBe(1);
  });

  it('付费引擎默认不限次数（只统计展示），配置上限后才拦', () => {
    const { ledger } = make('allow-paid', 0);
    const unlimited = { kind: 'paid' as const, unitPriceCny: 0.01 };
    for (let i = 0; i < 5; i += 1) ledger.record('deepseek', unlimited, { costCny: 0 });
    expect(ledger.canCall('deepseek', unlimited)).toBe(true);
    expect(ledger.snapshot('deepseek', unlimited).totalCalls).toBe(5);

    const capped = { kind: 'paid' as const, unitPriceCny: 0.01, limitDaily: 2 };
    ledger.record('p2', capped, { costCny: 0 });
    ledger.record('p2', capped, { costCny: 0 });
    expect(ledger.canCall('p2', capped)).toBe(false);
  });

  it('reserve 把本引擎在途预占算进日/月次数上限', () => {
    const { ledger } = make('allow-paid', 0);
    const quota = { kind: 'free' as const, limitDaily: 1 };
    expect(ledger.reserve('x', quota, 0)).toBe(true);
    // 第一笔还没 settle，第二笔不能再占（否则并发会越过上限）
    expect(ledger.reserve('x', quota, 0)).toBe('quota_exhausted');
    ledger.settle('x', 0);
    ledger.record('x', quota);
    expect(ledger.reserve('x', quota, 0)).toBe('quota_exhausted');
  });

  it('跨月时 monthCalls 归零而 totalCalls 保留', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const file = join(dir, 'usage.json');
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        providers: {
          x: {
            monthlyKey: '2020-01',
            monthlyUsed: 2,
            monthCalls: 2,
            totalCalls: 5,
            oneTimeUsed: 0,
            dayKey: '2020-01-15',
            dayCalls: 1,
            daySpentCny: 0,
            monthSpentCny: 0,
            spentCny: 0,
          },
        },
      }),
      'utf8',
    );
    const ledger = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 0 });
    ledgers.push(ledger);
    ledger.record('x', { kind: 'free' });
    const snap = ledger.snapshot('x', { kind: 'free' });
    expect(snap.monthCalls).toBe(1);
    expect(snap.totalCalls).toBe(6);
    expect(snap.dayCalls).toBe(1);
  });

  it('旧账本缺 monthCalls/totalCalls 时迁移出合理起点', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const file = join(dir, 'usage.json');
    const now = new Date();
    const m = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const d = `${m}-${String(now.getDate()).padStart(2, '0')}`;
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        providers: { x: { monthlyKey: m, monthlyUsed: 4, dayKey: d, dayCalls: 1 } },
      }),
      'utf8',
    );
    const ledger = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 0 });
    ledgers.push(ledger);
    const snap = ledger.snapshot('x', { kind: 'monthly', limit: 10 });
    expect(snap.monthCalls).toBe(4);
    expect(snap.totalCalls).toBe(4);
  });
});

describe('调用次数展示', () => {
  it('同月旧账本里 free 引擎当日次数大于 monthlyUsed 时，月次数以当日为准', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const file = join(dir, 'usage.json');
    const now = new Date();
    const m = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const d = `${m}-${String(now.getDate()).padStart(2, '0')}`;
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        providers: { ows: { monthlyKey: m, monthlyUsed: 0, dayKey: d, dayCalls: 24 } },
      }),
      'utf8',
    );
    const ledger = new QuotaLedger(file, { policy: 'allow-paid', totalCny: 0 });
    ledgers.push(ledger);
    const snap = ledger.snapshot('ows', { kind: 'free' });
    expect(snap.dayCalls).toBe(24);
    expect(snap.monthCalls).toBe(24);
    expect(snap.totalCalls).toBe(24);
  });
});


describe('官方刷新周期计数', () => {
  const FIRE_CRAWL_RULE = {
    type: 'monthly-day' as const,
    day: 27,
    hour: 0,
    minute: 0,
    timeZone: 'UTC' as const,
  };
  const QIANFAN_RULE = {
    type: 'daily' as const,
    hour: 0,
    minute: 0,
    timeZone: 'Asia/Shanghai' as const,
  };

  function makeCycleLedger(
    file: string,
    rule: QuotaResetRule | undefined,
    clock: { t: number },
  ): QuotaLedger {
    const ledger = new QuotaLedger(file, {
      policy: 'allow-paid',
      totalCny: 50,
      cycleResolver: (id) => (id === 'x' ? rule : undefined),
      now: () => clock.t,
    });
    ledgers.push(ledger);
    return ledger;
  }

  it('Firecrawl 27 日续期：自然月切换不归零，过 27 日才归零并释放限额', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const clock = { t: Date.parse('2026-12-26T10:00:00.000Z') };
    const ledger = makeCycleLedger(join(dir, 'usage.json'), FIRE_CRAWL_RULE, clock);
    const quota = { kind: 'free' as const, limit: 2 };

    ledger.record('x', quota);
    ledger.record('x', quota);
    let snap = ledger.snapshot('x', quota);
    expect(snap.used).toBe(2);
    expect(snap.cycleCalls).toBe(2);
    expect(snap.cycleStartAt).toBe('2026-11-27T00:00:00.000Z');
    expect(ledger.canCall('x', quota)).toBe(false);

    // 跨 27 日 00:00 UTC：周期归零，限额恢复；monthCalls 仍属同一自然月
    clock.t = Date.parse('2026-12-27T00:00:01.000Z');
    snap = ledger.snapshot('x', quota);
    expect(snap.used).toBe(0);
    expect(snap.cycleCalls).toBe(0);
    expect(snap.cycleStartAt).toBe('2026-12-27T00:00:00.000Z');
    expect(snap.monthCalls).toBe(2);
    expect(ledger.canCall('x', quota)).toBe(true);
  });

  it('千帆每日赠送：按北京时间 0 点归零，本机限额与已用跟日周期走', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const clock = { t: Date.parse('2026-12-27T15:00:00.000Z') }; // 北京时间 23:00
    const ledger = makeCycleLedger(join(dir, 'usage.json'), QIANFAN_RULE, clock);
    const quota = { kind: 'free' as const, limit: 1 };

    ledger.record('x', quota);
    let snap = ledger.snapshot('x', quota);
    expect(snap.cycleCalls).toBe(1);
    expect(snap.used).toBe(1);
    expect(snap.cycleStartAt).toBe('2026-12-26T16:00:00.000Z');
    expect(ledger.canCall('x', quota)).toBe(false);

    clock.t = Date.parse('2026-12-27T16:00:01.000Z'); // 北京时间次日 00:00:01
    snap = ledger.snapshot('x', quota);
    expect(snap.cycleCalls).toBe(0);
    expect(snap.used).toBe(0);
    expect(snap.cycleStartAt).toBe('2026-12-27T16:00:00.000Z');
    expect(ledger.canCall('x', quota)).toBe(true);
  });

  it('升级迁移：自然月 1 日规则沿用当前月次数，不会一升级就清零', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const file = join(dir, 'usage.json');
    const now = new Date();
    const m = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const d = `${m}-${String(now.getDate()).padStart(2, '0')}`;
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        providers: {
          x: { monthlyKey: m, monthlyUsed: 4, monthCalls: 4, totalCalls: 4, dayKey: d, dayCalls: 1, spentCny: 0 },
        },
      }),
      'utf8',
    );
    const ledger = new QuotaLedger(file, {
      policy: 'allow-paid',
      totalCny: 50,
      cycleResolver: (id) =>
        id === 'x'
          ? { type: 'monthly-day', day: 1, hour: 0, minute: 0, timeZone: 'UTC' }
          : undefined,
      now: () => now.getTime(),
    });
    ledgers.push(ledger);
    const snap = ledger.snapshot('x', { kind: 'monthly', limit: 10 });
    expect(snap.used).toBe(4);
    expect(snap.cycleCalls).toBe(4);
    expect(snap.cycleStartAt).toBeTruthy();
    expect(ledger.canCall('x', { kind: 'monthly', limit: 4 })).toBe(false);
  });

  it('keyless 兜底（quota=undefined）不占官方周期次数', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wsq-'));
    dirs.push(dir);
    const clock = { t: Date.parse('2026-12-26T10:00:00.000Z') };
    const ledger = makeCycleLedger(join(dir, 'usage.json'), FIRE_CRAWL_RULE, clock);
    ledger.record('x', undefined);
    const snap = ledger.snapshot('x', { kind: 'free' });
    expect(snap.cycleCalls).toBe(0);
    expect(snap.used).toBe(0);
    expect(snap.monthCalls).toBe(1);
  });
});

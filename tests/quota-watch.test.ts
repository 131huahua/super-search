import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  QuotaWatchStore,
  normalizeResetRule,
  resetOccurrences,
  type QuotaWatchSnapshot,
} from '../src/core/quotaWatch.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ws-qw-'));
  dirs.push(dir);
  return join(dir, 'quota-watch.json');
}

function byId(snapshot: QuotaWatchSnapshot, id: string) {
  const entry = snapshot.entries.find((e) => e.provider === id);
  if (!entry) throw new Error(`missing ${id}`);
  return entry;
}

describe('官方额度刷新规则与提醒', () => {
  it('默认规则区分全账号统一与按账号周期，并给出正确的下次刷新', () => {
    // 2026-12-27 18:00 北京时间（10:00 UTC）：Brave/Tavily 距 1 月 1 日不足 7 天，进入即将刷新
    const store = new QuotaWatchStore(freshFile());
    const snap = store.snapshot(new Date('2026-12-27T10:00:00.000Z'));
    expect(snap.entries).toHaveLength(10);

    const exa = byId(snap, 'exa');
    expect(exa).toMatchObject({
      cycle: 'calendar-month',
      accountScope: 'all',
      state: 'unchecked',
      nextResetAt: '2027-01-01T00:00:00.000Z',
      resetRule: { type: 'monthly-day', day: 1, hour: 0, minute: 0, timeZone: 'UTC' },
    });
    expect(exa.checkedAt).toBeUndefined();

    const tavily = byId(snap, 'tavily');
    expect(tavily).toMatchObject({
      cycle: 'calendar-month',
      accountScope: 'all',
      state: 'soon',
      nextResetAt: '2027-01-01T00:00:00.000Z',
    });
    expect(tavily.lastKnownRemaining?.zh).toContain('417');

    const firecrawl = byId(snap, 'firecrawl');
    expect(firecrawl).toMatchObject({
      cycle: 'billing-cycle',
      accountScope: 'per-account',
      state: 'ok',
      nextResetAt: '2027-01-27T00:00:00.000Z',
      lastResetAt: '2026-12-27T00:00:00.000Z',
    });
    // 27 日是账号自己的续期日，不是全账号统一自然月
    expect(firecrawl.resetLabel.zh).toContain('续期日');

    expect(byId(snap, 'brave')).toMatchObject({
      accountScope: 'all',
      state: 'soon',
      nextResetAt: '2027-01-01T00:00:00.000Z',
    });
    expect(byId(snap, 'serper')).toMatchObject({ cycle: 'prepaid', state: 'none' });
    expect(byId(snap, 'serper').nextResetAt).toBeUndefined();
    expect(byId(snap, 'deepseek')).toMatchObject({ cycle: 'prepaid', state: 'none' });
    expect(byId(snap, 'jina')).toMatchObject({ cycle: 'prepaid', state: 'none' });

    const qianfan = byId(snap, 'qianfan');
    expect(qianfan).toMatchObject({
      cycle: 'daily',
      accountScope: 'all',
      state: 'unchecked',
      nextResetAt: '2026-12-27T16:00:00.000Z',
    });

    // 提醒只列活跃项：即将刷新（Tavily/Brave）+ 待登录核对（Exa/博查/智谱/千帆）
    const levels = snap.reminders.map((r) => `${r.provider}:${r.level}`);
    expect(levels).toEqual(
      expect.arrayContaining([
        'exa:unchecked',
        'tavily:soon',
        'brave:soon',
        'bocha:unchecked',
        'zhipu:unchecked',
        'qianfan:unchecked',
      ]),
    );
    expect(levels.some((l) => l.startsWith('firecrawl:'))).toBe(false);
    expect(levels.some((l) => l.startsWith('serper:'))).toBe(false);
    const tavilyReminder = snap.reminders.find((r) => r.provider === 'tavily');
    expect(tavilyReminder?.message.zh).toContain('2027-01-01 00:00 UTC');
    expect(tavilyReminder?.message.en).toContain('2027-01-01 00:00 UTC');
  });

  it('官方刷新时间已过而记录未更新时进入「已刷新待核对」', () => {
    const store = new QuotaWatchStore(freshFile());
    const snap = store.snapshot(new Date('2027-01-01T00:00:01.000Z'));
    const tavily = byId(snap, 'tavily');
    expect(tavily.state).toBe('due');
    expect(tavily.lastResetAt).toBe('2027-01-01T00:00:00.000Z');
    expect(tavily.nextResetAt).toBe('2027-02-01T00:00:00.000Z');
    expect(tavily.reminder?.level).toBe('due');
    expect(tavily.reminder?.message.zh).toContain('已刷新');
    expect(byId(snap, 'brave').state).toBe('due');
    // 还没到 27 日的 Firecrawl 不应误报
    expect(byId(snap, 'firecrawl').state).toBe('ok');
  });

  it('写回核对结果后清除到期提醒并持久化，重启后仍保留', () => {
    const file = freshFile();
    const store = new QuotaWatchStore(file);
    const checkedAt = new Date('2027-01-02T03:00:00.000Z');
    const entry = store.recordCheck(
      { provider: 'tavily', remaining: '剩余 900 / 1,000 credits' },
      checkedAt,
    );
    expect(entry.state).toBe('ok');
    expect(entry.checkedAt).toBe(checkedAt.toISOString());
    expect(entry.lastKnownRemaining).toEqual({
      zh: '剩余 900 / 1,000 credits',
      en: '剩余 900 / 1,000 credits',
    });

    const reloaded = new QuotaWatchStore(file);
    const snap = reloaded.snapshot(checkedAt);
    const tavily = byId(snap, 'tavily');
    expect(tavily.state).toBe('ok');
    expect(tavily.lastKnownRemaining?.zh).toBe('剩余 900 / 1,000 credits');
    expect(snap.reminders.some((r) => r.provider === 'tavily')).toBe(false);
  });

  it('支持改刷新日/时区、双语余额，并拒绝未知引擎或非法规则', () => {
    const file = freshFile();
    const store = new QuotaWatchStore(file);
    const entry = store.recordCheck(
      {
        provider: 'firecrawl',
        resetRule: { type: 'monthly-day', day: 15, hour: 9, minute: 30, timeZone: 'Asia/Shanghai' },
        remaining: { zh: '剩 800 credits', en: '800 credits left' },
      },
      new Date('2027-01-10T00:00:00.000Z'),
    );
    expect(entry.nextResetAt).toBe('2027-01-15T01:30:00.000Z');
    expect(entry.state).toBe('soon');
    expect(entry.lastKnownRemaining).toEqual({ zh: '剩 800 credits', en: '800 credits left' });

    expect(() => store.recordCheck({ provider: 'nope' })).toThrow(/未知引擎/);
    expect(() =>
      store.recordCheck({ provider: 'exa', resetRule: { type: 'monthly-day', day: 40 } }),
    ).toThrow(/day/);
    expect(() => store.recordCheck({ provider: 'exa', remaining: '   ' })).toThrow(/remaining/);
    // 清除规则：确认不再自动刷新后不保留旧的 monthly-day
    const cleared = store.recordCheck({ provider: 'firecrawl', resetRule: null });
    expect(cleared.resetRule).toBeUndefined();
    expect(cleared.state).toBe('none');
  });

  it('刷新时间计算覆盖 UTC、北京时间、每月夹到月末与固定一次性时间', () => {
    const utcMonthly = normalizeResetRule({ type: 'monthly-day', day: 31, timeZone: 'UTC' });
    // 2 月没有 31 日 → 夹到 2 月 28 日
    expect(resetOccurrences(utcMonthly, Date.parse('2027-02-10T00:00:00Z'))).toEqual({
      prev: Date.parse('2027-01-31T00:00:00Z'),
      next: Date.parse('2027-02-28T00:00:00Z'),
    });
    const shanghaiDaily = normalizeResetRule({
      type: 'daily',
      hour: 0,
      minute: 0,
      timeZone: 'Asia/Shanghai',
    });
    // UTC 15:59 还是北京时间 23:59 → 下一次是 16:00 UTC
    expect(resetOccurrences(shanghaiDaily, Date.parse('2026-12-27T15:59:00Z'))).toEqual({
      prev: Date.parse('2026-12-26T16:00:00Z'),
      next: Date.parse('2026-12-27T16:00:00Z'),
    });
    // UTC 16:00 恰好北京时间 0:00 → 本次已发生，上一次就是它
    expect(resetOccurrences(shanghaiDaily, Date.parse('2026-12-27T16:00:00Z'))).toEqual({
      prev: Date.parse('2026-12-27T16:00:00Z'),
      next: Date.parse('2026-12-28T16:00:00Z'),
    });
    const fixed = normalizeResetRule({ type: 'fixed', at: '2027-03-01T08:00:00+08:00' });
    expect(resetOccurrences(fixed, Date.parse('2027-02-28T00:00:00Z'))).toEqual({
      next: Date.parse('2027-03-01T00:00:00Z'),
    });
    expect(() => normalizeResetRule({ type: 'monthly-day', day: 1, timeZone: 'Mars/Base' })).toThrow(/timeZone/);
  });

  it('resetRuleFor 返回默认/写回规则，null 清除后返回 undefined', () => {
    const store = new QuotaWatchStore(freshFile());
    expect(store.resetRuleFor('firecrawl')).toEqual({
      type: 'monthly-day',
      day: 27,
      hour: 0,
      minute: 0,
      timeZone: 'UTC',
    });
    expect(store.resetRuleFor('serper')).toBeUndefined();
    store.recordCheck({ provider: 'firecrawl', resetRule: null });
    expect(store.resetRuleFor('firecrawl')).toBeUndefined();
  });

  it('损坏的持久化文件不阻塞启动，按默认记录继续', () => {
    const file = freshFile();
    writeFileSync(file, '{broken json', 'utf8');
    const store = new QuotaWatchStore(file);
    expect(store.snapshot().entries).toHaveLength(10);
  });
});

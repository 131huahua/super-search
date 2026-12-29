/**
 * 官方额度刷新时间与核对提醒（Quota Watch）。
 *
 * 做什么：记录每个引擎「官方额度按什么周期刷新、是否每个号不同、上次登录核对时看到多少」，
 * 并据此算出下一次官方刷新时间与三类提醒（到期未核对 / 即将刷新 / 尚未登录核对）。
 * 输入：各引擎官方文档/控制台核实结果（内置默认值）+ 之后 AI 登录核对后的写回数据（quota-watch.json）。
 * 输出：`snapshot(now)` 返回每个引擎的刷新规则、下次/上次刷新时间、状态和提醒文案。
 *
 * 为什么单独存一份、不改本地账本：
 * - 本地账本（usage.json）记的是我们自己发出的调用次数，月额度按本机自然月滑动，是本地安全闸；
 * - 官方额度归各厂商控制台管，只有登录官网才能看到真实剩余次数，而且刷新规则各不相同
 *   （自然月 / 账号续期日 / 每日发放 / 充值余额不刷新）。
 * 把官方刷新规则与本机账本分开后，面板可以按官方时间提醒核对，而不会把本机计数误当成官方余额。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type QuotaWatchCycle =
  | 'calendar-month'
  | 'billing-cycle'
  | 'daily'
  | 'one-time'
  | 'prepaid'
  | 'none'
  | 'unknown';

export type QuotaWatchAccountScope = 'all' | 'per-account' | 'unknown';

export type QuotaTimeZone = 'UTC' | 'Asia/Shanghai';

export type QuotaResetRule =
  | { type: 'monthly-day'; day: number; hour?: number; minute?: number; timeZone?: QuotaTimeZone }
  | { type: 'daily'; hour?: number; minute?: number; timeZone?: QuotaTimeZone }
  | { type: 'fixed'; at: string };

export interface Bilingual {
  zh: string;
  en: string;
}

export interface QuotaWatchEntry {
  provider: string;
  name: Bilingual;
  cycle: QuotaWatchCycle;
  accountScope: QuotaWatchAccountScope;
  resetRule?: QuotaResetRule;
  resetLabel: Bilingual;
  note: Bilingual;
  source: string;
  nextResetAt?: string;
  lastResetAt?: string;
  state: 'ok' | 'soon' | 'due' | 'unchecked' | 'none';
  checkedAt?: string;
  lastKnownRemaining?: Bilingual;
  reminder?: QuotaWatchReminder;
}

export interface QuotaWatchReminder {
  level: 'due' | 'soon' | 'unchecked';
  provider: string;
  name: Bilingual;
  message: Bilingual;
  resetAt?: string;
  resetLabel: Bilingual;
}

export interface QuotaWatchSnapshot {
  generatedAt: string;
  entries: QuotaWatchEntry[];
  reminders: QuotaWatchReminder[];
}

/** 内置默认记录：2026-12-27 逐个登录/查官方文档核实后的结果。 */
export interface QuotaWatchDefault {
  provider: string;
  name: Bilingual;
  cycle: QuotaWatchCycle;
  accountScope: QuotaWatchAccountScope;
  resetRule?: QuotaResetRule;
  resetLabel: Bilingual;
  note: Bilingual;
  source: string;
  /** 2026-12-27 已登录官方控制台核对过的账号才带核对时间与余额 */
  lastCheckedAt?: string;
  lastKnownRemaining?: Bilingual;
}

/**
 * 每个引擎的官方刷新规则。
 *
 * 核实结论（2026-12-27）：
 * - 所有账号一致（自然月/自然日）：Tavily（官方 FAQ 明确不看账单日）、Brave（控制台 2027-01-01 UTC）、
 *   Exa（官方定价页明确每月 1 日重置 $10）、千帆（每日发放约 50 次，月合计 1,500 次）。
 * - 按账号不同：Firecrawl 免费及订阅额度在每月「续期日」重置（本账号控制台显示 1 月 27 日）；
 *   Serper 为充值/赠送 credits 余额，按各批发放时间 6 个月有效，不按月刷新。
 * - 一次性/预充值、不按月自动刷新：Jina（试用词元 + 充值词元，当前透支）、博查（免费试用 1,000 次/3 个月，
 *   之后按量或资源包）、DeepSeek（充值余额）、智谱（搜索按量计费，未见搜索月度免费额度）。
 */
export const DEFAULT_QUOTA_WATCH: readonly QuotaWatchDefault[] = [
  {
    provider: 'exa',
    name: { zh: 'Exa', en: 'Exa' },
    cycle: 'calendar-month',
    accountScope: 'all',
    resetRule: { type: 'monthly-day', day: 1, hour: 0, minute: 0, timeZone: 'UTC' },
    resetLabel: {
      zh: '每月 1 日（官方：免费 $10 额度自然月重置）',
      en: '1st of each month (official: $10 free credits reset monthly)',
    },
    note: {
      zh: '官方定价页写明 Starter 每月 $10 免费额度在每月 1 日重置，所有账号相同；文档未写具体时区，以控制台为准。',
      en: 'Exa pricing states Starter free credits reset to $10 on the first of every month for all accounts; docs do not state a timezone, see dashboard.',
    },
    source: 'https://exa.ai/docs/admin/pricing',
  },
  {
    provider: 'tavily',
    name: { zh: 'Tavily', en: 'Tavily' },
    cycle: 'calendar-month',
    accountScope: 'all',
    resetRule: { type: 'monthly-day', day: 1, hour: 0, minute: 0, timeZone: 'UTC' },
    resetLabel: {
      zh: '每月 1 日（官方 FAQ：不看账单日，自然月重置）',
      en: '1st of each month (official FAQ: calendar reset, not billing date)',
    },
    note: {
      zh: '官方 FAQ 明确：无论账单日是哪天，API credits 都在每月 1 日重置；控制台显示 Dec 31 属于时区差异，以控制台为准。',
      en: 'Official FAQ: credits reset on the first day of each month regardless of billing date; dashboard date can differ by timezone.',
    },
    source: 'https://help.tavily.com/articles/3116968635-when-do-my-monthly-api-credits-reset',
    lastCheckedAt: '2026-12-27T00:00:00.000Z',
    lastKnownRemaining: {
      zh: '已用 417 / 1,000 credits（余 583）',
      en: '417 / 1,000 credits used (583 left)',
    },
  },
  {
    provider: 'firecrawl',
    name: { zh: 'Firecrawl', en: 'Firecrawl' },
    cycle: 'billing-cycle',
    accountScope: 'per-account',
    resetRule: { type: 'monthly-day', day: 27, hour: 0, minute: 0, timeZone: 'UTC' },
    resetLabel: {
      zh: '每月 27 日（账号续期日；本账号控制台显示 1 月 27 日重置）',
      en: '27th monthly (account renewal day; this account dashboard shows Jan 27)',
    },
    note: {
      zh: '官方计费说明：套餐额度在每月续期日（账单周期起点）重置，续期日因账号而异；控制台显示 1,000 credits 余量、Resets Jan 27。',
      en: 'Official billing docs: credits reset on your monthly renewal date, which differs per account; dashboard shows 1,000 credits left, resets Jan 27.',
    },
    source: 'https://docs.firecrawl.dev/billing',
    lastCheckedAt: '2026-12-27T00:00:00.000Z',
    lastKnownRemaining: {
      zh: '剩余 1,000 credits（免费档）',
      en: '1,000 credits left (Free plan)',
    },
  },
  {
    provider: 'brave',
    name: { zh: 'Brave Search', en: 'Brave Search' },
    cycle: 'calendar-month',
    accountScope: 'all',
    resetRule: { type: 'monthly-day', day: 1, hour: 0, minute: 0, timeZone: 'UTC' },
    resetLabel: {
      zh: '每月 1 日 00:00 UTC（控制台显示 2027-01-01 UTC 刷新）',
      en: '1st monthly 00:00 UTC (dashboard shows refresh 2027-01-01 UTC)',
    },
    note: {
      zh: 'Search Prepaid 套餐含 $5/月免费额度，按 UTC 自然月刷新，所有账号一致；当前剩余 $5、已用 $0。',
      en: 'Search Prepaid includes $5 monthly free credits refreshed by UTC calendar month for all accounts; $5 remaining, $0 spent.',
    },
    source: 'https://api-dashboard.search.brave.com/',
    lastCheckedAt: '2026-12-27T00:00:00.000Z',
    lastKnownRemaining: {
      zh: '剩余 $5.00 月度额度（已用 $0）',
      en: '$5.00 monthly credits left ($0 spent)',
    },
  },
  {
    provider: 'serper',
    name: { zh: 'Serper', en: 'Serper' },
    cycle: 'prepaid',
    accountScope: 'per-account',
    resetLabel: {
      zh: '不自动按月刷新（credits 自发放起 6 个月有效）',
      en: 'No monthly reset (credits valid 6 months from issue)',
    },
    note: {
      zh: '充值/赠送 credits 余额制，不随自然月刷新；每批 credits 有效期 6 个月，到期日按发放时间算，各账号不同。',
      en: 'Prepaid/granted credit balance with no monthly reset; each credit batch expires 6 months after issue, so expiry differs per account.',
    },
    source: 'https://serper.dev',
    lastCheckedAt: '2026-12-27T00:00:00.000Z',
    lastKnownRemaining: {
      zh: '剩余 2,098 / 2,500 credits（已用 402）',
      en: '2,098 / 2,500 credits left (402 used)',
    },
  },
  {
    provider: 'jina',
    name: { zh: 'Jina', en: 'Jina' },
    cycle: 'prepaid',
    accountScope: 'per-account',
    resetLabel: {
      zh: '不按月刷新（免费试用 10M 词元 + 充值词元余额）',
      en: 'No monthly reset (10M trial tokens + prepaid token balance)',
    },
    note: {
      zh: '官方为词元余额制（试用 10M 词元、付费按词元包），无月度自动重置；当前共 -22.6K 词元（已透支），已在配置中停用。',
      en: 'Token balance model (10M trial tokens + token packs) with no monthly reset; current balance -22.6K tokens (overdrawn), already disabled in config.',
    },
    source: 'https://jina.ai/pricing/',
    lastCheckedAt: '2026-12-27T00:00:00.000Z',
    lastKnownRemaining: {
      zh: '共 -22.6K 词元（已透支，已停用）',
      en: '-22.6K tokens total (overdrawn, disabled)',
    },
  },
  {
    provider: 'bocha',
    name: { zh: '博查', en: 'Bocha' },
    cycle: 'one-time',
    accountScope: 'per-account',
    resetLabel: {
      zh: '不按月刷新（免费试用 1,000 次 · 3 个月有效；之后按量/资源包）',
      en: 'No monthly reset (1,000 free trial calls valid 3 months; then pay-as-you-go/packs)',
    },
    note: {
      zh: '官网定价：Web Search 免费试用 1,000 次、有效期 3 个月；超出后按量 ¥0.036/次或购买资源包，无自然月重置。',
      en: 'Official pricing: 1,000 free trial Web Search calls valid 3 months; then ¥0.036/call or resource packs, no calendar reset.',
    },
    source: 'https://docs.bocha.cn/pricing',
  },
  {
    provider: 'zhipu',
    name: { zh: '智谱 BigModel', en: 'Zhipu BigModel' },
    cycle: 'prepaid',
    accountScope: 'per-account',
    resetLabel: {
      zh: '无按月搜索免费额度（按调用量计费）',
      en: 'No monthly free search quota (pay per call)',
    },
    note: {
      zh: '官方定价页搜索工具按次计费：Search-Std ¥0.01、Search-Pro ¥0.03、Search-Pro-Sogou/Quark ¥0.05；未见搜索工具月度免费额度，以登录控制台为准。',
      en: 'Official search pricing is per call: Search-Std ¥0.01, Search-Pro ¥0.03, Search-Pro-Sogou/Quark ¥0.05; no monthly free search quota listed, confirm in console.',
    },
    source: 'https://docs.bigmodel.cn/cn/guide/start/pricing.md',
  },
  {
    provider: 'deepseek',
    name: { zh: 'DeepSeek', en: 'DeepSeek' },
    cycle: 'prepaid',
    accountScope: 'per-account',
    resetLabel: {
      zh: '不按月刷新（充值余额，按量扣费）',
      en: 'No monthly reset (prepaid balance, pay per use)',
    },
    note: {
      zh: '充值余额制，无月度额度重置；当前余额 ¥10.08，搜索/抓取 API ¥5/1,000 次（¥0.005/次），2026-11-18 起模型触发的服务端搜索/抓取不再另收搜索费。',
      en: 'Prepaid balance with no monthly reset; balance ¥10.08, search/fetch API ¥5/1,000 calls; model-triggered server-side search/fetch has no extra search fee since 2026-11-18.',
    },
    source: 'https://platform.deepseek.com/usage',
    lastCheckedAt: '2026-12-27T00:00:00.000Z',
    lastKnownRemaining: {
      zh: '余额 ¥10.08（已充值余额制）',
      en: 'Balance ¥10.08 (prepaid)',
    },
  },
  {
    provider: 'qianfan',
    name: { zh: '百度千帆', en: 'Baidu Qianfan' },
    cycle: 'daily',
    accountScope: 'all',
    resetRule: { type: 'daily', hour: 0, minute: 0, timeZone: 'Asia/Shanghai' },
    resetLabel: {
      zh: '每日赠送 50 次百度搜索（控制台：剩 50/共 50 次，每日赠送）',
      en: '50 Baidu Search calls granted daily (console: 50/50 left, daily grant)',
    },
    note: {
      zh: '控制台「工具配额」实测（2026-12-27）：百度搜索每日赠送 50 次，联网问答 Agent Lite 50 次/日、智能搜索生成 100 次/日、高性能版 100 次/日、网页抓取 50 次/日；均按天重置，默认优先抵扣赠送额度，超出按量后付费（百度搜索标准版 ¥0.036/次）。时区以控制台为准。',
      en: 'Console tool quotas (2026-12-27): Baidu Search 50/day, Chat Agent Lite 50/day, AI Search Gen 100/day, high-performance 100/day, web scrape 50/day; all reset daily, free grant consumed first, then pay-as-you-go (Baidu Search standard ¥0.036/call). Timezone subject to console.',
    },
    source: 'https://cloud.baidu.com/doc/qianfan/s/2mh4su4uy',
  },
];

/**
 * 校验允许的字段集合；防止调用方把任意字段塞进持久化文件或把错误结构写进去。
 * 输入：未知值；输出：布尔。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const CYCLES: readonly QuotaWatchCycle[] = [
  'calendar-month',
  'billing-cycle',
  'daily',
  'one-time',
  'prepaid',
  'none',
  'unknown',
];
const ACCOUNT_SCOPES: readonly QuotaWatchAccountScope[] = ['all', 'per-account', 'unknown'];
const TIME_ZONES: readonly QuotaTimeZone[] = ['UTC', 'Asia/Shanghai'];

/** 校验并规范化刷新规则；输入任意值，输出合法规则，非法时抛错。 */
export function normalizeResetRule(value: unknown): QuotaResetRule {
  if (!isRecord(value)) throw new Error('resetRule 必须是对象');
  if (value.type === 'fixed') {
    if (typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at))) {
      throw new Error('resetRule.at 必须是合法时间字符串');
    }
    return { type: 'fixed', at: new Date(value.at).toISOString() };
  }
  if (value.type === 'monthly-day' || value.type === 'daily') {
    const timeZone = (value.timeZone ?? 'UTC') as QuotaTimeZone;
    if (!TIME_ZONES.includes(timeZone)) throw new Error('resetRule.timeZone 只支持 UTC / Asia/Shanghai');
    const hour = value.hour === undefined ? 0 : Number(value.hour);
    const minute = value.minute === undefined ? 0 : Number(value.minute);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('resetRule.hour 必须是 0-23 的整数');
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
      throw new Error('resetRule.minute 必须是 0-59 的整数');
    }
    if (value.type === 'daily') return { type: 'daily', hour, minute, timeZone };
    const day = Number(value.day);
    if (!Number.isInteger(day) || day < 1 || day > 31) throw new Error('resetRule.day 必须是 1-31 的整数');
    return { type: 'monthly-day', day, hour, minute, timeZone };
  }
  throw new Error('resetRule.type 只支持 monthly-day / daily / fixed');
}

/** 把字符串或 {zh,en} 规整成双语文本；输入空串时返回 null（让调用方决定报错还是忽略）。 */
function normalizeBilingual(value: unknown, field: string): Bilingual | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? { zh: trimmed, en: trimmed } : null;
  }
  if (isRecord(value)) {
    const zh = typeof value.zh === 'string' ? value.zh.trim() : '';
    const en = typeof value.en === 'string' ? value.en.trim() : '';
    if (!zh && !en) return null;
    return { zh: zh || en, en: en || zh };
  }
  throw new Error(`${field} 必须是非空字符串或 {zh,en}`);
}

/** 浅拷贝双语，避免把默认值对象直接暴露给调用方修改。 */
function cloneBi(value: Bilingual | undefined): Bilingual | undefined {
  return value ? { zh: value.zh, en: value.en } : undefined;
}

/** 拷贝规则，避免 snapshot 结果被外部改动影响存储。 */
function cloneRule(rule: QuotaResetRule | undefined): QuotaResetRule | undefined {
  return rule ? { ...rule } : undefined;
}

/** 天数：输入年月（月 1-12），输出该月天数；用 UTC 计算避免本机时区造成月初偏移。 */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 把时间戳转成指定时区的年月日时分。输入毫秒与允许的时区；输出字段。 */
function zonedParts(ms: number, tz: QuotaTimeZone): { year: number; month: number; day: number; hour: number; minute: number } {
  // Asia/Shanghai 全年 UTC+8 无夏令时；直接加 8 小时后读 UTC 字段最稳，不依赖服务器 Intl 数据
  const shifted = tz === 'Asia/Shanghai' ? ms + 8 * 3_600_000 : ms;
  const d = new Date(shifted);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

/** 指定时区的年月日时分 → UTC 毫秒；时区仅支持 UTC / Asia/Shanghai。 */
function fromZoned(year: number, month: number, day: number, hour: number, minute: number, tz: QuotaTimeZone): number {
  const utc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  return tz === 'Asia/Shanghai' ? utc - 8 * 3_600_000 : utc;
}

/** 规范化月份溢出（13 月 → 次年 1 月，0 月 → 上年 12 月）。 */
function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const d = new Date(Date.UTC(year, month - 1 + delta, 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

/** 计算某个月的「第 day 日 hh:mm」；day 超过当月天数时夹到月末。 */
function monthlyAt(year: number, month: number, day: number, hour: number, minute: number, tz: QuotaTimeZone): number {
  const clampedDay = Math.min(day, daysInMonth(year, month));
  return fromZoned(year, month, clampedDay, hour, minute, tz);
}

/** 算出规则在 now 之前最近一次与之后最近一次触发时间；无规则返回空。 */
export function resetOccurrences(
  rule: QuotaResetRule | undefined,
  nowMs: number,
): { prev?: number; next?: number } {
  if (!rule) return {};
  if (rule.type === 'fixed') {
    const at = Date.parse(rule.at);
    if (!Number.isFinite(at)) return {};
    return at <= nowMs ? { prev: at } : { next: at };
  }
  const tz = rule.timeZone ?? 'UTC';
  const hour = rule.hour ?? 0;
  const minute = rule.minute ?? 0;
  const parts = zonedParts(nowMs, tz);
  if (rule.type === 'daily') {
    const today = fromZoned(parts.year, parts.month, parts.day, hour, minute, tz);
    if (today <= nowMs) {
      const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
      return {
        prev: today,
        next: fromZoned(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute, tz),
      };
    }
    const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day - 1));
    return {
      prev: fromZoned(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute, tz),
      next: today,
    };
  }
  // monthly-day：本月触发点还没到就是 next，已过就是 prev；另一个方向取相邻月份
  const current = monthlyAt(parts.year, parts.month, rule.day, hour, minute, tz);
  if (current <= nowMs) {
    const nextMonth = shiftMonth(parts.year, parts.month, 1);
    return {
      prev: current,
      next: monthlyAt(nextMonth.year, nextMonth.month, rule.day, hour, minute, tz),
    };
  }
  const prevMonth = shiftMonth(parts.year, parts.month, -1);
  return {
    prev: monthlyAt(prevMonth.year, prevMonth.month, rule.day, hour, minute, tz),
    next: current,
  };
}

/** 短时间显示：UTC ISO 到分钟，便于提醒文案统一。 */
function fmtTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** 保留给旧数据/外部传入的 ISO 校验，返回毫秒或 undefined。 */
function parseIsoMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

interface StoredOverride {
  cycle?: QuotaWatchCycle;
  accountScope?: QuotaWatchAccountScope;
  resetRule?: QuotaResetRule | null;
  resetLabel?: Bilingual;
  note?: Bilingual;
  source?: string;
  lastCheckedAt?: string;
  lastKnownRemaining?: Bilingual;
}

interface StoredFile {
  version: 1;
  providers: Record<string, StoredOverride>;
}

/** AI 登录官方控制台核对后写回的补丁；只允许修改记录字段，不接收密钥。 */
export interface QuotaCheckPatch {
  provider: string;
  cycle?: QuotaWatchCycle;
  accountScope?: QuotaWatchAccountScope;
  /** null = 清除刷新规则（例如确认不再按月刷新）；省略 = 保持不变 */
  resetRule?: QuotaResetRule | null;
  resetLabel?: string | Bilingual;
  note?: string | Bilingual;
  source?: string;
  /** 官方控制台看到的剩余额度/次数（中英文均可） */
  remaining?: string | Bilingual;
}

export class QuotaWatchStore {
  private overrides: Record<string, StoredOverride> = {};
  private readonly defaults: Map<string, QuotaWatchDefault>;
  private readonly soonWindowMs: number;

  constructor(
    private readonly filePath: string,
    defaults: readonly QuotaWatchDefault[] = DEFAULT_QUOTA_WATCH,
    opts: { soonWindowMs?: number } = {},
  ) {
    this.defaults = new Map(defaults.map((d) => [d.provider, d]));
    // 7 天窗口：月底提前一周在面板/MCP 状态里提醒，留出登录核对时间；避免太早反复刷屏
    this.soonWindowMs = opts.soonWindowMs ?? 7 * 86_400_000;
    this.load();
  }

  /** 读取持久化写回记录；文件不存在/损坏时静默回退到默认值，不影响服务启动。 */
  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
      if (!isRecord(raw) || !isRecord(raw.providers)) return;
      const entries: Record<string, StoredOverride> = {};
      for (const [provider, value] of Object.entries(raw.providers)) {
        if (!isRecord(value)) continue;
        const ov: StoredOverride = {};
        if (typeof value.cycle === 'string' && (CYCLES as readonly string[]).includes(value.cycle)) {
          ov.cycle = value.cycle as QuotaWatchCycle;
        }
        if (typeof value.accountScope === 'string' && (ACCOUNT_SCOPES as readonly string[]).includes(value.accountScope)) {
          ov.accountScope = value.accountScope as QuotaWatchAccountScope;
        }
        if (value.resetRule === null) ov.resetRule = null;
        else if (isRecord(value.resetRule)) {
          try { ov.resetRule = normalizeResetRule(value.resetRule); } catch { /* 单条规则坏掉就退回默认规则 */ }
        }
        try {
          const label = value.resetLabel === undefined ? null : normalizeBilingual(value.resetLabel, 'resetLabel');
          if (label) ov.resetLabel = label;
          const note = value.note === undefined ? null : normalizeBilingual(value.note, 'note');
          if (note) ov.note = note;
          const remaining = value.lastKnownRemaining === undefined ? null : normalizeBilingual(value.lastKnownRemaining, 'lastKnownRemaining');
          if (remaining) ov.lastKnownRemaining = remaining;
        } catch {
          // 某条文案损坏就忽略该字段，其它核对数据仍可用
        }
        if (typeof value.source === 'string' && value.source.trim()) ov.source = value.source.trim();
        if (parseIsoMs(value.lastCheckedAt) !== undefined) ov.lastCheckedAt = String(value.lastCheckedAt);
        if (Object.keys(ov).length) entries[provider] = ov;
      }
      this.overrides = entries;
    } catch {
      // 损坏文件不阻塞服务；等下一次写回时整份覆盖
      this.overrides = {};
    }
  }

  /** 原子写回持久化文件（临时文件 + rename）；写失败向上抛，让 API 回 500 而不是假装成功。 */
  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const payload: StoredFile = { version: 1, providers: this.overrides };
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.filePath);
  }

  /** 合并默认值与写回覆盖；输出单条当前记录（不含计算出的状态/提醒）。 */
  private merged(provider: string): (QuotaWatchDefault & { resetRule?: QuotaResetRule }) | undefined {
    const base = this.defaults.get(provider);
    if (!base) return undefined;
    const ov = this.overrides[provider] ?? {};
    const merged: QuotaWatchDefault & { resetRule?: QuotaResetRule } = {
      ...base,
      resetLabel: cloneBi(ov.resetLabel ?? base.resetLabel)!,
      note: cloneBi(ov.note ?? base.note)!,
      ...(ov.cycle ? { cycle: ov.cycle } : {}),
      ...(ov.accountScope ? { accountScope: ov.accountScope } : {}),
      ...(ov.source ? { source: ov.source } : {}),
      ...(ov.lastCheckedAt ? { lastCheckedAt: ov.lastCheckedAt } : {}),
      ...(ov.lastKnownRemaining
        ? { lastKnownRemaining: cloneBi(ov.lastKnownRemaining) }
        : base.lastKnownRemaining
          ? { lastKnownRemaining: cloneBi(base.lastKnownRemaining) }
          : {}),
    };
    if (ov.resetRule === null) delete merged.resetRule;
    else if (ov.resetRule !== undefined) merged.resetRule = cloneRule(ov.resetRule);
    else if (base.resetRule) merged.resetRule = cloneRule(base.resetRule);
    return merged;
  }

  /** 当前已知引擎 id 列表（按默认登记顺序）。 */
  providerIds(): string[] {
    return [...this.defaults.keys()];
  }

  hasProvider(provider: string): boolean {
    return this.defaults.has(provider);
  }

  /**
   * 当前生效的刷新规则（默认值 + 运行时写回覆盖）；供本地账本按官方周期滚零计数。
   * 输入：provider id；输出：规则或 undefined（不自动刷新/未知引擎）。
   */
  resetRuleFor(provider: string): QuotaResetRule | undefined {
    const rec = this.merged(provider);
    return rec?.resetRule ? cloneRule(rec.resetRule) : undefined;
  }

  /**
   * 把单条记录与当前时间合成为面板/MCP 可用的条目。
   * 输入：合并记录与当前毫秒；输出：带 next/last/state/reminder 的条目。
   */
  private toEntry(rec: QuotaWatchDefault, nowMs: number): QuotaWatchEntry {
    const { prev, next } = resetOccurrences(rec.resetRule, nowMs);
    const checkedMs = parseIsoMs(rec.lastCheckedAt);
    const base: QuotaWatchEntry = {
      provider: rec.provider,
      name: { ...rec.name },
      cycle: rec.cycle,
      accountScope: rec.accountScope,
      ...(rec.resetRule ? { resetRule: cloneRule(rec.resetRule) } : {}),
      resetLabel: { ...rec.resetLabel },
      note: { ...rec.note },
      source: rec.source,
      ...(prev !== undefined ? { lastResetAt: new Date(prev).toISOString() } : {}),
      ...(next !== undefined ? { nextResetAt: new Date(next).toISOString() } : {}),
      state: 'ok',
      ...(checkedMs !== undefined ? { checkedAt: new Date(checkedMs).toISOString() } : {}),
      ...(rec.lastKnownRemaining ? { lastKnownRemaining: { ...rec.lastKnownRemaining } } : {}),
    };

    let reminder: QuotaWatchReminder | undefined;
    if (checkedMs === undefined) {
      base.state = 'unchecked';
      reminder = {
        level: 'unchecked',
        provider: rec.provider,
        name: { ...rec.name },
        message: {
          zh: `${rec.name.zh} 尚未登录核对官方额度；${rec.resetLabel.zh}。请登录官方控制台查看剩余额度与刷新时间。`,
          en: `${rec.name.en} has not been checked against the official dashboard; ${rec.resetLabel.en}. Sign in to verify remaining quota and reset timing.`,
        },
        resetLabel: { ...rec.resetLabel },
      };
    } else if (prev !== undefined && checkedMs < prev) {
      base.state = 'due';
      reminder = {
        level: 'due',
        provider: rec.provider,
        name: { ...rec.name },
        message: {
          zh: `${rec.name.zh} 官方额度已刷新（${fmtTime(prev)}）；上次核对停在 ${fmtTime(checkedMs)}，请登录官方控制台核对刷新后的剩余额度并写回记录。`,
          en: `${rec.name.en} official quota refreshed at ${fmtTime(prev)}; last check was ${fmtTime(checkedMs)}. Sign in to verify the refreshed balance and record it.`,
        },
        resetAt: new Date(prev).toISOString(),
        resetLabel: { ...rec.resetLabel },
      };
    } else if (next !== undefined && next - nowMs <= this.soonWindowMs) {
      base.state = 'soon';
      const days = Math.max(1, Math.ceil((next - nowMs) / 86_400_000));
      reminder = {
        level: 'soon',
        provider: rec.provider,
        name: { ...rec.name },
        message: {
          zh: `${rec.name.zh} 官方额度将在 ${fmtTime(next)} 刷新（约 ${days} 天后）；届时请登录官方控制台核对剩余额度。`,
          en: `${rec.name.en} official quota refreshes at ${fmtTime(next)} (in ~${days}d); sign in then to verify the balance.`,
        },
        resetAt: new Date(next).toISOString(),
        resetLabel: { ...rec.resetLabel },
      };
    } else if (!rec.resetRule) {
      base.state = 'none';
    } else {
      base.state = 'ok';
    }
    if (reminder) base.reminder = reminder;
    return base;
  }

  /**
   * 生成当前快照。
   * 输入：时间（默认当前）；输出：条目 + 活跃提醒（reminders 只放未解决项）。
   */
  snapshot(now: Date | number = new Date()): QuotaWatchSnapshot {
    const nowMs = typeof now === 'number' ? now : now.getTime();
    const entries: QuotaWatchEntry[] = [];
    for (const provider of this.defaults.keys()) {
      const rec = this.merged(provider);
      if (rec) entries.push(this.toEntry(rec, nowMs));
    }
    const reminders = entries
      .map((entry) => entry.reminder)
      .filter((r): r is QuotaWatchReminder => Boolean(r));
    return {
      generatedAt: new Date(nowMs).toISOString(),
      entries,
      reminders,
    };
  }

  /**
   * 写入一次登录核对结果（AI 登录官方控制台后调用）。
   * 输入：补丁（provider 必填，其余为本次观察到的变化）+ 核对时间；输出：更新后的条目。
   * 校验失败抛 Error；调用方负责转 400/500。
   */
  recordCheck(patch: QuotaCheckPatch, now: Date | number = new Date()): QuotaWatchEntry {
    const provider = typeof patch?.provider === 'string' ? patch.provider.trim() : '';
    if (!provider || !this.defaults.has(provider)) {
      throw new Error(`未知引擎：${provider || '(空)'}`);
    }
    const nowMs = typeof now === 'number' ? now : now.getTime();
    const next: StoredOverride = { ...(this.overrides[provider] ?? {}) };

    if (patch.cycle !== undefined) {
      if (!CYCLES.includes(patch.cycle)) throw new Error('cycle 不合法');
      next.cycle = patch.cycle;
    }
    if (patch.accountScope !== undefined) {
      if (!ACCOUNT_SCOPES.includes(patch.accountScope)) throw new Error('accountScope 不合法');
      next.accountScope = patch.accountScope;
    }
    if (patch.resetRule !== undefined) {
      next.resetRule = patch.resetRule === null ? null : normalizeResetRule(patch.resetRule);
    }
    if (patch.resetLabel !== undefined) {
      const label = normalizeBilingual(patch.resetLabel, 'resetLabel');
      if (!label) throw new Error('resetLabel 不能为空');
      next.resetLabel = label;
    }
    if (patch.note !== undefined) {
      const note = normalizeBilingual(patch.note, 'note');
      if (!note) throw new Error('note 不能为空');
      next.note = note;
    }
    if (patch.source !== undefined) {
      const source = String(patch.source ?? '').trim();
      if (!source) throw new Error('source 不能为空');
      next.source = source;
    }
    if (patch.remaining !== undefined) {
      const remaining = normalizeBilingual(patch.remaining, 'remaining');
      if (!remaining) throw new Error('remaining 不能为空');
      next.lastKnownRemaining = remaining;
    }
    // 核对时间统一由服务端当前时间给出：不信任调用方回填历史时间，避免伪造「已核对」跳过提醒
    next.lastCheckedAt = new Date(nowMs).toISOString();
    this.overrides[provider] = next;
    this.persist();
    const rec = this.merged(provider);
    if (!rec) throw new Error(`未知引擎：${provider}`);
    return this.toEntry(rec, nowMs);
  }
}

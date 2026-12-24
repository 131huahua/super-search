import type { Freshness } from '../layers/web/providers/types.js';

/**
 * 工具入参里的时间过滤写法：
 * - 固定档：day / week / month / year
 * - 相对值：12h / 3d / 2w / 6mo / 1y
 * - 绝对日期：2026-07-01（含当天之后）
 *
 * 为什么不在工具 schema 里做成枚举：模型对「最近 3 天」这种表达更自然，
 * 强迫它自己折算成 week 会丢掉精度；解析放在服务端，写错了还能给出明确提示。
 */
export interface ParsedTimeRange {
  freshness?: Freshness;
  after?: string;
  days?: number;
}

export type TimeParseResult =
  | { ok: true; value: ParsedTimeRange }
  | { ok: false; error: string };

const FIXED: ReadonlySet<string> = new Set(['day', 'week', 'month', 'year']);
const RELATIVE_RE = /^(\d{1,4})\s*(h|d|w|mo|y)$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * 解析时间过滤字符串。
 * 输入：用户/模型给的字符串（可能为空）；输出：可直接塞进 SearchRequest 的字段，
 * 或一条可读的错误（不静默忽略——静默会让模型以为过滤生效了）。
 */
export function parseTimeRange(input: string | undefined | null): TimeParseResult {
  const raw = String(input ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'off' || raw === 'none' || raw === 'any') {
    return { ok: true, value: {} };
  }

  if (FIXED.has(raw)) return { ok: true, value: { freshness: raw as Freshness } };

  const rel = RELATIVE_RE.exec(raw);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    // 0 天/0 小时是「没有窗口」，不能被静默折成 1 天；负数同理
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, error: `时间范围必须大于 0：${input}` };
    }
    // 单位换算表。之前是四层嵌套三元，再加一个单位就得改整串分支；
    // 小时按 1/24 天算，不足一天向上取整（多数引擎没有小时级参数，
    // 传 0 天会被理解成「不限」，反而放宽了过滤）
    const UNIT_DAYS: Record<string, number> = { h: 1 / 24, d: 1, w: 7, mo: 30, y: 365 };
    const days = Math.max(1, Math.ceil(amount * (UNIT_DAYS[unit] ?? 1)));
    if (days > 3650) return { ok: false, error: `时间范围太大：${input}` };
    return { ok: true, value: { days } };
  }

  const date = DATE_RE.exec(raw);
  if (date) {
    const [, y, m, d] = date;
    const stamp = Date.UTC(Number(y), Number(m) - 1, Number(d));
    const probe = new Date(stamp);
    // 2026-02-31 会被 Date 悄悄滚到 3 月，必须回读校验
    const valid =
      probe.getUTCFullYear() === Number(y) &&
      probe.getUTCMonth() === Number(m) - 1 &&
      probe.getUTCDate() === Number(d);
    if (!valid) return { ok: false, error: `日期不存在：${input}` };
    return { ok: true, value: { after: `${y}-${m}-${d}` } };
  }

  return {
    ok: false,
    error: `无法识别的时间范围：${input}（支持 day/week/month/year、12h、3d、2w、6mo、1y 或 2026-07-01）`,
  };
}

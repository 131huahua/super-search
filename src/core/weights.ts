import type { MergeWeights } from '../config/types.js';

/**
 * 排序权重预设与解析。
 *
 * 做什么：定义 4 套人工预设权重，并提供「配置 → 生效权重」「请求覆盖 → 生效权重」的统一解析。
 * 输入：预设名或自定义 weights 对象、配置里的 routing 段。
 * 输出：归一化前的 MergeWeights（四个非负数字；mergeResults 内部会按总和归一）。
 * 为什么放独立模块：配置校验、请求参数校验、面板下拉与状态输出都要用同一份清单，
 * 分散写三处必然漂移。
 */

export const WEIGHT_PRESET_NAMES = ['balanced', 'authority', 'fresh', 'consensus'] as const;
export type WeightPresetName = (typeof WEIGHT_PRESET_NAMES)[number];

export interface WeightPreset extends MergeWeights {
  label: string;
  note: string;
}

/** 人工选定的 4 套预设（2026-12-24 定案：默认用 balanced 平衡） */
export const WEIGHT_PRESETS: Record<WeightPresetName, WeightPreset> = {
  balanced: {
    label: '平衡',
    note: '通用默认',
    rank: 0.55,
    consensus: 0.25,
    trust: 0.15,
    freshness: 0.05,
  },
  authority: {
    label: '重权威',
    note: '高质量来源优先',
    rank: 0.45,
    consensus: 0.2,
    trust: 0.3,
    freshness: 0.05,
  },
  fresh: {
    label: '重新鲜',
    note: '新闻 / 时效话题',
    rank: 0.45,
    consensus: 0.15,
    trust: 0.15,
    freshness: 0.25,
  },
  consensus: {
    label: '多源共识',
    note: '事实核查 / 交叉验证',
    rank: 0.45,
    consensus: 0.4,
    trust: 0.1,
    freshness: 0.05,
  },
};

/** 配置里允许写的预设值：4 套预设 + custom（使用 routing.mergeWeights 自定义值） */
export const WEIGHT_PRESET_VALUES = [...WEIGHT_PRESET_NAMES, 'custom'] as const;
export type WeightPresetValue = (typeof WEIGHT_PRESET_VALUES)[number];

/** 输入任意值，判断是不是 4 套预设之一。 */
export function isWeightPresetName(value: unknown): value is WeightPresetName {
  return typeof value === 'string' && (WEIGHT_PRESET_NAMES as readonly string[]).includes(value);
}

/** 输入任意值，判断是不是合法的配置预设值（预设名或 custom）。 */
export function isWeightPresetValue(value: unknown): value is WeightPresetValue {
  return value === 'custom' || isWeightPresetName(value);
}

/** 只取四个权重数字（剥掉 label / note），返回新对象。 */
export function weightsForPreset(name: WeightPresetName): MergeWeights {
  const p = WEIGHT_PRESETS[name];
  return { rank: p.rank, consensus: p.consensus, trust: p.trust, freshness: p.freshness };
}

/**
 * 校验一个自定义权重对象。
 * 输入：任意值；输出：是否合法（四个键都是有限非负数，且总和 > 0）。
 * 为什么要求总和 > 0：mergeResults 会除以 totalWeight，全零会变成 NaN 排序。
 */
export function isValidWeights(value: unknown): value is MergeWeights {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const w = value as Record<string, unknown>;
  const nums = ['rank', 'consensus', 'trust', 'freshness'].map((k) => w[k]);
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)) return false;
  return (nums as number[]).reduce((a, b) => a + b, 0) > 0;
}

/** 供面板/API 展示的预设清单（带 label/note，不含内部字段）。 */
export function presetList(): Array<{ name: WeightPresetName; label: string; note: string; weights: MergeWeights }> {
  return WEIGHT_PRESET_NAMES.map((name) => ({
    name,
    label: WEIGHT_PRESETS[name].label,
    note: WEIGHT_PRESETS[name].note,
    weights: weightsForPreset(name),
  }));
}

/**
 * 配置的生效权重。
 * 输入：routing 段（weightPreset 可能是预设名 / custom / 缺省，mergeWeights 是自定义值）。
 * 输出：生效的 MergeWeights。
 * 为什么 custom / 缺省都回落到 mergeWeights：老配置没有 weightPreset 字段，
 * 它们只认自己手写的 mergeWeights，不能被默认预设悄悄覆盖。
 */
export function effectiveRoutingWeights(routing: {
  weightPreset?: string;
  mergeWeights: MergeWeights;
}): MergeWeights {
  if (isWeightPresetName(routing.weightPreset)) return weightsForPreset(routing.weightPreset);
  return { ...routing.mergeWeights };
}

/**
 * 本次请求最终使用的权重：自定义 weights 优先，其次 weightPreset，最后用配置默认。
 * 输入：routing 配置、可选请求覆盖；输出：合并后的 MergeWeights。
 */
export function resolveRequestWeights(
  routing: { weightPreset?: string; mergeWeights: MergeWeights },
  override: { weightPreset?: string; weights?: MergeWeights } = {},
): MergeWeights {
  if (override.weights) return { ...override.weights };
  if (isWeightPresetName(override.weightPreset)) return weightsForPreset(override.weightPreset);
  return effectiveRoutingWeights(routing);
}

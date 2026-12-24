import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config/types.js';
import {
  WEIGHT_PRESET_NAMES,
  WEIGHT_PRESETS,
  effectiveRoutingWeights,
  isWeightPresetName,
  isWeightPresetValue,
  isValidWeights,
  presetList,
  resolveRequestWeights,
  weightsForPreset,
} from '../src/core/weights.js';

describe('排序权重预设', () => {
  it('4 套预设齐全，平衡权重与默认配置一致', () => {
    expect([...WEIGHT_PRESET_NAMES]).toEqual(['balanced', 'authority', 'fresh', 'consensus']);
    expect(weightsForPreset('balanced')).toEqual(DEFAULT_CONFIG.routing.mergeWeights);
    expect(WEIGHT_PRESETS.authority.trust).toBeGreaterThan(WEIGHT_PRESETS.balanced.trust);
    expect(WEIGHT_PRESETS.fresh.freshness).toBeGreaterThan(WEIGHT_PRESETS.balanced.freshness);
    expect(WEIGHT_PRESETS.consensus.consensus).toBeGreaterThan(WEIGHT_PRESETS.balanced.consensus);
  });

  it('presetList 带上 label/note/weights，供面板展示', () => {
    const list = presetList();
    expect(list.map((x) => x.name)).toEqual([...WEIGHT_PRESET_NAMES]);
    expect(list[0]).toMatchObject({ label: '平衡', note: '通用默认' });
    expect(list[0]!.weights).toEqual({ rank: 0.55, consensus: 0.25, trust: 0.15, freshness: 0.05 });
  });

  it('isWeightPresetName / isWeightPresetValue 区分预设名与 custom', () => {
    expect(isWeightPresetName('fresh')).toBe(true);
    expect(isWeightPresetName('custom')).toBe(false);
    expect(isWeightPresetValue('custom')).toBe(true);
    expect(isWeightPresetValue('fresh')).toBe(true);
    expect(isWeightPresetValue('nope')).toBe(false);
    expect(isWeightPresetValue(undefined)).toBe(false);
  });

  it('isValidWeights 要求四个非负数且总和大于 0', () => {
    expect(isValidWeights({ rank: 0.5, consensus: 0.2, trust: 0.2, freshness: 0.1 })).toBe(true);
    expect(isValidWeights({ rank: 0, consensus: 0, trust: 0, freshness: 0 })).toBe(false);
    expect(isValidWeights({ rank: -1, consensus: 1, trust: 0, freshness: 0 })).toBe(false);
    expect(isValidWeights({ rank: 1, consensus: 0, trust: 0 })).toBe(false);
    expect(isValidWeights(null)).toBe(false);
    expect(isValidWeights('x')).toBe(false);
  });

  it('effectiveRoutingWeights：预设名用预设，custom/缺省回落 mergeWeights', () => {
    const mergeWeights = { rank: 0.4, consensus: 0.3, trust: 0.2, freshness: 0.1 };
    expect(effectiveRoutingWeights({ weightPreset: 'fresh', mergeWeights })).toEqual(
      weightsForPreset('fresh'),
    );
    expect(effectiveRoutingWeights({ weightPreset: 'custom', mergeWeights })).toEqual(mergeWeights);
    expect(effectiveRoutingWeights({ mergeWeights })).toEqual(mergeWeights);
    expect(effectiveRoutingWeights({ weightPreset: 'bogus', mergeWeights })).toEqual(mergeWeights);
  });

  it('resolveRequestWeights：请求 weights > 请求 weightPreset > 配置', () => {
    const routing = { weightPreset: 'authority', mergeWeights: weightsForPreset('authority') };
    const custom = { rank: 1, consensus: 0, trust: 0, freshness: 0 };
    expect(resolveRequestWeights(routing)).toEqual(weightsForPreset('authority'));
    expect(resolveRequestWeights(routing, { weightPreset: 'consensus' })).toEqual(
      weightsForPreset('consensus'),
    );
    expect(resolveRequestWeights(routing, { weightPreset: 'consensus', weights: custom })).toEqual(
      custom,
    );
    // 请求里传的是非法预设名时被忽略，回到配置
    expect(resolveRequestWeights(routing, { weightPreset: 'nope' })).toEqual(
      weightsForPreset('authority'),
    );
  });
});

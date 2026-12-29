import { describe, expect, it } from 'vitest';
import { mergeConfig, normalizeKeyPasted, normalizePastedKeys } from '../src/config/load.js';

describe('normalizeKeyPasted', () => {
  it('剥掉 .env 的 NAME= 外壳', () => {
    expect(normalizeKeyPasted('EXA_API_KEY=abc123')).toBe('abc123');
    expect(normalizeKeyPasted('BOCHA_API_KEY=abc;')).toBe('abc');
  });

  it('剥掉 export 与引号', () => {
    expect(normalizeKeyPasted('export TAVILY_API_KEY="tvly-abc"')).toBe('tvly-abc');
    expect(normalizeKeyPasted("'abc123'")).toBe('abc123');
  });

  it('剥掉首尾空白和换行', () => {
    expect(normalizeKeyPasted('  abc123\n')).toBe('abc123');
    expect(normalizeKeyPasted('\t abc \r\n')).toBe('abc');
  });

  // 值本身的前缀一律不动：DeepSeek 的 key 就是以 sk- 开头的，按前缀剥会把好 key 弄坏
  it('不动值本身的前缀', () => {
    expect(normalizeKeyPasted('sk-abc123')).toBe('sk-abc123');
    expect(normalizeKeyPasted('tvly-abc123')).toBe('tvly-abc123');
    expect(normalizeKeyPasted('bce-v3/ALTAK-x/y')).toBe('bce-v3/ALTAK-x/y');
    expect(normalizeKeyPasted('${DEEPSEEK_API_KEY}')).toBe('${DEEPSEEK_API_KEY}');
  });

  // base64 填充的 key 末尾带 ==，放宽成「任意 NAME=」会把它切成两半
  it('不当成赋值切掉 base64 填充', () => {
    expect(normalizeKeyPasted('abc123==')).toBe('abc123==');
  });

  it('真实 .env 形态：剥掉 NAME= 外壳且保留值尾部的 ==', () => {
    // 这条才真正命中 ENV_ASSIGN_RE（大写下划线名 + KEY 结尾）：
    // 只测裸值永远走不到「剥外壳」分支
    expect(normalizeKeyPasted('TAVILY_API_KEY=dHZseS1hYmM=')).toBe('dHZseS1hYmM=');
    expect(normalizeKeyPasted('TAVILY_API_KEY=abc==')).toBe('abc==');
  });

  it('只剩空白时归一化为空串', () => {
    expect(normalizeKeyPasted('   \n ')).toBe('');
  });
});

describe('normalizePastedKeys', () => {
  it('就地清理并报出被改动的引擎', () => {
    const patch = { providers: { exa: { key: 'EXA_API_KEY=abc' }, brave: { key: 'clean' } } };
    expect(normalizePastedKeys(patch)).toEqual(['exa']);
    expect((patch.providers.exa as { key?: string }).key).toBe('abc');
  });

  it('清成空串就删字段，保留原有 key，和面板「留空不改」一致', () => {
    const patch = { providers: { jina: { key: '   ' } } };
    expect(normalizePastedKeys(patch)).toEqual(['jina']);
    expect('key' in patch.providers.jina).toBe(false);
  });

  it('没有 providers 时不炸', () => {
    expect(normalizePastedKeys({ policy: { mode: 'free-only' } })).toEqual([]);
  });

  it('显式 key:null 才是「清除密钥」：merge 后覆盖旧 key；空串仍是留空不改', () => {
    const base = { providers: { jina: { key: 'old-key', enabled: true } } };
    const clearPatch = { providers: { jina: { key: null } } };
    expect(normalizePastedKeys(clearPatch)).toEqual([]);
    const cleared = mergeConfig(structuredClone(base), clearPatch) as {
      providers: { jina: { key: unknown } };
    };
    expect(cleared.providers.jina.key).toBeNull();

    const blankPatch = { providers: { jina: { key: '  ' } } };
    normalizePastedKeys(blankPatch);
    const kept = mergeConfig(structuredClone(base), blankPatch) as {
      providers: { jina: { key: string } };
    };
    expect(kept.providers.jina.key).toBe('old-key');
  });
});

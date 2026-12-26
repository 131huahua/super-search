import { describe, expect, it } from 'vitest';
import {
  contentTokens,
  scoreCitation,
  summarizeVerifications,
  tokenCoverage,
  verifyCitations,
} from '../src/core/verify.js';

describe('contentTokens', () => {
  it('英文小写、去停用词与短词，中文切 bigram', () => {
    const tokens = contentTokens('The Permission Denied Error 在 Docker 容器里出现');
    expect(tokens.has('permission')).toBe(true);
    expect(tokens.has('denied')).toBe(true);
    expect(tokens.has('error')).toBe(true);
    expect(tokens.has('the')).toBe(false);
    expect(tokens.has('docker')).toBe(true);
    expect(tokens.has('容器')).toBe(true);
    expect(tokens.has('器里')).toBe(true);
  });

  it('空文本没有内容词，覆盖率为 0', () => {
    expect(contentTokens('').size).toBe(0);
    expect(tokenCoverage('', new Set(['a']))).toBe(0);
  });
});

describe('scoreCitation', () => {
  const target = {
    title: 'Fix Docker permission denied on mounted volume',
    snippet: 'Add your user to the docker group or chown the mounted volume to the right uid.',
    url: 'https://example.com/docker-fix',
  };

  it('摘要实词大多出现在正文 → verified', () => {
    const page = {
      title: 'Docker permission denied fix',
      text: 'If you see permission denied when a mounted volume is used, add your user to the docker group or chown the volume to the right uid. Then restart the container.',
      via: 'readability',
    };
    const v = scoreCitation(target, page);
    expect(v.status).toBe('verified');
    expect(v.matched).toBe(true);
    expect(v.coverage).toBeGreaterThanOrEqual(0.5);
    expect(v.via).toBe('readability');
  });

  it('正文完全无关 → mismatch', () => {
    const page = {
      title: 'Cooking pasta at home',
      text: 'Boil water, add salt, cook the pasta for eight minutes and drain it.',
      via: 'readability',
    };
    const v = scoreCitation(target, page);
    expect(v.status).toBe('mismatch');
    expect(v.matched).toBe(false);
    expect(v.coverage).toBeLessThan(0.5);
  });

  it('标题几乎一致且摘要部分吻合时放宽通过', () => {
    const page = {
      title: 'Fix Docker permission denied on mounted volume',
      text: 'Fix Docker permission denied on mounted volume. Run chown on the volume to the correct uid.',
      via: 'body-text',
    };
    const v = scoreCitation(target, page);
    expect(v.title_coverage).toBeGreaterThanOrEqual(0.6);
    expect(v.status).toBe('verified');
  });

  it('摘要为空时用标题当核对文本', () => {
    const v = scoreCitation(
      { title: 'OpenWrt split DNS guide', snippet: '', url: 'https://e.com' },
      { title: 'OpenWrt split DNS guide', text: 'This OpenWrt split DNS guide shows dnsmasq setup.', via: 'readability' },
    );
    expect(v.status).toBe('verified');
  });
});

describe('verifyCitations', () => {
  const results = [
    { title: 'A', snippet: 'alpha beta gamma', url: 'https://a.test/1' },
    { title: 'B', snippet: 'delta epsilon zeta', url: 'https://b.test/2' },
    { title: 'C', snippet: 'eta theta iota', url: 'https://c.test/3' },
  ];

  it('只核前 max 条，其余不带 verification，且不修改原数组', async () => {
    const seen: string[] = [];
    const out = await verifyCitations(results, {
      max: 2,
      fetchPage: async (url) => {
        seen.push(url);
        return url.includes('b.test')
          ? { title: 'B', text: 'delta epsilon zeta', via: 'readability' }
          : { title: 'A', text: 'alpha beta gamma', via: 'readability' };
      },
    });
    expect(seen.sort()).toEqual(['https://a.test/1', 'https://b.test/2']);
    expect(out).toHaveLength(3);
    expect(out[0]!.verification?.status).toBe('verified');
    expect(out[1]!.verification?.status).toBe('verified');
    expect(out[2]!.verification).toBeUndefined();
    expect('verification' in results[0]!).toBe(false);
  });

  it('抓取抛错标 unreachable 并带简短错误，不影响其他条', async () => {
    const out = await verifyCitations(results.slice(0, 2), {
      max: 5,
      fetchPage: async (url) => {
        if (url.includes('a.test')) throw new Error('boom upstream 502');
        return { title: 'B', text: 'delta epsilon zeta', via: 'readability' };
      },
    });
    expect(out[0]!.verification?.status).toBe('unreachable');
    expect(out[0]!.verification?.error).toContain('boom');
    expect(out[1]!.verification?.status).toBe('verified');
    expect(summarizeVerifications(out)).toEqual({
      checked: 2,
      verified: 1,
      mismatched: 0,
      unreachable: 1,
    });
  });

  it('max 超过结果数或为 0 都能正确处理', async () => {
    let calls = 0;
    const fetchPage = async () => {
      calls += 1;
      return { text: 'x' };
    };
    const zero = await verifyCitations(results, { max: 0, fetchPage });
    expect(zero.every((r) => !r.verification)).toBe(true);
    expect(calls).toBe(0);
    const all = await verifyCitations(results, { max: 99, fetchPage });
    expect(all).toHaveLength(3);
    expect(calls).toBe(3);
  });
});

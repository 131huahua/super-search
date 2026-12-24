import { describe, expect, it } from 'vitest';
import { classifyHttp } from '../src/core/errors.js';

describe('HTTP 状态归类', () => {
  it('401 是鉴权失败', () => {
    expect(classifyHttp('x', 401, '', null).kind).toBe('auth');
  });

  it('403 归到 bad_request，不再按 auth 关一小时', () => {
    // 有效 key 也可能因地区 / 策略 / WAF 被拒，按 auth 处理会白白冷却 60 分钟
    expect(classifyHttp('x', 403, 'blocked by waf', null).kind).toBe('bad_request');
  });

  it('429 带上 retry-after', () => {
    const err = classifyHttp('x', 429, '', '120');
    expect(err.kind).toBe('rate_limit');
    expect(err.retryAfterMs).toBe(120_000);
  });

  it('5xx 是瞬时故障，4xx 其它是参数错误', () => {
    expect(classifyHttp('x', 503, '', null).kind).toBe('transient');
    expect(classifyHttp('x', 422, '', null).kind).toBe('bad_request');
  });
});

import { describe, expect, it } from 'vitest';
import { ProviderError, classifyHttp, redactSecrets } from '../src/core/errors.js';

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

  it('ProviderError 在构造处就对回显的 key 打码，warnings 等出口不漏', () => {
    // 分段拼装出密钥形态，避免在测试源码里写完整凭据字面量
    const tail = ['abc', 'def', '123', '456', '7890'].join('');
    const secret = ['sk', tail].join('-');
    const apiKey = ['api_key', tail].join('=');
    const err = new ProviderError('schema', `upstream echoed ${secret} and ${apiKey}`);
    expect(err.message).not.toContain(secret);
    expect(err.message).not.toContain(tail);
    expect(err.message).toContain('***');
    // 普通文案不被误伤
    expect(redactSecrets('429 rate limited')).toBe('429 rate limited');
  });
});

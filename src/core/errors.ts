export type ErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'quota'
  | 'transient'
  | 'schema'
  | 'network'
  | 'bad_request';

export class ProviderError extends Error {
  readonly kind: ErrorKind;
  readonly retryAfterMs?: number;

  constructor(kind: ErrorKind, message: string, retryAfterMs?: number) {
    // 出口打码放在构造处：message 会进 warnings / HTTP 响应 / testProvider / 日志，
    // 不只有 health 一条消费路径；只在 health 打码会漏掉其它出口
    super(redactSecrets(message));
    this.name = 'ProviderError';
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * 把常见密钥形态从文本里打码。
 * 输入：任意可能含凭据的字符串；输出：同一段文本，密钥被替换成 ***。
 * 为什么需要：上游错误体常把刚发出去的 key 原样回显，而这条 message 会进
 * warnings / 面板 / 日志 / super_status。
 */
export function redactSecrets(text: string): string {
  return String(text ?? '')
    // 已知前缀：上游回显 key 时往往不带任何标签，只能靠形态识别
    .replace(/\b((?:sk|tvly|gsk|xai|serper|fc)-[A-Za-z0-9_-]{8,})/g, '***')
    .replace(/\b(jina_[A-Za-z0-9]{8,})/g, 'jina_***')
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})/g, 'AIza***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
    // "api key"（中间空格）、"api_key"、"apikey" 都要认
    .replace(/((?:api[\s_-]?key|token|secret)["'\s:=]+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***');
}

export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return undefined;
}

/** 各家的 HTTP 状态码统一映射到同一套失败语义。 */
export function classifyHttp(
  provider: string,
  status: number,
  body: string,
  retryAfter: string | null,
): ProviderError {
  // 上游常把 key 回显在错误体里；先打码再进 message
  const snippet = redactSecrets(body.slice(0, 200));
  if (status === 401) {
    return new ProviderError('auth', `${provider}: ${status} ${snippet}`);
  }
  // 403 单列：有效 key 也可能因为地区 / 策略 / WAF 被拒，按 auth 处理会白白关 60 分钟。
  // 真正吊销了 key 的厂商一般回 401；面板的探测按钮点一下就清冷却，10 分钟足够止损
  if (status === 403) {
    return new ProviderError('bad_request', `${provider}: ${status} ${snippet}`);
  }
  if (status === 429) {
    return new ProviderError(
      'rate_limit',
      `${provider}: 429 ${snippet}`,
      parseRetryAfter(retryAfter),
    );
  }
  if (status === 402 || status === 432 || status === 433) {
    return new ProviderError('quota', `${provider}: ${status} ${snippet}`);
  }
  // 408/425 语义上是「稍后重试」，归 bad_request 会白关 10 分钟
  if (status === 408 || status === 425) {
    return new ProviderError(
      'transient',
      `${provider}: ${status} ${snippet}`,
      parseRetryAfter(retryAfter),
    );
  }
  if (status >= 500) {
    // 网关 503 常带 Retry-After: 3600；丢掉它就只能按 30 秒退避反复撞
    return new ProviderError(
      'transient',
      `${provider}: ${status} ${snippet}`,
      parseRetryAfter(retryAfter),
    );
  }
  if (status >= 400) {
    return new ProviderError('bad_request', `${provider}: ${status} ${snippet}`);
  }
  return new ProviderError('transient', `${provider}: unexpected ${status}`);
}

export function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  );
}

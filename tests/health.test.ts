import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HealthRegistry, keyFingerprint, parseResetFromText } from '../src/core/health.js';

describe('健康与冷却', () => {
  it('auth 失败冷却约 60 分钟', () => {
    const h = new HealthRegistry();
    h.recordFailure('x', 'auth', 'bad key');
    expect(h.inCooldown('x')).toBe(true);
    const ms = h.snapshot('x').coolForMs;
    expect(ms).toBeGreaterThan(59 * 60_000);
    expect(ms).toBeLessThanOrEqual(60 * 60_000);
  });

  it('transient 连续失败指数退避', () => {
    const h = new HealthRegistry();
    h.recordFailure('x', 'transient', 'boom');
    const first = h.snapshot('x').coolForMs;
    h.recordFailure('x', 'transient', 'boom');
    const second = h.snapshot('x').coolForMs;
    expect(first).toBeGreaterThan(25_000);
    expect(second).toBeGreaterThan(first);
  });

  it('Retry-After 大于默认冷却时以它为准', () => {
    const h = new HealthRegistry();
    h.recordFailure('x', 'rate_limit', '429', 120_000);
    expect(h.snapshot('x').coolForMs).toBeGreaterThan(110_000);
  });

  it('成功调用清空冷却与失败计数', () => {
    const h = new HealthRegistry();
    h.recordFailure('x', 'auth', 'bad');
    h.recordSuccess('x');
    expect(h.inCooldown('x')).toBe(false);
    expect(h.snapshot('x').failures).toBe(0);
  });

  it('记录最后一次错误', () => {
    const h = new HealthRegistry();
    h.recordFailure('x', 'schema', 'bad json');
    expect(h.snapshot('x').lastError?.kind).toBe('schema');
  });
});

describe('按 key 冷却（P1）', () => {
  it('一把 key 撞 429 不影响同引擎的另一把', () => {
    const h = new HealthRegistry();
    h.registerKeys('x', ['k1', 'k2']);
    h.recordFailure('x', 'rate_limit', '429', 60_000, 'k1');

    expect(h.keyInCooldown('x', 'k1')).toBe(true);
    expect(h.keyInCooldown('x', 'k2')).toBe(false);
    // 还有可用 key，引擎整体不该被跳过
    expect(h.inCooldown('x')).toBe(false);
  });

  it('所有 key 都在冷却时引擎才整体跳过', () => {
    const h = new HealthRegistry();
    h.registerKeys('x', ['k1', 'k2']);
    h.recordFailure('x', 'auth', '401', undefined, 'k1');
    h.recordFailure('x', 'auth', '401', undefined, 'k2');
    // 逐把确认，而不是只看整体：整体 true 也可能是别的路径给的
    expect(h.keyInCooldown('x', 'k1')).toBe(true);
    expect(h.keyInCooldown('x', 'k2')).toBe(true);
    expect(h.inCooldown('x')).toBe(true);
  });

  it('引擎级失败挂在引擎 id 上，不冒充 key 级冷却', () => {
    const h = new HealthRegistry();
    h.registerKeys('x', ['k1', 'k2']);
    h.recordFailure('x', 'network', 'ECONNREFUSED', 60_000);
    // inCooldown 的第一道判断命中引擎级条目；key 本身并没有被单独冻结，
    // 阻断发生在路由层（route 用 inCooldown 跳过整个引擎）
    expect(h.inCooldown('x')).toBe(true);
    expect(h.keyInCooldown('x', 'k1')).toBe(false);
    expect(h.keyInCooldown('x', 'k2')).toBe(false);
  });

  it('某把 key 成功只解掉它自己的冷却', () => {
    const h = new HealthRegistry();
    h.registerKeys('x', ['k1', 'k2']);
    h.recordFailure('x', 'auth', '401', undefined, 'k1');
    h.recordFailure('x', 'auth', '401', undefined, 'k2');
    h.recordSuccess('x', 'k2');
    expect(h.keyInCooldown('x', 'k2')).toBe(false);
    // 最关键的一条：k1 必须仍在冷却。少了它，「成功时误清全部 key」的实现也能过
    expect(h.keyInCooldown('x', 'k1')).toBe(true);
    expect(h.inCooldown('x')).toBe(false);
  });

  it('指纹稳定、不泄露 key 原文', () => {
    const fp = keyFingerprint('sk-super-secret');
    expect(fp).toBe(keyFingerprint('sk-super-secret'));
    expect(fp).not.toContain('secret');
    // 两个 key 必须等长：指纹格式是 `<hash>:<长度>`，长度不同会靠后缀自动不相等，
    // 即使哈希退化成常数这条也测不出来
    expect(fp).not.toBe(keyFingerprint('sk-super-secreu'));
  });
});

describe('冷却落盘（P1）', () => {
  it('有限时长冷却写盘，重启后仍生效', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-health-'));
    const statePath = join(dir, 'cooldown.json');
    try {
      const first = new HealthRegistry({ statePath });
      first.recordFailure('x', 'quota', 'quota exhausted', 30 * 60_000);

      const raw = JSON.parse(readFileSync(statePath, 'utf8')) as {
        entries: Record<string, { until: number }>;
      };
      expect(raw.entries.x?.until).toBeGreaterThan(Date.now());

      const second = new HealthRegistry({ statePath });
      expect(second.inCooldown('x')).toBe(true);
      expect(second.snapshot('x').lastError).toBeUndefined(); // 只恢复冷却，不伪造「最后错误」
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('两个进程各写各的冷却时，后写的不会抹掉先写的', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-health-'));
    const statePath = join(dir, 'cooldown.json');
    try {
      // b 先启动（文件还不存在），a 后写；b 再写时内存里没有 x，
      // 只能靠「写前读盘合并」保住 a 的条目
      const b = new HealthRegistry({ statePath });
      const a = new HealthRegistry({ statePath });
      a.recordFailure('x', 'quota', 'a 写的', 30 * 60_000);
      b.recordFailure('y', 'quota', 'b 写的', 30 * 60_000);

      const raw = JSON.parse(readFileSync(statePath, 'utf8')) as { entries: Record<string, unknown> };
      expect(raw.entries.x).toBeDefined();
      expect(raw.entries.y).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auth 冷却属于本进程，不落盘', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-health-'));
    const statePath = join(dir, 'cooldown.json');
    try {
      const first = new HealthRegistry({ statePath });
      // 先写一条有限时长冷却，保证文件真的落盘；
      // 否则「auth 没写进去」和「压根没写文件」在断言里是同一件事
      first.recordFailure('y', 'quota', 'quota', 30 * 60_000);
      first.recordFailure('x', 'auth', '401');
      // 文件必须存在，且只有 y 一条
      const entries = (
        JSON.parse(readFileSync(statePath, 'utf8')) as { entries: Record<string, unknown> }
      ).entries;
      expect(Object.keys(entries)).toEqual(['y']);
      // 真正要保证的不变量：新进程不继承 auth 冷却，但继承有限冷却
      const second = new HealthRegistry({ statePath });
      expect(second.inCooldown('x')).toBe(false);
      expect(second.inCooldown('y')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('从错误文本读恢复时间', () => {
  it('reset in 3 hours', () => {
    expect(parseResetFromText('quota reset in 3 hours')).toBe(3 * 3_600_000);
  });

  it('Retry-After: 120', () => {
    expect(parseResetFromText('Retry-After: 120')).toBe(120_000);
  });

  it('monthly quota 按一天', () => {
    expect(parseResetFromText('monthly quota exceeded')).toBe(24 * 3_600_000);
  });

  it('daily cap / daily_cap_reached 按一小时', () => {
    expect(parseResetFromText('You reached the daily keyless Tavily limit')).toBe(3_600_000);
    expect(parseResetFromText('{"code":"daily_cap_reached"}')).toBe(3_600_000);
  });

  it('没有线索时返回 undefined', () => {
    expect(parseResetFromText('boom')).toBeUndefined();
  });

  it('更轻的失败不会把仍在冷却的更长期限缩短', () => {
    const h = new HealthRegistry();
    h.recordFailure('x', 'auth', '401 bad key'); // 60 分钟
    h.recordFailure('x', 'transient', 'blip'); // 30 秒
    // 单调不减：并发/连续失败期间 auth 结论不能被一次 transient 洗白
    expect(h.snapshot('x').coolForMs).toBeGreaterThan(59 * 60_000);
  });

  it('冷却按消息里的 reset 时间放宽（超过默认 60 分钟）', () => {
    const h = new HealthRegistry();
    h.recordFailure('x', 'quota', 'quota reset in 3 hours');
    expect(h.snapshot('x').coolForMs).toBeGreaterThan(2 * 3_600_000);
  });

  it('reset at 带时区偏移的时间戳按真实时刻算', () => {
    const future = Date.now() + 2 * 3_600_000;
    // 把未来时刻用 +08:00 表示：UTC 毫秒加 8 小时后抄 ISO 的日期时间部分
    const asPlus8 = new Date(future + 8 * 3_600_000).toISOString().slice(0, 19);
    const ms = parseResetFromText(`reset at ${asPlus8}+08:00`);
    expect(ms).toBeDefined();
    expect(Math.abs((ms ?? 0) - 2 * 3_600_000)).toBeLessThan(60_000);
  });
});

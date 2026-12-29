import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccessKeyStore, DEFAULT_SCOPES, parseScopes } from '../src/core/accessKeys.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeStore(): { store: AccessKeyStore; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'wskeys-'));
  dirs.push(dir);
  const file = join(dir, 'keys.json');
  return { store: new AccessKeyStore(file), file };
}

describe('AccessKeyStore', () => {
  it('创建密钥只返回一次完整 secret；磁盘只存哈希与前缀', () => {
    const { store, file } = makeStore();
    const created = store.create({ name: 'local-claude', scopes: ['mcp:search', 'api:read'], limitRpm: 60 });
    expect(created.secret).toMatch(/^ss_live_[0-9a-f]{48}$/);
    expect(created.key.prefix).toBe(`ss_live_${created.secret.slice(8, 12)}`);
    expect(created.key.name).toBe('local-claude');
    expect(created.key.scopes).toEqual(['mcp:search', 'api:read']);
    expect(created.key.status).toBe('active');
    expect(created.key.limitRpm).toBe(60);

    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain(created.secret);
    expect(raw).toContain('"hash"');

    const listed = store.list();
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(created.secret);
    expect(JSON.stringify(listed)).not.toContain('hash');
  });

  it('verify 接受有效 key、拒绝不存在/已撤销，restore 后恢复', () => {
    const { store } = makeStore();
    const { key, secret } = store.create({ name: 'k' });
    expect(store.verify(secret)).toMatchObject({ ok: true, key: { id: key.id } });
    expect(store.verify('ss_live_bogus')).toEqual({ ok: false, reason: 'invalid' });
    expect(store.verify('not-even-prefix')).toEqual({ ok: false, reason: 'invalid' });

    expect(store.revoke(key.id)?.status).toBe('revoked');
    expect(store.verify(secret)).toEqual({ ok: false, reason: 'revoked' });
    expect(store.restore(key.id)?.status).toBe('active');
    expect(store.verify(secret)).toMatchObject({ ok: true });
    expect(store.revoke('key_nope')).toBeNull();
    expect(store.restore('key_nope')).toBeNull();
  });

  it('默认作用域不含 config；非法作用域/限流拒绝', () => {
    expect(parseScopes(undefined)).toEqual(DEFAULT_SCOPES);
    expect(DEFAULT_SCOPES).not.toContain('config');
    expect(parseScopes(['config', 'config'])).toEqual(['config']);
    expect(parseScopes(['bogus'])).toBeNull();
    expect(parseScopes([])).toBeNull();
    const { store } = makeStore();
    expect(() => store.create({ scopes: ['bogus'] })).toThrow(/scopes/);
    expect(() => store.create({ limitRpm: 0 })).toThrow(/limitRpm/);
    expect(() => store.create({ limitRpm: 1.5 })).toThrow(/limitRpm/);
  });

  it('RPM 滑窗限流与 calls24h / lastUsedAt 记录并持久化', () => {
    const { store, file } = makeStore();
    const { key, secret } = store.create({ name: 'limited', limitRpm: 2, scopes: ['api:read'] });
    const t0 = 1_800_000_000_000;
    expect(store.consumeRate(key.id, 2, t0).ok).toBe(true);
    expect(store.consumeRate(key.id, 2, t0 + 1000).ok).toBe(true);
    const third = store.consumeRate(key.id, 2, t0 + 2000);
    expect(third.ok).toBe(false);
    expect(third.retryAfterSec).toBeGreaterThanOrEqual(1);
    // 一分钟后窗口滑出旧的两次，重新放行
    expect(store.consumeRate(key.id, 2, t0 + 61_000).ok).toBe(true);
    // 不限流时永不拒绝
    expect(store.consumeRate('other', null, t0).ok).toBe(true);

    const now = Date.now();
    store.recordUse(key.id, now);
    const reloaded = new AccessKeyStore(file);
    expect(reloaded.verify(secret)).toMatchObject({ ok: true });
    const pub = reloaded.list().find((k) => k.id === key.id)!;
    expect(pub.lastUsedAt).toBe(now);
    expect(pub.calls24h).toBe(1);
    reloaded.recordUse(key.id, now + 1000);
    expect(reloaded.list().find((k) => k.id === key.id)!.calls24h).toBe(2);
  });
});

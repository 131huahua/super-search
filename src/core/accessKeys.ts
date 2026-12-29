/**
 * 访问密钥管理（多 key / 作用域 / 撤销恢复 / RPM 限流 / 24h 调用计数）。
 *
 * 做什么：管理调用本机网关的长期 API key（独立于各搜索引擎的 key 与 server.authToken）。
 * 存储：`~/.websearch/keys.json` 只保存 sha256 哈希、脱敏前缀、作用域、状态与计数，
 *      完整密钥只在创建响应里返回一次，之后任何接口/日志/文档都不再出现明文。
 * 输入：创建参数（名称/作用域/限流）或待验证 token；输出：公开记录 / 验证结果 / 限流判定。
 * 为什么不用 server.authToken 扩展：它是单值管理员令牌，无法表达多把 key、
 *      作用域、撤销与按 key 限流；这里保留它作为主令牌兼容旧面板/旧客户端。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const ACCESS_SCOPES = [
  'mcp:search',
  'mcp:fetch',
  'mcp:community',
  'mcp:life',
  'mcp:status',
  'api:read',
  'config',
] as const;
export type AccessScope = (typeof ACCESS_SCOPES)[number];

export interface AccessKeyPublic {
  id: string;
  name: string;
  /** 脱敏前缀，例如 ss_live_9a2f */
  prefix: string;
  scopes: AccessScope[];
  status: 'active' | 'revoked';
  createdAt: number;
  lastUsedAt: number | null;
  /** 近 24 小时调用次数（按小时桶聚合） */
  calls24h: number;
  /** 每分钟请求上限；null/0 表示不限 */
  limitRpm: number | null;
}

interface StoredKey extends AccessKeyPublic {
  /** sha256(完整 key) 的十六进制；不存明文 */
  hash: string;
  /** 小时桶计数：epochHour → 次数（用于 calls24h） */
  hourly: Record<string, number>;
  revokedAt?: number;
}

interface KeyFile {
  version: 1;
  keys: StoredKey[];
}

export interface AccessKeyCreateInput {
  name?: string;
  scopes?: unknown;
  limitRpm?: unknown;
}

export interface AccessKeyCreated {
  key: AccessKeyPublic;
  /** 完整密钥，仅创建时返回一次 */
  secret: string;
}

export type VerifyResult =
  | { ok: true; key: AccessKeyPublic }
  | { ok: false; reason: 'invalid' }
  | { ok: false; reason: 'revoked' };

export interface RateCheck {
  ok: boolean;
  /** 被限流时建议的 Retry-After（秒） */
  retryAfterSec?: number;
}

/** 默认作用域：不含 config（写配置/管密钥必须显式授予）。 */
export const DEFAULT_SCOPES: AccessScope[] = [
  'mcp:search',
  'mcp:fetch',
  'mcp:community',
  'mcp:life',
  'mcp:status',
  'api:read',
];

/** 判断任意值是否是合法作用域。 */
export function isAccessScope(value: unknown): value is AccessScope {
  return typeof value === 'string' && (ACCESS_SCOPES as readonly string[]).includes(value);
}

/** 去重并校验作用域数组；非法值返回 null（路由据此回 400）。 */
export function parseScopes(raw: unknown): AccessScope[] | null {
  if (raw === undefined) return [...DEFAULT_SCOPES];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: AccessScope[] = [];
  for (const item of raw) {
    if (!isAccessScope(item)) return null;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function hourKey(at: number): string {
  return String(Math.floor(at / 3_600_000));
}

export class AccessKeyStore {
  private data: KeyFile | null = null;
  /** 每把 key 的最近请求时间戳（毫秒，仅进程内；用于 RPM 滑窗限流） */
  private readonly rpmWindow = new Map<string, number[]>();

  constructor(private readonly filePath: string) {}

  /** 从磁盘读 keys.json；文件不存在/损坏时返回空集合（不崩服务）。 */
  private load(): KeyFile {
    if (this.data) return this.data;
    try {
      if (!existsSync(this.filePath)) {
        this.data = { version: 1, keys: [] };
        return this.data;
      }
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<KeyFile>;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.keys)) {
        this.data = { version: 1, keys: parsed.keys as StoredKey[] };
        return this.data;
      }
    } catch {
      // 文件损坏按空处理：不让密钥文件问题拖垮整个服务
    }
    this.data = { version: 1, keys: [] };
    return this.data;
  }

  /** 原子写回（先写临时文件再 rename），避免半写损坏；写失败时抛错让调用方知道。 */
  private save(): void {
    if (!this.data) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.filePath);
  }

  /** 计算某把 key 近 24 小时调用数（含当前小时往前 23 个小时桶）。 */
  private calls24h(key: StoredKey, now = Date.now()): number {
    const minHour = Math.floor(now / 3_600_000) - 23;
    let total = 0;
    for (const [h, n] of Object.entries(key.hourly ?? {})) {
      const hour = Number(h);
      if (Number.isFinite(hour) && hour >= minHour && Number.isFinite(n)) total += n;
    }
    return total;
  }

  /** 转成公开记录（去掉 hash 与内部 hourly）。 */
  private toPublic(key: StoredKey, now = Date.now()): AccessKeyPublic {
    return {
      id: key.id,
      name: key.name,
      prefix: key.prefix,
      scopes: [...key.scopes],
      status: key.status,
      createdAt: key.createdAt,
      lastUsedAt: key.lastUsedAt ?? null,
      calls24h: this.calls24h(key, now),
      limitRpm: key.limitRpm ?? null,
    };
  }

  /** 列表：不包含任何密钥明文/哈希。 */
  list(): AccessKeyPublic[] {
    const now = Date.now();
    return this.load().keys.map((k) => this.toPublic(k, now));
  }

  /**
   * 新建密钥。输入：{name?, scopes?, limitRpm?}；输出：{key, secret}（secret 只此一次）。
   * 名称/作用域/限流非法时抛出 Error（由路由映射 400）。
   */
  create(input: AccessKeyCreateInput): AccessKeyCreated {
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : '未命名密钥';
    if (name.length > 64) throw new Error('name 最长 64 个字符');
    const scopes = parseScopes(input.scopes);
    if (!scopes) throw new Error(`scopes 必须是 ${ACCESS_SCOPES.join(' / ')} 的非空子集`);
    let limitRpm: number | null = null;
    if (input.limitRpm !== undefined && input.limitRpm !== null) {
      const n = Number(input.limitRpm);
      if (!Number.isInteger(n) || n < 1 || n > 100_000) {
        throw new Error('limitRpm 必须是 1–100000 的整数或 null');
      }
      limitRpm = n;
    }
    const secret = `ss_live_${randomBytes(24).toString('hex')}`;
    const now = Date.now();
    const record: StoredKey = {
      id: `key_${randomBytes(4).toString('hex')}`,
      name,
      prefix: `ss_live_${secret.slice('ss_live_'.length, 'ss_live_'.length + 4)}`,
      scopes,
      status: 'active',
      createdAt: now,
      lastUsedAt: null,
      calls24h: 0,
      limitRpm,
      hash: sha256(secret),
      hourly: {},
    };
    const data = this.load();
    data.keys.push(record);
    this.save();
    return { key: this.toPublic(record, now), secret };
  }

  /** 按 id 找记录（内部）。 */
  private find(id: string): StoredKey | undefined {
    return this.load().keys.find((k) => k.id === id);
  }

  /** 撤销密钥；返回更新后的公开记录，找不到返回 null。 */
  revoke(id: string): AccessKeyPublic | null {
    const record = this.find(id);
    if (!record) return null;
    if (record.status !== 'revoked') {
      record.status = 'revoked';
      record.revokedAt = Date.now();
      this.save();
    }
    return this.toPublic(record);
  }

  /** 恢复已撤销密钥；返回公开记录，找不到返回 null。 */
  restore(id: string): AccessKeyPublic | null {
    const record = this.find(id);
    if (!record) return null;
    if (record.status !== 'active') {
      record.status = 'active';
      delete record.revokedAt;
      this.save();
    }
    return this.toPublic(record);
  }

  /**
   * 校验完整密钥。输入：候选 token；输出：有效（含公开记录）/ 已撤销 / 无效。
   * 为什么用 timingSafeEqual 比较哈希：避免按字节比较带来的时序侧信道（本地网关风险低但成本也低）。
   */
  verify(token: string): VerifyResult {
    if (!token || !token.startsWith('ss_live_')) return { ok: false, reason: 'invalid' };
    const hash = sha256(token);
    const expected = Buffer.from(hash, 'hex');
    let matched: StoredKey | undefined;
    for (const key of this.load().keys) {
      const candidate = Buffer.from(key.hash, 'hex');
      if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
        matched = key;
        break;
      }
    }
    if (!matched) return { ok: false, reason: 'invalid' };
    if (matched.status !== 'active') return { ok: false, reason: 'revoked' };
    return { ok: true, key: this.toPublic(matched) };
  }

  /**
   * 检查并登记一次调用（RPM 滑窗）。输入：key id 与 limitRpm；输出：是否允许 + retryAfter。
   * 为什么在鉴权通过后立刻记账：429 请求也已经消耗了一次到达事实，且拒绝的不该算成功调用？
   * 这里只把「被放行」的请求记入窗口，避免被限流后继续把窗口填满。
   */
  consumeRate(id: string, limitRpm: number | null | undefined, now = Date.now()): RateCheck {
    if (!limitRpm || limitRpm <= 0) return { ok: true };
    const windowMs = 60_000;
    const history = (this.rpmWindow.get(id) ?? []).filter((t) => now - t < windowMs);
    if (history.length >= limitRpm) {
      const oldest = history[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
      this.rpmWindow.set(id, history);
      return { ok: false, retryAfterSec };
    }
    history.push(now);
    this.rpmWindow.set(id, history);
    return { ok: true };
  }

  /** 记录一次成功鉴权的调用：更新 lastUsedAt 与小时桶并落盘（小文件，同步写可接受）。 */
  recordUse(id: string, now = Date.now()): void {
    const record = this.find(id);
    if (!record) return;
    record.lastUsedAt = now;
    const h = hourKey(now);
    record.hourly = record.hourly ?? {};
    record.hourly[h] = (record.hourly[h] ?? 0) + 1;
    // 顺手清掉 24 小时之前的桶，避免文件长期增长
    const minHour = Math.floor(now / 3_600_000) - 24;
    for (const key of Object.keys(record.hourly)) {
      if (Number(key) < minHour) delete record.hourly[key];
    }
    try {
      this.save();
    } catch {
      // 计数落盘失败不影响本次请求
    }
  }
}

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

/** 原子写入。存的是未经 ${ENV} 插值的原始配置，不会把解析后的密钥落盘。 */
export function saveRawConfig(path: string, raw: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  // rename 会把临时文件的权限一起带过来；不显式保留的话，用户把 config.json
  // chmod 到 0600 之后，一次面板保存就会放宽成 0644（里面有明文 key）
  let mode: number | undefined;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {
    mode = undefined;
  }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, {
    encoding: 'utf8',
    mode: mode ?? 0o600,
  });
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, path);
}

/**
 * 保存前现读磁盘上的配置，作为合并底稿。
 * 用内存里上次加载的旧快照当底稿，会把用户在编辑器里刚改的内容静默写没。
 * 文件不存在时返回空对象；解析失败直接抛给调用方，让它拒绝这次保存。
 */
export function readRawForWrite(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  // 同 load.ts：带 UTF-8 BOM 的配置会让面板永远保存失败
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('配置文件顶层不是一个 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

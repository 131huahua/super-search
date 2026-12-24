#!/usr/bin/env node
/**
 * 构建后把非 TS 资产复制进 dist，让 dist 自包含（npm 包 / 直接跑 dist 都不依赖 src 或外部目录）。
 * 输入：无参数；输出：复制结果日志。
 * 为什么需要：社区 Python（platforms.json/search.py/youke）与 life_core/桥接脚本
 * 都是非 TS 文件，tsc 只产出 .js；不复制进 dist 时，dist 里的 new URL('./python/...') 会找不到。
 */
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const copies = [
  ['src/layers/community/python', 'dist/layers/community/python'],
  ['src/layers/life/python', 'dist/layers/life/python'],
];
const skip = (src) => /(?:^|[\\/])(?:__pycache__|\.pytest_cache)(?:[\\/]|$)|\.pyc$/i.test(src);
for (const [from, to] of copies) {
  const absFrom = join(ROOT, from);
  const absTo = join(ROOT, to);
  if (!existsSync(absFrom)) {
    console.error(`[copy-assets] 缺少源目录：${from}`);
    process.exitCode = 1;
    continue;
  }
  mkdirSync(dirname(absTo), { recursive: true });
  cpSync(absFrom, absTo, { recursive: true, filter: (src) => !skip(src) });
  console.log(`[copy-assets] ${from} -> ${to}`);
}

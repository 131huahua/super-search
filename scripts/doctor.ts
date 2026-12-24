import { createServer } from 'node:net';
import { accessSync, constants, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { defaultConfigPath, loadConfig } from '../src/config/load.js';
import { buildProviders } from '../src/layers/web/providers/registry.js';
import { probeNetwork, redactProxyUrl } from '../src/core/network.js';

function mark(ok: boolean): string {
  return ok ? '[ok]' : '[!!]';
}

/**
 * 端口探测。输入：地址与端口；输出：'free' | 'in-use' | 其它错误码。
 * 不能把所有 bind 失败都当「被占用」：低端口会 EACCES、绑本机未分配地址会 EADDRNOTAVAIL。
 */
function probePort(host: string, port: number): Promise<'free' | 'in-use' | string> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', (err: NodeJS.ErrnoException) => {
      resolve(err.code === 'EADDRINUSE' ? 'in-use' : err.code ?? 'error');
    });
    server.once('listening', () => server.close(() => resolve('free')));
    server.listen(port, host);
  });
}

async function health(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return false;
    // 和 OpenWebSearchManager.health() 同口径：200 还不够，body.status 必须是 ok；
    // 否则任何在端口上监听、对未知路径返回 200 的程序都会被认成守护进程
    const body = (await res.json().catch(() => null)) as { status?: string } | null;
    return body?.status === 'ok';
  } catch {
    return false;
  }
}

/** 绑 0.0.0.0 / :: 时用回环地址；裸 IPv6 要加方括号 */
function dialHost(host: string): string {
  if (host === '0.0.0.0' || host === '::') return '127.0.0.1';
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

type HubProbe = 'ours' | 'foreign' | 'unknown';

/**
 * 端口被占用时问一句：是不是我们自己的 hub 在跑？
 * 输入：hub 端口；输出：确认是我们的 / 确认不是 / 无法确认。
 * 为什么要三态：/api/status 会强制重新探一次网络（最坏 ~6.4s），2 秒超时
 * 会把一个正常工作的 hub 判成「别的程序占用」，用户照着提示改端口反而
 * 破坏了本来正常的部署。
 */
async function hubResponds(host: string, port: number): Promise<HubProbe> {
  try {
    const res = await fetch(`http://${dialHost(host)}:${port}/api/status`, {
      signal: AbortSignal.timeout(15_000),
    });
    // 配了 authToken 时这个端点会回 401；能回 401 就说明是我们的 hub
    if (res.status === 401) return 'ours';
    if (!res.ok) return 'foreign';
    // 200 还不够：带 SPA fallback 的 dev server / nginx try_files 也会回 200。
    // 解析 body 校验 hub 特有字段（providers 数组 + endpoint）
    const body = (await res.json().catch(() => null)) as {
      providers?: unknown;
      endpoint?: unknown;
    } | null;
    return Array.isArray(body?.providers) && body?.endpoint !== undefined ? 'ours' : 'foreign';
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    return name === 'TimeoutError' || name === 'AbortError' ? 'unknown' : 'foreign';
  }
}

const ENV_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function collectEnvRefs(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    for (const match of value.matchAll(ENV_RE)) out.add(match[1] as string);
  } else if (Array.isArray(value)) {
    value.forEach((v) => collectEnvRefs(v, out));
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach((v) => collectEnvRefs(v, out));
  }
}

async function main(): Promise<void> {
  const path = defaultConfigPath();
  const baseDir = process.env.WEBSEARCH_HOME ?? join(homedir(), '.websearch');
  const lines: string[] = [];

  const loaded = loadConfig(path);
  lines.push(`${mark(true)} 配置 ${path}${loaded.exists ? '' : '（不存在，使用内置默认值）'}`);
  for (const w of loaded.warnings) lines.push(`     提示：${w}`);

  const refs = new Set<string>();
  collectEnvRefs(loaded.raw, refs);
  for (const name of refs) {
    const present = Boolean(process.env[name]);
    lines.push(`${mark(present)} 环境变量 ${name}${present ? '' : '（未设置）'}`);
  }

  const cfg = loaded.config;

  const portState = await probePort(cfg.server.host, cfg.server.port);
  if (portState === 'free') {
    lines.push(`${mark(true)} 端口 ${cfg.server.host}:${cfg.server.port} 空闲`);
  } else if (portState === 'in-use') {
    const ours = await hubResponds(cfg.server.host, cfg.server.port);
    lines.push(
      ours === 'ours'
        ? `${mark(true)} 端口 ${cfg.server.host}:${cfg.server.port} 本机 hub 运行中`
        : ours === 'unknown'
          ? `${mark(false)} 端口 ${cfg.server.host}:${cfg.server.port} 被占用，但占用者 15 秒内未响应，无法确认是否为本机 hub`
          : `${mark(false)} 端口 ${cfg.server.host}:${cfg.server.port} 被其他程序占用`,
    );
  } else {
    // EACCES / EADDRNOTAVAIL：不是「被占用」，是权限或地址本身不可用
    lines.push(
      `${mark(false)} 端口 ${cfg.server.host}:${cfg.server.port} 无法绑定（${portState}），不是被占用`,
    );
  }

  // 冷启动时梯子第一次握手要 3-4 秒，3 秒默认超时会把好代理判死
  const net = await probeNetwork(cfg, { force: true, timeoutMs: 10_000 });
  if (cfg.network.mode === 'proxy-only') {
    lines.push(`${mark(true)} 直连探活已按 network.mode=proxy-only 关闭`);
  } else {
    lines.push(`${mark(net.direct)} 直连探活 ${cfg.network.probe.direct}`);
  }
  if (cfg.network.mode === 'direct-only') {
    lines.push(`${mark(true)} 代理探活已按 network.mode=direct-only 关闭`);
  } else {
    lines.push(
      `${mark(net.proxy)} 代理探活 ${redactProxyUrl(cfg.network.proxyUrl)} → ${cfg.network.probe.proxy}`,
    );
  }

  lines.push(`${mark(true)} FreeSearch 内置引擎：进程内直接运行（无守护进程、无额外端口）`);

  const providers = buildProviders(cfg);
  const enabled = providers.filter((p) => p.enabled);
  lines.push(`${mark(enabled.length > 0)} 引擎启用 ${enabled.length}/${providers.length}`);
  for (const p of providers) {
    if (!p.enabled) continue;
    // keyless 档没有 key 也能跑；报「缺key」会让人以为这个引擎是坏的
    let keyed: string;
    if (p.keyMode === 'keyless') keyed = 'keyless 匿名档';
    else if (!p.provider.requiresKey) keyed = '无需key';
    else keyed = p.key ? '有key' : '缺key';
    lines.push(`     ${p.provider.id.padEnd(20)} ${keyed}`);
  }

  try {
    mkdirSync(join(baseDir, 'cache'), { recursive: true });
    accessSync(join(baseDir, 'cache'), constants.W_OK);
    const probe = join(baseDir, 'cache', '.doctor');
    writeFileSync(probe, 'ok');
    rmSync(probe, { force: true });
    lines.push(`${mark(true)} 数据目录可写 ${baseDir}`);
  } catch {
    lines.push(`${mark(false)} 数据目录不可写 ${baseDir}`);
  }

  process.stdout.write(`${lines.join('\n')}\n`);
}

main().catch((err) => {
  process.stderr.write(`doctor 失败：${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

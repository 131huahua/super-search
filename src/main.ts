#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApp } from './app.js';
import { createMcpServer } from './mcp/server.js';
import { startHttpServer } from './mcp/http.js';

/**
 * 读「--flag value」的值。
 * 输入：参数数组与 flag；输出：值，或 undefined（缺值 / 下一个又是 flag）。
 * 为什么要有第二个判断：`--config --stdio` 时旧实现会把 `--stdio` 当成配置文件路径，
 * 用户的真实配置完全没被加载，所有引擎因缺 key 不可用，而且不报错。
 */
function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const value = args[i + 1];
  // 只看「是不是另一个 flag」：`--port -1` 的值是负数，不能被当成缺值静默忽略
  return value !== undefined && !/^--?[A-Za-z]/.test(value) ? value : undefined;
}

/**
 * 等 server.close 排空在途连接，但最多等 timeoutMs。
 * 输入：带 close 的 server 与超时毫秒；输出：关闭完成或超时后 resolve。
 * 为什么要有上限：stdio 客户端断开后若还有长请求，无限等待会卡住 SIGINT/SIGTERM 收尾，
 * 后面的 app.close()（账本 flush）永远跑不到，与 HTTP 模式 5 秒兜底保持一致
 */
function closeServerWithin(
  server: { close: (cb?: () => void) => unknown },
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    try {
      const maybe = server.close(finish);
      if (maybe && typeof (maybe as Promise<void>).then === 'function') {
        (maybe as Promise<void>).then(finish, finish);
      }
    } catch {
      finish();
    }
  });
}

/** 统一的关停入口：把子进程、账本、连接池都收干净，再按 given code 退出 */
async function closeAndExit(
  app: Awaited<ReturnType<typeof createApp>>,
  code: number,
  before?: () => void | Promise<void>,
): Promise<never> {
  try {
    await before?.();
    await app.close();
  } catch (err) {
    process.stderr.write(`关停时出错：${err instanceof Error ? err.message : String(err)}\n`);
  }
  process.exit(code);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const stdio = args.includes('--stdio');

  const configPath = flagValue(args, '--config');
  // 只有 flag 没有值时报错退出：静默忽略会让用户以为切了配置，实际还在读默认路径
  if (args.includes('--config') && configPath === undefined) {
    process.stderr.write('--config 需要一个配置文件路径\n');
    process.exit(1);
  }
  if (configPath) process.env.WEBSEARCH_CONFIG = configPath;

  // --port 必须在 createApp 之前校验：createApp 会先跑 20 秒探活并冷启 npx daemon，
  // 非法端口拖到最后才报错，用户白等一轮
  const portRaw = flagValue(args, '--port');
  if (args.includes('--port') && portRaw === undefined) {
    process.stderr.write('--port 需要一个 1-65535 的整数\n');
    process.exit(1);
  }
  let portOverride: number | undefined;
  if (portRaw !== undefined) {
    const parsed = Number(portRaw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      process.stderr.write(`--port 需要 1-65535 的整数，收到：${portRaw}\n`);
      process.exit(1);
    }
    portOverride = parsed;
  }

  // 启动期最长要等两轮探活（每轮 10 秒），这期间必须先能响应 Ctrl-C。
  // 探活本身吃 signal，所以中断是立即生效的，不是等它跑完
  const controller = new AbortController();
  const abortStartup = (): void => controller.abort();
  process.on('SIGINT', abortStartup);
  process.on('SIGTERM', abortStartup);

  const app = await createApp(undefined, {
    signal: controller.signal,
    ...(portOverride !== undefined ? { portOverride } : {}),
  });

  // createApp 返回到真正 shutdown 注册之间还有两个 await（stdio connect / listen）。
  // 这段窗口里只挂 abortStartup 是「什么都不做」，所以先放一个立即关停的临时处理器
  const earlyExit = (): void => {
    void closeAndExit(app, 130);
  };
  process.on('SIGINT', earlyExit);
  process.on('SIGTERM', earlyExit);

  if (stdio) {
    try {
      const server = createMcpServer(app);
      await server.connect(new StdioServerTransport());
      process.stderr.write('Super Search 已启动（stdio）\n');

      // createApp() 已加载插件并建立了账本/缓存定时器；这里不接关闭信号，
      // 父进程退出时这些收尾工作就来不及做（Windows 上尤其明显）。
      let closing = false;
      const shutdown = async (): Promise<void> => {
        if (closing) return;
        closing = true;
        await closeAndExit(app, 0, () => closeServerWithin(server, 3000));
      };
      process.on('SIGINT', () => void shutdown());
      process.on('SIGTERM', () => void shutdown());
      process.stdin.on('close', () => void shutdown());
      process.off('SIGINT', abortStartup);
      process.off('SIGTERM', abortStartup);
      process.off('SIGINT', earlyExit);
      process.off('SIGTERM', earlyExit);
      return;
    } catch (err) {
      // connect / 工具注册失败也要先释放子进程，不能留下 npx daemon
      await app.close().catch(() => {});
      throw err;
    }
  }

  let server;
  try {
    server = await startHttpServer(app);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EADDRINUSE') {
      process.stderr.write(
        `端口 ${app.config().server.port} 已被占用：可能已有 Super Search 实例在运行。\n` +
          `如确认没有，请换端口：--port <其他端口>，或修改配置里的 server.port。\n`,
      );
      // 不关就退出会漏掉插件、账本等收尾工作
      await app.close();
      process.exit(1);
    }
    // 其它启动失败（配置非法、拒绝非回环无 token 绑定等）同样要先释放子进程
    await app.close();
    throw err;
  }

  const cfg = app.config();

  process.stderr.write(
    [
      'Super Search 已启动',
      `  MCP  : http://${cfg.server.host}:${cfg.server.port}/mcp`,
      `  面板 : http://${cfg.server.host}:${cfg.server.port}/`,
      `  配置 : ${app.loaded().path}${app.loaded().exists ? '' : '（不存在，正在用内置默认值）'}`,
      ...app.loaded().warnings.map((w) => `  提示 : ${w}`),
      '',
    ].join('\n'),
  );

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    await closeAndExit(app, 0, async () => {
      // 直接 process.exit 会把在途的 /mcp、/api/search 拦腰截断，
      // 账本里那笔已发生的调用也来不及记账。
      // 先等连接排空，但给一个上限：长请求不能把关停卡死
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5000);
        timer.unref?.();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
        server.closeIdleConnections();
      });
    });
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.off('SIGINT', abortStartup);
  process.off('SIGTERM', abortStartup);
  process.off('SIGINT', earlyExit);
  process.off('SIGTERM', earlyExit);
}

/**
 * 判断本模块是不是被「直接执行」（node dist/main.js）。
 * 输入：process.argv[1] 与 import.meta.url；输出：true/false。
 * 为什么需要：入口无条件调用 main() 的话，任何 `import 'super-search'`
 * 都会顺手起一个服务、占端口，甚至在 EADDRINUSE 时 process.exit(1) 把宿主带走。
 */
function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    // npm 在 POSIX 上装的是软链（node_modules/.bin/super-search），argv[1] 是软链路径，
    // import.meta.url 是真实路径；不解析 realpath 会比不相等，入口静默什么都不做
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    try {
      return import.meta.url === pathToFileURL(entry).href;
    } catch {
      return false;
    }
  }
}

if (isDirectRun()) {
  main().catch((err) => {
    process.stderr.write(
      `启动失败：${err instanceof Error ? (err.stack ?? err.message) : String(err)}
`,
    );
    process.exit(1);
  });
}

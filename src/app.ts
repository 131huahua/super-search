import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  defaultConfigPath,
  loadConfig,
  watchConfig,
  type LoadedConfig,
} from './config/load.js';
import { buildProviders, type ProviderRuntime } from './layers/web/providers/registry.js';
import { QuotaLedger } from './core/quota.js';
import { HealthRegistry } from './core/health.js';
import { DiskCache } from './core/cache.js';
import { probeNetwork, invalidateProbe } from './core/network.js';
import { closeDispatchers, dispatcherKey, sweepDispatchers } from './core/proxy.js';
import { SearchEngine, type SearchResponse } from './core/search.js';
import { RingLog } from './core/logs.js';
import { StatsStore } from './core/stats.js';
import { AccessKeyStore } from './core/accessKeys.js';
import { QuotaWatchStore } from './core/quotaWatch.js';
import { Metrics } from './core/metrics.js';
import type { Config } from './config/types.js';
import type { NetworkState } from './core/route.js';
import type { FetchOptions } from './layers/web/fetch/index.js';
import { loadPlugins } from './layers/registry.js';

export interface App {
  baseDir: string;
  loaded(): LoadedConfig;
  config(): Config;
  providers(): ProviderRuntime[];
  ledger: QuotaLedger;
  health: HealthRegistry;
  cache: DiskCache<SearchResponse>;
  logs: RingLog;
  stats: StatsStore;
  accessKeys: AccessKeyStore;
  /** 官方额度刷新规则与登录核对记录（quota-watch.json） */
  quotaWatch: QuotaWatchStore;
  metrics: Metrics;
  engine: SearchEngine;
  network(force?: boolean): Promise<NetworkState>;
  fetchOptions(net: NetworkState): FetchOptions;
  reload(): void;
  close(): Promise<void>;
}

export async function createApp(
  baseDirOverride?: string,
  opts: { signal?: AbortSignal; portOverride?: number } = {},
): Promise<App> {
  const baseDir =
    baseDirOverride ?? process.env.WEBSEARCH_HOME ?? join(homedir(), '.websearch');
  let loaded = loadConfig(defaultConfigPath());
  // CLI --port 覆盖：重载后也必须保持，否则面板保存一次配置就回到文件里的端口，
  // 而监听器仍在 CLI 端口上，endpoint.url / 状态页会给出错误地址
  if (opts.portOverride !== undefined) loaded.config.server.port = opts.portOverride;
  // 插件：在构建 provider 之前加载 plugins/ 目录（插件可 registerLayer/registerSource/registerProvider）
  const pluginResult = await loadPlugins({ log: (msg) => process.stderr.write(`${msg}\n`) });
  for (const w of pluginResult.warnings) process.stderr.write(`[plugins] ${w}\n`);
  if (pluginResult.loaded.length > 0) {
    process.stderr.write(`[plugins] 已加载：${pluginResult.loaded.join(', ')}\n`);
  }
  let providers = buildProviders(loaded.config);

  // 官方刷新规则与核对记录独立于本地账本：它跟厂商控制台的周期/续期日走，不跟本机自然月走。
  // 先于账本初始化，把规则解析器交给账本，让「已用/额度余量」也按官方刷新时刻滚零；
  // 预算花费与月统计仍走自然月，不受此处影响。
  const quotaWatch = new QuotaWatchStore(join(baseDir, 'quota-watch.json'));
  const ledger = new QuotaLedger(join(baseDir, 'usage.json'), {
    monthlyCny: loaded.config.policy.budget.monthlyCny,
    totalCny: loaded.config.policy.budget.totalCny,
    policy: loaded.config.policy.mode,
    cycleResolver: (id) => quotaWatch.resetRuleFor(id),
  });
  // 冷却落盘：一把 key 撞了额度/限流，重启之后仍然该歇着。
  // 路径放在 baseDir 下，和 usage.json 一样属于「这台机器的运行状态」
  const health = new HealthRegistry({ statePath: join(baseDir, 'cooldown.json') });
  // 启动时就登记一次 key 池，否则第一次搜索前「全 key 冷却」的判定拿不到池子
  for (const rt of providers) health.registerKeys(rt.provider.id, rt.keys ?? []);
  const cache = new DiskCache<SearchResponse>(
    join(baseDir, 'cache'),
    loaded.config.cache.ttlSec,
  );
  // 日志 ring 提到 200：监控页筛选/看瀑布需要更多上下文，仍只放内存
  const logs = new RingLog(200);
  const stats = new StatsStore(join(baseDir, 'stats'));
  const accessKeys = new AccessKeyStore(join(baseDir, 'keys.json'));
  const metrics = new Metrics();

  // providers.<id>.proxy 写的自定义代理也要探活，否则路由只能拿默认代理的状态
  // 去猜它们的死活：默认代理通、自定义代理挂了，就会被选中然后次次报错
  const customProxies = (): string[] => {
    const urls = new Set<string>();
    for (const pc of Object.values(loaded.config.providers)) {
      const egress = pc?.proxy;
      // 手写配置里常见裸字符串写法；normalizeEgress 认它，探活也必须认，
      // 否则 route 只能拿默认代理的结果代替这个自定义代理的死活
      if (typeof egress === 'string' && /^https?:\/\//i.test(egress)) urls.add(egress);
      else if (egress && typeof egress === 'object') urls.add(egress.proxy);
    }
    return [...urls];
  };

  const network = (force = false): Promise<NetworkState> =>
    probeNetwork(loaded.config, {
      ...(force ? { force: true } : {}),
      extraProxies: customProxies(),
    });

  const engine = new SearchEngine({
    getConfig: () => loaded.config,
    getProviders: () => providers,
    network: () => network(),
    ledger,
    health,
    cache,
    metrics,
    logs,
    stats,
  });

  // 重载路径只有这一处：手调 reload() 和 mtime 监听都走它，
  // 分成两份的话以后加一个要生效的字段，总有一边会漏
  // 监听器只在启动时绑定一次：重载若把 server.host/port 换成新值，
  // /api/status 的 endpoint 与面板复制的地址会指向没人监听的端口，
  // host 改成 0.0.0.0 还会让 Host 校验误以为不再需要防 rebinding
  const bootHost = loaded.config.server.host;
  const bootPort = loaded.config.server.port;

  const applyLoaded = (next: LoadedConfig): void => {
    if (opts.portOverride !== undefined) next.config.server.port = opts.portOverride;
    if (next.config.server.host !== bootHost || next.config.server.port !== bootPort) {
      process.stderr.write(
        '[config] server.host / server.port 的改动需重启才生效，已保持启动时的值\n',
      );
      next.config.server.host = bootHost;
      next.config.server.port = bootPort;
    }
    loaded = next;
    providers = buildProviders(next.config);
    // key 池变了就要让健康表知道：否则「是不是所有 key 都在冷却」会按旧池算
    for (const rt of providers) health.registerKeys(rt.provider.id, rt.keys ?? []);
    ledger.configure({
      monthlyCny: next.config.policy.budget.monthlyCny,
      totalCny: next.config.policy.budget.totalCny,
      policy: next.config.policy.mode,
    });
    cache.configure(next.config.cache.ttlSec);
    invalidateProbe();
    // 代理地址可能改了：把不再被任何引擎使用的连接池收掉，否则每改一次就多留一套
    const keep = new Set<string>();
    for (const rt of providers) {
      keep.add(dispatcherKey(rt.provider.egress, next.config.network.proxyUrl));
    }
    void sweepDispatchers(keep);
  };

  const reload = (): void => {
    applyLoaded(loadConfig(loaded.path));
  };

  const stopWatch = watchConfig(
    loaded.path,
    (next) => {
      applyLoaded(next);
      process.stderr.write(`[config] 已重新加载 ${next.path}\n`);
    },
    (err) => {
      process.stderr.write(
        `[config] 重载失败，继续使用旧配置：${err instanceof Error ? err.message : String(err)}\n`,
      );
    },
  );

  const app: App = {
    baseDir,
    loaded: () => loaded,
    config: () => loaded.config,
    providers: () => providers,
    ledger,
    health,
    cache,
    logs,
    stats,
    accessKeys,
    quotaWatch,
    metrics,
    engine,
    network,
    fetchOptions(net) {
      const cfg = loaded.config;
      // Jina Reader 的 key 要跟着引擎走：用户只用 keys: [...] 配置时，
      // cfg.providers.jina.key 是空的，兜底会退回匿名限流；反过来把多把 key
      // 塞进 key 时，整串会被当成一个 Bearer token 发出去
      // 只有启用中的 jina 才带 key：停用/取消 Jina 后，super_fetch 的 Jina Reader 兜底也不该继续
      // 用这把可能已透支的 key 去请求（搜索额度与 Reader 兜底共用同一把 key/余额）
      const jinaKey = providers.find((rt) => rt.provider.id === 'jina' && rt.enabled)?.key;
      return {
        mode: 'markdown',
        maxChars: 20_000,
        proxyUrl: cfg.network.proxyUrl,
        net,
        // 抓取比搜索慢一个量级（整页 HTML + 重定向 + Jina 回退），
        // 所以这里给 15 秒下限；它刻意不复用 policy.budget.timeoutMs
        timeoutMs: Math.max(15_000, cfg.policy.budget.timeoutMs),
        ...(jinaKey ? { jinaKey } : {}),
      };
    },
    reload,
    async close() {
      stopWatch();
      // 账本是排队写的，进程退出前不等它排空，最后一笔花费就直接丢了
      await ledger.flush();
      await closeDispatchers();
    },
  };

  // 开机第一次探活要替梯子付一次冷启动握手（本机实测 3.9s，远超 3s 默认超时），
  // 判死会让 when-proxy-up 的实例起不来，白白丢掉半分钟
  const cfgAtProbe = loaded.config;
  const net = await probeNetwork(loaded.config, {
    force: true,
    timeoutMs: 10_000,
    extraProxies: customProxies(),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (opts.signal?.aborted) {
    // 探活被 Ctrl-C 打断。此时还没拉起任何子进程，直接退出即可
    throw new Error('启动被中断');
  }
  // 探活窗口内用户改了配置：这一轮的出口结论已过期，让下一次探活重新算
  if (loaded.config !== cfgAtProbe) invalidateProbe();
  cache.prune();

  return app;
}

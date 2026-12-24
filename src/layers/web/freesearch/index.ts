/**
 * FreeSearch 引擎集合与并发调度：我们自研的免 key 免费搜索后端。
 * 做什么：按引擎 id 并行调用内置子引擎，收集命中与逐引擎失败原因。
 * 输入：引擎 id 列表与 FreeEngineCtx；输出：{ hits, failures }。
 * 为什么自己写：open-websearch 是外部第三方守护进程；FreeSearch 完全内置在仓库里，
 *     引擎清单参考 open-websearch 与 dsh-free-search 的免费档（Bing/百度/搜狗/360/DDG/HN/CSDN/掘金）。
 */
import type { FreeEngine, FreeEngineCtx, FreeHit } from './types.js';
import { bingEngine } from './engines/bing.js';
import { baiduEngine } from './engines/baidu.js';
import { sogouEngine } from './engines/sogou.js';
import { so360Engine } from './engines/so360.js';
import { duckduckgoEngine } from './engines/duckduckgo.js';
import { hackernewsEngine } from './engines/hackernews.js';
import { csdnEngine } from './engines/csdn.js';
import { juejinEngine } from './engines/juejin.js';
import { startpageEngine } from './engines/startpage.js';
import { anysearchEngine } from './engines/anysearch.js';
import { wechatEngine } from './engines/wechat.js';
import { toutiaoEngine } from './engines/toutiao.js';
import { dedupeKey, gateFreeHits, resolveSignedLinks } from './utils.js';

export type { FreeEngine, FreeEngineCtx, FreeHit } from './types.js';

export const FREE_ENGINES: Record<string, FreeEngine> = {
  bing: bingEngine,
  baidu: baiduEngine,
  sogou: sogouEngine,
  so360: so360Engine,
  duckduckgo: duckduckgoEngine,
  hackernews: hackernewsEngine,
  csdn: csdnEngine,
  juejin: juejinEngine,
  startpage: startpageEngine,
  anysearch: anysearchEngine,
  wechat: wechatEngine,
  toutiao: toutiaoEngine,
};

/**
 * 子引擎进程内冷却：某个引擎被验证码/网络问题打挂后，短时间内不再每次请求都白打一次。
 * 为什么放在这里而不是依赖 Provider 冷却：聚合 provider 有 6-8 个子引擎，部分失败不会让整个
 *     provider 进入冷却；没有子引擎冷却的话，每次查询都要陪跑一次被拦的引擎、多等几秒。
 */
const COOLDOWN_MS: Record<string, number> = {
  rate_limit: 60_000,
  bad_request: 60_000,
  network: 30_000,
};
const cooldownUntil = new Map<string, { until: number; code: string }>();

/** 测试/重载用：清空所有子引擎冷却记录。输入无；输出无。 */
export function resetFreeEngineCooldowns(): void {
  cooldownUntil.clear();
}

/** 查看某引擎是否在冷却中（测试与诊断用）。输入 id 与时间；输出剩余毫秒（0 表示可用）。 */
export function engineCooldownRemaining(id: string, now = Date.now()): number {
  const entry = cooldownUntil.get(id);
  if (!entry) return 0;
  return Math.max(0, entry.until - now);
}

export interface FreeEngineFailure {
  engine: string;
  code: string;
  message: string;
}

export interface FreeSearchOutcome {
  hits: FreeHit[];
  failures: FreeEngineFailure[];
}

/** 按引擎 id 列表并行搜索。输入 id 列表与上下文；输出汇总命中与失败原因。 */
export async function searchFreeEngines(
  engineIds: string[],
  ctx: FreeEngineCtx,
): Promise<FreeSearchOutcome> {
  const now = Date.now();
  const known: FreeEngine[] = [];
  const failures: FreeEngineFailure[] = [];
  for (const id of engineIds) {
    const engine = FREE_ENGINES[id];
    if (!engine) continue;
    // 冷却中的引擎直接跳过，并记一条 cooldown 失败让 warning 里能看出为什么没打它
    const rest = engineCooldownRemaining(id, now);
    if (rest > 0) {
      failures.push({ engine: id, code: 'cooldown', message: `冷却中，剩余 ${Math.ceil(rest / 1000)} 秒` });
      continue;
    }
    if (cooldownUntil.has(id)) cooldownUntil.delete(id);
    known.push(engine);
  }
  const settled = await Promise.allSettled(known.map((engine) => engine.search(ctx)));
  const rawHits: FreeHit[] = [];
  settled.forEach((item, idx) => {
    const engine = known[idx]!;
    if (item.status === 'fulfilled') {
      cooldownUntil.delete(engine.id);
      rawHits.push(...item.value);
    } else {
      const err = item.reason as { kind?: string; message?: string } | Error | string;
      const message = err instanceof Error ? err.message : String(err);
      const code =
        err && typeof err === 'object' && 'kind' in err && typeof err.kind === 'string'
          ? err.kind
          : 'error';
      failures.push({ engine: engine.id, code, message: message.slice(0, 240) });
      const ms = COOLDOWN_MS[code];
      if (ms) cooldownUntil.set(engine.id, { until: Date.now() + ms, code });
    }
  });
  // 搜狗/360 的 /link 中间页先换真实地址，再按归一化 URL 去重（跟踪参数不同不算两条）
  const resolved = await resolveSignedLinks(rawHits, ctx.http);
  const hits: FreeHit[] = [];
  const seen = new Set<string>();
  for (const hit of resolved) {
    if (!hit.url) continue;
    const key = dedupeKey(hit.url);
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push(hit);
  }
  // 质量门控：垃圾域名直接丢；整批与查询词毫无交集时当空结果（交给融合/其它引擎）
  return { hits: gateFreeHits(ctx.query, hits), failures };
}

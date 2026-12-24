/**
 * 语言档位校准脚本。
 * 它会真实调用各家引擎（消耗额度），跑完打印每家在你的查询上的命中率与延迟，
 * 用来反过来调 src/providers/*.ts 里的 lang / trust 档位。
 *
 *   npm run eval            # 全部 20 条
 *   npm run eval -- --zh 5  # 只跑前 5 条中文
 */
import { createApp } from '../src/app.js';

const CHINESE = [
  '今天的金价',
  '上海明天天气',
  '比亚迪最新销量',
  '国产大模型排名',
  '房贷利率最新',
  '今年考研报名时间',
  '新能源汽车补贴政策',
  '国产芯片出口管制',
  '医保报销比例',
  '杭州亚运会',
];

const ENGLISH = [
  'rust async runtime',
  'postgres vs mysql performance',
  'openai api pricing',
  'kubernetes ingress example',
  'python 3.13 release notes',
  'apple vision pro review',
  'best mechanical keyboard',
  'nginx config example',
  'typescript 5.7 features',
  'llm evaluation benchmark',
];

interface Stat {
  calls: number;
  hits: number;
  inTop5: number;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  // 同时传 --zh --en 时两个「只跑」都成立会让 queries 为空、循环一次都不跑；
  // 这种情况按「两组都跑」处理
  const both = args.includes('--zh') && args.includes('--en');
  const onlyZh = args.includes('--zh') && !both;
  const onlyEn = args.includes('--en') && !both;

  /**
   * 读「--flag N」形式的条数。
   * 输入：flag 名；输出：正整数或 undefined（缺值 / 非数字都当没给）。
   * 为什么要校验：Number(undefined) 是 NaN，slice(0, NaN) 会变成空数组，
   * 用户会以为「只跑 5 条」却一条没跑，或者按注释的 --zh 5 直接跑满全部。
   */
  const takeNumber = (flag: string): number | undefined => {
    const i = args.indexOf(flag);
    if (i < 0) return undefined;
    const n = Number(args[i + 1]);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const limit = takeNumber('--limit');
  const zhLimit = takeNumber('--zh') ?? limit;
  const enLimit = takeNumber('--en') ?? limit;

  const queries = [
    ...(onlyEn ? [] : CHINESE.slice(0, zhLimit)),
    ...(onlyZh ? [] : ENGLISH.slice(0, enLimit)),
  ];

  const app = await createApp();
  try {
  // 校准要看真实的引擎命中：命中 10 分钟内的缓存会让 providers_used 与原结果
  // 直接回放，跑出来的命中率是假的
  app.cache.configure(0);
  const stats = new Map<string, Stat>();
  const bump = (id: string): Stat => {
    let s = stats.get(id);
    if (!s) {
      s = { calls: 0, hits: 0, inTop5: 0 };
      stats.set(id, s);
    }
    return s;
  };

  for (const query of queries) {
    const started = Date.now();
    const res = await app.engine.search({ query, maxResults: 10 });
    const ms = Date.now() - started;

    // 「调用」= 打成功了；「有结果」= 真的贡献了至少一条融合结果。
    // 之前两个数取自同一个列表，两列永远相等，等于白占一列——
    // 而这两者对不上恰恰是抓取型引擎被反爬拦掉时最明显的信号
    const contributed = new Set(res.results.flatMap((r) => r.sources.map((s) => s.provider)));
    for (const id of res.providers_used) {
      const s = bump(id);
      s.calls += 1;
      if (contributed.has(id)) s.hits += 1;
    }
    for (const item of res.results.slice(0, 5)) {
      for (const source of item.sources) bump(source.provider).inTop5 += 1;
    }

    process.stdout.write(
      `${query.padEnd(28)} lang=${res.lang.primary} used=${res.providers_used.join(',') || '-'} ` +
        `n=${res.results.length} ${ms}ms${res.degraded ? ` degraded=${res.degraded_reasons.join('|')}` : ''}\n`,
    );
  }

  process.stdout.write('\n引擎            调用  有结果  进前5  引擎均耗时\n');
  const metrics = app.metrics.snapshot();
  const rows = [...stats.entries()].sort((a, b) => b[1].inTop5 - a[1].inTop5);
  for (const [id, s] of rows) {
    const avg = Math.round(metrics.providers[id]?.latency.avg ?? 0);
    process.stdout.write(
      `${id.padEnd(16)}${String(Math.round((s.calls / queries.length) * 100)).padStart(4)}%` +
        `${String(Math.round((s.hits / queries.length) * 100)).padStart(7)}%` +
        `${String(s.inTop5).padStart(7)}${String(avg).padStart(9)}ms\n`,
    );
  }

  } finally {
    // 失败路径也要释放：否则账本 flush 与后台任务都丢掉
    await app.close().catch(() => {});
  }
}

main().catch((err) => {
  process.stderr.write(`eval 失败：${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

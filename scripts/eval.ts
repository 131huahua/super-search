/**
 * 引擎校准脚本。
 * 它会真实调用各家引擎（消耗额度），跑完打印每家在查询上的命中率、覆盖与延迟，
 * 用来反过来调 src/layers/web/providers/*.ts 里的 lang / trust 档位。
 *
 *   npm run eval                      # 基础 20 条中英查询（语言档位校准）
 *   npm run eval -- --zh 5            # 只跑前 5 条中文
 *   npm run eval -- --suite hard      # 冷门多约束难题题库（信号覆盖 + 多样性 + 引擎擂台表）
 *   npm run eval -- --suite hard --category 工具选型 --report eval-hard.json
 */
import { writeFileSync } from 'node:fs';
import { createApp } from '../src/app.js';
import {
  HARD_QUESTIONS,
  aggregateOutcomes,
  evaluateQuestion,
  type EvalQuestionResult,
} from '../src/core/eval-suite.js';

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

/**
 * 读「--flag 值」形式的字符串参数。
 * 输入：参数数组与 flag 名；输出：值字符串或 undefined（缺值视为没给）。
 */
function readString(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith('--')) return undefined;
  return value;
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

  const suite = readString(args, '--suite') ?? 'basic';
  if (!['basic', 'hard', 'all'].includes(suite)) {
    process.stderr.write(`eval 失败：--suite 只能是 basic / hard / all（收到 ${suite}）\n`);
    process.exit(1);
  }
  const category = readString(args, '--category');
  const reportPath = readString(args, '--report');

  const app = await createApp();
  try {
    // 校准要看真实的引擎命中：命中 10 分钟内的缓存会让 providers_used 与原结果
    // 直接回放，跑出来的命中率是假的
    app.cache.configure(0);

    if (suite === 'basic' || suite === 'all') {
      const queries = [
        ...(onlyEn ? [] : CHINESE.slice(0, zhLimit)),
        ...(onlyZh ? [] : ENGLISH.slice(0, enLimit)),
      ];
      await runBasic(app, queries);
    }

    if (suite === 'hard' || suite === 'all') {
      let questions = HARD_QUESTIONS;
      if (category) questions = questions.filter((q) => q.category === category);
      if (onlyZh) questions = questions.filter((q) => q.lang === 'zh');
      if (onlyEn) questions = questions.filter((q) => q.lang === 'en');
      // 条数按语言分别截断，与基础套一致
      if (zhLimit !== undefined) {
        let taken = 0;
        questions = questions.filter((q) => q.lang !== 'zh' || ++taken <= zhLimit);
      }
      if (enLimit !== undefined) {
        let taken = 0;
        questions = questions.filter((q) => q.lang !== 'en' || ++taken <= enLimit);
      }
      if (questions.length === 0) {
        process.stderr.write('eval 失败：筛选后没有题目（检查 --category / --zh / --en）\n');
        process.exit(1);
      }
      const outcomes = await runHard(app, questions);
      if (reportPath) {
        const metrics = app.metrics.snapshot();
        const latencyByProvider: Record<string, number> = {};
        for (const [id, m] of Object.entries(metrics.providers)) {
          latencyByProvider[id] = m.latency.avg;
        }
        const report = {
          suite: 'hard',
          generatedAt: new Date().toISOString(),
          outcomes,
          aggregate: aggregateOutcomes(outcomes, latencyByProvider),
        };
        writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
        process.stdout.write(`\n报告已写入 ${reportPath}\n`);
      }
    }
  } finally {
    // 失败路径也要释放：否则账本 flush 与后台任务都丢掉
    await app.close().catch(() => {});
  }
}

/** 跑基础 20 条：保持原有「调用 / 有结果 / 进前 5 / 均耗时」引擎表。 */
async function runBasic(app: Awaited<ReturnType<typeof createApp>>, queries: string[]): Promise<void> {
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
}

/**
 * 跑冷门难题：逐题调用、打分，打印每题信号覆盖与域名多样性，
 * 最后给出跨题汇总和按引擎的擂台表。
 * 输入：app 与题目列表；输出：每题结果（供 --report 落 JSON）。
 */
async function runHard(
  app: Awaited<ReturnType<typeof createApp>>,
  questions: typeof HARD_QUESTIONS,
): Promise<EvalQuestionResult[]> {
  const outcomes: EvalQuestionResult[] = [];
  process.stdout.write(`\n===== 冷门难题题库（${questions.length} 题）=====\n`);
  for (const q of questions) {
    const started = Date.now();
    // hard 套要看多样性，固定取 10 条；不传 need 走默认自动判断，测的就是线上默认行为
    const res = await app.engine.search({ query: q.query, maxResults: 10 });
    const ms = Date.now() - started;
    const outcome = evaluateQuestion(q, res, ms);
    outcomes.push(outcome);
    process.stdout.write(
      `${q.id.padEnd(26)} n=${String(outcome.count).padStart(2)} ` +
        `dom=${String(outcome.uniqueDomains).padStart(2)} ` +
        `sig=${outcome.signalGroupsHit}/${outcome.signalGroupsTotal} ` +
        `used=${outcome.providersUsed.join(',') || '-'} ${ms}ms` +
        `${outcome.degraded ? ` degraded=${outcome.degradedReasons.join('|')}` : ''}\n`,
    );
    if (outcome.missedSignals.length > 0) {
      process.stdout.write(`  missed: ${outcome.missedSignals.join(', ')}\n`);
    }
  }

  const metrics = app.metrics.snapshot();
  const latencyByProvider: Record<string, number> = {};
  for (const [id, m] of Object.entries(metrics.providers)) latencyByProvider[id] = m.latency.avg;
  const agg = aggregateOutcomes(outcomes, latencyByProvider);

  process.stdout.write(
    `\n汇总：题数 ${agg.questions} ｜ 平均信号覆盖 ${(agg.avgCoverage * 100).toFixed(1)}%` +
      ` ｜ 平均域名多样性 ${agg.avgUniqueDomains} ｜ 平均耗时 ${agg.avgLatencyMs}ms` +
      ` ｜ 降级 ${agg.degradedCount} 题 ｜ 花费 ¥${agg.totalCostCny}\n`,
  );
  process.stdout.write('\n引擎擂台（按信号贡献排序）\n');
  process.stdout.write('引擎              调用  有结果  进前5  独家前5  信号组  均耗时\n');
  for (const row of agg.byProvider) {
    process.stdout.write(
      `${row.id.padEnd(16)}${String(row.calls).padStart(6)}${String(row.contributed).padStart(8)}` +
        `${String(row.top5).padStart(7)}${String(row.exclusiveTop5).padStart(8)}` +
        `${String(row.signalHits).padStart(8)}${String(row.avgLatencyMs).padStart(9)}ms\n`,
    );
  }
  return outcomes;
}

main().catch((err) => {
  process.stderr.write(`eval 失败：${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

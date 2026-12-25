/**
 * 社区搜索（super_community_search）的调用模块：把请求转给独立的 Python CLI 编排器。
 *
 * 做什么：用子进程调 同级 `community-search/search.py --json`，解析并用 zod 校验/投影 JSON，
 *         返回与 Python 输出同构的结果对象。
 * 输入：query、可选 platforms / limit / readTop / live / signal。
 * 输出：CommunitySearchResponse（platforms 里每个平台含 search_via / ok / error / results）。
 * 为什么不直接在 Node 里重写搜索逻辑：编排器（作用域锁定、site: 搜索、web_fetch 读取、
 *     ego lite 浏览器兜底）已经在 community-search 项目里实现并测过；这里只当入口壳，
 *     避免两套实现漂移。路径可用环境变量 COMMUNITY_SEARCH_PYTHON / COMMUNITY_SEARCH_SCRIPT 覆盖。
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { loadCommunityPlatformIds } from './catalog.js';
import { detectBrowserCapabilities } from '../browser/index.js';

const execFileAsync = promisify(execFile);

/**
 * 全部已注册平台 id：从 community-search/platforms.json 动态读取（读不到才退回第一版 19 个）。
 * 为什么不再写死：以后加抖音/微博/知乎等平台只改清单，MCP enum 与工具描述重启后自动跟上。
 */
export const COMMUNITY_PLATFORMS: readonly string[] = loadCommunityPlatformIds();

export type CommunityPlatform = string;

export interface CommunitySearchRequest {
  query: string;
  platforms?: CommunityPlatform[];
  limit?: number;
  /** 每平台读取正文前 N 条；默认 3。 */
  readTop?: number;
  /** 强制走浏览器实时搜索（目前只有小红书实现了 browser_adapter）。 */
  live?: boolean;
  /** 搜索方式：auto 按每平台工具链；direct 只用非浏览器步骤；browser 只用 ego 浏览器 */
  searchMethod?: 'auto' | 'direct' | 'browser';
  /** 是否使用登录态：no 匿名（默认）；yes 可选登录平台优先走浏览器登录态 */
  login?: 'no' | 'yes';
  /** 禁用的社区平台 id（配置 community.disabled，源开关关闭） */
  disabledPlatforms?: string[];
  /** 梯子总开关关闭（network.mode=direct-only）：默认走代理的平台跳过 */
  proxyOff?: boolean;
  /** 取消信号：MCP 客户端取消请求时透传给子进程，避免后台空跑满超时。 */
  signal?: AbortSignal;
}

const COMMUNITY_READ_SCHEMA = z.object({
  status: z.enum(['ok', 'failed', 'skipped']),
  via: z.string().nullable(),
  chars: z.number(),
  title: z.string(),
  excerpt: z.string().nullable(),
  error: z.string().nullable(),
});

const COMMUNITY_ITEM_SCHEMA = z.object({
  title: z.string(),
  url: z.string(),
  author: z.string().nullable(),
  snippet: z.string().nullable(),
  read: COMMUNITY_READ_SCHEMA,
});

const COMMUNITY_PLATFORM_SCHEMA = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  tier: z.string(),
  category: z.string(),
  // 阶段 3 分类/登录态/出口字段：新 Python 输出必带；旧 fixture 缺省时可缺省
  primary_category: z.string().optional(),
  tags: z.array(z.string()).optional(),
  region: z.string().optional(),
  default_egress: z.string().optional(),
  login_mode: z.enum(['none', 'optional', 'required']).optional(),
  login_used: z.boolean().optional(),
  login_fallback: z.string().nullable().optional(),
  search_via: z.string(),
  ok: z.boolean(),
  count: z.number(),
  error: z.string().nullable(),
  results: z.array(COMMUNITY_ITEM_SCHEMA),
});

/** super_community_search 的结构化输出契约：与 community-search 的 CLI JSON 同构。 */
export const COMMUNITY_OUTPUT = {
  query: z.string(),
  scope: z.array(z.string()),
  fetched_at: z.string(),
  platforms: z.record(z.string(), COMMUNITY_PLATFORM_SCHEMA),
  summary: z.object({
    platforms_total: z.number(),
    platforms_with_results: z.number(),
    results_total: z.number(),
    read_ok: z.number(),
    read_failed: z.number(),
  }),
};

/**
 * 完整输出 schema。默认对象会剥掉未声明字段（zod 默认 strip），
 * 所以 CLI 以后多吐字段也不会让 strict 客户端（outputSchema 带 additionalProperties:false）整次失败。
 */
export const CommunitySearchResponseSchema = z.object(COMMUNITY_OUTPUT);

export type CommunityReadInfo = z.infer<typeof COMMUNITY_READ_SCHEMA>;
export type CommunityItem = z.infer<typeof COMMUNITY_ITEM_SCHEMA>;
export type CommunityPlatformResult = z.infer<typeof COMMUNITY_PLATFORM_SCHEMA>;
export type CommunitySummary = z.infer<typeof CommunitySearchResponseSchema.shape.summary>;
export type CommunitySearchResponse = z.infer<typeof CommunitySearchResponseSchema>;

/**
 * 社区层的 Python 代码已内置在 src/layers/community/python/（dist 构建后同样相对本模块定位）。
 * 为什么用 import.meta.url：开发态（src）与构建后（dist）目录深度一致，随包分发不需要外部
 * community-search 仓库或 .venv；Python 解释器默认走 PATH 里的 python / python3。
 */
const COMMUNITY_PYTHON_DIR = fileURLToPath(new URL('./python/', import.meta.url));
/** 默认的 Python 解释器（走 PATH；youke 已随包内置在 python/youke，可用 COMMUNITY_SEARCH_PYTHON 覆盖）。 */
export const COMMUNITY_PYTHON_DEFAULT =
  process.env.COMMUNITY_SEARCH_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
/** 默认的 CLI 脚本路径（内置）。 */
export const COMMUNITY_SCRIPT_DEFAULT = join(COMMUNITY_PYTHON_DIR, 'search.py');
/** 默认超时：全量 19 平台 + 浏览器兜底可能跑几分钟（可用 COMMUNITY_SEARCH_TIMEOUT_MS 覆盖）。 */
export const COMMUNITY_TIMEOUT_MS = 600_000;

/** 可注入的命令执行器：输入命令/参数/选项，输出 stdout 文本。测试里替换它，不真的起子进程。 */
export type CommandRunner = (
  cmd: string,
  args: string[],
  opts: { timeoutMs: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<string>;

/**
 * 默认命令执行器：execFile 调 Python，超时由 timeoutMs 控制。
 *
 * 为什么非零退出码时仍可能返回 stdout：CLI 约定「全部平台失败」返回退出码 1 但 stdout 仍是
 * 完整 JSON（带每个平台的失败原因），这种结果应当交给上层解析而不是直接当进程错误。
 * 但超时（killed/ETIMEDOUT）和输出超限（maxBuffer）必须先判：这时半截 stdout 不是完整 JSON，
 * 直接返回会把真实原因掩盖成「输出不是合法 JSON」。
 */
export async function defaultCommunityRunner(
  cmd: string,
  args: string[],
  opts: { timeoutMs: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      timeout: opts.timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      encoding: 'utf-8',
      windowsHide: true,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return String(stdout);
  } catch (err) {
    const e = err as {
      stdout?: unknown;
      stderr?: unknown;
      message?: string;
      killed?: boolean;
      code?: unknown;
      name?: string;
    };
    if (opts.signal?.aborted || e.name === 'AbortError') {
      throw new Error('社区搜索脚本失败：已取消');
    }
    if (e.killed || e.code === 'ETIMEDOUT') {
      throw new Error(`社区搜索脚本失败：超时（${opts.timeoutMs}ms）`);
    }
    if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error('社区搜索脚本失败：输出超过 10MB 上限');
    }
    if (typeof e.stdout === 'string' && e.stdout.trim()) return e.stdout;
    const detail =
      typeof e.stderr === 'string' && e.stderr.trim()
        ? e.stderr.trim()
        : e.message || String(err);
    throw new Error(`社区搜索脚本失败：${detail.slice(0, 500)}`);
  }
}

/** 判断值是否是普通对象（用于给出更明确的错误信息）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 校验将要拼进 argv 逗号列表的平台 id（platforms / disabledPlatforms / sources）。
 * 输入：id 数组与字段名；输出：无（合法时），非法时抛带字段名的 Error。
 * 为什么在函数边界再校验一次：MCP enum 与 HTTP 白名单只管住了显式请求参数，
 *     配置里的 community.disabled 及未来直接调 runCommunitySearch 的代码不经过那两层；
 *     id 含逗号会被 Python argparse 拆成多个平台，空白/换行/前导 - 会破坏参数或被当成选项。
 */
function assertCliPlatformIds(ids: readonly string[] | undefined, field: string): void {
  for (const id of ids ?? []) {
    if (
      typeof id !== 'string' ||
      !id ||
      id.startsWith('-') ||
      /[,\s\u0000-\u001f\u007f]/.test(id)
    ) {
      throw new Error(
        `非法平台 id（${field}）：${JSON.stringify(id).slice(0, 80)}；不能为空、含逗号/空白/控制字符或以 - 开头`,
      );
    }
  }
}

/**
 * 执行一次社区搜索。
 *
 * 输入：请求对象、可选的命令执行器（测试注入）。
 * 输出：校验并投影后的 CommunitySearchResponse。
 * 失败（子进程起不来/超时/输出非法/结构不合法）抛 Error，信息以「社区搜索脚本失败：」开头。
 */
export async function runCommunitySearch(
  req: CommunitySearchRequest,
  run: CommandRunner = defaultCommunityRunner,
): Promise<CommunitySearchResponse> {
  assertCliPlatformIds(req.platforms, 'platforms');
  assertCliPlatformIds(req.disabledPlatforms, 'disabledPlatforms');
  // 浏览器能力准入：要求浏览器搜索时（live 或 search_method=browser）必须有可用浏览器能力
  // （ego 优先；没有 ego 但有系统 Chrome/Edge 的无头 CDP 驱动也算可用——CI 上就是这种情况）；
  // 没有能力就明确拒绝，而不是让 Python 跑到一半才失败。
  if (req.live || req.searchMethod === 'browser') {
    const cap = detectBrowserCapabilities();
    if (!cap.ready) {
      throw new Error(`未检测到可用浏览器能力：${cap.note}`);
    }
  }
  const python = process.env.COMMUNITY_SEARCH_PYTHON || COMMUNITY_PYTHON_DEFAULT;
  const script = process.env.COMMUNITY_SEARCH_SCRIPT || COMMUNITY_SCRIPT_DEFAULT;
  const limit = req.limit ?? 10;
  const readTop = req.readTop ?? 3;
  const timeoutMs = Number(process.env.COMMUNITY_SEARCH_TIMEOUT_MS) || COMMUNITY_TIMEOUT_MS;

  // 选项全部放在 query 前面，并用 -- 终止选项解析：
  // query 以 "-" 开头（如 -h / --limit）时不会被 Python argparse 当成选项吞掉。
  const args = [script, '--json', '--limit', String(limit), '--read-top', String(readTop)];
  if (req.platforms && req.platforms.length > 0) args.push('--platforms', req.platforms.join(','));
  if (req.live) args.push('--live');
  if (req.searchMethod && req.searchMethod !== 'auto') {
    args.push('--search-method', req.searchMethod);
  }
  if (req.login === 'yes') args.push('--login', 'yes');
  if (req.disabledPlatforms && req.disabledPlatforms.length > 0) {
    args.push('--disabled-platforms', req.disabledPlatforms.join(','));
  }
  if (req.proxyOff) args.push('--no-proxy');
  args.push('--', req.query);

  // 强制子进程输出 UTF-8：MCP 服务环境里未必设了 PYTHONUTF8/ PYTHONIOENCODING。
  // 没有 ego 时 Python 社区层要调系统浏览器的 CDP 驱动 CLI；dist 跑时与 index.js 同级，src 开发时回退到 dist
  const builtCli = fileURLToPath(new URL('../browser/cli.js', import.meta.url));
  const browserCli = existsSync(builtCli) ? builtCli : join(process.cwd(), 'dist', 'layers', 'browser', 'cli.js');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    // 不在包目录里生成 __pycache__，保持分发目录干净
    PYTHONDONTWRITEBYTECODE: '1',
    SUPER_SEARCH_BROWSER_CLI: browserCli,
  };

  let stdout: string;
  try {
    stdout = await run(python, args, {
      timeoutMs,
      env,
      ...(req.signal ? { signal: req.signal } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(msg.startsWith('社区搜索脚本失败：') ? msg : `社区搜索脚本失败：${msg}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`社区搜索脚本失败：输出不是合法 JSON：${stdout.slice(0, 300)}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`社区搜索脚本失败：输出不是对象：${stdout.slice(0, 300)}`);
  }
  const validated = CommunitySearchResponseSchema.safeParse(parsed);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const where = issue ? issue.path.join('.') || '(root)' : '(unknown)';
    const what = issue ? issue.message : 'invalid shape';
    throw new Error(`社区搜索脚本失败：输出结构不合法（${where}: ${what}）`);
  }
  return validated.data;
}

// ── 社区热榜（trending）契约与调用 ───────────────────────────────

/** 热榜请求：topic 可选主题过滤；sources 可选热榜源 id（v2ex/hackernews/bilibili/toutiao/douyin/baidu）。 */
export interface CommunityTrendingRequest {
  topic?: string;
  sources?: string[];
  limit?: number;
  signal?: AbortSignal;
}

const TRENDING_ITEM_SCHEMA = z.object({
  rank: z.number(),
  title: z.string(),
  url: z.string(),
  hot_value: z.number().nullable(),
  label: z.string(),
});

const TRENDING_SOURCE_SCHEMA = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  ok: z.boolean(),
  count: z.number(),
  error: z.string().nullable(),
  via: z.string(),
  items: z.array(TRENDING_ITEM_SCHEMA),
});

const TRENDING_MENTION_SCHEMA = z.object({
  platform: z.string(),
  label: z.string(),
  rank: z.number().nullable(),
  title: z.string(),
  url: z.string(),
  hot_value: z.number().nullable(),
});

const TRENDING_TOPIC_SCHEMA = z.object({
  title: z.string(),
  url: z.string(),
  platform_count: z.number(),
  score: z.number(),
  mentions: z.array(TRENDING_MENTION_SCHEMA),
});

/** super_community_trending 的结构化输出契约：与 `search.py --trending --json` 同构。 */
export const COMMUNITY_TRENDING_OUTPUT = {
  fetched_at: z.string(),
  query: z.string().nullable(),
  scope: z.array(z.string()),
  sources: z.record(z.string(), TRENDING_SOURCE_SCHEMA),
  topics: z.array(TRENDING_TOPIC_SCHEMA),
  summary: z.object({
    sources_total: z.number(),
    sources_with_items: z.number(),
    items_total: z.number(),
    topics_total: z.number(),
  }),
};

export const CommunityTrendingResponseSchema = z.object(COMMUNITY_TRENDING_OUTPUT);
export type CommunityTrendingResponse = z.infer<typeof CommunityTrendingResponseSchema>;

/** 热榜默认超时：各源并行抓取、单源 15s，60s 足够覆盖 6 个源的最坏情况。 */
export const COMMUNITY_TRENDING_TIMEOUT_MS = 60_000;

/**
 * 执行一次社区热榜抓取（跨平台同频热点）。
 *
 * 输入：请求对象（topic/sources/limit/signal）、可选的命令执行器（测试注入）。
 * 输出：校验后的 CommunityTrendingResponse；失败抛以「社区热榜脚本失败：」开头的 Error。
 */
export async function runCommunityTrending(
  req: CommunityTrendingRequest,
  run: CommandRunner = defaultCommunityRunner,
): Promise<CommunityTrendingResponse> {
  assertCliPlatformIds(req.sources, 'sources');
  const python = process.env.COMMUNITY_SEARCH_PYTHON || COMMUNITY_PYTHON_DEFAULT;
  const script = process.env.COMMUNITY_SEARCH_SCRIPT || COMMUNITY_SCRIPT_DEFAULT;
  const limit = req.limit ?? 10;
  const timeoutMs =
    Number(process.env.COMMUNITY_TRENDING_TIMEOUT_MS) || COMMUNITY_TRENDING_TIMEOUT_MS;
  const args = [script, '--trending', '--json', '--limit', String(limit)];
  if (req.sources && req.sources.length > 0) args.push('--platforms', req.sources.join(','));
  if (req.topic && req.topic.trim()) args.push('--', req.topic.trim());
  // 没有 ego 时 Python 社区层要调系统浏览器的 CDP 驱动 CLI；dist 跑时与 index.js 同级，src 开发时回退到 dist
  const builtCli = fileURLToPath(new URL('../browser/cli.js', import.meta.url));
  const browserCli = existsSync(builtCli) ? builtCli : join(process.cwd(), 'dist', 'layers', 'browser', 'cli.js');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    // 不在包目录里生成 __pycache__，保持分发目录干净
    PYTHONDONTWRITEBYTECODE: '1',
    SUPER_SEARCH_BROWSER_CLI: browserCli,
  };
  let stdout: string;
  try {
    stdout = await run(python, args, {
      timeoutMs,
      env,
      ...(req.signal ? { signal: req.signal } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(msg.startsWith('社区热榜脚本失败：') ? msg : `社区热榜脚本失败：${msg}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`社区热榜脚本失败：输出不是合法 JSON：${stdout.slice(0, 300)}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`社区热榜脚本失败：输出不是对象：${stdout.slice(0, 300)}`);
  }
  const validated = CommunityTrendingResponseSchema.safeParse(parsed);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const where = issue ? issue.path.join('.') || '(root)' : '(unknown)';
    const what = issue ? issue.message : 'invalid shape';
    throw new Error(`社区热榜脚本失败：输出结构不合法（${where}: ${what}）`);
  }
  return validated.data;
}

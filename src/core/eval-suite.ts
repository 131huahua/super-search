/**
 * 冷门多约束难题题库与评分（给 scripts/eval.ts 的 --suite hard 用）。
 *
 * 做什么：定义一组「答案分散在社区帖 / 小众站点、需要多个来源交叉」的难题，
 * 把一次搜索的原始结果折算成可比较的指标：信号覆盖、域名多样性、引擎覆盖、延迟与成本，
 * 并按引擎聚合出「擂台」表，用来校准引擎 trust / 档位。
 * 输入：题单（HARD_QUESTIONS）与搜索结果（标题/摘要/URL/来源）。
 * 输出：每题结果（EvalQuestionResult）与跨题聚合（EvalAggregate）。
 *
 * 为什么题库和评分放 src/core：纯函数、无网络依赖，可以直接单测；
 * eval.ts 只负责真实调用引擎和打印，题库调整不需要动运行逻辑。
 * 为什么用「信号组」而不是标准答案：冷门轮子的最优解本来就随时间和场景变，
 * 这里只要求结果里出现该领域该有的关键概念/候选名（每组任一别名即可），
 * 衡量的是信息丰富度与召回，不是唯一正确答案。
 */

export interface HardQuestion {
  id: string;
  query: string;
  lang: 'zh' | 'en';
  category: string;
  /** 题目里同时成立的约束，便于人工出题/复盘时核对 */
  constraints: string[];
  /** 期望出现的信号组；每组任一别名命中即算该组覆盖 */
  signals: string[][];
}

export const HARD_QUESTIONS: HardQuestion[] = [
  {
    id: 'zh-translate-cheap',
    query: '网页 划词翻译 插件 开源 离线 免费 对比',
    lang: 'zh',
    category: '工具选型',
    constraints: ['网页划词', '开源/免费', '离线可用', '多方案对比'],
    signals: [
      ['沉浸式翻译', 'Immersive Translate', '成精式翻译'],
      ['划词', '网页翻译', '翻译插件', 'browser extension'],
      ['开源', 'open source', '离线', 'offline', '免费'],
    ],
  },
  {
    id: 'zh-ai-english',
    query: 'AI 英语学习 口语陪练 实时变声 开源 方案',
    lang: 'zh',
    category: '工具选型',
    constraints: ['英语学习', '实时语音/变声', '开源', '本地可行方案'],
    signals: [
      ['英语', 'English', '口语'],
      ['变声', 'voice changer', 'RVC', 'TTS', '语音'],
      ['开源', 'open source', '本地', 'local'],
    ],
  },
  {
    id: 'zh-isp-proxy',
    query: 'ISP 住宅代理 月付 5 美元 以下 单 IP 起售 评测',
    lang: 'zh',
    category: '消费决策',
    constraints: ['月费 < 5 美元', '单 IP 起售', 'ISP/住宅代理', '口碑与存活'],
    signals: [
      ['ISP', '静态住宅', 'residential', '住宅代理'],
      ['代理', 'proxy'],
      ['$5', '5 美元', '5美元', '月付', 'monthly', '便宜'],
    ],
  },
  {
    id: 'zh-local-llm-cpu',
    query: '本地 大模型 CPU 推理 量化 工具 对比 llama.cpp ollama',
    lang: 'zh',
    category: '本地推理',
    constraints: ['纯 CPU', '量化模型', '工具对比', '本地运行'],
    signals: [
      ['llama.cpp', 'ollama', 'GGUF', '量化'],
      ['CPU'],
      ['推理', 'inference', '本地', 'local'],
    ],
  },
  {
    id: 'zh-rss-reader',
    query: '自建 RSS 阅读器 开源 支持 全文抓取 移动端 推荐',
    lang: 'zh',
    category: '效率工具',
    constraints: ['自建', '开源', '全文抓取', '移动端可用'],
    signals: [
      ['RSS', 'rss'],
      ['开源', 'self-hosted', '自托管', '自建'],
      ['全文', 'full-text', '全文抓取'],
    ],
  },
  {
    id: 'zh-nas-photos',
    query: 'NAS 照片管理 人脸识别 开源 替代 immich 群晖 photos',
    lang: 'zh',
    category: '效率工具',
    constraints: ['NAS 自建', '人脸识别', '开源', '替代群晖 Photos'],
    signals: [
      ['Immich', 'immich', 'PhotoPrism', '群晖', 'Synology'],
      ['人脸', 'face', '识别'],
      ['NAS', '自建', '自托管', 'Docker', 'docker'],
    ],
  },
  {
    id: 'zh-docker-perm',
    query: 'docker compose 启动 报错 permission denied /var/run/docker.sock 解决',
    lang: 'zh',
    category: '开发排障',
    constraints: ['Docker Compose', 'permission denied', 'socket 权限', '修复步骤'],
    signals: [
      ['docker.sock'],
      ['权限', 'permission'],
      ['usermod', 'docker 组', 'docker group', 'sudo', 'chmod'],
    ],
  },
  {
    id: 'zh-openwrt-dns',
    query: 'OpenWrt 旁路由 DNS 污染 分流 配置 教程',
    lang: 'zh',
    category: '网络主机',
    constraints: ['OpenWrt 旁路由', 'DNS 污染', '国内外分流', '配置教程'],
    signals: [
      ['OpenWrt', 'openwrt', '旁路由'],
      ['DNS'],
      ['分流', 'dnsmasq', 'AdGuard', 'MosDNS', 'PassWall', 'PW'],
    ],
  },
  {
    id: 'zh-laptop-linux',
    query: '笔记本 装 Linux 指纹 休眠 续航 好的 型号 推荐 2026',
    lang: 'zh',
    category: '消费决策',
    constraints: ['装 Linux', '指纹可用', '休眠正常', '续航好', '2026 年'],
    signals: [
      ['Linux', 'linux'],
      ['指纹', 'fingerprint'],
      ['休眠', 'suspend', '续航', 'battery'],
    ],
  },
  {
    id: 'zh-note-sync',
    query: 'Markdown 笔记 双向同步 端到端加密 开源 多端 推荐',
    lang: 'zh',
    category: '效率工具',
    constraints: ['Markdown 笔记', '双向同步', '端到端加密', '多端'],
    signals: [
      ['Obsidian', 'Logseq', 'Joplin', 'SiYuan', '思源'],
      ['同步', 'sync'],
      ['加密', 'encrypt', 'E2E', '端到端'],
    ],
  },
  {
    id: 'zh-video-transcribe',
    query: '本地 视频 语音转文字 字幕 时间轴 开源 工具',
    lang: 'zh',
    category: '本地推理',
    constraints: ['本地运行', '视频转字幕', '时间轴', '开源'],
    signals: [
      ['Whisper', 'whisper', 'whisper.cpp', 'faster-whisper'],
      ['字幕', 'subtitle', 'SRT', 'srt', '时间轴'],
      ['开源', '本地', 'local'],
    ],
  },
  {
    id: 'zh-esim-keep',
    query: '出国 eSIM 流量卡 长期 保号 收短信 便宜 对比',
    lang: 'zh',
    category: '生活服务',
    constraints: ['eSIM', '长期保号', '能收短信', '便宜', '多卡对比'],
    signals: [
      ['eSIM', 'esim'],
      ['保号', '收短信', '短信', 'SMS'],
      ['流量', '套餐', 'data', '漫游'],
    ],
  },
  {
    id: 'en-read-later',
    query: 'self-hosted read-it-later app with full text search and browser extension',
    lang: 'en',
    category: 'efficiency',
    constraints: ['self-hosted', 'read-it-later', 'full-text search', 'browser extension'],
    signals: [
      ['Wallabag', 'wallabag', 'Linkwarden', 'Hoarder', 'Karakeep', 'Omnivore'],
      ['full-text', 'full text', 'search'],
      ['open source', 'self-hosted', 'self hosted'],
    ],
  },
  {
    id: 'en-transcribe-diarization',
    query: 'best open source transcription tool with speaker diarization and GPU support',
    lang: 'en',
    category: 'local-ai',
    constraints: ['open source', 'speaker diarization', 'GPU acceleration', 'transcription'],
    signals: [
      ['WhisperX', 'whisperx', 'Whisper', 'whisper'],
      ['diarization', 'speaker'],
      ['GPU', 'CUDA', 'NVIDIA'],
    ],
  },
  {
    id: 'en-ssg-i18n',
    query: 'minimal static site generator with i18n and image optimization 2026',
    lang: 'en',
    category: 'tooling',
    constraints: ['static site generator', 'i18n', 'image optimization', '2026'],
    signals: [
      ['Astro', 'Hugo', 'Eleventy', '11ty', 'Zola', 'Next.js'],
      ['i18n', 'multilingual', 'internationalization'],
      ['image', 'optimization', '图片'],
    ],
  },
  {
    id: 'en-cheap-vps-eu',
    query: 'cheap VPS with 2GB RAM and IPv6 in Europe under 5 euros per month',
    lang: 'en',
    category: 'infra',
    constraints: ['2GB RAM', 'IPv6', 'Europe', '< €5/month', 'cheap'],
    signals: [
      ['VPS', 'vps', 'Hetzner', 'Netcup', 'Contabo', 'OVH'],
      ['IPv6', 'ipv6'],
      ['€5', '5 euros', '5 euro', 'under 5', 'cheap', 'monthly', 'per month'],
    ],
  },
  {
    id: 'en-linux-laptop',
    query: 'linux laptop with good battery life and fingerprint reader that works out of the box',
    lang: 'en',
    category: 'buying',
    constraints: ['Linux support', 'battery life', 'fingerprint reader', 'works out of the box'],
    signals: [
      ['Linux', 'linux'],
      ['battery', 'battery life', '续航'],
      ['fingerprint', 'fingerprint reader'],
    ],
  },
  {
    id: 'en-openwrt-splitdns',
    query: 'openwrt dns leak test and split dns configuration guide',
    lang: 'en',
    category: 'networking',
    constraints: ['OpenWrt', 'DNS leak test', 'split DNS', 'guide'],
    signals: [
      ['OpenWrt', 'openwrt'],
      ['DNS', 'dns'],
      ['split', 'dnsmasq', 'stubby', 'AdGuard', 'MosDNS', 'dnsleaktest', 'leak'],
    ],
  },
  {
    id: 'en-docker-volume-perm',
    query: 'docker container exits immediately with permission denied on mounted volume fix',
    lang: 'en',
    category: 'dev-troubleshoot',
    constraints: ['Docker container exits', 'permission denied', 'mounted volume', 'fix'],
    signals: [
      ['permission', 'permission denied'],
      ['volume', 'mount', 'mounted'],
      ['chown', 'uid', 'user', 'usermod', 'fix', 'PUID', 'PGID'],
    ],
  },
  {
    id: 'en-notion-alt',
    query: 'best open source alternative to Notion with offline sync and self hosting',
    lang: 'en',
    category: 'tooling',
    constraints: ['open source', 'Notion alternative', 'offline sync', 'self-hosting'],
    signals: [
      ['Anytype', 'AppFlowy', 'Logseq', 'Outline', 'Trilium', 'SiYuan', 'Obsidian'],
      ['offline', 'offline sync'],
      ['self-host', 'self hosted', 'self-hosting', '自托管'],
    ],
  },
  {
    id: 'en-keep-number',
    query: 'how to keep a phone number alive for SMS verification long term cheap',
    lang: 'en',
    category: 'life',
    constraints: ['keep number alive', 'SMS verification', 'long term', 'cheap'],
    signals: [
      ['SMS', 'sms', 'verification'],
      ['keep', 'long term', 'retention', '保号', 'port'],
      ['eSIM', 'esim', 'VoIP', 'Google Voice', 'number', '号码'],
    ],
  },
  {
    id: 'en-quiet-keyboard',
    query: 'best mechanical keyboard for programming with quiet switches and wireless',
    lang: 'en',
    category: 'buying',
    constraints: ['programming', 'quiet switches', 'wireless', 'mechanical'],
    signals: [
      ['keyboard', 'mechanical', 'Keychron', 'NuPhy', 'HHKB', 'Lofree'],
      ['switch', 'switches', 'silent', '静音', 'quiet'],
      ['wireless', 'bluetooth', '蓝牙', '2.4G'],
    ],
  },
  {
    id: 'en-photo-manager',
    query: 'open source photo manager with face recognition and mobile app',
    lang: 'en',
    category: 'efficiency',
    constraints: ['open source', 'photo manager', 'face recognition', 'mobile app'],
    signals: [
      ['Immich', 'immich', 'PhotoPrism', 'Synology'],
      ['face', 'facial', '人脸'],
      ['mobile', 'iOS', 'Android', '手机'],
    ],
  },
  {
    id: 'en-local-llm-hardware',
    query: 'low cost hardware for running local LLM 7B inference quietly',
    lang: 'en',
    category: 'local-ai',
    constraints: ['low cost', '7B model', 'local inference', 'quiet'],
    signals: [
      ['Mac mini', 'Mac Studio', 'N100', 'Ryzen', 'Jetson', 'RTX', 'M1', 'M2', 'M4', 'mini PC'],
      ['LLM', 'llm', '7B'],
      ['local', 'inference', '推理', 'fanless', 'quiet'],
    ],
  },
];

/** 结果条目里评分真正要用的字段（与 MergedResult 兼容）。 */
export interface EvalResultLike {
  title: string;
  url: string;
  snippet: string;
  sources: Array<{ provider: string; rank: number }>;
}

/** 搜索响应的最小子集（与 SearchResponse 兼容）。 */
export interface EvalResponseLike {
  results: EvalResultLike[];
  providers_used: string[];
  degraded: boolean;
  degraded_reasons: string[];
  cost_cny: number;
}

export interface EvalItemOutcome {
  url: string;
  domain: string;
  top5: boolean;
  providers: string[];
  /** 这条结果命中的信号组数 */
  matchedGroups: number;
  /** 这条结果命中的信号组名（每组取首个别名） */
  matchedSignals: string[];
}

export interface EvalQuestionResult {
  id: string;
  query: string;
  lang: 'zh' | 'en';
  category: string;
  constraints: string[];
  latencyMs: number;
  count: number;
  uniqueDomains: number;
  providersUsed: string[];
  degraded: boolean;
  degradedReasons: string[];
  costCny: number;
  signalGroupsTotal: number;
  signalGroupsHit: number;
  coverage: number;
  matchedSignals: string[];
  missedSignals: string[];
  items: EvalItemOutcome[];
}

/** 取 URL 的主机名（去 www.）；非法 URL 返回空串。 */
export function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** 别名是否出现在文本中。输入已小写化的文本与别名；输出布尔。
 * 短纯英文数字别名加边界，避免 'rss' 命中 'cross' 之类误报。 */
function aliasHits(loweredText: string, alias: string): boolean {
  const a = alias.toLowerCase();
  if (!a) return false;
  if (/^[a-z0-9]+$/.test(a) && a.length <= 3) {
    return new RegExp(`(?<![a-z0-9])${a}(?![a-z0-9])`).test(loweredText);
  }
  return loweredText.includes(a);
}

/** 统计一段文本命中了哪些信号组。输入文本与题目信号组；输出命中组数与组名（首个别名）。 */
function matchSignals(
  text: string,
  q: HardQuestion,
): { hit: number; matched: string[]; missed: string[] } {
  const lowered = text.normalize('NFKC').toLowerCase();
  const matched: string[] = [];
  const missed: string[] = [];
  for (const group of q.signals) {
    const label = group[0] ?? '';
    const ok = group.some((alias) => aliasHits(lowered, alias));
    if (ok) matched.push(label);
    else missed.push(label);
  }
  return { hit: matched.length, matched, missed };
}

/**
 * 给单题打分。
 * 输入：题目、搜索响应、耗时（毫秒）；输出 EvalQuestionResult。
 * 覆盖计算用前 10 条结果的标题+摘要+URL 文本；空结果覆盖为 0。
 */
export function evaluateQuestion(
  q: HardQuestion,
  res: EvalResponseLike,
  latencyMs: number,
): EvalQuestionResult {
  const top = res.results.slice(0, 10);
  const combined = top
    .map((item) => `${item.title} ${item.snippet} ${item.url}`)
    .join('\n');
  const signal = matchSignals(combined, q);
  const total = q.signals.length || 1;

  const items: EvalItemOutcome[] = top.map((item, index) => {
    const text = `${item.title} ${item.snippet} ${item.url}`;
    const m = matchSignals(text, q);
    return {
      url: item.url,
      domain: hostOf(item.url),
      top5: index < 5,
      providers: [...new Set(item.sources.map((s) => s.provider))],
      matchedGroups: m.hit,
      matchedSignals: m.matched,
    };
  });

  const domains = new Set(items.map((i) => i.domain).filter(Boolean));
  return {
    id: q.id,
    query: q.query,
    lang: q.lang,
    category: q.category,
    constraints: q.constraints,
    latencyMs,
    count: top.length,
    uniqueDomains: domains.size,
    providersUsed: [...new Set(res.providers_used)].sort(),
    degraded: res.degraded,
    degradedReasons: res.degraded_reasons,
    costCny: res.cost_cny,
    signalGroupsTotal: q.signals.length,
    signalGroupsHit: signal.hit,
    coverage: Math.round((signal.hit / total) * 1000) / 1000,
    matchedSignals: signal.matched,
    missedSignals: signal.missed,
    items,
  };
}

export interface ProviderArenaRow {
  id: string;
  /** 被调用（出现在 providers_used）的题数 */
  calls: number;
  /** 有结果进入最终前 10 的题数 */
  contributed: number;
  /** 进入前 5 的条数 */
  top5: number;
  /** 独家进入前 5 的条数（只有它一家返回） */
  exclusiveTop5: number;
  /** 带信号的结果所贡献的信号组次数（按题去重） */
  signalHits: number;
  avgLatencyMs: number;
}

export interface EvalAggregate {
  questions: number;
  avgCoverage: number;
  avgUniqueDomains: number;
  avgLatencyMs: number;
  degradedCount: number;
  totalCostCny: number;
  byProvider: ProviderArenaRow[];
}

/**
 * 按引擎聚合「擂台」数据。
 * 输入：每题结果列表、可选的引擎平均延迟表；输出 EvalAggregate。
 * 为什么 signalHits 按「题 × 信号组」去重：一个引擎同一题返回 3 条都含该组，只说明一次有效覆盖，
 * 重复计数会让爱堆结果的引擎虚高。
 */
export function aggregateOutcomes(
  outcomes: EvalQuestionResult[],
  latencyByProvider: Record<string, number> = {},
): EvalAggregate {
  const n = outcomes.length || 1;
  const rows = new Map<string, ProviderArenaRow>();
  const ensure = (id: string): ProviderArenaRow => {
    let row = rows.get(id);
    if (!row) {
      row = {
        id,
        calls: 0,
        contributed: 0,
        top5: 0,
        exclusiveTop5: 0,
        signalHits: 0,
        avgLatencyMs: Math.round(latencyByProvider[id] ?? 0),
      };
      rows.set(id, row);
    }
    return row;
  };

  for (const outcome of outcomes) {
    for (const id of outcome.providersUsed) ensure(id).calls += 1;
    const seenProviders = new Set<string>();
    /** 引擎 → 该题命中的信号组标签集合（去重） */
    const providerGroups = new Map<string, Set<string>>();
    for (const item of outcome.items) {
      for (const id of item.providers) {
        seenProviders.add(id);
        const row = ensure(id);
        if (item.top5) {
          row.top5 += 1;
          if (item.providers.length === 1) row.exclusiveTop5 += 1;
        }
        if (item.matchedSignals.length > 0) {
          let set = providerGroups.get(id);
          if (!set) {
            set = new Set();
            providerGroups.set(id, set);
          }
          for (const label of item.matchedSignals) set.add(label);
        }
      }
    }
    for (const id of seenProviders) {
      ensure(id).contributed += 1;
      const groups = providerGroups.get(id);
      if (groups) ensure(id).signalHits += groups.size;
    }
  }

  const byProvider = [...rows.values()].sort(
    (a, b) => b.signalHits - a.signalHits || b.top5 - a.top5 || a.id.localeCompare(b.id),
  );
  const total = outcomes.reduce(
    (acc, o) => ({
      coverage: acc.coverage + o.coverage,
      domains: acc.domains + o.uniqueDomains,
      latency: acc.latency + o.latencyMs,
      cost: acc.cost + o.costCny,
      degraded: acc.degraded + (o.degraded ? 1 : 0),
    }),
    { coverage: 0, domains: 0, latency: 0, cost: 0, degraded: 0 },
  );
  return {
    questions: outcomes.length,
    avgCoverage: Math.round((total.coverage / n) * 1000) / 1000,
    avgUniqueDomains: Math.round((total.domains / n) * 10) / 10,
    avgLatencyMs: Math.round(total.latency / n),
    degradedCount: total.degraded,
    totalCostCny: Math.round(total.cost * 10_000) / 10_000,
    byProvider,
  };
}

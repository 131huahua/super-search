/**
 * 社区判断层（routing）：根据查询主题 + 平台主分类/标签，判断该去哪些社区、按什么顺序查。
 *
 * 做什么：给一条查询打分排序社区平台，输出选中平台与每个平台的判断依据（命中的主题/标签）。
 * 输入：查询文本、平台目录（含 primary_category / tags / login_mode / tier / default_egress）、选项（禁用/梯子/登录态/条数）。
 * 输出：{ topics, ranked, selected }；ranked 带 score/reasons/skipped，selected 是实际要查的平台 id（按优先级）。
 * 为什么需要这一层：平台分类和标签不能只是展示字段；没有判断层就只能写死「意图默认平台」，
 *     搜「小米14 口碑」和搜「VPS 推荐」会走同一批平台，分类就失去意义。这里用轻量、可解释的
 *     关键词→主题→分类/标签匹配（不调模型、不花钱），命中原因写进结果，方便调分类和标签。
 */

export interface RouterPlatform {
  id: string;
  name?: string;
  primary_category?: string;
  category?: string;
  tags?: string[];
  categories?: Array<{ name: string; authority: number }>;
  tier?: string;
  login_mode?: string;
  default_egress?: string;
  default_enabled?: boolean;
  region?: string;
}

export interface RouteOptions {
  limit?: number;
  disabled?: Set<string>;
  proxyOff?: boolean;
  /** 本次是否为匿名调用（no 时跳过必须登录的平台） */
  login?: 'no' | 'yes';
  /** 用户覆盖（主分类/地区/出口） */
  overrides?: Record<string, { primary_category?: string; region?: string; default_egress?: string }>;
}

export interface RouteCandidate {
  id: string;
  name: string;
  score: number;
  reasons: string[];
  login_mode: string;
  tier: string;
  /** 被跳过的原因：disabled / required_login / proxy_off / limit */
  skipped?: 'disabled' | 'required_login' | 'proxy_off' | 'limit' | 'low_score';
}

export interface CommunityRouteResult {
  /** 查询识别出的主题标签（如 数码/硬件、测评口碑） */
  topics: string[];
  ranked: RouteCandidate[];
  selected: string[];
}

interface TopicRule {
  label: string;
  /** 触发该主题的查询关键词（小写比较） */
  keywords: string[];
  /** 命中的平台标签 */
  tags: string[];
  /** 命中的平台主分类 */
  categories: string[];
}

/** 主题规则：关键词 → 主题 → 期望的平台标签与主分类。顺序即展示顺序。 */
const TOPIC_RULES: TopicRule[] = [
  {
    label: '手机/数码',
    keywords: ['手机', '小米', '红米', '华为', '苹果', 'iphone', '平板', '安卓', '鸿蒙', 'ios', 'rom', '搞机', '数码', '折叠屏', '充电'],
    tags: ['手机', '安卓', '数码', 'ROM', '搞机', '硬件', '测评'],
    categories: ['数码/硬件'],
  },
  {
    label: '电脑/硬件',
    keywords: ['电脑', '笔记本', '显卡', 'cpu', '主板', '硬件', '装机', '显示器', '键鼠'],
    tags: ['硬件', 'Windows', '数码', '电脑', '笔记本'],
    categories: ['数码/硬件'],
  },
  {
    label: '路由器/网络',
    keywords: ['路由器', 'wifi', '软路由', '刷机', '固件', 'openwrt', '光猫', '交换机'],
    tags: ['路由器', 'WiFi', '网络', '刷机', '软路由', '硬件'],
    categories: ['数码/硬件'],
  },
  {
    label: '测评/口碑',
    keywords: ['口碑', '评价', '怎么样', '测评', '评测', '推荐', '避坑', '踩坑', '体验', '开箱', '值得买', '好用吗', '优缺点', '哪个好', '真实体验'],
    tags: ['测评', '种草', '体验', '评价', '开箱', '评测'],
    categories: ['生活/消费'],
  },
  {
    label: '消费/生活',
    keywords: ['种草', '拔草', '探店', '旅游', '美食', '好物', '购物', '值不值得', '买', '消费', '生活'],
    tags: ['种草', '生活', '消费', '购物', '美食', '旅行', '测评'],
    categories: ['生活/消费'],
  },
  {
    label: '开发/开源',
    keywords: ['开源', 'github', '代码', '编程', '开发', 'linux', 'docker', 'node', 'python', 'java', '前端', '后端', 'api'],
    tags: ['开源', '代码', 'Linux', '开发者', '技术', '前端', '后端', 'GitHub'],
    categories: ['开发者/开源'],
  },
  {
    label: 'AI/大模型',
    keywords: ['ai', '大模型', 'llm', 'deepseek', 'chatgpt', 'claude', 'gemini', 'openai', '模型', '智能体', 'agent'],
    tags: ['AI', '大模型', '模型', '智能体'],
    categories: ['AI/大模型', '开发者/开源'],
  },
  {
    label: '主机/服务器',
    keywords: ['vps', '服务器', '主机', '域名', '建站', '宝塔', 'docker', 'nas', '软路由', '线路'],
    tags: ['VPS', '主机', '服务器', 'Linux', '网络'],
    categories: ['主机/服务器'],
  },
  {
    label: '安全/逆向',
    keywords: ['安全', '漏洞', '逆向', '破解', '渗透', '木马', '病毒', '抓包', 'ctf', '免杀'],
    tags: ['安全', '逆向', '破解', '漏洞'],
    categories: ['安全/逆向'],
  },
  {
    label: '新闻/热点',
    keywords: ['新闻', '热点', '热搜', '最新', '突发', '发布', '资讯', '今天', '刚刚'],
    tags: ['新闻', '热点', '资讯'],
    categories: ['新闻/资讯'],
  },
  {
    label: '金融/预测',
    keywords: ['股票', '基金', '理财', '比特币', '股市', '投资', '预测', '币圈'],
    tags: ['股票', '预测市场', '金融'],
    categories: ['金融/预测'],
  },
  {
    label: '学术/论文',
    keywords: ['论文', '科研', '文献', 'arxiv', '学术', '综述'],
    tags: ['论文', '学术'],
    categories: ['学术/论文'],
  },
  {
    label: '视频/娱乐',
    keywords: ['视频', '电影', '电视剧', '番剧', 'up主', '短视频', '音乐'],
    tags: ['视频', '短视频', '娱乐'],
    categories: ['视频/短视频'],
  },
  {
    label: '求职/教育',
    keywords: ['求职', '面试', '面经', '秋招', '春招', '实习', '校招', '考研'],
    tags: ['求职', '面经', '教育'],
    categories: ['求职/教育'],
  },
];

/** 把查询转小写并做简单包含判断。输入文本与关键词；输出是否命中。 */
function hasWord(text: string, word: string): boolean {
  return text.includes(word.toLowerCase());
}

/**
 * 判断一条查询该去哪些社区。
 * 输入：query 与平台目录（含可选覆盖）及选项；输出 CommunityRouteResult。
 * 为什么返回 ranked 而不是只返回 selected：判断依据要能解释/排查，用户也能看到为什么先酷安后小红书。
 */
export function routeCommunityPlatforms(
  query: string,
  platforms: RouterPlatform[],
  opts: RouteOptions = {},
): CommunityRouteResult {
  const text = String(query ?? '').toLowerCase();
  const activeRules = TOPIC_RULES.filter((r) => r.keywords.some((kw) => hasWord(text, kw)));
  const topics = activeRules.map((r) => r.label);
  const overrides = opts.overrides ?? {};
  const limit = Math.max(1, opts.limit ?? 3);
  // 是否有平台被查询词直接命中标签（不用主题词也能认出相关性）
  let directTagHit = false;

  const scored = platforms.map((p) => {
    const ov = overrides[p.id] ?? {};
    const category = ov.primary_category ?? p.primary_category ?? p.category ?? '';
    // 多类别 + 权威度：用户改主分类时把覆盖项放到第一位（权威 1.0），其余类别保留
    let cats: Array<{ name: string; authority: number }> =
      Array.isArray(p.categories) && p.categories.length > 0
        ? p.categories.map((c) => ({ name: c.name, authority: c.authority }))
        : [{ name: category, authority: 1 }];
    if (ov.primary_category) {
      // 用户改主分类：替换掉原来的第一类别（权威 1.0），其余次要类别保留
      cats = [
        { name: ov.primary_category, authority: 1 },
        ...cats.slice(1).filter((c) => c.name !== ov.primary_category),
      ];
    }
    const tags = Array.isArray(p.tags) ? p.tags : [];
    let score = 0;
    const reasons: string[] = [];
    const matchedTags = new Set<string>();

    // 1) 主题 × 多类别权威度：命中类别按 authority*10 加分（权威度越高越靠前）
    for (const rule of activeRules) {
      for (const cat of cats) {
        if (rule.categories.includes(cat.name)) {
          score += Math.round(cat.authority * 100) / 10;
          reasons.push(`分类匹配 ${cat.name}（权威 ${cat.authority}）`);
        }
      }
      // 标签命中每个 +2（同一标签跨主题只算一次）
      for (const t of tags) {
        if (rule.tags.some((rt) => t.toLowerCase() === rt.toLowerCase() || t.toLowerCase().includes(rt.toLowerCase()))) {
          matchedTags.add(t);
        }
      }
    }
    if (matchedTags.size > 0) {
      score += 2 * matchedTags.size;
      reasons.push(`标签匹配 ${[...matchedTags].join('/')}`);
    }
    // 2) 查询词直接命中平台标签（未走主题词也加分）
    const directTags = tags.filter((t) => t.length >= 2 && text.includes(t.toLowerCase()));
    if (directTags.length > 0) {
      directTagHit = true;
      score += 2 * directTags.length;
      reasons.push(`查询直接命中标签 ${directTags.join('/')}`);
    }
    // 3) 基础分：默认池/免登录/可搜索优先；实验性/必须登录靠后
    if (p.tier === 'first') score += 2;
    else if (p.tier === 'experimental') score -= 2;
    if (p.login_mode === 'none' || !p.login_mode) score += 1;
    if (p.default_enabled !== false && p.tier === 'first') score += 1;
    // 4) 语言/地区：中文查询优先中文社区，英文查询优先海外社区
    const cjk = /[\u4e00-\u9fff]/.test(text);
    const region = ov.region ?? p.region ?? 'cn';
    if (cjk && region !== 'global') score += 3;
    else if (!cjk && region === 'global') score += 3;
    return { p, category, score, reasons };
  });

  // 没有任何主题命中且没有直接标签命中：不做主题判断，按默认池/免登录兜底（由调用方决定是否用 fallback）。
  // 为什么不能用 score > 3 判断“是否命中”：tier=first + 免登录 + 中文地区的基础分就有 7 分，
  // 必然大于 3，会让兜底原因永远落到“基础排序（未命中主题）”，且无法区分“真的没识别出意图”。
  const matchedAny = activeRules.length > 0 || directTagHit;
  const ranked: RouteCandidate[] = [];
  for (const s of scored) {
    const loginMode = s.p.login_mode ?? 'none';
    const candidate: RouteCandidate = {
      id: s.p.id,
      name: s.p.name ?? s.p.id,
      score: s.score,
      reasons: s.reasons.length > 0 ? [...new Set(s.reasons)] : [matchedAny ? '基础排序（未命中主题）' : '兜底（未识别主题）'],
      login_mode: loginMode,
      tier: s.p.tier ?? 'first',
    };
    if (opts.disabled?.has(s.p.id)) candidate.skipped = 'disabled';
    else if (opts.proxyOff && (overrides[s.p.id]?.default_egress ?? s.p.default_egress) === 'global') candidate.skipped = 'proxy_off';
    else if ((opts.login ?? 'no') === 'no' && loginMode === 'required') candidate.skipped = 'required_login';
    ranked.push(candidate);
  }
  ranked.sort((a, b) => {
    // 按判断分数排；同分时免登录/默认池优先，再按 id 稳定排序
    if (b.score !== a.score) return b.score - a.score;
    const loginOrder = { none: 0, optional: 1, required: 2 } as Record<string, number>;
    if ((loginOrder[a.login_mode] ?? 1) !== (loginOrder[b.login_mode] ?? 1)) {
      return (loginOrder[a.login_mode] ?? 1) - (loginOrder[b.login_mode] ?? 1);
    }
    if (a.tier !== b.tier) return a.tier === 'first' ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  // 未识别出任何主题、也没有直接标签命中：selected 明确为空，把是否使用默认池的决定交回调用方；
  // 不拿分数阈值去猜，也避免把每个平台都标成 low_score 造成“筛选过但失败”的误导。
  if (!matchedAny) {
    return { topics, ranked, selected: [] };
  }

  // 只选分数接近头部（≥ 最高分 45% 且至少 8 分）的平台，避免把只沾了「测评/生活消费」边的豆瓣/什么值得买塞进 VPS 查询
  const maxScore = ranked.reduce((m, c) => (c.skipped ? m : Math.max(m, c.score)), 0);
  const threshold = Math.max(8, maxScore * 0.5);
  const selected: string[] = [];
  for (const c of ranked) {
    if (c.skipped) continue;
    if (c.score < threshold) {
      c.skipped = 'low_score';
      continue;
    }
    if (selected.length >= limit) {
      c.skipped = 'limit';
      continue;
    }
    selected.push(c.id);
  }
  return { topics, ranked, selected };
}

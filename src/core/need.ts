import type { MergeWeights } from '../config/types.js';

/**
 * 需求类型 / 来源偏好层。
 *
 * 做什么：把查询粗分成「找工具方案 / 对比 / 排障 / 教程 / 学术 / 新闻 / 事实」几类，
 * 给每类一套可解释的来源偏好（融合权重、是否偏向社区、是否保留多个候选）。
 * 输入：查询字符串，以及可选的显式覆盖类型（auto 表示自动判断）。
 * 输出：NeedProfile（类型、命中词、偏好、权重）。
 *
 * 为什么是规则而不是模型：与社区意图（intent.ts）同一条路线——确定性、可预期、不花钱、
 * 不增加每次搜索的模型调用；命中词会随结果返回，调规则时能直接看到为什么被判成这一类。
 * 为什么不直接改引擎语言/出口路由：那两层是硬约束（语言能力、网络可达性），
 * 需求类型只是软偏好，放在融合权重与社区速览上，不会把任何可用引擎直接踢出候选。
 */

export const NEED_TYPES = [
  'fact',
  'news',
  'recommend',
  'compare',
  'troubleshoot',
  'howto',
  'academic',
] as const;

export type NeedType = (typeof NEED_TYPES)[number];

/** 请求参数 need 的合法值：auto 交给检测，其余强制指定。 */
export const NEED_PARAM_VALUES = ['auto', ...NEED_TYPES] as const;
export type NeedParam = (typeof NEED_PARAM_VALUES)[number];

export interface NeedProfile {
  type: NeedType;
  /** 中文标签，给文本块和面板看 */
  label: string;
  /** 命中的关键词（自动判断时才有；显式覆盖时为空） */
  keywords: string[];
  /** 是否值得附带社区速览（找轮子/口碑类问题通常社区信息更真实） */
  preferCommunity: boolean;
  /**
   * 是否弱化跨站近重复合并：推荐/对比类问题需要保留多个候选方案给上层比较，
   * 不能把不同站点的两份清单当成重复内容合成一条。
   */
  keepAlternatives: boolean;
  /**
   * 该类需求建议的融合权重；fact 为 undefined，表示沿用配置里的默认权重。
   * 只有用户没有显式传 weights / weight_preset 且配置仍是默认 balanced 时才生效。
   */
  weights?: MergeWeights;
  /** 命中词里是否包含「找工具/方案」类信号（用于决定是否强制带社区速览） */
  seekTools: boolean;
}

interface Rule {
  type: Exclude<NeedType, 'fact'>;
  label: string;
  zh: string[];
  en: RegExp;
  preferCommunity: boolean;
  keepAlternatives: boolean;
  weights?: MergeWeights;
  seekTools?: boolean;
}

/**
 * 规则顺序即优先级。
 * 为什么排障/对比/教程在推荐前面：「如何修复 X 报错」里常带「工具」「方案」字样，
 * 先判成排障才不会被误分到推荐；「A vs B 哪个好」先判对比，避免被「哪个」拉去推荐。
 */
const RULES: Rule[] = [
  {
    type: 'troubleshoot',
    label: '排障',
    zh: [
      '报错', '错误', '失败', '无法启动', '打不开', '不生效', '不工作', '用不了',
      '崩溃', '闪退', '卡死', '死机', '蓝屏', '超时', '异常', '修复', '解决',
      '排查', '冲突', '不兼容', '没反应',
    ],
    en: /\b(error|errors|exception|crash(?:es|ed|ing)?|fix|broken|not working|doesn'?t work|fails? to|cannot start|troubleshoot(?:ing)?|debug|segfault|panic|permission denied)\b/i,
    preferCommunity: true,
    keepAlternatives: false,
    weights: { rank: 0.5, consensus: 0.15, trust: 0.25, freshness: 0.1 },
  },
  {
    type: 'compare',
    label: '对比',
    // 不把 'vs' 放进中文包含匹配：'vscode' 这样的词里也含 vs，会被误判成对比
    zh: ['对比', '比较', '区别', '差异', '哪个好', '哪个更', '选哪个', '还是选', '优缺点'],
    en: /\b(vs\.?|versus|compare|comparison|differences?|difference between|better than|pros and cons)\b/i,
    preferCommunity: true,
    keepAlternatives: true,
    weights: { rank: 0.45, consensus: 0.2, trust: 0.3, freshness: 0.05 },
  },
  {
    type: 'howto',
    label: '教程',
    zh: ['怎么', '如何', '教程', '步骤', '配置', '安装', '搭建', '部署', '上手', '入门', '设置', '使用'],
    en: /\b(how to|tutorial|guide|setup|config(?:ure|uration)?|install(?:ation)?|deploy(?:ment)?|getting started|walkthrough)\b/i,
    preferCommunity: false,
    keepAlternatives: false,
    weights: { rank: 0.5, consensus: 0.2, trust: 0.25, freshness: 0.05 },
  },
  {
    type: 'recommend',
    label: '找工具/方案',
    zh: [
      '推荐', '求推荐', '轮子', '替代', '平替', '方案', '工具', '插件', '软件',
      '框架', '选型', '最佳', '最优', '最好用', '最强', '好用', '哪个',
    ],
    en: /\b(best|recommend(?:ed|ation)?|alternative(?:s)?|which (?:library|tool|framework|software)|tools? for|frameworks? for|librar(?:y|ies) for|software for|setup for|stack for|solution for|top \d+)\b/i,
    preferCommunity: true,
    keepAlternatives: true,
    // 推荐类信息常常只有单一社区帖提到，consensus 权重压低、新鲜度抬高，
    // 避免小众新轮子被多引擎都收录的大路货压下去
    weights: { rank: 0.45, consensus: 0.1, trust: 0.2, freshness: 0.25 },
    seekTools: true,
  },
  {
    type: 'academic',
    label: '学术/研究',
    zh: ['论文', '文献', '综述', '学术', '研究', '实验', '基准'],
    en: /\b(paper|papers|survey|literature|research|arxiv|study|benchmark)\b/i,
    preferCommunity: false,
    keepAlternatives: false,
    weights: { rank: 0.4, consensus: 0.2, trust: 0.35, freshness: 0.05 },
  },
  {
    type: 'news',
    label: '新闻/行情',
    zh: ['最新', '新闻', '发布', '更新', '上市', '动态', '今天', '今日', '实时', '价格', '行情', '消息', '公告', '财报'],
    en: /\b(news|latest|release[ds]?|announce[ds]?|changelog|update[ds]?|pricing|price|today|breaking)\b/i,
    preferCommunity: false,
    keepAlternatives: false,
    weights: { rank: 0.45, consensus: 0.15, trust: 0.15, freshness: 0.25 },
  },
];

/** 找工具/方案的典型词：命中这些词时推荐类会附带社区速览（光说「最佳」不一定需要社区）。 */
const ZH_TOOL_SEEKING = [
  '轮子', '替代', '平替', '方案', '工具', '插件', '软件', '框架', '选型', '工具链', '开源',
];
const EN_TOOL_SEEKING =
  /\b(alternative(?:s)?|tools? for|frameworks? for|librar(?:y|ies) for|software for|setup for|stack for|solution for|open source|self[- ]hosted)\b/i;

/** 返回指定类型的固定偏好（显式覆盖时用）。输入类型；输出复制后的 profile（防调用方改到常量）。 */
export function profileFor(type: NeedType): NeedProfile {
  if (type === 'fact') {
    return {
      type,
      label: '事实查询',
      keywords: [],
      preferCommunity: false,
      keepAlternatives: false,
      seekTools: false,
    };
  }
  const rule = RULES.find((r) => r.type === type);
  if (!rule) {
    return {
      type: 'fact',
      label: '事实查询',
      keywords: [],
      preferCommunity: false,
      keepAlternatives: false,
      seekTools: false,
    };
  }
  return {
    type: rule.type,
    label: rule.label,
    keywords: [],
    preferCommunity: rule.preferCommunity,
    keepAlternatives: rule.keepAlternatives,
    ...(rule.weights ? { weights: { ...rule.weights } } : {}),
    seekTools: false,
  };
}

/**
 * 识别查询的需求类型与来源偏好。
 * 输入：query（任意字符串），override 为显式类型或 auto/undefined。
 * 输出：NeedProfile。
 * 为什么显式覆盖时只保留类型、不保留自动命中的关键词：用户/模型说了「这条按对比处理」，
 * 命中词和 seekTools 自动触发就不该继续左右社区速览。
 */
export function detectQueryNeed(query: string, override?: NeedParam): NeedProfile {
  const text = String(query ?? '');
  if (override && override !== 'auto') {
    return profileFor(override);
  }
  const lower = text.toLowerCase();
  for (const rule of RULES) {
    const hits: string[] = [];
    for (const kw of rule.zh) {
      if (lower.includes(kw.toLowerCase())) hits.push(kw);
    }
    // 英文整词匹配：只取命中的片段，保留原文大小写无意义，统一用小写词
    const enMatch = lower.match(rule.en);
    if (enMatch) hits.push(enMatch[0]);
    if (hits.length === 0) continue;
    const seekTools =
      rule.type === 'recommend' &&
      (ZH_TOOL_SEEKING.some((kw) => lower.includes(kw)) || EN_TOOL_SEEKING.test(lower));
    return {
      type: rule.type,
      label: rule.label,
      keywords: hits,
      preferCommunity: rule.preferCommunity,
      keepAlternatives: rule.keepAlternatives,
      ...(rule.weights ? { weights: { ...rule.weights } } : {}),
      seekTools,
    };
  }
  return profileFor('fact');
}

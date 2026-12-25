/**
 * 「按意图自动带生活服务」的关键词/句式规则（与社区意图同样是轻量规则，不调模型）。
 *
 * 做什么：从一条自然语言查询里识别出明确的生活服务诉求（查火车/中转/起售/选车/附近/定位），
 *         并尽量抽出结构化参数（出发站、到达站、日期、品类等）。
 * 输入：查询字符串。
 * 输出：{ matched, service?, payload?, keywords }；payload 可直接交给 runLifeService。
 * 为什么只做高置信句式：生活服务会真的去查 12306/高德（慢且有配额），宁可少带也不能把
 *     「附近有什么新闻」这种普通搜索误判成周边查询；认不准就不带，用户仍可显式调 super_life。
 */

export type LifeIntentService =
  | 'train'
  | 'train_transfers'
  | 'train_sale_time'
  | 'train_decide'
  | 'nearby'
  | 'location';

export interface LifeIntentMatch {
  matched: boolean;
  service?: LifeIntentService;
  payload?: { service: LifeIntentService } & Record<string, unknown>;
  keywords: string[];
}

/** 本地日期转 YYYY-MM-DD（不用 toISOString：UTC 会让凌晨的「今天」差一天）。输入 Date；输出日期串。 */
function localDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 从查询里解析日期：今天/明天/后天、YYYY-MM-DD、M月D日。输入文本与基准时间；输出日期串或 undefined。 */
function extractDate(text: string, now = new Date()): string | undefined {
  if (/今天|今日/.test(text)) return localDate(now);
  if (/明天|明日/.test(text)) return localDate(new Date(now.getTime() + 86_400_000));
  if (/后天/.test(text)) return localDate(new Date(now.getTime() + 2 * 86_400_000));
  const iso = text.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
  if (iso) return `${iso[1]}-${iso[2]!.padStart(2, '0')}-${iso[3]!.padStart(2, '0')}`;
  const cn = text.match(/(\d{1,2})月(\d{1,2})[日号]/);
  if (cn) {
    const year = now.getFullYear();
    return `${year}-${cn[1]!.padStart(2, '0')}-${cn[2]!.padStart(2, '0')}`;
  }
  return undefined;
}

/** 清理抽出来的站点名：去掉句首客套与查询动词以及句尾「的」。输入原始片段；输出干净站点名（不合法返回空串）。 */
function cleanStation(raw: string): string {
  let s = raw
    .replace(/[，。！？!?,.、\s]+$/g, '')
    .replace(/的$/g, '')
    .replace(/(?<=.{2})(?:火车站|站)$/g, '')
    .trim();
  // 反复剥句首客套/动词，直到剥不动为止：一次只剥一个会留下「帮我看一下广州南」→「一下广州南」。
  // 顺便把「从/由」一起循环掉；当前 12306 站表没有以这些单字开头的站名，不会误伤。
  const prefix = /^(?:帮我|帮忙|请问|请|麻烦|我想|我要|想|要|我|查一下|查询|查|搜一下|搜索|搜|看看|看一下|看|从|由)/;
  for (;;) {
    const next = s.replace(prefix, '').trim();
    if (next === s) break;
    s = next;
  }
  // 站点名通常 2–10 个汉字/字母数字；含动词或太长说明正则抓错了
  if (!s || s.length > 12 || /[，。！？,.]/.test(s)) return '';
  if (/^(今天|明天|后天|现在|我|你|他|这里|那里)$/.test(s)) return '';
  return s;
}

/** 识别从 A 到 B 的站点对。输入查询文本与结尾触发词正则；输出 from/to 或 null。 */
function extractRoute(text: string, trigger: RegExp): { from: string; to: string } | null {
  const re = new RegExp(`(?:从)?([^，。！？\\s]{1,16}?)(?:到|去|至|→|->)([^，。！？\\s]{1,16}?)(?:${trigger.source})`);
  const m = text.match(re);
  if (!m) return null;
  // 前缀统一交给 cleanStation 循环剥离；这里不要再做 ^.*?(?:...|看) 的贪婪替换，
  // 否则会把以动词字开头的站名（如「查…」）截掉首字，或把「看」误当动词剥掉前面内容。
  const from = cleanStation(m[1]!);
  const to = cleanStation(m[2]!);
  if (!from || !to) return null;
  return { from, to };
}

/**
 * 检测查询里的生活服务意图。
 * 输入：任意查询字符串与可选基准时间（便于测试）；输出 LifeIntentMatch。
 */
export function detectLifeIntent(query: string, now = new Date()): LifeIntentMatch {
  const text = String(query ?? '').trim();
  if (!text) return { matched: false, keywords: [] };
  const keywords: string[] = [];

  // 1) 起售时间：问某个站几点放票
  if (/起售|开售|放票/.test(text)) {
    const m = text.match(/(?:从)?([\u4e00-\u9fa5A-Za-z]{2,10}?)(?:火车站|站)?(?:的)?(?:火车票?|车票)?(?:几点|什么时候|啥时候|何时)?(?:起售|开售|放票)/);
    const station = m ? cleanStation(m[1]!) : '';
    if (station) {
      keywords.push('起售');
      return { matched: true, service: 'train_sale_time', payload: { service: 'train_sale_time', station }, keywords };
    }
  }

  // 2) 中转 / 选车决策 / 普通查票（必须先于通用站点对规则判断，避免「中转」被当成普通 train）
  const transfer = extractRoute(text, /中转|换乘|联程/);
  if (transfer) {
    keywords.push('中转');
    const date = extractDate(text, now);
    return {
      matched: true,
      service: 'train_transfers',
      payload: { service: 'train_transfers', ...transfer, ...(date ? { date } : {}), limit: 5 },
      keywords,
    };
  }
  const decide = extractRoute(text, /怎么选|坐哪趟|选哪趟|哪趟车|买哪趟|怎么买票|选哪趟车/);
  if (decide) {
    keywords.push('选车');
    const date = extractDate(text, now);
    const prefer = /最快|赶时间/.test(text) ? 'time' : /最便宜|省钱/.test(text) ? 'money' : 'balance';
    return {
      matched: true,
      service: 'train_decide',
      payload: { service: 'train_decide', ...decide, ...(date ? { date } : {}), prefer },
      keywords,
    };
  }
  const train = extractRoute(text, /火车票?|高铁票?|动车票?|车票|火车|高铁|动车/);
  if (train) {
    keywords.push('火车');
    const date = extractDate(text, now);
    return {
      matched: true,
      service: 'train',
      payload: { service: 'train', ...train, ...(date ? { date } : {}), limit: 5 },
      keywords,
    };
  }

  // 3) 附近/周边：必须带「附近/周边」且不是普通资讯问法（如「附近的新闻」不触发）
  if (/(附近|周边)/.test(text) && (!/新闻|资讯|热搜/.test(text) || /好玩|好吃|美食|景点|吃的|玩的|购物|酒店/.test(text))) {
    const category = /好吃|美食|吃的|吃饭|餐厅|火锅|咖啡/.test(text)
      ? '吃'
      : /好玩|玩的|景点|玩乐|娱乐/.test(text)
        ? '玩乐'
        : /买|购物|商场|超市/.test(text)
          ? '买'
          : 'all';
    keywords.push('附近');
    return { matched: true, service: 'nearby', payload: { service: 'nearby', category, limit: 5 }, keywords };
  }

  // 4) 当前位置：只认明确的定位问法
  if (/(我在哪|我在哪里|当前位置|现在在哪|我在什么地方|查(?:一下)?(?:当前)?定位|定位我在哪)/.test(text)) {
    keywords.push('定位');
    return { matched: true, service: 'location', payload: { service: 'location', mode: 'current' }, keywords };
  }

  return { matched: false, keywords: [] };
}

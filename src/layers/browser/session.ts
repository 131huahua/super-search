/**
 * 社区平台登录态检测与退出（基于 ego lite 的浏览器 profile Cookie）。
 *
 * 做什么：通过 ego-browser nodejs 的 CDP `Network.getAllCookies` 读取当前 profile 的 Cookie，
 * 按平台规则判断是否处于登录态；退出会话只用 `Storage.clearDataForOrigin` 清该平台 origin，
 * 绝不清整个 profile（会连带把用户所有站点登出）。
 * 输入：平台目录（id + domains）或单个平台；输出：每平台 {logged_in: true|false|null, method, ...}。
 * 为什么用 Cookie 名判断而不是页面探测：页面探测必须打开平台站点（慢、可能触发风控/验证码）；
 * Cookie 名是本地读取的，无网络副作用。没有专属规则的平台：域名下完全没有 Cookie 时判未登录
 * （ego profile 没登录过该站）；有 Cookie 但认不出哪个是登录凭证时仍返回 null（未检测），不猜。
 */

import { runEgoNodeScript } from './login.js';

export interface SessionPlatform {
  id: string;
  name?: string;
  domains: string[];
}

export interface EgoCookie {
  name: string;
  domain: string;
  expires?: number;
  /** 脚本里只传 "1"/"" 表示非空，不把真实 Cookie 值带回 Node */
  value?: string;
}

export type SessionMethod = 'ego_cookie' | 'ego_cookie_absent' | 'unverified' | 'unavailable';

export interface PlatformSession {
  logged_in: boolean | null;
  checked_at: string;
  method: SessionMethod;
  note?: string;
}

export interface SessionsResult {
  available: boolean;
  checked_at: string;
  platforms: Record<string, PlatformSession>;
  error?: string;
}

/**
 * 平台登录态 Cookie 规则：domain 用于匹配（含子域），mode=all 需全部命中，any 命中任一即可（且未过期）。
 * cookies 是精确名；suffixes 是 Cookie 名后缀（Discuz 等随机前缀论坛如 `E6M_2132_auth` 用 `_auth`）。
 */
interface CookieRule {
  domain: string;
  mode: 'all' | 'any';
  cookies?: string[];
  suffixes?: string[];
}

const COOKIE_RULES: Record<string, CookieRule> = {
  linuxdo: { domain: 'linux.do', mode: 'all', cookies: ['_t', '_forum_session'] },
  xiaohongshu: { domain: 'xiaohongshu.com', mode: 'all', cookies: ['web_session'] },
  bilibili: { domain: 'bilibili.com', mode: 'all', cookies: ['SESSDATA', 'DedeUserID'] },
  // 知乎未登录也可能带 SESSIONID；z_c0 才是登录凭证
  zhihu: { domain: 'zhihu.com', mode: 'all', cookies: ['z_c0'] },
  douyin: { domain: 'douyin.com', mode: 'any', cookies: ['sessionid', 'sid_guard'] },
  twitter: { domain: 'x.com', mode: 'all', cookies: ['auth_token'] },
  x: { domain: 'x.com', mode: 'all', cookies: ['auth_token'] },
  reddit: { domain: 'reddit.com', mode: 'all', cookies: ['reddit_session'] },
  tieba: { domain: 'tieba.baidu.com', mode: 'all', cookies: ['STOKEN'] },
  // GitHub 未登录也会写 logged_in=no；只有 user_session / __Host-user_session_same_site 才代表已登录
  github: {
    domain: 'github.com',
    mode: 'any',
    cookies: ['user_session', '__Host-user_session_same_site'],
  },
  // YouTube 未登录也有一堆 VISITOR_/PREF/SIDCC；LOGIN_INFO + SAPISID 同时存在才认登录
  youtube: { domain: 'youtube.com', mode: 'all', cookies: ['LOGIN_INFO', 'SAPISID'] },
  nodeseek: { domain: 'nodeseek.com', mode: 'all', cookies: ['session'] },
  smzdm: { domain: 'smzdm.com', mode: 'all', cookies: ['sess'] },
  wechat: { domain: 'mp.weixin.qq.com', mode: 'any', cookies: ['slave_sid', 'slave_user', 'data_ticket'] },
  // 阿里云登录后才写 login_aliyunid_pk 等；login_current_pk 游客也可能带，不能当登录凭证
  xz: {
    domain: 'aliyun.com',
    mode: 'any',
    cookies: ['login_aliyunid_pk', 'login_aliyunid_ticket', 'cookie2', 'munb', 'csgToken'],
  },
  // 以下论坛（Discuz 随机前缀 + _auth）只认 *_auth，saltkey/viewid 游客也可能有
  enshan: { domain: 'right.com.cn', mode: 'any', suffixes: ['_auth'] },
  wuaipojie: { domain: '52pojie.cn', mode: 'any', suffixes: ['_auth'] },
  pcbeta: { domain: 'pcbeta.com', mode: 'any', suffixes: ['_auth'] },
  kafan: { domain: 'kafan.cn', mode: 'any', suffixes: ['_auth'] },
  hostloc: { domain: 'hostloc.com', mode: 'any', suffixes: ['_auth'] },
  chiphell: { domain: 'chiphell.com', mode: 'any', suffixes: ['_auth'] },
  kanxue: { domain: 'kanxue.com', mode: 'any', suffixes: ['_auth'] },
  tampermonkey: { domain: 'tampermonkey.net.cn', mode: 'any', suffixes: ['_auth'] },
  // XenForo：xf_user 才是登录凭证，xf_csrf 游客也带
  xda: { domain: 'xdaforums.com', mode: 'all', cookies: ['xf_user'] },
  servethehome: { domain: 'servethehome.com', mode: 'all', cookies: ['xf_user'] },
  weibo: { domain: 'weibo.com', mode: 'all', cookies: ['SUB'] },
  xueqiu: { domain: 'xueqiu.com', mode: 'any', cookies: ['xq_a_token', 'xq_id_token'] },
  nowcoder: { domain: 'nowcoder.com', mode: 'all', cookies: ['t'] },
  kuaishou: {
    domain: 'kuaishou.com',
    mode: 'any',
    cookies: [
      'passToken',
      'kuaishou.server.web_st',
      'kuaishou.server.webday7_st',
      'kuaishou.web.cp.api_st',
    ],
  },
  tiktok: { domain: 'tiktok.com', mode: 'any', cookies: ['sessionid', 'sessionid_ss', 'sid_tt'] },
  v2ex: { domain: 'v2ex.com', mode: 'all', cookies: ['A2'] },
  hackernews: { domain: 'news.ycombinator.com', mode: 'all', cookies: ['user'] },
  stackoverflow: { domain: 'stackoverflow.com', mode: 'any', cookies: ['acct', 'prov'] },
  level1techs: { domain: 'forum.level1techs.com', mode: 'all', cookies: ['_t'] },
  lowendtalk: { domain: 'lowendtalk.com', mode: 'any', cookies: ['Vanilla', 'Vanilla-Vv'] },
  douban: { domain: 'douban.com', mode: 'all', cookies: ['dbcl2'] },
  juejin: { domain: 'juejin.cn', mode: 'any', cookies: ['sessionid', 'sessionid_ss'] },
  csdn: { domain: 'csdn.net', mode: 'any', cookies: ['UserToken'] },
  cnblogs: {
    domain: 'cnblogs.com',
    mode: 'any',
    cookies: ['.CNBlogsCookie', '.Cnblogs.AspNetCore.Cookies'],
  },
  oschina: { domain: 'oschina.net', mode: 'all', cookies: ['oscid'] },
  toutiao: { domain: 'toutiao.com', mode: 'any', cookies: ['sessionid', 'sessionid_ss', 'sid_tt'] },
};

/** 取平台匹配规则：按平台 id；没配规则返回 undefined（evaluate 会按「无 Cookie 判未登录」兜底）。 */
export function ruleForPlatform(platformId: string): CookieRule | undefined {
  return COOKIE_RULES[platformId];
}

/** Cookie 域是否属于平台域（含子域，忽略前导点；不做反向父域匹配，避免 .qq.com 冒充 mp.weixin.qq.com）。 */
function domainMatches(cookieDomain: string, domain: string): boolean {
  const cd = cookieDomain.replace(/^\./, '').toLowerCase();
  const d = domain.replace(/^\./, '').toLowerCase();
  return cd === d || cd.endsWith(`.${d}`);
}

/** Cookie 是否仍在有效期内（expires 缺省/-1 为会话 Cookie，视为有效）。 */
function cookieAlive(c: EgoCookie, nowMs: number): boolean {
  if (typeof c.expires !== 'number' || c.expires <= 0) return true;
  // CDP 的 expires 单位是秒；小于 1e12 按秒处理，防止兼容测试里传毫秒
  const expMs = c.expires < 1e12 ? c.expires * 1000 : c.expires;
  return expMs > nowMs;
}

/**
 * 纯函数：按 Cookie 列表评估平台登录态（便于单测，不启动浏览器）。
 * 输入：平台列表、Cookie 数组、当前时刻；输出：每个平台的 PlatformSession。
 */
export function evaluateCookieSessions(
  platforms: SessionPlatform[],
  cookies: EgoCookie[],
  now = Date.now(),
): Record<string, PlatformSession> {
  const checkedAt = new Date(now).toISOString();
  const out: Record<string, PlatformSession> = {};
  for (const p of platforms) {
    const rule = ruleForPlatform(p.id);
    if (!rule) {
      // 没有专属规则：平台上没有任何有效 Cookie → 肯定未登录（不再显示「未检测」）；
      // 有 Cookie 却不知道哪个是登录凭证 → 保持 null，等补规则，不猜。
      const hasAnyCookie = cookies.some(
        (c) => cookieAlive(c, now) && (p.domains || []).some((d) => domainMatches(c.domain, d)),
      );
      out[p.id] = hasAnyCookie
        ? { logged_in: null, checked_at: checkedAt, method: 'unverified', note: '暂无该平台登录态判定规则' }
        : {
            logged_in: false,
            checked_at: checkedAt,
            method: 'ego_cookie_absent',
            note: '浏览器 profile 中无该站点 Cookie（未登录）',
          };
      continue;
    }
    const domainCookies = cookies.filter((c) => domainMatches(c.domain, rule.domain) && cookieAlive(c, now));
    const has = (name: string): boolean =>
      domainCookies.some((c) => c.name === name && (c.value === undefined || c.value !== ''));
    const checks: boolean[] = [];
    for (const name of rule.cookies ?? []) checks.push(has(name));
    for (const suffix of rule.suffixes ?? []) {
      checks.push(
        domainCookies.some(
          (c) => c.name.endsWith(suffix) && (c.value === undefined || c.value !== ''),
        ),
      );
    }
    const matched =
      checks.length > 0 && (rule.mode === 'all' ? checks.every(Boolean) : checks.some(Boolean));
    out[p.id] = {
      logged_in: matched,
      checked_at: checkedAt,
      method: 'ego_cookie',
      note: matched ? '已从 ego profile 检测到登录 Cookie' : '未检测到登录 Cookie',
    };
  }
  return out;
}

/** 生成读取 ego profile Cookie 的 nodejs 脚本（标记 + JSON 输出）。 */
function cookieProbeScript(): string {
  return `
const task = await createTaskSpace("super-search-session-${Date.now()}");
try {
  const page = task.page("p1");
  const { cookies } = await page.cdp("Network.getAllCookies");
  const slim = (cookies || []).map((c) => ({ name: c.name, domain: c.domain, expires: c.expires, value: c.value ? "1" : "" }));
  console.log("SUPER_SEARCH_COOKIES:" + JSON.stringify(slim));
} finally {
  try { await task.finish({ keep: [] }); } catch {}
}
`;
}

/** 读取 ego profile 的全部 Cookie。输出：{ok, cookies?, error?}。 */
export async function readEgoCookies(timeoutMs = 20_000): Promise<{
  ok: boolean;
  cookies: EgoCookie[];
  error?: string;
}> {
  const result = await runEgoNodeScript(cookieProbeScript(), {
    timeoutMs,
    marker: 'SUPER_SEARCH_COOKIES:',
  });
  if (!result.ok) {
    return {
      ok: false,
      cookies: [],
      error: result.timedOut
        ? '读取 ego 登录态超时'
        : result.stderr.trim().slice(0, 200) || 'ego-browser 不可用',
    };
  }
  const line = result.stdout.split('\n').find((l) => l.startsWith('SUPER_SEARCH_COOKIES:'));
  if (!line) return { ok: false, cookies: [], error: 'ego 返回中没有 Cookie 数据' };
  try {
    const parsed = JSON.parse(line.slice('SUPER_SEARCH_COOKIES:'.length)) as EgoCookie[];
    return { ok: true, cookies: Array.isArray(parsed) ? parsed : [] };
  } catch {
    return { ok: false, cookies: [], error: 'ego Cookie 数据解析失败' };
  }
}

/**
 * 查询社区平台登录态。
 * 输入：平台列表（id/domains）；输出：SessionsResult。
 * ego 不可用/超时：available=false，每个平台 logged_in=null（method=unavailable），不抛异常阻塞面板。
 */
export async function probeCommunitySessions(platforms: SessionPlatform[]): Promise<SessionsResult> {
  const checkedAt = new Date().toISOString();
  const probe = await readEgoCookies();
  if (!probe.ok) {
    const fallback: Record<string, PlatformSession> = {};
    for (const p of platforms) {
      fallback[p.id] = {
        logged_in: null,
        checked_at: checkedAt,
        method: 'unavailable',
        note: probe.error ?? 'ego-browser 不可用',
      };
    }
    return { available: false, checked_at: checkedAt, platforms: fallback, ...(probe.error ? { error: probe.error } : {}) };
  }
  return {
    available: true,
    checked_at: checkedAt,
    platforms: evaluateCookieSessions(platforms, probe.cookies),
  };
}

/**
 * 退出某平台会话：只清该 origin 的 Cookie 与 localStorage。
 * 输入：origin（如 https://linux.do）；输出：{ok, error?}。
 * 关键约束：绝不调 Network.clearBrowserCookies / Network.clearBrowserCache（整个 profile 全站登出，不可恢复）。
 */
export async function clearCommunitySession(origin: string): Promise<{ ok: boolean; error?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return { ok: false, error: 'origin 非法' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'origin 必须是 http(s)' };
  }
  const script = `
const task = await createTaskSpace("super-search-logout-${Date.now()}");
try {
  const page = task.page("p1");
  await page.cdp("Storage.clearDataForOrigin", {
    origin: ${JSON.stringify(parsed.origin)},
    storageTypes: "cookies,local_storage",
  });
  console.log("SUPER_SEARCH_LOGOUT_OK");
} finally {
  try { await task.finish({ keep: [] }); } catch {}
}
`;
  const result = await runEgoNodeScript(script, { timeoutMs: 20_000, marker: 'SUPER_SEARCH_LOGOUT_OK' });
  if (!result.ok) {
    return {
      ok: false,
      error: result.timedOut
        ? '退出会话超时'
        : result.stderr.trim().slice(0, 200) || 'ego-browser 不可用',
    };
  }
  return { ok: true };
}

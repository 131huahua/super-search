import { describe, expect, it } from 'vitest';
import { evaluateCookieSessions, type EgoCookie } from '../src/layers/browser/session.js';

const NOW = 1_800_000_000_000;
const future = Math.floor((NOW + 3_600_000) / 1000);

const platforms = [
  { id: 'linuxdo', name: 'Linux.do', domains: ['linux.do'] },
  { id: 'xiaohongshu', name: '小红书', domains: ['xiaohongshu.com'] },
  { id: 'zhihu', name: '知乎', domains: ['zhihu.com'] },
  { id: 'douyin', name: '抖音', domains: ['douyin.com'] },
  { id: 'v2ex', name: 'V2EX', domains: ['v2ex.com'] },
];

function cookie(name: string, domain: string, expires = future): EgoCookie & { value?: string } {
  return { name, domain, expires, value: '1' };
}

describe('evaluateCookieSessions', () => {
  it('按平台规则判断登录态：all/any、域名后缀匹配', () => {
    const cookies = [
      cookie('_t', '.linux.do'),
      cookie('_forum_session', 'linux.do'),
      cookie('web_session', '.xiaohongshu.com'),
      cookie('SESSIONID', '.zhihu.com'),
      cookie('sid_guard', '.douyin.com'),
    ];
    const out = evaluateCookieSessions(platforms, cookies, NOW);
    expect(out.linuxdo?.logged_in).toBe(true);
    expect(out.linuxdo?.method).toBe('ego_cookie');
    expect(out.xiaohongshu?.logged_in).toBe(true);
    // 知乎只认 z_c0，光有 SESSIONID 不算登录
    expect(out.zhihu?.logged_in).toBe(false);
    // any 规则：sid_guard 命中即可
    expect(out.douyin?.logged_in).toBe(true);
    // v2ex 有规则（A2）但 Cookie 里没有 → 明确未登录
    expect(out.v2ex?.logged_in).toBe(false);
    expect(out.v2ex?.method).toBe('ego_cookie');
  });

  it('过期 Cookie 不算登录；缺失必需 Cookie 判未登录', () => {
    const expired = Math.floor((NOW - 1000) / 1000);
    const out = evaluateCookieSessions(
      platforms,
      [cookie('_t', '.linux.do'), cookie('_forum_session', '.linux.do', expired), cookie('z_c0', '.zhihu.com')],
      NOW,
    );
    expect(out.linuxdo?.logged_in).toBe(false);
    expect(out.zhihu?.logged_in).toBe(true);
    expect(out.xiaohongshu?.logged_in).toBe(false);
  });

  it('空 Cookie/会话 Cookie（expires=-1）按有效处理；伪造前缀域名不误命中', () => {
    const out = evaluateCookieSessions(
      [{ id: 'reddit', domains: ['reddit.com'] }],
      [
        { name: 'reddit_session', domain: '.notreddit.com', expires: -1, value: '1' },
        { name: 'reddit_session', domain: 'reddit.com', expires: -1, value: '' },
      ],
      NOW,
    );
    expect(out.reddit?.logged_in).toBe(false);
    const live = evaluateCookieSessions(
      [{ id: 'reddit', domains: ['reddit.com'] }],
      [{ name: 'reddit_session', domain: 'www.reddit.com', expires: -1, value: '1' }],
      NOW,
    );
    expect(live.reddit?.logged_in).toBe(true);
  });
});


describe('未检测平台补齐判定规则', () => {
  it('Discuz 随机前缀论坛用 *_auth 后缀判登录，只有 saltkey 不算', () => {
    const cases = [
      { id: 'enshan', domains: ['right.com.cn'], good: 'E6M_2132_auth', bad: 'E6M_2132_saltkey' },
      { id: 'wuaipojie', domains: ['52pojie.cn'], good: 'htVC_2132_auth', bad: 'htVC_2132_saltkey' },
      { id: 'pcbeta', domains: ['bbs.pcbeta.com'], good: 'jqCP_887f_auth', bad: 'jqCP_887f_saltkey' },
      { id: 'kafan', domains: ['bbs.kafan.cn'], good: 'kf_2132_auth', bad: 'kf_2132_saltkey' },
      { id: 'hostloc', domains: ['hostloc.com'], good: 'hl_2132_auth', bad: 'hl_2132_saltkey' },
      { id: 'chiphell', domains: ['chiphell.com'], good: 'ch_2132_auth', bad: 'ch_2132_saltkey' },
      { id: 'kanxue', domains: ['bbs.kanxue.com'], good: 'kx_2132_auth', bad: 'kx_2132_saltkey' },
    ];
    for (const c of cases) {
      const logged = evaluateCookieSessions(
        [{ id: c.id, domains: c.domains }],
        [cookie(c.good, `.${c.domains[0]}`)],
        NOW,
      );
      expect(logged[c.id]?.logged_in).toBe(true);
      const guest = evaluateCookieSessions(
        [{ id: c.id, domains: c.domains }],
        [cookie(c.bad, `.${c.domains[0]}`)],
        NOW,
      );
      expect(guest[c.id]?.logged_in).toBe(false);
    }
  });

  it('新增平台规则：登录 Cookie 命中判已登录，游客 Cookie 判未登录', () => {
    const cases: Array<{ id: string; domain: string; good: string[]; bad?: string[] }> = [
      { id: 'github', domain: 'github.com', good: ['user_session'], bad: ['logged_in'] },
      { id: 'youtube', domain: 'youtube.com', good: ['LOGIN_INFO', 'SAPISID'], bad: ['VISITOR_INFO1_LIVE'] },
      { id: 'nodeseek', domain: 'nodeseek.com', good: ['session'], bad: ['colorscheme'] },
      { id: 'smzdm', domain: 'smzdm.com', good: ['sess'], bad: ['__ckguid'] },
      { id: 'wechat', domain: 'mp.weixin.qq.com', good: ['slave_sid'], bad: ['qlogin_uid'] },
      { id: 'xz', domain: 'aliyun.com', good: ['login_aliyunid_pk'], bad: ['login_current_pk'] },
      { id: 'xda', domain: 'xdaforums.com', good: ['xf_user'], bad: ['xf_csrf'] },
      { id: 'weibo', domain: 'weibo.com', good: ['SUB'], bad: ['SUBP'] },
      { id: 'xueqiu', domain: 'xueqiu.com', good: ['xq_a_token'], bad: ['device_id'] },
      { id: 'nowcoder', domain: 'nowcoder.com', good: ['t'], bad: ['NOWCODERCLINETID'] },
      { id: 'kuaishou', domain: 'kuaishou.com', good: ['passToken'], bad: ['did'] },
      { id: 'tiktok', domain: 'tiktok.com', good: ['sessionid'], bad: ['tt_webid'] },
      { id: 'v2ex', domain: 'v2ex.com', good: ['A2'], bad: ['PB3_SESSION'] },
      { id: 'hackernews', domain: 'news.ycombinator.com', good: ['user'], bad: ['__cf_bm'] },
      { id: 'douban', domain: 'douban.com', good: ['dbcl2'], bad: ['bid'] },
      { id: 'juejin', domain: 'juejin.cn', good: ['sessionid'], bad: ['__tea_cache_tokens_1'] },
      { id: 'csdn', domain: 'csdn.net', good: ['UserToken'], bad: ['uuid_tt_dd'] },
      { id: 'oschina', domain: 'oschina.net', good: ['oscid'], bad: ['oschina_uid'] },
      { id: 'toutiao', domain: 'toutiao.com', good: ['sessionid'], bad: ['tt_webid'] },
    ];
    for (const c of cases) {
      const good = evaluateCookieSessions(
        [{ id: c.id, domains: [c.domain] }],
        c.good.map((n) => cookie(n, `.${c.domain}`)),
        NOW,
      );
      expect(good[c.id]?.logged_in, `${c.id} good`).toBe(true);
      const bad = evaluateCookieSessions(
        [{ id: c.id, domains: [c.domain] }],
        (c.bad ?? []).map((n) => cookie(n, `.${c.domain}`)),
        NOW,
      );
      expect(bad[c.id]?.logged_in, `${c.id} bad`).toBe(false);
    }
  });

  it('无专属规则平台：没有任何 Cookie → 未登录（不是未检测）；有未知 Cookie 才保留未检测', () => {
    const none = evaluateCookieSessions(
      [{ id: 'polymarket', domains: ['polymarket.com'] }],
      [],
      NOW,
    );
    expect(none.polymarket).toMatchObject({ logged_in: false, method: 'ego_cookie_absent' });

    const withCookie = evaluateCookieSessions(
      [{ id: 'polymarket', domains: ['polymarket.com'] }],
      [cookie('some_guest', '.polymarket.com')],
      NOW,
    );
    expect(withCookie.polymarket).toMatchObject({ logged_in: null, method: 'unverified' });
  });

  it('平台父域 Cookie 不会误算进子域平台（.qq.com 不算 mp.weixin.qq.com 登录）', () => {
    const out = evaluateCookieSessions(
      [{ id: 'wechat', domains: ['mp.weixin.qq.com'] }],
      [cookie('slave_sid', '.qq.com')],
      NOW,
    );
    expect(out.wechat?.logged_in).toBe(false);
  });
});

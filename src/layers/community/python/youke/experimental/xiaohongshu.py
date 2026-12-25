# -*- coding: utf-8 -*-
"""小红书（Xiaohongshu / RedNote）隐藏接口适配器 —— 签名纯 Python 可算，但登录墙拦死。

接口出处
--------
- 搜索（目标接口，本适配器要打的那个）:
    POST https://edith.xiaohongshu.com/api/sns/web/v1/search/notes
    body {"keyword":..,"page":1,"page_size":20,"search_id":..,"sort":"general","note_type":0,"ext_flags":[]}
    必需头: x-s / x-t / x-s-common（shield 签名三件套）
- 笔记详情: POST https://edith.xiaohongshu.com/api/sns/web/v1/feed  body {"source_note_id":..}
- 首页信息流: POST https://edith.xiaohongshu.com/api/sns/web/v1/homefeed

签名算法出处
-----------
PyPI 包 xhs（GitHub: ReaJason/xhs，MIT License）的 xhs/help.py 里
sign(uri, data=None, ctime=None, a1="", b1="") 是公开的**纯 Python** shield 实现（非 JSVMP）：
    x-t        = 毫秒时间戳字符串
    md5_str    = md5(f"{x_t}test{uri}{json.dumps(data,separators=(',',':'))}")
    x-s        = h(md5_str)    # 自定义 base64 变体，64 字符表见 _SHIELD_TABLE
    x-s-common = b64Encode(encodeUtf8(json({s0:5,s1:"",x0:"1",x1:"3.2.0",x2:"Windows",
                 x3:"xhs-pc-web",x4:"2.3.1",x5:a1,x6:x_t,x7:x_s,x8:b1,x9:mrc(x_t+x_s),x10:1})))
                 # mrc() = CRC32 变体
    a1 由 get_a1_and_web_id() 生成：hex(ms)+30 随机 + "5"+"0"+"000"，拼 crc32 后截 52；
    webId = md5(a1)。
本文件**不复制**那张 256 项 ie 表和 b64 lookup 表，而是优先 import 已安装的 xhs 包来签名
（此时额外依赖 pip 包 xhs）；没装 xhs 时退化为本文件内的近似实现（x9 位留空），
用于把请求发出去取证 —— 反正服务端不是拦签名，见下。

当前可用性状态（2025-11 实测）
-----------------------------
❌ **search/notes 打不通，且不是签名问题，是强制登录态**。
   三组对照实验（真签名 / 假签名 "Xdeadbeef" / 完全不发 x-s/x-t/x-s-common）
   返回完全一致：
        HTTP 200
        {"code":-101,"success":false,"msg":"无登录信息，或登录信息为空","data":{}}
   再塞一个随机 web_session cookie（伪造登录态）后变成：
        HTTP 200 {"code":-100,"success":false,"msg":"登录已过期","data":{}}
   → 签名层已被接受（假签名也能进到业务层），真正卡住的是 **需要真实 web_session**。

❌ 其它 edith 端点（真签名 + 随机 a1/webId）：
   /api/sns/web/v1/feed               → 406 {"code":-1,"success":false}
   /api/sns/web/v1/homefeed           → 406 {"code":-1,"success":false}
   /api/sns/web/v1/homefeed/category  → 406
   /api/sns/web/v1/search/recommend   → 406
   /api/sns/web/v1/search/hot_list    → 404（路径不存在）
   /api/sns/web/v1/search/hotlist     → 406
   即所有 edith 接口都要登录态。

✅ **免登录可拿的真实数据（本适配器已实现）**
   * explore()  GET https://www.xiaohongshu.com/explore
        → HTML 内 window.__INITIAL_STATE__，feed.feeds 有 **31 条真实 noteCard**。
          元素: {id, modelType, noteCard:{displayTitle,user,interactInfo,cover,video,type},
                 trackId, xsecToken, index, exposed, ssrRendered}
          noteCard.user = {userId, nickname, xsecToken, avatar}
          noteCard.interactInfo = {liked, likedCount:"5.3万"}
          noteCard.type = "video" | "normal"
          拼链接: https://www.xiaohongshu.com/explore/{id}?xsec_token={xsecToken}
   * search_page_state()  GET https://www.xiaohongshu.com/search_result?keyword=xx
        → 200 / 59931 字节，含 __INITIAL_STATE__，但 **search.feeds = []**
          （SSR 只下发骨架：searchContext={keyword,page,pageSize,searchId,sort,...},
            suggestions=[], hintWord={title,searchWord,...}, global.hasWebSession=false,
            user.loggedIn=false）→ 拿得到关键词上下文，拿不到笔记列表。
   * detail()  GET https://www.xiaohongshu.com/explore/{noteId}
        → 200 但 note.noteDetailMap = {}，正文不下发在 SSR 里。

结论：小红书 web 端在 2024 年后把搜索/详情全部收到登录态后面，匿名只剩 explore 信息流 SSR。
本适配器的 search() 在 cookie 为空时抛 NotImplementedError 并附上面全部证据；
传入真实 web_session 时**会真的按签名流程打 search/notes**，不返回任何伪造数据。

依赖: requests；可选 pip 包 xhs（ReaJason/xhs, MIT）用于精确 shield 签名。
"""
from __future__ import annotations

import hashlib
import json
import random
import re
import string
import time
from typing import Any, Dict, List, Optional

from ..core.base import TIER_EXPERIMENTAL, BaseAdapter, Item, SearchPage
from ..core.registry import register

XHS_HOME = "https://www.xiaohongshu.com"
EDITH = "https://edith.xiaohongshu.com"
SEARCH_NOTES = "/api/sns/web/v1/search/notes"
FEED = "/api/sns/web/v1/feed"

_INIT_STATE_RE = re.compile(
    r"window\.__INITIAL_STATE__\s*=\s*(\{.*?\})\s*</script>", re.S
)

#: 只替换 JSON 字符串字面量之外的裸 `undefined`；字符串里的同名单词原样保留。
_UNDEFINED_RE = re.compile(r'"(?:\\.|[^"\\])*"|(?<![\w$])undefined(?![\w$])')


def _undefined_to_null(text: str) -> str:
    """把 SSR 脚本里的裸 JS `undefined` 换成 JSON 的 null。

    输入：脚本内原始文本；输出：可被 json.loads 解析的文本。
    为什么不用全局 replace("undefined", "null")：笔记标题/正文里出现
    字符串 "undefined" 会被一起改写，导致数据被篡改甚至结构损坏。
    """
    return _UNDEFINED_RE.sub(
        lambda m: m.group(0) if m.group(0).startswith('"') else "null", text
    )

#: 自定义 base64 变体字符表（来自 xhs 包 help.py，MIT）
_SHIELD_TABLE = "A4NjFqYu5wPHsO0XTdDgMa2r1ZQocVte9UJBvk6/7=yRnhISGKblCWi+LpfE8xzm3"


def _h(n: str) -> str:
    """x-s 的自定义 base64 变体编码（对 32 位 md5 hex 串按 3 字符一组重排）。"""
    d = _SHIELD_TABLE
    m = ""
    for i in range(0, 32, 3):
        o = ord(n[i])
        g = ord(n[i + 1]) if i + 1 < 32 else 0
        hh = ord(n[i + 2]) if i + 2 < 32 else 0
        x = ((o & 3) << 4) | (g >> 4)
        p = ((15 & g) << 2) | (hh >> 6)
        v = o >> 2
        b = (hh & 63) if hh else 64
        if not g:
            p = b = 64
        m += d[v] + d[x] + d[p] + d[b]
    return m


def _gen_a1() -> tuple:
    """生成匿名 a1 / webId（同 xhs.help.get_a1_and_web_id，MIT）。"""
    import binascii

    random_str = "".join(
        random.choice(string.ascii_letters + string.digits) for _ in range(30)
    )
    d = hex(int(time.time() * 1000))[2:] + random_str + "5" + "0" + "000"
    g = (d + str(binascii.crc32(str(d).encode())))[:52]
    return g, hashlib.md5(g.encode()).hexdigest()


def sign_shield(uri: str, data: Optional[dict] = None, a1: str = "", b1: str = "") -> Dict[str, str]:
    """生成 shield 三件套 x-s / x-t / x-s-common。

    优先用已安装的 xhs 包（精确，含 mrc CRC32 变体）；没装则用本文件近似实现
    （x-s / x-t 精确，x-s-common 的 x9=mrc 位留空）——服务端不拦签名，够用于取证。
    """
    try:
        from xhs.help import sign as _xhs_sign  # type: ignore

        r = _xhs_sign(uri, data, a1=a1, b1=b1)
        return {"x-s": r["x-s"], "x-t": r["x-t"], "x-s-common": r["x-s-common"]}
    except Exception:  # noqa: BLE001
        pass
    v = int(round(time.time() * 1000))
    raw = "%dtest%s%s" % (
        v,
        uri,
        json.dumps(data, separators=(",", ":"), ensure_ascii=False) if isinstance(data, dict) else "",
    )
    x_s = _h(hashlib.md5(raw.encode()).hexdigest())
    common = {
        "s0": 5, "s1": "", "x0": "1", "x1": "3.2.0", "x2": "Windows",
        "x3": "xhs-pc-web", "x4": "2.3.1", "x5": a1, "x6": str(v), "x7": x_s,
        "x8": b1, "x9": "", "x10": 1,
    }
    import base64

    xsc = base64.b64encode(
        json.dumps(common, separators=(",", ":")).encode()
    ).decode()
    return {"x-s": x_s, "x-t": str(v), "x-s-common": xsc}


@register
class XiaohongshuAdapter(BaseAdapter):
    """小红书客户端。search/detail 需登录 web_session；explore() 免登录可用。"""

    name = "xiaohongshu"
    tier = TIER_EXPERIMENTAL
    aliases = ("小红书", "xhs", "rednote", "xiaohongshu.com")
    home = "https://www.xiaohongshu.com/"
    needs_login = True
    note = ("search/notes 与 feed 均需真实 web_session（无则为 code -101「无登录信息」，"
            "伪造 web_session 变 -100「登录已过期」）；shield 签名纯 Python 可算但不拦；"
            "匿名只剩 explore SSR 信息流 31 条 noteCard")

    GATE_EVIDENCE = (
        'HTTP 200 {"code":-101,"success":false,"msg":"无登录信息，或登录信息为空","data":{}}'
        ' / 伪造 web_session 后 {"code":-100,"success":false,"msg":"登录已过期"}'
    )

    def __init__(self, *a: Any, **kw: Any):
        super().__init__(*a, **kw)
        self.http.set_host_headers(
            "xiaohongshu.com",
            {
                "Referer": XHS_HOME + "/",
                "Origin": XHS_HOME,
                "Accept-Language": "zh-CN,zh;q=0.9",
            }
        )
        self._a1, self._web_id = _gen_a1()
        self._warm = False

    # ----------------------------------------------------------- 预热
    def bootstrap(self, force: bool = False) -> None:
        """访问首页拿 a1/webId（匿名也可），并把 SSR 用的 UA 头铺好。"""
        if self._warm and not force:
            return
        try:
            self.http.get(XHS_HOME + "/explore")
        except Exception:  # noqa: BLE001
            pass
        self._warm = True

    def _set_anon_cookies(self) -> None:
        """写入小红书匿名 cookie（a1/webId）与调用方 cookie。

        输入：self.cookie（可空）；输出：无，直接改 self.http 的 cookie jar。
        为什么不再 cookies.clear()：共享 HttpClient 时会把微博/B站等其他平台
        的票据一起抹掉；这里只清小红书域下的旧项，避免跨平台串扰。
        """
        site_cookies = [
            c for c in self.http.cookies
            if (c.domain or "").lstrip(".").endswith("xiaohongshu.com")
        ]
        for c in site_cookies:
            try:
                self.http.cookies.clear(c.domain, c.path, c.name)
            except KeyError:
                pass
        self.http.set_cookie("a1", self._a1, domain=".xiaohongshu.com")
        self.http.set_cookie("webId", self._web_id, domain=".xiaohongshu.com")
        # 调用方若传了 cookie（含 web_session），整串解析后按域写入
        if self.cookie:
            self.http.set_cookie_string(self.cookie, domain=".xiaohongshu.com")

    # ----------------------------------------------------------- 搜索
    def search(self, keyword: str, page: int = 1, page_size: int = 20, **kw: Any) -> SearchPage:
        """笔记搜索。**需要真实 cookie（含 web_session）**；否则抛 NotImplementedError。"""
        self.bootstrap()
        self._set_anon_cookies()
        body = {
            "keyword": keyword,
            "page": page,
            "page_size": page_size,
            "search_id": self._gen_search_id(),
            "sort": kw.get("sort", "general"),
            "note_type": kw.get("note_type", 0),
            "ext_flags": [],
        }
        payload = json.dumps(body, separators=(",", ":"), ensure_ascii=False)
        headers = sign_shield(SEARCH_NOTES, body, a1=self._a1)
        headers["Content-Type"] = "application/json;charset=UTF-8"
        resp = self.http.post(
            EDITH + SEARCH_NOTES, data=payload.encode(), headers=headers,
            allow_status=(200, 406, 461, 471),
        )
        try:
            j = resp.json()
        except ValueError:
            j = {}
        code = j.get("code")
        if resp.status_code == 200 and j.get("success"):
            items = [self._to_item(x) for x in ((j.get("data") or {}).get("items") or [])]
            return SearchPage(
                items=[i for i in items if i],
                page=page,
                has_more=bool((j.get("data") or {}).get("has_more")),
                cursor=(j.get("data") or {}).get("search_id"),
                total=None,
                raw={"status": 200, "code": code},
            )
        if code in (-101, -100):
            raise NotImplementedError(
                "小红书 search/notes 需要真实登录态：%s\n"
                "→ shield 签名（x-s/x-t/x-s-common）已按 ReaJason/xhs(MIT) 的纯 Python 算法算出并发出"
                "（a1=%s），真签名/假签名/无签名的返回值完全一致，说明签名不是门槛。\n"
                "→ 其余 edith 端点一律 406：/api/sns/web/v1/feed、/homefeed、/homefeed/category、"
                "/search/recommend 全部 {\"code\":-1,\"success\":false}。\n"
                "→ 请把浏览器 www.xiaohongshu.com 的完整 Cookie（必须含 web_session）传给 cookie 参数；"
                "匿名请改用 explore() 拿 SSR 信息流。"
                % (self.GATE_EVIDENCE, self._a1)
            )
        raise RuntimeError(
            "小红书 search/notes 异常：HTTP %s code=%s %s"
            % (resp.status_code, code, resp.text[:160].replace("\n", " "))
        )

    # ----------------------------------------------------------- 免登录：信息流
    def explore(self, limit: int = 30) -> List[Item]:
        """首页信息流（**免登录，实测 200，31 条真实 noteCard**）。"""
        self.bootstrap()
        html = self.http.get(XHS_HOME + "/explore").text
        state = self._parse_state(html)
        feeds = ((state.get("feed") or {}).get("feeds")) or []
        out: List[Item] = []
        for f in feeds[:limit]:
            nc = f.get("noteCard") or {}
            user = nc.get("user") or {}
            inter = nc.get("interactInfo") or {}
            nid = f.get("id") or ""
            token = f.get("xsecToken") or user.get("xsecToken") or ""
            url = "%s/explore/%s" % (XHS_HOME, nid)
            if token:
                url += "?xsec_token=" + token
            cover = ""
            for info in (((nc.get("cover") or {}).get("infoList"))
                         or ((nc.get("cover") or {}).get("info_list")) or []):
                if info.get("url"):
                    cover = info["url"]
                    break
            out.append(
                Item(
                    title=nc.get("displayTitle") or "",
                    subtitle="%s · 赞 %s" % (nc.get("type") or "", inter.get("likedCount") or ""),
                    url=url,
                    image=cover,
                    author=user.get("nickname") or user.get("nickName") or "",
                    extra={
                        "note_id": nid,
                        "type": nc.get("type"),
                        "liked_count": inter.get("likedCount"),
                        "user_id": user.get("userId"),
                        "xsec_token": token,
                    },
                    raw=f,
                )
            )
        return out

    def hot(self, limit: int = 30) -> List[Item]:
        """小红书没有公开热榜接口，用 explore 推荐流替代（免登录）。"""
        return self.explore(limit=limit)

    # ----------------------------------------------------------- 搜索页 SSR 骨架
    def search_page_state(self, keyword: str) -> Dict[str, Any]:
        """搜索页 SSR 骨架（免登录可拿关键词上下文，但 search.feeds 恒为空）。"""
        self.bootstrap()
        html = self.http.get(
            XHS_HOME + "/search_result", params={"keyword": keyword}
        ).text
        state = self._parse_state(html)
        sc = state.get("search") or {}
        return {
            "keyword": (sc.get("searchContext") or {}).get("keyword"),
            "searchContext": sc.get("searchContext") or {},
            "suggestions": sc.get("suggestions") or [],
            "hintWord": sc.get("hintWord") or {},
            "feeds_count": len(sc.get("feeds") or []),
            "hasWebSession": (state.get("global") or {}).get("hasWebSession"),
            "loggedIn": (state.get("user") or {}).get("loggedIn"),
        }

    def suggest(self, keyword: str, **kw: Any) -> List[str]:
        """联想词：SSR 里恒为空数组（实测 suggestions=[]），只能回显 hintWord。"""
        st = self.search_page_state(keyword)
        out = [s for s in st["suggestions"] if isinstance(s, str)]
        hw = (st.get("hintWord") or {}).get("searchWord")
        if hw and hw not in out:
            out.append(hw)
        return out

    # ----------------------------------------------------------- 详情
    def detail(self, id_: str, **kw: Any) -> Dict[str, Any]:
        """笔记详情。**需要登录态**；匿名 SSR 的 note.noteDetailMap 为 {}。

        有 cookie 时走 POST /api/sns/web/v1/feed（body {"source_note_id": id_, ...}）。
        """
        self.bootstrap()
        if not self.cookie:
            # 先给一次匿名机会，让证据是实测出来的
            try:
                html = self.http.get("%s/explore/%s" % (XHS_HOME, id_)).text
                state = self._parse_state(html)
                ndm = ((state.get("note") or {}).get("noteDetailMap")) or {}
                if ndm:
                    return ndm
            except Exception:  # noqa: BLE001
                pass
            raise NotImplementedError(
                "小红书笔记详情需要登录态：匿名 SSR explore/%s 的 note.noteDetailMap = {}，"
                "POST /api/sns/web/v1/feed 免登录返回 %s。请传含 web_session 的 cookie。"
                % (id_, self.GATE_EVIDENCE)
            )
        self._set_anon_cookies()
        body = {
            "source_note_id": id_,
            "image_formats": ["jpg", "webp", "avif"],
            "extra": {"need_body_topic": "1"},
        }
        payload = json.dumps(body, separators=(",", ":"), ensure_ascii=False)
        headers = sign_shield(FEED, body, a1=self._a1)
        headers["Content-Type"] = "application/json;charset=UTF-8"
        resp = self.http.post(
            EDITH + FEED, data=payload.encode(), headers=headers, allow_status=(200, 406)
        )
        try:
            j = resp.json()
        except ValueError:
            j = {}
        if resp.status_code == 200 and j.get("success"):
            return j
        raise NotImplementedError(
            "小红书 feed 接口失败：HTTP %s code=%s msg=%s"
            % (resp.status_code, j.get("code"), j.get("msg"))
        )

    # ----------------------------------------------------------- 内部
    @staticmethod
    def _parse_state(html: str) -> Dict[str, Any]:
        """从 SSR HTML 抽 window.__INITIAL_STATE__。

        输入：页面 HTML 文本；输出：解析后的 dict（找不到/解析失败返回 {}）。
        """
        m = _INIT_STATE_RE.search(html)
        if not m:
            return {}
        try:
            return json.loads(_undefined_to_null(m.group(1)))
        except ValueError:
            return {}

    @staticmethod
    def _gen_search_id() -> str:
        """24 位随机 search_id。"""
        alphabet = string.ascii_lowercase + string.digits
        return "".join(random.choice(alphabet) for _ in range(24))

    @classmethod
    def _to_item(cls, x: Dict[str, Any]) -> Optional[Item]:
        """解析 search/notes 的 data.items[]。"""
        if not isinstance(x, dict):
            return None
        nc = x.get("note_card") or x.get("noteCard") or {}
        user = nc.get("user") or {}
        inter = nc.get("interact_info") or nc.get("interactInfo") or {}
        nid = x.get("id") or nc.get("note_id") or ""
        token = x.get("xsec_token") or nc.get("xsec_token") or ""
        url = "%s/explore/%s" % (XHS_HOME, nid)
        if token:
            url += "?xsec_token=" + token
        cover = ""
        for info in (((nc.get("cover") or {}).get("info_list"))
                     or ((nc.get("cover") or {}).get("infoList")) or []):
            if info.get("url"):
                cover = info["url"]
                break
        return Item(
            title=nc.get("display_title") or nc.get("displayTitle") or "",
            subtitle="%s · 赞 %s" % (
                nc.get("type") or "",
                inter.get("liked_count") or inter.get("likedCount") or "",
            ),
            url=url,
            image=cover,
            author=user.get("nickname") or user.get("nick_name") or "",
            extra={
                "note_id": nid,
                "type": nc.get("type"),
                "liked_count": inter.get("liked_count") or inter.get("likedCount"),
                "user_id": user.get("user_id") or user.get("userId"),
                "xsec_token": token,
            },
            raw=x,
        )

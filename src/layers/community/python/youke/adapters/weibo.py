# -*- coding: utf-8 -*-
"""微博（Weibo）隐藏接口适配器 —— PC 站内搜索 JSON 接口，免登录可用。

接口出处
--------
- https://weibo.com/ajax/statuses/search?q=<kw>&page=N
  微博 Web 端「实时搜索」页（https://s.weibo.com/weibo?q=...）自己调用的 XHR 接口。
  返回结构与 s.weibo.com 的 SSR HTML 完全同源（statuses / total_number / topicHeads）。
- 访客身份（SUB / SUBP）
  出处: 微博 Sina Visitor System
        https://passport.weibo.com/visitor/genvisitor  +  /visitor/visitor?a=incarnate
  这套 visitor 票据是 passport 对任何匿名调用者签发的，属于站点自身公开的匿名身份入口。

当前可用性状态（2025-11 实测）
-----------------------------
✅ **可用，无需账号登录**（只需要 visitor 匿名票据 SUB/SUBP + 首页下发的 WBPSESS）。
❌ m.weibo.cn/api/container/getIndex?containerid=100103type=1&q=xx
   已全部返回 {"ok":-100,"url":"https://passport.weibo.com/sso/signin?..."}，即移动端接口改成强制登录了。
❌ s.weibo.com/weibo?q= HTML
   匿名只下发 2708 字节 SPA 骨架，cards = 0（搜索结果由前端 XHR 拉取，不再 SSR）。

为什么会这样
-----------
移动端容器接口（m.weibo.cn）在 2024 年起把「搜索」类 containerid 全部收进登录墙；
而 PC 站 weibo.com 自己的搜索页走 /ajax/statuses/search，只要拿到 visitor SUB 就放行。
所以本适配器 bootstrap() 做三件事：换 visitor 票据 → 清 cookie 域冲突 → 访问首页拿 WBPSESS/XSRF。

依赖: 只依赖 requests（不引入任何第三方签名库）。

用法
----
    from youke.adapters.weibo import WeiboAdapter
    api = WeiboAdapter()
    page = api.search("原神", page=1)      # -> SearchPage(items=[Item(...)], has_more=True, total=4661795)
    for it in page.items:
        print(it.author, it.subtitle, it.url)
"""
from __future__ import annotations

import json
import random
import re
import time
from typing import Any, Dict, List, Optional

from ..core.base import BaseAdapter, Item, SearchPage
from ..core.registry import register

WEIBO_HOME = "https://weibo.com"
SEARCH_API = WEIBO_HOME + "/ajax/statuses/search"
GENVISITOR = "https://passport.weibo.com/visitor/genvisitor"
VISITOR = "https://passport.weibo.com/visitor/visitor"

#: 站内搜索每页固定条数（实测 2025-11）；has_more 与文档都用这个口径
PAGE_SIZE = 45

#: 微博 statuses 里这些键统一搬进 Item.extra，方便下游按热度排序
_EXTRA_KEYS = (
    "mid",
    "mblogid",
    "created_at",
    "source",
    "attitudes_count",
    "comments_count",
    "reposts_count",
    "isLongText",
    "pic_num",
)


def _strip_html(s: Optional[str]) -> str:
    """微博正文是 HTML（<a> 话题、<img> 表情、<br/>），剥成纯文本。"""
    if not s:
        return ""
    s = re.sub(r"<br\s*/?>", "\n", s)
    s = re.sub(r"<[^>]+>", "", s)
    for a, b in (
        ("&amp;", "&"),
        ("&quot;", '"'),
        ("&#39;", "'"),
        ("&lt;", "<"),
        ("&gt;", ">"),
        ("&nbsp;", " "),
    ):
        s = s.replace(a, b)
    return s.strip()


@register
class WeiboAdapter(BaseAdapter):
    """微博 PC 站内搜索客户端（匿名 visitor 票据，无需账号）。"""

    name = "weibo"
    aliases = ("微博", "weibo.com", "sinaweibo")
    home = "https://s.weibo.com/"
    needs_login = False
    note = "weibo.com/ajax/statuses/search 免登录可用（需 visitor SUB/SUBP）；m.weibo.cn 容器接口已上登录墙"

    def __init__(self, *a: Any, **kw: Any):
        super().__init__(*a, **kw)
        self.http.set_host_headers(
            "weibo.com",
            {
                "Referer": WEIBO_HOME + "/",
                "Accept": "application/json, text/plain, */*",
                "X-Requested-With": "XMLHttpRequest",
            }
        )
        self._ready = False
        self._xsrf: str = ""

    # ----------------------------------------------------------- 访客票据
    def _gen_visitor(self) -> Optional[tuple]:
        """换取 visitor 票据对 (SUB, SUBP)。

        输入：无（自建 fp 表单）；输出：(SUB, SUBP) 或 None（票据未下发）。
        说明：HttpClient.post 默认要求 200，非 2xx 会直接抛 HttpError；
        genvisitor 返回 JSONP 不是合法 JSON，只能用正则取 tid（限制到引号内
        任意非引号字符，避免 `.*?` 误配到响应里其它字段）。
        """
        fp = json.dumps(
            {
                "os": "1",
                "browser": "Chrome124",
                "fonts": "undefined",
                "screenInfo": "1920*1080*24",
                "plugins": "",
            },
            separators=(",", ":"),
        )
        r = self.http.post(
            GENVISITOR,
            data={"cb": "gen_callback", "fp": fp},
            headers={"Referer": "https://passport.weibo.com/visitor/visitor"},
        )
        m = re.search(r'"tid"\s*:\s*"([^"]+)"', r.text)
        if not m:
            return None
        tid = m.group(1)
        self.http.get(
            VISITOR,
            params={
                "a": "incarnate",
                "t": tid,
                "w": "3",
                "c": "095",
                "gc": "",
                "cb": "cross_domain",
                "from": "weibo",
                "_rand": str(random.random()),
            },
            headers={"Referer": "https://passport.weibo.com/visitor/visitor"},
        )
        jar = self.http.cookies.get_dict()
        sub, subp = jar.get("SUB"), jar.get("SUBP")
        if not sub:
            return None
        return sub, subp

    def bootstrap(self, force: bool = False) -> None:
        """准备匿名会话：visitor 票据 → 清 cookie 域冲突 → 首页拿 WBPSESS/XSRF-TOKEN。

        ⚠️ 关键坑：passport.weibo.com 下发的 SUB 落在 .weibo.com/passport 两个域里会冲突，
        必须先把同名 SUB/SUBP 删干净，再只给 ".weibo.com" 重新 set，否则
        requests 抛 CookieConflictError，或者请求仍然被踢去 Sina Visitor System。

        ⚠️ 第二个坑：这里**不能** cookies.clear()。HttpClient 可能被多个平台共享
        （examples/demo_multi.py 就是这么用的），清空 jar 会把别的平台刚拿到的
        票据一起抹掉 —— 实测表现为 B 站的 nav 突然 403。
        """
        if self._ready and not force:
            return
        if self.cookie:
            # 调用方给了登录态 Cookie，按域写进 jar；不要改全局 Cookie 头
            # （共享 HttpClient 时会污染其它平台）。
            self.http.set_cookie_string(self.cookie, domain=".weibo.com")
            self._ready = True
            return
        pair = self._gen_visitor()
        if pair:
            sub, subp = pair
            # 只清同名项，不动别人的 jar（见上方第二个坑）
            self.http.delete_cookie("SUB")
            self.http.delete_cookie("SUBP")
            self.http.set_cookie("SUB", sub, domain=".weibo.com")
            if subp:
                self.http.set_cookie("SUBP", subp, domain=".weibo.com")
        try:
            self.http.get(WEIBO_HOME + "/")
        except Exception:  # noqa: BLE001
            pass
        for c in self.http.cookies:
            if c.name == "XSRF-TOKEN":
                self._xsrf = c.value
                break
        if self._xsrf:
            # 用按 host 的默认头，避免全局 X-XSRF-TOKEN 污染共享 HttpClient 的其它平台；
            # 每次 bootstrap（含 force 重签）都写入最新值。
            self.http.set_host_headers("weibo.com", {"X-XSRF-TOKEN": self._xsrf})
        self._ready = True

    # ----------------------------------------------------------- 搜索
    def search(self, keyword: str, page: int = 1, **kw: Any) -> SearchPage:
        """站内微博搜索。

        Parameters
        ----------
        keyword : 关键词
        page    : 从 1 开始，实测每页 45 条（微博侧固定），可一直翻
        kw['since_id'] : 可选，热更新用（微博的游标语义）

        Returns
        -------
        SearchPage(items, page, has_more, cursor=None, total=total_number)
        """
        self.bootstrap()
        params: Dict[str, Any] = {"q": keyword, "page": page}
        if kw.get("since_id"):
            params["since_id"] = kw["since_id"]
        j = self.http.get_json(SEARCH_API, params=params)
        if j.get("ok") != 1:
            # 票据过期时让下次调用重新走 bootstrap，别让 _ready=True 把重签永久挡住。
            self._ready = False
            raise RuntimeError(
                "微博搜索返回异常：ok=%r url=%r（通常表示 visitor 票据失效，下次调用会重新 bootstrap）"
                % (j.get("ok"), str(j.get("url"))[:120])
            )
        statuses = j.get("statuses") or []
        items = [self._to_item(s) for s in statuses if isinstance(s, dict)]
        total = j.get("total_number")
        has_more = bool(statuses) and (total is None or page * PAGE_SIZE < int(total or 0))
        return SearchPage(
            items=items,
            page=page,
            has_more=has_more,
            cursor=None,
            total=int(total) if total is not None else None,
            raw={
                "ok": j.get("ok"),
                "total_number": total,
                "topic_heads": bool(j.get("topicHeads")),
            },
        )

    @staticmethod
    def _to_item(s: Dict[str, Any]) -> Item:
        user = s.get("user") or {}
        uid, mblogid = user.get("id"), s.get("mblogid")
        url = "https://weibo.com/%s/%s" % (uid, mblogid) if uid and mblogid else ""
        img = ""
        pics = s.get("pics")
        if isinstance(pics, list) and pics:
            img = ((pics[0] or {}).get("url") or "")
        if not img:
            # 搜索接口常只给 pic_ids 不给 pics（pics 是详情接口才补全的），
            # 微博的图片 URL 规则是稳定的：https://wx{1-4}.sinaimg.cn/{size}/{pic_id}.{ext}
            # 这里只给「能直接打开」的默认尺寸 large，尺寸/裁剪让下游自己拼。
            pids = s.get("pic_ids") or []
            if isinstance(pids, str):
                pids = [p for p in pids.split(",") if p]
            if pids:
                pid = str(pids[0])
                ext = pid.split(".")[-1] if "." in pid else "jpg"
                base_pid = pid.rsplit(".", 1)[0] if "." in pid else pid
                img = "https://wx1.sinaimg.cn/large/%s.%s" % (base_pid, ext)
        extra = {k: s.get(k) for k in _EXTRA_KEYS}
        extra["uid"] = uid
        extra["screen_name"] = user.get("screen_name")
        extra["verified"] = user.get("verified")
        extra["followers_count"] = user.get("followers_count")
        text = _strip_html(s.get("text_raw") or s.get("text"))
        return Item(
            title=text[:120].replace("\n", " "),
            subtitle="%s · %s" % (user.get("screen_name") or "", (s.get("created_at") or "")[:16]),
            url=url,
            image=img,
            author=user.get("screen_name") or "",
            extra=extra,
            raw=s,
        )

    # ----------------------------------------------------------- 详情
    def detail(self, id_: str, **kw: Any) -> Dict[str, Any]:
        """单条微博详情。id_ 传 mblogid（如 RpnDKkgB5）或数字 mid 都可。

        GET https://weibo.com/ajax/statuses/show?id=<mblogid>  —— 实测 200，免登录。
        返回微博原生 JSON（字段同 search 里的 statuses 元素）。
        """
        self.bootstrap()
        j = self.http.get_json(WEIBO_HOME + "/ajax/statuses/show", params={"id": id_})
        if not j.get("id") and not j.get("mblogid"):
            raise RuntimeError("微博详情返回异常：%r" % str(j)[:200])
        return j

    # ----------------------------------------------------------- 联想词 / 热榜
    def suggest(self, keyword: str, **kw: Any) -> List[str]:
        """搜索联想词（免登录）。"""
        j = self.http.get_json(
            WEIBO_HOME + "/ajax/side/search", params={"q": keyword}
        )
        # 实测结构：{"ok":1,"data":{"hotquery":[{"suggestion":"原神超话","count":500004717,...}]}}
        data = j.get("data") or {}
        out: List[str] = []
        for x in (data.get("hotquery") or []):
            w = x.get("suggestion") if isinstance(x, dict) else None
            if w:
                out.append(w)
        for x in (data.get("suggestions") or []):
            if isinstance(x, dict) and x.get("suggestion"):
                out.append(x["suggestion"])
            elif isinstance(x, str):
                out.append(x)
        return out

    def hot(self, limit: int = 50) -> List[Item]:
        """实时热搜榜（免登录）。"""
        self.bootstrap()
        j = self.http.get_json(WEIBO_HOME + "/ajax/side/hotSearch")
        data = ((j.get("data") or {}).get("realtime")) or []
        out: List[Item] = []
        for i, w in enumerate(data[:limit], 1):
            word = w.get("word") or w.get("note") or ""
            out.append(
                Item(
                    title=word,
                    subtitle="热度 %s" % (w.get("num") or w.get("raw_hot") or ""),
                    url="https://s.weibo.com/weibo?q=%s" % word,
                    extra={
                        "rank": i,
                        "num": w.get("num"),
                        "raw_hot": w.get("raw_hot"),
                        "label_name": w.get("label_name"),
                        "category": w.get("category"),
                    },
                    raw=w,
                )
            )
        return out

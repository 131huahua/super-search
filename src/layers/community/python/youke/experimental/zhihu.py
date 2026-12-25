# -*- coding: utf-8 -*-
"""知乎（Zhihu）隐藏接口适配器 —— 签名可算，登录墙打不通。

接口出处
--------
- 搜索（目标接口）: GET https://www.zhihu.com/api/v4/search_v3
                   ?t=general&q=<kw>&correction=1&offset=0&limit=20
                   &filter_fields=&lc_idx=0&show_all_topics=0
- 签名 x-zse-96 算法出处（公开实现，多家爬虫项目一致）:
    出处: zsep/zhihu-signature 与 NecoSorcerer/zhihu-search 等社区复现（均为公开 Gist/仓库）
    规则:
      x-zse-93 = "101_3_3.0"
      x-zse-96 = "2.0_" + md5("101_3_3.0" + "+" + f(zse_93, url_path_with_query) + "+" + d_c0)
    其中 2022 年以前 f 是 urllib.parse.urlencode 后的 path?query；
    2023 年后知乎把它换成了 WebAssembly/JSVMP 加壳的 zse-ck（见下），纯 md5 已不再被采信。

当前可用性状态（2025-11 实测）
-----------------------------
❌ **search_v3 打不通**，且**不是签名问题，是强制登录墙**。
   四组对照实验（真 md5 签名 / 假签名 "2.0_deadbeef" / 只给 x-zse-93 不给 96 / 完全不给头）
   返回**完全相同**的响应：
        HTTP 403
        {"error":{"need_login":true,
                  "redirect":"https://www.zhihu.com/account/unhuman?type=U4E3Z1&need_login=true&...",
                  "code":40353,
                  "message":"请您登录后查看更多专业优质内容。"}}
   → 服务端在验签之前就先判登录态，签名再准也过不去。
   附：不带签名时返回的是 400 {"HitLabels":null}（参数/头校验层先挡），
       带任何形态的 x-zse-96 才会走到 40353 —— 说明这个头确实被解析了，只是后面的登录墙拦死。

❌ d_c0 无法匿名获取：www.zhihu.com/ 、/signin 、/question/xxx 、/api/v4/search/top_search、
   api.zhihu.com/topstory/*  全部只下发 _zap / _xsrf / BEC，没有 d_c0。
   而手动伪造 d_c0 反而会触发风控（suggest 接口从 200 立刻变 40353）。

❌ HTML 兜底也不通：www.zhihu.com/search?q= 、/question/xxx 、/hot 全部返回
   HTTP 403 + 650 字节 zse-ck 挑战页：
        <meta id="zh-zse-ck" content="..."> + static.zhihu.com/zse-ck/v4/*.js
   这是 JSVMP 加壳的 cookie 挑战（需要在浏览器里跑一遍 wasm/混淆 JS 才下发 d_c0），
   静态 HTTP 客户端拿不到，脚本解析不了。
❌ 其它 v4 端点：/questions/{id} → 403 code 10003「请求参数异常」；
   /questions/{id}/answers → 403 code 40362「您当前请求存在异常，暂时限制本次访问」；
   /v3/feed/topstory/hot-lists/total → 401 code 101 AuthenticationError。
❌ api.zhihu.com/search 、/v4/search/global 、/v4/search_v2 全部 403 或 404。

✅ **仍然免登录可用的接口（本适配器已实现）**：
   * suggest()  GET https://www.zhihu.com/api/v4/search/suggest?q=kw
                → {"suggest":[{"query","id","raw_id","tab_type",...}]}
   * hot()      GET https://api.zhihu.com/topstory/hot-lists/total?limit=N
                → {"data":[{"type":"hot_list_feed","card_id":"Q_...","target":{...}}]}
                （www.zhihu.com/api/v3/feed/topstory/hot-lists/total 是 401，差一个域名）
   * top_search() GET https://www.zhihu.com/api/v4/search/top_search
                → {"top_search":{"words":[{"query","display_query","uuid"}]}}
   * rank()     GET https://www.zhihu.com/api/v4/creators/rank/hot?domain=0&period=hour
                → {"data":[{"question":{"url","title","created"}}]}

结论：知乎要真拿到 content 搜索，只能带真实登录 Cookie（z_c0）。本适配器在
self.cookie 传入有效 Cookie 时会**真的走 search_v3**；没有 Cookie 时抛
NotImplementedError 并附上上面的证据，绝不返回假数据。

依赖: 只依赖 requests（签名用标准库 hashlib / urllib.parse）。
"""
from __future__ import annotations

import hashlib
import urllib.parse
from typing import Any, Dict, List, Optional

from ..core.base import TIER_EXPERIMENTAL, BaseAdapter, Item, SearchPage
from ..core.registry import register

ZHIHU = "https://www.zhihu.com"
API_ZHIHU = "https://api.zhihu.com"

SEARCH_V3 = ZHIHU + "/api/v4/search_v3"
SUGGEST = ZHIHU + "/api/v4/search/suggest"
TOP_SEARCH = ZHIHU + "/api/v4/search/top_search"
RANK_HOT = ZHIHU + "/api/v4/creators/rank/hot"
HOT_LISTS = API_ZHIHU + "/topstory/hot-lists/total"

#: x-zse-93 固定值（对应 Web 端 3.0.91 版本号编码）
ZSE_93 = "101_3_3.0"


def _as_dict(value: Any) -> Dict[str, Any]:
    """把 JSON 里可能为 null/非对象的字段归一成 dict。

    输入：任意字段值；输出：原值（若是 dict）或空 dict。
    为什么要它：接口偶尔把 target/titleArea 之类对象字段下发成 null，
    直接 .get 会整条热榜抛 AttributeError，一个坏条目拖垮整页。
    """
    return value if isinstance(value, dict) else {}


def sign_x_zse_96(path_with_query: str, d_c0: str = "", zse_93: str = ZSE_93) -> Dict[str, str]:
    """生成 x-zse-93 / x-zse-96 头（2022 版纯 md5 算法，保留作对照实验）。

    path_with_query 必须是「/api/v4/search_v3?t=general&q=...」这种带前导斜杠的完整 path+query，
    且参数顺序必须与实际发出的 URL 完全一致，否则 md5 不同。

    注意：2023 年后知乎已把签名换成 zse-ck（JSVMP/wasm）方案，
    这个函数的输出服务端**仍会解析**（不再返回 400 HitLabels），但后面 40353 登录墙会拦死。
    """
    raw = "%s+%s+%s" % (zse_93, path_with_query, d_c0)
    return {"x-zse-93": zse_93, "x-zse-96": "2.0_" + hashlib.md5(raw.encode()).hexdigest()}


@register
class ZhihuAdapter(BaseAdapter):
    """知乎客户端。search() 需登录 Cookie；suggest/hot/top_search/rank 免登录。"""

    name = "zhihu"
    tier = TIER_EXPERIMENTAL
    aliases = ("知乎", "zhihu.com")
    home = "https://www.zhihu.com/"
    needs_login = True
    note = ("search_v3 签名可算但被强制登录墙拦截（403 40353 need_login）；"
            "匿名仅 suggest/hot/top_search/rank 可用，HTML 侧为 zse-ck JSVMP 挑战页")

    #: 便于外部引用：search_v3 被拦截时抛出的证据
    GATE_EVIDENCE = (
        "HTTP 403 {\"error\":{\"need_login\":true,\"code\":40353,"
        "\"message\":\"请您登录后查看更多专业优质内容。\"}}"
    )

    def __init__(self, *a: Any, **kw: Any):
        super().__init__(*a, **kw)
        self.http.set_host_headers(
            "zhihu.com",
            {
                "Referer": ZHIHU + "/search",
                "Accept": "application/json, text/plain, */*",
                "x-requested-with": "fetch",
                "x-app-za": "OS=Web",
            }
        )
        self._warm = False

    # ----------------------------------------------------------- 预热
    def bootstrap(self, force: bool = False) -> None:
        """访问一次首页拿 _zap/_xsrf/BEC（匿名只能拿到这三个，拿不到 d_c0）。"""
        if self._warm and not force:
            return
        try:
            self.http.get(ZHIHU + "/")
        except Exception:  # noqa: BLE001
            pass
        self._warm = True

    @property
    def d_c0(self) -> str:
        c = self.http.cookies.get("d_c0")
        if c:
            return c
        # 调用方可以在 cookie 串里带 d_c0=...
        for part in (self.cookie or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == "d_c0":
                return v
        return ""

    # ----------------------------------------------------------- 搜索
    def search(self, keyword: str, page: int = 1, limit: int = 20, **kw: Any) -> SearchPage:
        """内容搜索。**只有带真实登录 Cookie（z_c0）时才可能成功**。

        无 Cookie 时抛 NotImplementedError，不带任何伪造数据。
        错误文案里包含实测证据，便于上层决定是否降级到 hot()/suggest()。
        """
        self.bootstrap()
        if self.cookie:
            # 按域写入 cookie jar；不要用 update_headers 改全局 Cookie 头，
            # 共享 HttpClient 时会把知乎票据发给其它平台。
            self.http.set_cookie_string(self.cookie, domain=".zhihu.com")
        offset = max(0, (page - 1)) * limit
        params: Dict[str, Any] = {
            "t": "general",
            "q": keyword,
            "correction": 1,
            "offset": offset,
            "limit": limit,
            "filter_fields": "",
            "lc_idx": offset,
            "show_all_topics": 0,
        }
        path = "/api/v4/search_v3?" + urllib.parse.urlencode(params)
        headers = sign_x_zse_96(path, self.d_c0)
        resp = self.http.get(ZHIHU + path, headers=headers, allow_status=(200, 400, 401, 403))
        if resp.status_code == 200:
            try:
                j = resp.json()
            except ValueError:
                j = {}
            items = self._parse_items(j)
            paging = j.get("paging") or {}
            return SearchPage(
                items=items,
                page=page,
                has_more=bool(paging.get("is_end") is False),
                cursor=str(paging.get("next") or "") or None,
                total=paging.get("total"),
                raw={"status": 200},
            )
        body = resp.text[:200].replace("\n", " ")
        if resp.status_code == 403 and "40353" in resp.text:
            raise NotImplementedError(
                "知乎 search_v3 被强制登录墙拦截：%s\n"
                "→ 签名（x-zse-93/x-zse-96）已按公开算法算出并发出（path=%s），"
                "但服务端在验签前先校验登录态，假签名/无签名/真签名返回值完全相同。\n"
                "→ 匿名也拿不到 d_c0（首页只下发 _zap/_xsrf/BEC），HTML 兜底是 "
                "zse-ck JSVMP 挑战页（403，650 字节）。\n"
                "→ 请把浏览器里 www.zhihu.com 的完整 Cookie（必须含 z_c0）传给 cookie 参数后重试；"
                "匿名请改用 suggest() / hot() / top_search() / rank()。"
                % (self.GATE_EVIDENCE, path[:120])
            )
        raise RuntimeError("知乎 search_v3 异常：HTTP %s %s" % (resp.status_code, body))

    # ----------------------------------------------------------- 免登录能力
    def suggest(self, keyword: str, **kw: Any) -> List[str]:
        """搜索联想词（免登录，实测 200）。"""
        self.bootstrap()
        j = self.http.get_json(SUGGEST, params={"q": keyword})
        return [x.get("query") or "" for x in (j.get("suggest") or []) if x.get("query")]

    def top_search(self) -> List[str]:
        """热搜词（免登录，实测 200）。"""
        self.bootstrap()
        j = self.http.get_json(TOP_SEARCH)
        words = ((j.get("top_search") or {}).get("words")) or []
        return [w.get("query") or "" for w in words if w.get("query")]

    def hot(self, limit: int = 20) -> List[Item]:
        """热榜（免登录，实测 200，35586 字节）。

        注意域名：api.zhihu.com 可用，www.zhihu.com/api/v3/... 是 401。
        """
        self.bootstrap()
        j = self.http.get_json(HOT_LISTS, params={"limit": limit})
        out: List[Item] = []
        for i, d in enumerate((j.get("data") or [])[:limit], 1):
            if not isinstance(d, dict):
                continue
            target = _as_dict(d.get("target"))
            title = target.get("title") or _as_dict(target.get("titleArea")).get("text") or ""
            qid = (d.get("card_id") or "").lstrip("Q_")
            url = target.get("url") or (
                "%s/question/%s" % (ZHIHU, qid) if qid.isdigit() else ""
            )
            url = url.replace("api.zhihu.com/questions", "www.zhihu.com/question")
            metrics = _as_dict(target.get("metricsArea")).get("text")
            out.append(
                Item(
                    title=title,
                    subtitle="热度 %s" % ((d.get("detail_text") or metrics or "")),
                    url=url,
                    image=(_as_dict(target.get("imageArea")).get("image") or ""),
                    author="",
                    extra={
                        "rank": i,
                        "card_id": d.get("card_id"),
                        "card_type": d.get("type"),
                        "excerpt": _as_dict(target.get("excerptArea")).get("text"),
                    },
                    raw=d,
                )
            )
        return out

    def rank(self, domain: str = "0", period: str = "hour", limit: int = 20) -> List[Item]:
        """创作者热度榜（免登录，实测 200）。"""
        self.bootstrap()
        j = self.http.get_json(RANK_HOT, params={"domain": domain, "period": period})
        out: List[Item] = []
        for i, d in enumerate((j.get("data") or [])[:limit], 1):
            q = d.get("question") or {}
            out.append(
                Item(
                    title=q.get("title") or "",
                    subtitle="热度 %s" % (d.get("reaction") or d.get("heat") or ""),
                    url=q.get("url") or "",
                    extra={"rank": i, "created": q.get("created")},
                    raw=d,
                )
            )
        return out

    # ----------------------------------------------------------- 详情
    def detail(self, id_: str, **kw: Any) -> Dict[str, Any]:
        """问题详情。id_ 为 question id。

        实测：无 Cookie → 403 code 10003「请求参数异常，请升级客户端后重试。」
        """
        self.bootstrap()
        if self.cookie:
            self.http.set_cookie_string(self.cookie, domain=".zhihu.com")
        resp = self.http.get(
            "%s/api/v4/questions/%s" % (ZHIHU, id_),
            params={"include": "data[*].content"},
            allow_status=(200, 403),
        )
        if resp.status_code != 200:
            raise NotImplementedError(
                "知乎问题详情需登录：HTTP %s %s"
                % (resp.status_code, resp.text[:160].replace("\n", " "))
            )
        return resp.json()

    # ----------------------------------------------------------- 内部
    @staticmethod
    def _parse_items(j: Dict[str, Any]) -> List[Item]:
        """解析 search_v3 的 data[]。元素类型：search_result（含 object）/ relevant_query 等。"""
        out: List[Item] = []
        for d in (j.get("data") or []):
            if not isinstance(d, dict):
                continue
            obj = d.get("object")
            if not isinstance(obj, dict):
                continue
            otype = obj.get("type") or ""
            question = _as_dict(obj.get("question"))
            title = obj.get("title") or question.get("name") or ""
            excerpt = obj.get("excerpt") or obj.get("content") or ""
            aid = obj.get("id") or ""
            if otype == "answer":
                qid = question.get("id")
                # question 字段缺失/为 null 时不能拼出 /question/None/answer/xxx
                url = (
                    "%s/question/%s/answer/%s" % (ZHIHU, qid, aid)
                    if qid is not None else ""
                )
            elif otype == "article":
                url = "https://zhuanlan.zhihu.com/p/%s" % aid
            else:
                url = "%s/question/%s" % (ZHIHU, aid)
            author = ((obj.get("author") or {}).get("name")) or ""
            out.append(
                Item(
                    title=title,
                    subtitle=excerpt[:100],
                    url=url,
                    image="",
                    author=author,
                    extra={
                        "type": otype,
                        "id": aid,
                        "voteup_count": obj.get("voteup_count"),
                        "comment_count": obj.get("comment_count"),
                        "created_time": obj.get("created_time"),
                    },
                    raw=obj,
                )
            )
        return out

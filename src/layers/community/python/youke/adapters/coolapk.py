# -*- coding: utf-8 -*-
"""酷安（CoolApk）适配器 —— 网页端搜索已下线，只认 App API。这是本库的主场。

实测结论（2025-11，CoolApk 16.7.0 / appCode 2610291，逐条验证）：
  * 网页端 /search、/s、/apk/*、/feed 全部 404 —— 是**路由主动下线**，不是风控
  * App API https://api.coolapk.com/v6/* 直连可用，**绝大多数端点不需要登录 Cookie**
  * 门槛全在请求头：UA 完整格式 + X-App-Version + X-Api-Version + X-App-Device + X-App-Token
  * type 认字符串 apk / game / feed / user / dyh；数字 8/11/12/13 只返回推荐卡，等于无效
  * **应用和游戏是两个独立搜索池**：type=apk 搜不到任何游戏（8 款游戏实测 0/8），
    游戏必须走 type=game（8/8 命中）。游戏详情页 path 是 /game/<pkg>，不是 /apk/<pkg>
  * 翻页只认 page=N（榜单/评论/用户流/搜索）。lastItem 这个参数服务端**直接丢弃**：
    传上一页末条 id、传首条 id、传一个不存在的 id，返回结果逐字节一致

游客可用（本适配器已封装）：
  search / detail / suggest / rank_list / hot_list / comments / categories /
  hot_search / user_profile / user_feeds / user_follows / user_fans /
  tag_list / tag_detail / tag_feeds / init_feed / feed_likes

游客不可用（诚实抛 NotImplementedError）：
  feed/detail、feed/replyList  —— 返回 {"message":"当前访问需要验证码"}
  user/likeList  —— 401 你还没有登录
  user/replyList —— -1 数据异常，请使用酷安官方正式版（要 App 端私有头）
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

from ..core.base import BaseAdapter, Item, SearchPage
from ..core.errors import (
    AuthRequired,
    EndpointMissing,
    HiddenApiError,
    NotSupported,
    RequestRejected,
    RiskControl,
)
from ..core.registry import register
from ..signers import coolapk_token as tok

# 各 type 的含义与建议展示字段
TYPE_MAP = {
    "apk": "应用",
    "game": "游戏",
    "feed": "动态",
    "user": "用户",
    "dyh": "话题",
}

# search() 额外接受 type="auto"：同时查 apk + game 两个池，按相关性合并去重。
# 它不是服务端参数，是本适配器的合成值，所以不放进 TYPE_MAP。
AUTO_TYPE = "auto"


def _query_total(rows: List[Dict[str, Any]]) -> Optional[int]:
    """酷安把总数藏在每行的 _queryTotal 里，响应顶层根本没有 total 字段。

    实测 /v6/search 的顶层键只有 ['data']，所以以前 j.get("total") 永远是 None。

    注意它只是「服务端自报的参考值」，别当精确总数用：搜「哔哩哔哩」时它给 13，
    而这一页就有 30 条，明显不是结果总数（据观察更像是某个子集/相关性计数）。
    只有部分行带这个字段，整页都没有时返回 None，不瞎猜。
    """
    for r in rows:
        v = r.get("_queryTotal")
        if v is None or v == "":
            continue
        try:
            return int(v)
        except (TypeError, ValueError):
            continue
    return None


def _relevance(item: Item, keyword: str) -> int:
    """关键词命中得多少分：标题首位命中 > 标题中间 > 官方别名(shortTags) > 包名。

    只用来排序，不做过滤 —— 酷安自己的相关性排序已经很差（搜「原神」的 apk 池
    首条是「快看漫画」），合并两个池之后更需要把最像的顶上来。
    """
    kw = (keyword or "").strip().lower()
    if not kw:
        return 0
    ex = item.extra or {}
    score = 0
    for text, weight in (
        (item.title or "", 100),
        (ex.get("shortTags") or "", 40),
        (ex.get("apkname") or "", 30),
        (ex.get("packageName") or "", 30),
    ):
        idx = text.lower().find(kw)
        if idx < 0:
            continue
        score += weight if idx == 0 else weight // 2
    if (item.title or "").strip().lower() == kw:
        score += 60
    return score


@register
class CoolApkAdapter(BaseAdapter):
    name = "coolapk"
    aliases = ("酷安", "coolapk.com")
    home = "https://www.coolapk.com/"
    needs_login = False
    note = "网页端搜索已下线，走 App API /v6/*；搜索、榜单、评论、用户、话题均不需要登录"

    def __init__(self, *a: Any, **kw: Any):
        super().__init__(*a, **kw)
        self.dev_code = kw.get("dev_code") or tok.device_code()
        # token 版本：2 = 16.7.0/2610291（cost 10，默认）；3 = 16.2.0/2604201（cost 4）
        self.token_ver = int(kw.get("token_ver") or 2)
        self._token: Optional[str] = None
        self._token_at = 0.0
        self.http.set_host_headers(
            "coolapk.com",
            {
                "User-Agent": tok.user_agent(self.token_ver),
                "Accept": "application/json",
                "Accept-Encoding": "gzip",
            }
        )

    # ------------------------------------------------------------------ token
    def _headers(self) -> Dict[str, str]:
        # token 与时间戳绑定，服务端有宽松期；60s 内复用即可
        import time

        if self._token is None or time.time() - self._token_at > 60:
            gen = tok.token_v2 if self.token_ver == 2 else tok.token_v3
            self._token = gen(self.dev_code)
            self._token_at = time.time()
        return tok.headers(
            self.dev_code, token=self._token, cookie=self.cookie, ver=self.token_ver
        )

    def _get(self, path: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """发一次请求并把酷安的四种「非正常返回」翻译成具体异常。

        酷安的坑在于它几乎不返回 HTTP 错误码，全是 HTTP 200 + 不同的 body 形态：

        ==================================  ==================================
        body 形态                            真实含义 -> 抛什么
        ==================================  ==================================
        {"status":403,"data":[]}            头没发全（伪装成没搜到） -> RequestRejected
        {"message":"当前访问需要验证码"}     风控层           -> RiskControl
        {"status":401,...请先登录...}        要登录态         -> AuthRequired
        {"status":-1,...官方正式版...}       要 App 私有头     -> RequestRejected
        {"code":404,...does not exists.}     端点没了         -> EndpointMissing
        ==================================  ==================================
        """
        j = self.http.get_json(tok.BASE + path, params=params, headers=self._headers())
        self._check(path, j)
        return j

    def _check(self, path: str, j: Dict[str, Any]) -> None:
        msg = str(j.get("message") or "")
        status = j.get("status")
        data = j.get("data")

        if j.get("code") == 404 or "does not exists" in msg:
            raise EndpointMissing(
                "端点不存在：%s（官方下线或改名，得重新逆向）" % path,
                platform=self.name, detail=msg, payload=j,
            )
        if status == 403 and not data:
            raise RequestRejected(
                "status=403 且 data 为空：请求头没发全（检查 User-Agent / X-App-Version / "
                "X-Api-Version / X-App-Device），不是搜不到",
                platform=self.name, detail=msg, payload=j,
            )
        if "验证码" in msg or "需要验证" in msg:
            raise RiskControl(
                "撞到风控验证码（%s）。这不是签名问题：同样的头打 /v6/apk/detail 是通的，"
                "服务端对「动态正文/回复」单独加了风控。降速或换登录态再试" % path,
                platform=self.name, detail=msg, payload=j,
            )
        if status == 401 or "请先登录" in msg or "登录信息有误" in msg:
            raise AuthRequired(
                "需要登录态：%s —— 把酷安 App 的 cookie（含 SESSID/token）传给 open_adapter(cookie=...)"
                % path,
                platform=self.name, detail=msg, payload=j,
            )
        if status == -1 and "官方正式版" in msg:
            raise RequestRejected(
                "服务端要求 App 端私有头（%s），只靠公开头过不去" % path,
                platform=self.name, detail=msg, payload=j,
            )

    def _rows(self, path: str, params: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
        return self._get(path, params).get("data") or []

    @staticmethod
    def _page(rows: List[Dict[str, Any]], page: int, **raw: Any) -> SearchPage:
        return SearchPage(
            items=[CoolApkAdapter._to_item(r) for r in rows],
            page=page,
            has_more=bool(rows),
            cursor=str(rows[-1].get("id")) if rows and rows[-1].get("id") else None,
            raw=raw,
        )

    # ------------------------------------------------------------------ search
    def search(
        self,
        keyword: str,
        page: int = 1,
        type: str = "apk",
        last_item: Optional[str] = None,
        feed_type: str = "all",
        sort: str = "default",
        page_type: str = "",
        page_param: str = "",
        **kw: Any,
    ) -> SearchPage:
        """搜酷安。

        Parameters
        ----------
        type : apk(应用) | game(游戏) | feed(动态) | user(用户) | dyh(话题) | auto
            **游戏不在 apk 池里**，搜游戏必须用 game 或 auto。
            auto = 同时查 apk + game，按相关性合并去重（「不知道是应用还是游戏」时用）。
            每页条数不固定（实测 21~41 条），别按固定页大小推算。
        last_item : 已废弃，传了也无效。酷安服务端直接丢弃 lastItem，
            真正能翻页的只有 page=。保留这个参数只为不破坏老调用方的关键字。
        sort : 只有 default 有效。实测 hot / reply 对搜索返回 0 条（服务端没实现）。

        翻页用 page：page=1,2,3... 直到 has_more 为 False 或返回空页。
        """
        if type not in TYPE_MAP and type != AUTO_TYPE:
            raise ValueError(
                "type 只能是 %s 或 'auto'，收到 %r" % (list(TYPE_MAP), type)
            )
        extra_raw: Dict[str, Any] = {}
        if last_item:
            extra_raw["last_item_ignored"] = last_item
        if sort not in ("default", "", None):
            extra_raw["sort_ineffective"] = sort

        if type == AUTO_TYPE:
            return self._search_auto(
                keyword, page=page, feed_type=feed_type, sort=sort,
                page_type=page_type, page_param=page_param, raw=extra_raw,
            )

        rows = self._search_rows(
            keyword, page=page, type_=type, feed_type=feed_type,
            sort=sort, page_type=page_type, page_param=page_param,
        )
        extra_raw["type"] = type
        return self._build_search_page(keyword, rows, page, type, extra_raw)

    def _search_rows(
        self,
        keyword: str,
        page: int = 1,
        type_: str = "apk",
        feed_type: str = "all",
        sort: str = "default",
        page_type: str = "",
        page_param: str = "",
    ) -> List[Dict[str, Any]]:
        params = {
            "type": type_,
            "feedType": feed_type,
            "sort": sort,
            "searchValue": keyword,
            "pageType": page_type,
            "pageParam": page_param,
            "page": page,
        }
        return self._get("/v6/search", params).get("data") or []

    def _build_search_page(
        self,
        keyword: str,
        rows: List[Dict[str, Any]],
        page: int,
        type_: str,
        raw: Dict[str, Any],
    ) -> SearchPage:
        """把一批行包成 SearchPage。

        has_more 只看「这一页有没有东西」：酷安的空页就是空 data，不会给你信号说
        「后面还有但被拦了」。以前按「末条有没有 id」判断，遇到 user/dyh 这类
        行里没有 id 的池就会谎报 has_more=False（实测 user 第 1 页说没了，
        实际 2/3/4 页各有 20 条全新）。
        """
        items = [self._to_item(r) for r in rows]
        out = dict(raw)
        out["count"] = len(items)
        total = _query_total(rows)
        if total is not None:
            out["query_total"] = total
        return SearchPage(
            items=items,
            page=page,
            has_more=bool(items),
            cursor=None,  # 游标翻页不成立，见 last_item 说明
            total=total,
            raw=out,
        )

    def _search_auto(
        self,
        keyword: str,
        page: int = 1,
        feed_type: str = "all",
        sort: str = "default",
        page_type: str = "",
        page_param: str = "",
        raw: Optional[Dict[str, Any]] = None,
    ) -> SearchPage:
        """apk + game 双池合并。任一池报错不影响另一池，两个都挂了才如实抛出。

        game 池有个坑：它对**任何**关键词都会返回一堆游戏（搜「微信」回「英雄联盟手游」，
        搜「银行」回「疯狂动物园」）。所以 game 池只在一行都没真命中时才整个丢掉，
        否则 auto 模式会把一堆无关游戏塞进应用搜索结果里。
        判定用 _relevance > 0，也就是关键词出现在标题/别名/包名里（含包名，
        所以直接搜 com.xxx.yyy 照样能把游戏捞出来）。
        """
        merged: List[Item] = []
        seen = set()
        pools: Dict[str, Any] = {}
        errors: Dict[str, str] = {}

        for pool in ("apk", "game"):
            try:
                rows = self._search_rows(
                    keyword, page=page, type_=pool, feed_type=feed_type,
                    sort=sort, page_type=page_type, page_param=page_param,
                )
            except HiddenApiError as exc:
                errors[pool] = "%s: %s" % (type(exc).__name__, exc)
                continue
            items = [self._to_item(r) for r in rows]
            hits = sum(1 for it in items if _relevance(it, keyword) > 0)
            pools[pool] = {
                "count": len(items),
                "total": _query_total(rows),
                "matched": hits,
            }
            if not items:
                pools[pool]["skipped"] = "empty_page"
                continue
            # 整池丢掉只在**第 1 页**判定。第 1 页一条都不沾边，说明这个池对这个词
            # 纯是噪音（搜「微信」game 池全给英雄联盟手游、王者荣耀）。
            # 第 2 页往后不判：实测搜「微信」第 2 页服务端给的是滴答清单、拼多多、
            # 百度地图，命中 0 —— 但池本身还有 1000 多条，那是相关性衰减，不是池作废。
            if page <= 1 and not hits:
                pools[pool]["skipped"] = "no_match"
                continue
            for it in items:
                ex = it.extra or {}
                key = ex.get("apkname") or ex.get("packageName") or it.url
                if key in seen:
                    continue
                seen.add(key)
                merged.append(it)

        if errors and len(errors) == 2:
            raise HiddenApiError(
                "apk 和 game 两个池都失败了：%s" % "; ".join(errors.values()),
                platform=self.name,
            )

        # 只把真正报过总数的池加起来：全是 0 时也要保留 0，不能再用 `or None`
        # 把「服务端明确报 0」归一成「没提供总数」。
        totals = [p.get("total") for p in pools.values() if p.get("total") is not None]
        merged.sort(key=lambda it: _relevance(it, keyword), reverse=True)
        out = dict(raw or {})
        out["type"] = AUTO_TYPE
        out["pools"] = pools
        if errors:
            out["pool_errors"] = errors
        out["count"] = len(merged)
        return SearchPage(
            items=merged,
            page=page,
            # has_more 看「服务端本页还有没有东西」，不是「本页有几条沾边」：
            # 沾边的那是过滤，不是没数据。翻到第 2 页时 apk 池整页都是噪音
            # （搜「微信」第 2 页给滴答清单、拼多多），按沾边算会谎报「没下一页了」。
            has_more=any(p.get("count") for p in pools.values()),
            cursor=None,
            # total 无条件把两池相加，不做「本页丢没丢」的加减 —— 否则同一个词
            # 第 1 页给 13、第 2 页给 28，纯属自找困惑。它是「服务端匹配到多少条」
            # 的参考值，跟筛掉多少噪音无关。
            total=sum(totals) if totals else None,
            raw=out,
        )

    def suggest(self, keyword: str, **kw: Any) -> List[str]:
        """搜索联想词（21 条）。做关键词扩展时很好用：搜「微」能拿到「微信」「微店」等。"""
        j = self._get("/v6/search/suggestSearchWordsNew", {"searchValue": keyword})
        return [x.get("suggestWord") or x.get("title") or "" for x in (j.get("data") or [])]

    def hot_search(self, **kw: Any) -> List[Dict[str, Any]]:
        """搜索页的热门卡片（+ 热搜词实体）。返回 [{entityTemplate, entities:[...]}]"""
        return self._rows("/v6/search/hotSearch")

    # ------------------------------------------------------------------ 应用
    def detail(self, id_: str, **kw: Any) -> Dict[str, Any]:
        """应用/游戏详情：/v6/apk/detail?id=com.tencent.mm（168+ 字段：签名 md5/sha1、权限、更新日志）

        ⚠ 返回的是**原始响应 dict**，真正的字段在 `resp["data"]` 里。游戏也能查，
        详情里 apkTypeName='游戏'、url='/game/<包名>'。写 `d["data"]["title"]` 才对；
        写成 `d.title` 会 AttributeError。
        """
        return self._get("/v6/apk/detail", {"id": id_})

    def rank_list(self, page: int = 1, catid: Optional[int] = None, **kw: Any) -> SearchPage:
        """排行榜（不传 catid = 总榜）。p2 首条实测为「拼多多」"""
        p: Dict[str, Any] = {"page": page}
        if catid is not None:
            p["catid"] = catid
        return self._page(self._rows("/v6/apk/rankList", p), page, kind="rank")

    def hot_list(self, page: int = 1, **kw: Any) -> SearchPage:
        """热门应用榜（按 hotlabel/下载量）"""
        return self._page(self._rows("/v6/apk/hotList", {"page": page}), page, kind="hot")

    def comments(
        self, id_: str, page: int = 1, last_item: Optional[str] = None, **kw: Any
    ) -> SearchPage:
        """应用评论（20 条/页）。id_ 用包名，也可用数字 apk id。

        翻页只用 page=。last_item 与搜索同病：服务端直接丢弃，传了返回结果不变。
        """
        p = {
            "id": id_,
            "page": page,
            "discussMode": "0",
            "feedType": "all",
            "blockStatus": "0",
            "fromFeedAuthor": "0",
        }
        if last_item:
            p["lastItem"] = last_item
        return self._page(self._rows("/v6/apk/commentList", p), page, kind="comment")

    def categories(self, **kw: Any) -> List[Dict[str, Any]]:
        """36 个应用分类，带 rowscount 与 tagList（如「系统工具」1423 款）"""
        return self._rows("/v6/apk/categoryList")

    # ------------------------------------------------------------------ 用户
    def user_profile(self, uid: str, **kw: Any) -> Dict[str, Any]:
        """用户主页信息。uid 是数字字符串（搜索结果 type=user 的 extra['uid']）。"""
        return self._get("/v6/user/profile", {"uid": uid})

    def user_feeds(self, uid: str, page: int = 1, **kw: Any) -> SearchPage:
        """用户动态流（16 条/页，含 likenum/commentnum/replyRows）"""
        return self._page(self._rows("/v6/user/feedList", {"uid": uid, "page": page}), page, kind="feed")

    def user_follows(self, uid: str, page: int = 1, **kw: Any) -> SearchPage:
        """某人关注了谁（20 条/页）。"""
        return self._page(self._rows("/v6/user/followList", {"uid": uid, "page": page}), page, kind="follow")

    def user_fans(self, uid: str, page: int = 1, **kw: Any) -> SearchPage:
        """某人的粉丝列表（20 条/页）。"""
        return self._page(self._rows("/v6/user/fansList", {"uid": uid, "page": page}), page, kind="fans")

    # ------------------------------------------------------------------ 话题
    def tag_list(self, page: int = 1, **kw: Any) -> SearchPage:
        """话题广场（20 条/页，含 commentnum/follownum/hot_num）"""
        return self._page(self._rows("/v6/topic/tagList", {"page": page}), page, kind="tag")

    def tag_detail(self, tag: str, **kw: Any) -> Dict[str, Any]:
        """话题详情。**参数是标签文字，不是数字 id**（传数字回 -5 话题不存在）"""
        return self._get("/v6/topic/tagDetail", {"tag": tag})

    def tag_feeds(self, tag: str, page: int = 1, **kw: Any) -> SearchPage:
        """话题下的动态（22 条/页）。同样用标签文字，不是 id"""
        return self._page(self._rows("/v6/topic/tagFeedList", {"tag": tag, "page": page}), page, kind="tagfeed")

    # ------------------------------------------------------------------ 首页 / 互动
    def init_feed(self, **kw: Any) -> List[Dict[str, Any]]:
        """首页卡片流（6 张 card，每张带 entities）。返回原始 list"""
        return self._rows("/v6/main/init", {"installCheck": "0"})

    def feed_likes(self, id_: str, page: int = 1, **kw: Any) -> SearchPage:
        """动态的点赞用户列表（游客可打）。动态正文/回复列表游客打不了，见下"""
        return self._page(self._rows("/v6/feed/likeList", {"id": id_, "page": page}), page, kind="likelist")

    def feed_detail(self, id_: str, **kw: Any) -> Dict[str, Any]:
        raise NotSupported(
            "单条动态正文打不了：/v6/feed/detail 对游客返回「当前访问需要验证码」"
            "（HTTP 200、无 data）。这不是签名问题 —— 同样的头打 /v6/apk/detail、"
            "/v6/user/feedList 全通，服务端对「动态正文」单独加了风控。",
            platform=self.name,
            hint="user_feeds(uid) 返回的每条动态自带完整 message 正文",
        )

    def feed_replies(self, id_: str, page: int = 1, **kw: Any) -> SearchPage:
        raise NotSupported(
            "动态回复打不了：/v6/feed/replyList 与 feed_detail 同源风控（需要验证码）。",
            platform=self.name,
            hint="comments(包名) 能拿到应用级评论，那条路是通的",
        )

    # ------------------------------------------------------------------ item
    @staticmethod
    def _to_item(r: Dict[str, Any]) -> Item:
        et = r.get("entityType") or ""
        if et == "apk":
            # 游戏详情页在 /game/ 下，应用在 /apk/ 下。服务端已经把正确 path 放在
            # url / apkUrl 字段里，别再自己拼 —— 以前写死 /apk/ 会让每个游戏链接都 404。
            path = r.get("url") or r.get("apkUrl")
            if path:
                url = "https://www.coolapk.com%s" % path
            else:
                kind = "game" if r.get("apkTypeName") == "游戏" else "apk"
                url = "https://www.coolapk.com/%s/%s" % (
                    kind, r.get("apkname") or r.get("id"),
                )
            return Item(
                title=r.get("title") or "",
                subtitle="%s  %s" % (r.get("apkversionname") or "", r.get("developername") or ""),
                url=url,
                image=r.get("logo") or "",
                author=r.get("developername") or "",
                extra={
                    "apkname": r.get("apkname"),
                    "packageName": r.get("packageName") or r.get("apkname"),
                    "version": r.get("apkversionname"),
                    "size": r.get("apksize"),
                    "downloads": r.get("downnum"),
                    "md5": r.get("apkmd5"),
                    "id": r.get("id"),
                    "score": r.get("score"),
                    # 酷安官方别名字段：搜「B站」能命中「哔哩哔哩」全靠它（shortTags 含 "b站"）
                    "shortTags": r.get("shortTags"),
                    "apkTypeName": r.get("apkTypeName"),
                    "catName": r.get("catName"),
                    "path": path or "",
                },
                raw=r,
            )
        if et == "user":
            return Item(
                title=r.get("username") or "",
                subtitle=r.get("bio") or "",
                url="https://www.coolapk.com/u/%s" % (r.get("uid") or ""),
                image=r.get("userAvatar") or "",
                author=r.get("username") or "",
                extra={"uid": r.get("uid"), "fans": r.get("fans"), "verify": r.get("verify_status")},
                raw=r,
            )
        if et == "feedTag" or r.get("tag_type") is not None:
            return Item(
                title=r.get("title") or "",
                subtitle=(r.get("description") or "")[:100],
                url="https://www.coolapk.com/t/%s" % (r.get("title") or ""),
                image=r.get("logo") or "",
                author="",
                extra={
                    "tag": r.get("title"),
                    "commentnum": r.get("commentnum"),
                    "follownum": r.get("follownum"),
                    "hot": r.get("hot_num"),
                },
                raw=r,
            )
        # feed / comment / dyh / card 兜底
        return Item(
            title=(r.get("message_title") or r.get("title") or r.get("message") or "")[:120],
            subtitle=(r.get("message") or "")[:120],
            url="https://www.coolapk.com/feed/%s" % (r.get("id") or ""),
            image=r.get("pic") or r.get("tpic") or "",
            author=(r.get("username") or ""),
            extra={
                "id": r.get("id"),
                "entityType": et,
                "likes": r.get("likenum"),
                "comments": r.get("commentnum"),
                "dateline": r.get("dateline"),
            },
            raw=r,
        )

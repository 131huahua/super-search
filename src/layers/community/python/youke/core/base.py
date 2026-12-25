# -*- coding: utf-8 -*-
"""适配器基类与数据结构。

设计目标：不同平台返回结构天差地别，但对外只暴露一种 SearchPage。
写一个新平台只需实现 BaseAdapter.search()，其余（CLI、JSON 输出、翻页）全部白嫖。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from .errors import NotSupported
from .http import HttpClient


#: 适配器分级。stable = 装上就能用；experimental = 有登录墙/签名门槛，默认不加载
TIER_STABLE = "stable"
TIER_EXPERIMENTAL = "experimental"


@dataclass
class Item:
    """一条搜索结果，字段刻意做得宽，缺的留 None。"""

    title: str = ""
    subtitle: str = ""
    url: str = ""
    image: str = ""
    author: str = ""
    extra: Dict[str, Any] = field(default_factory=dict)
    raw: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self, with_raw: bool = False) -> Dict[str, Any]:
        out = {
            "title": self.title,
            "subtitle": self.subtitle,
            "url": self.url,
            "image": self.image,
            "author": self.author,
            "extra": self.extra,
        }
        if with_raw:
            out["raw"] = self.raw
        return out


@dataclass
class SearchPage:
    items: List[Item] = field(default_factory=list)
    page: int = 1
    has_more: bool = False
    cursor: Optional[str] = None  # 传给下一页的游标（各平台语义不同）
    total: Optional[int] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    def __len__(self) -> int:
        return len(self.items)

    def to_dict(self, with_raw: bool = False) -> Dict[str, Any]:
        return {
            "page": self.page,
            "has_more": self.has_more,
            "cursor": self.cursor,
            "total": self.total,
            "count": len(self.items),
            "items": [i.to_dict(with_raw) for i in self.items],
        }


class BaseAdapter:
    """所有平台适配器的父类。

    子类必须设置 name / home，并实现 search()。
    """

    name: str = ""
    home: str = ""
    needs_login: bool = False
    note: str = ""

    def __init__(self, http: Optional[HttpClient] = None, cookie: str = "", **opts: Any):
        self.http = http or HttpClient()
        # 没显式给 cookie 时，退回到 HttpClient 上可能挂着的 cookie_header
        self.cookie = cookie or getattr(http, "cookie_header", "") or ""
        self.opts = opts

    # 子类实现 ---------------------------------------------------------------
    def search(self, keyword: str, page: int = 1, **kw: Any) -> SearchPage:
        raise NotSupported("search() 未实现", platform=self.name)

    # 可选能力 ---------------------------------------------------------------
    def detail(self, id_: str, **kw: Any) -> Dict[str, Any]:
        raise NotSupported("不支持 detail()", platform=self.name)

    def suggest(self, keyword: str, **kw: Any) -> List[str]:
        raise NotSupported("不支持 suggest()", platform=self.name)


    # 便利方法（不用各平台重复实现）---------------------------------------
    def iter_search(self, keyword: str, pages: int = 3, **kw: Any):
        """跨页迭代搜索结果的生成器，自动处理两种翻页方式。

             for it in api.iter_search("微信", pages=5, type="apk"):
                 print(it.title)

        输入：关键词、最多翻几页、透传给适配器 search() 的额外参数（不能带 page）；
        输出：逐条 yield 去重后的 Item；适配器自己抛的异常（登录墙、风控）原样冒泡。

        翻页游标的两种流派它都认：
          * 酷安 /v6/search 用 page=1,2,3...            -> 每次显式传 page=i+1
          * 带游标的平台返回 page.cursor / last_item    -> 下一页带上次游标
        """
        # page 由本函数接管；调用方误传 page 时先剔除，否则下面显式 page=1
        # 会触发 TypeError: got multiple values for keyword argument 'page'。
        kw = dict(kw)
        kw.pop("page", None)
        seen = set()
        cursor = kw.get("last_item")
        for i in range(max(1, pages)):
            if i == 0:
                page = self.search(keyword, page=1, **kw)
            elif cursor:
                kw2 = dict(kw)
                kw2["last_item"] = cursor
                page = self.search(keyword, page=i + 1, **kw2)
            else:
                page = self.search(keyword, page=i + 1, **kw)
            if not page.items:
                return
            for it in page.items:
                key = it.url or it.title
                if key in seen:  # 有的平台翻页会回吐重复条目
                    continue
                seen.add(key)
                yield it
            if not page.has_more:
                return
            cursor = page.cursor or kw.get("last_item")

    def __repr__(self) -> str:
        return "<%s %s>" % (type(self).__name__, self.name)

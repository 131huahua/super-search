# -*- coding: utf-8 -*-
"""适配器与读取层测试（不联网，全部用假数据/注入函数）。"""

import pytest

from community_search import adapters
from community_search.adapters import (
    AdapterError,
    ReadError,
    host_in_scope,
    read_url,
    search_hackernews,
    search_level1techs,
    search_site_via_hub,
    search_stackexchange,
)


class FakeHub:
    """假 8787 客户端：记录调用并返回预设结果。"""

    def __init__(self, results=None, pages=None):
        self.results = results or []
        self.pages = pages or {}
        self.search_queries = []
        self.fetch_urls = []

    def search(self, query, max_results=10):
        self.search_queries.append(query)
        return {"results": self.results}

    def fetch(self, url):
        self.fetch_urls.append(url)
        page = self.pages.get(url)
        if isinstance(page, Exception):
            raise page
        return page or {"url": url, "title": "", "text": "", "links": [], "via": "readability"}


def test_host_in_scope_matches_domain_and_subdomain():
    """域名匹配：主域、子域算范围内；别的站和前缀伪装不算。"""
    assert host_in_scope("https://www.right.com.cn/forum/thread-1.html", ["right.com.cn"])
    assert host_in_scope("https://right.com.cn/x", ["right.com.cn"])
    assert not host_in_scope("https://evilright.com.cn/x", ["right.com.cn"])
    assert not host_in_scope("https://example.com/?u=right.com.cn", ["right.com.cn"])
    assert not host_in_scope("not a url", ["right.com.cn"])


def test_site_search_query_has_site_and_filters_out_of_scope():
    """site: 必须写进查询词；域外结果必须被过滤掉（实测引擎可能忽略 site:）。"""
    hub = FakeHub(
        results=[
            {"title": "恩山帖子", "url": "https://www.right.com.cn/forum/thread-1-1.html", "snippet": "内容"},
            {"title": "域外结果", "url": "https://example.com/thread-2", "snippet": "不该出现"},
            {"title": "重复", "url": "https://www.right.com.cn/forum/thread-1-1.html", "snippet": "重复"},
        ]
    )
    rows = search_site_via_hub(hub, "小米13", ["right.com.cn"], 5)
    assert hub.search_queries == ["小米13 site:right.com.cn"]
    assert [r["url"] for r in rows] == ["https://www.right.com.cn/forum/thread-1-1.html"]
    assert rows[0]["title"] == "恩山帖子"


def test_site_search_respects_limit():
    """限制条数生效。"""
    hub = FakeHub(
        results=[
            {"title": f"t{i}", "url": f"https://right.com.cn/t/{i}"} for i in range(5)
        ]
    )
    rows = search_site_via_hub(hub, "小米13", ["right.com.cn"], 2)
    assert len(rows) == 2


def test_hackernews_adapter_normalizes_hits():
    """HN Algolia 返回值归一化：拿 url 或回落到 item 链接。"""
    def get_json(url):
        assert "hn.algolia.com/api/v1/search" in url
        return {
            "hits": [
                {"objectID": "111", "title": "HyperOS review", "url": "https://example.org/a", "author": "alice", "points": 10},
                {"objectID": "222", "story_title": "Ask HN: 小米", "author": "bob", "story_text": "<p>hello</p>"},
            ]
        }

    rows = search_hackernews("hyperos", 5, get_json=get_json)
    assert rows == [
        {
            "title": "HyperOS review",
            "url": "https://example.org/a",
            "author": "alice",
            "snippet": None,
            "read_url": "https://news.ycombinator.com/item?id=111",
        }
    ]
    rows_cn = search_hackernews("小米", 5, get_json=get_json)
    assert rows_cn[0]["url"].endswith("id=222")
    assert rows_cn[0]["read_url"].endswith("id=222")
    assert rows_cn[0]["snippet"] == "hello"


def test_stackexchange_adapter_strips_body_html():
    """Stack Exchange API 带 body，HTML 要剥掉当摘要。"""
    def get_json(url):
        assert "api.stackexchange.com/2.3/search/advanced" in url
        assert "filter=withbody" in url
        return {
            "items": [
                {
                    "title": "HyperOS notification text",
                    "link": "https://stackoverflow.com/questions/1",
                    "owner": {"display_name": "carol"},
                    "body": "<p>Try <code>adb</code></p>",
                }
            ]
        }

    rows = search_stackexchange("hyperos", 5, get_json=get_json)
    assert rows == [
        {
            "title": "HyperOS notification text",
            "url": "https://stackoverflow.com/questions/1",
            "author": "carol",
            "snippet": "Try adb",
        }
    ]


def test_level1techs_adapter_joins_topics_and_posts():
    """Discourse 搜索：topics 和 posts 按 topic_id 关联并去重。"""
    def get_json(url):
        assert "forum.level1techs.com/search.json" in url
        return {
            "topics": [{"id": 10, "title": "ZRAM", "slug": "zram"}],
            "posts": [
                {"topic_id": 10, "username": "dave", "blurb": "zram stuff"},
                {"topic_id": 10, "username": "erin", "blurb": "dup"},
            ],
        }

    rows = search_level1techs("zram", 5, get_json=get_json)
    assert rows == [
        {
            "title": "ZRAM",
            "url": "https://forum.level1techs.com/t/zram/10",
            "author": "dave",
            "snippet": "zram stuff",
        }
    ]


def test_read_url_ok_and_scope_locked():
    """正文够长且无拦截特征 → 成功；域外 URL 直接拒绝。"""
    url = "https://www.52pojie.cn/thread-1-1.html"
    hub = FakeHub(pages={url: {"title": "帖子", "text": "正文" * 300, "via": "readability"}})
    platform = {"id": "wuaipojie", "domains": ["52pojie.cn"]}
    info = read_url(platform, url, hub)
    assert info["status"] == "ok"
    assert info["via"] == "web_fetch"
    assert info["chars"] == 600
    assert info["error"] is None

    with pytest.raises(ReadError) as excinfo:
        read_url(platform, "https://example.com/x", hub)
    assert "域名范围" in str(excinfo.value)


def test_read_url_detects_blocked_page_and_short_text():
    """拦截特征词和过短正文都要判失败，不能当成读到了。"""
    platform = {"id": "enshan", "domains": ["right.com.cn"]}
    blocked_url = "https://www.right.com.cn/forum/thread-1.html"
    hub = FakeHub(
        pages={
            blocked_url: {
                "title": "",
                "text": "请完成安全验证 拖动滑块验证 " + "字" * 1000,
                "via": "jina-reader",
            }
        }
    )
    with pytest.raises(ReadError) as excinfo:
        read_url(platform, blocked_url, hub)
    assert "拦截" in str(excinfo.value)

    short_url = "https://www.right.com.cn/forum/thread-2.html"
    hub2 = FakeHub(pages={short_url: {"title": "", "text": "太短", "via": "readability"}})
    with pytest.raises(ReadError) as excinfo2:
        read_url(platform, short_url, hub2)
    assert "过短" in str(excinfo2.value)


def test_level1techs_skips_invalid_topic_id():
    """topic id 不是数字时只跳过该 topic，不让整个平台报错。"""
    def get_json(url):
        return {
            "topics": [{"id": "bad", "title": "broken"}, {"id": 10, "title": "ZRAM", "slug": "zram"}],
            "posts": [{"topic_id": 10, "username": "dave", "blurb": "zram stuff"}],
        }

    rows = search_level1techs("zram", 5, get_json=get_json)
    assert len(rows) == 1
    assert rows[0]["url"] == "https://forum.level1techs.com/t/zram/10"

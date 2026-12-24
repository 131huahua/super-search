# -*- coding: utf-8 -*-
"""编排引擎测试：作用域、单平台降级、正文读取状态、跳过逻辑。"""

import pytest

from community_search.browser import BrowserError
from community_search.engine import search_community
from community_search.hub import HubError

LONG_TEXT = "正文内容。" * 200


class FakeHub:
    """假 8787：按查询里的 site: 域名给不同结果，按 URL 给不同抓取结果。"""

    def __init__(self, results_by_domain, pages, search_error=None):
        self.results_by_domain = results_by_domain
        self.pages = pages
        self.search_error = search_error
        self.search_queries = []

    def search(self, query, max_results=10):
        self.search_queries.append(query)
        if self.search_error:
            raise HubError(self.search_error)
        for domain, results in self.results_by_domain.items():
            if f"site:{domain}" in query:
                return {"results": results}
        return {"results": []}

    def fetch(self, url):
        page = self.pages.get(url)
        if isinstance(page, Exception):
            raise page
        return page or {"url": url, "title": "", "text": "", "links": [], "via": "readability"}


PLATFORMS = [
    {
        "id": "enshan",
        "name": "恩山无线论坛",
        "category": "数码/手机/路由",
        "domains": ["right.com.cn"],
        "search": {"method": "site"},
        "read": {"method": "web_fetch"},
    },
    {
        "id": "wuaipojie",
        "name": "吾爱破解",
        "category": "安全/逆向",
        "domains": ["52pojie.cn"],
        "search": {"method": "site"},
        "read": {"method": "web_fetch"},
    },
    {
        "id": "scriptcat",
        "name": "ScriptCat 脚本站",
        "category": "用户脚本/油猴",
        "domains": ["scriptcat.org"],
        "search": {"method": "browser"},
        "read": {"method": "web_fetch"},
    },
]


def test_scope_lock_and_per_platform_status():
    """点名恩山时只出现恩山；域外结果被过滤；读正文失败如实记录；其它平台不受影响。"""
    hub = FakeHub(
        results_by_domain={
            "right.com.cn": [
                {"title": "恩山帖", "url": "https://www.right.com.cn/forum/thread-1-1.html", "snippet": "s"},
                {"title": "域外", "url": "https://evil.example/thread", "snippet": "s"},
            ],
            "52pojie.cn": [
                {"title": "吾爱帖", "url": "https://www.52pojie.cn/thread-1-1.html", "snippet": "s"},
            ],
        },
        pages={
            "https://www.right.com.cn/forum/thread-1-1.html": {
                "title": "",
                "text": "请完成安全验证 拖动滑块验证",
                "via": "jina-reader",
            },
            "https://www.52pojie.cn/thread-1-1.html": {
                "title": "吾爱帖",
                "text": LONG_TEXT,
                "via": "readability",
            },
        },
    )
    result = search_community(
        "小米13",
        platform_ids=["enshan", "wuaipojie"],
        limit=5,
        read_top=3,
        hub=hub,
        platforms=PLATFORMS,
    )
    assert result["scope"] == ["enshan", "wuaipojie"]
    assert "scriptcat" not in result["platforms"]

    enshan = result["platforms"]["enshan"]
    assert enshan["ok"] is True
    assert enshan["count"] == 1  # 域外的被过滤掉
    assert all("right.com.cn" in r["url"] for r in enshan["results"])
    assert enshan["results"][0]["read"]["status"] == "failed"
    assert "拦截" in enshan["results"][0]["read"]["error"]

    wuaipojie = result["platforms"]["wuaipojie"]
    assert wuaipojie["ok"] is True
    assert wuaipojie["results"][0]["read"]["status"] == "ok"
    assert wuaipojie["results"][0]["read"]["via"] == "web_fetch"

    assert result["summary"]["read_ok"] == 1
    assert result["summary"]["read_failed"] == 1


def test_browser_method_uses_browser_search():
    """method=browser 的平台走注入的浏览器搜索函数，并标注 browser:ego。"""
    hub = FakeHub(results_by_domain={}, pages={})

    def fake_bsearch(platform, query, limit):
        return [{"title": "脚本A", "url": "https://scriptcat.org/zh-CN/script-show-page/1", "author": None, "snippet": None}]

    result = search_community(
        "脚本",
        platform_ids=["scriptcat"],
        limit=5,
        read_top=0,
        hub=hub,
        platforms=PLATFORMS,
        browser_search_fn=fake_bsearch,
    )
    block = result["platforms"]["scriptcat"]
    assert block["ok"] is True
    assert block["search_via"] == "browser:ego"
    assert block["count"] == 1


def test_browser_method_error_is_reported():
    """浏览器搜索失败时平台 ok=false 带原因，不抛异常。"""
    hub = FakeHub(results_by_domain={}, pages={})

    def boom(platform, query, limit):
        raise BrowserError("ego-browser 找不到")

    result = search_community(
        "脚本",
        platform_ids=["scriptcat"],
        hub=hub,
        platforms=PLATFORMS,
        browser_search_fn=boom,
    )
    block = result["platforms"]["scriptcat"]
    assert block["ok"] is False
    assert "ego-browser" in block["error"]
    assert block["results"] == []


def test_web_fetch_fail_falls_back_to_browser_read():
    """web_fetch 被拦且平台允许浏览器兜底时，自动用浏览器读正文并标注 via。"""
    platform = dict(PLATFORMS[0], browser_fallback=True, browser_read=["td.t_f"])
    hub = FakeHub(
        results_by_domain={
            "right.com.cn": [
                {"title": "恩山帖", "url": "https://www.right.com.cn/forum/thread-1-1.html"}
            ]
        },
        pages={
            "https://www.right.com.cn/forum/thread-1-1.html": {
                "title": "",
                "text": "请完成安全验证 拖动滑块验证",
                "via": "readability",
            }
        },
    )

    def fake_bread(plat, url):
        return {"status": "ok", "via": "browser:ego", "chars": 500, "title": "恩山帖", "excerpt": "正文"}

    result = search_community(
        "小米13",
        platform_ids=["enshan"],
        limit=5,
        read_top=1,
        hub=hub,
        platforms=[platform],
        browser_read_fn=fake_bread,
    )
    read = result["platforms"]["enshan"]["results"][0]["read"]
    assert read["status"] == "ok"
    assert read["via"] == "browser:ego"
    assert result["summary"]["read_ok"] == 1
    assert result["summary"]["read_failed"] == 0


def test_both_read_fail_records_both_reasons():
    """web_fetch 与浏览器都失败时，error 里保留两边原因。"""
    platform = dict(PLATFORMS[0], browser_fallback=True)
    hub = FakeHub(
        results_by_domain={
            "right.com.cn": [
                {"title": "恩山帖", "url": "https://www.right.com.cn/forum/thread-1-1.html"}
            ]
        },
        pages={
            "https://www.right.com.cn/forum/thread-1-1.html": {
                "title": "",
                "text": "请完成安全验证",
                "via": "readability",
            }
        },
    )

    def boom(plat, url):
        raise BrowserError("浏览器页面被拦截：滑动验证")

    result = search_community(
        "小米13",
        platform_ids=["enshan"],
        limit=5,
        read_top=1,
        hub=hub,
        platforms=[platform],
        browser_read_fn=boom,
    )
    read = result["platforms"]["enshan"]["results"][0]["read"]
    assert read["status"] == "failed"
    assert "web_fetch 失败" in read["error"]
    assert "浏览器失败" in read["error"]
    assert "滑动验证" in read["error"]
    assert result["summary"]["read_failed"] == 1


def test_live_flag_forces_browser_search_and_zero_result_falls_back():
    """live=True 强制浏览器搜索；live=False 且站点搜索 0 条时自动浏览器兜底。"""
    xhs_platform = {
        "id": "xiaohongshu",
        "name": "小红书",
        "category": "数码/手机/路由",
        "domains": ["xiaohongshu.com"],
        "search": {"method": "site", "browser_adapter": "xiaohongshu"},
        "read": {"method": "web_fetch"},
        "browser_fallback": True,
    }
    calls = []

    def fake_bsearch(platform, query, limit):
        calls.append(query)
        return [{"title": "笔记", "url": "https://www.xiaohongshu.com/explore/abc", "author": "a", "snippet": "5赞"}]

    hub = FakeHub(results_by_domain={}, pages={})
    # site 搜索 0 条 → 自动浏览器兜底
    r1 = search_community(
        "小米13",
        platform_ids=["xiaohongshu"],
        limit=3,
        read_top=0,
        hub=hub,
        platforms=[xhs_platform],
        browser_search_fn=fake_bsearch,
    )
    assert r1["platforms"]["xiaohongshu"]["search_via"] == "browser:fallback"
    assert r1["platforms"]["xiaohongshu"]["count"] == 1
    assert calls == ["小米13"]

    # live=True → 直接走浏览器，不调 hub 搜索
    hub2 = FakeHub(results_by_domain={}, pages={})
    r2 = search_community(
        "小米13",
        platform_ids=["xiaohongshu"],
        limit=3,
        read_top=0,
        live=True,
        hub=hub2,
        platforms=[xhs_platform],
        browser_search_fn=fake_bsearch,
    )
    assert r2["platforms"]["xiaohongshu"]["search_via"] == "browser:live"
    assert hub2.search_queries == []


def test_read_top_zero_skips_all_and_marks_reason():
    """read_top=0 时所有结果都不读，标记 skipped 且写清原因。"""
    hub = FakeHub(
        results_by_domain={
            "52pojie.cn": [
                {"title": "a", "url": "https://www.52pojie.cn/thread-1-1.html"},
                {"title": "b", "url": "https://www.52pojie.cn/thread-2-1.html"},
            ]
        },
        pages={"https://www.52pojie.cn/thread-1-1.html": {"title": "", "text": LONG_TEXT}},
    )
    result = search_community(
        "x", platform_ids=["wuaipojie"], limit=5, read_top=0, hub=hub, platforms=PLATFORMS
    )
    reads = [r["read"] for r in result["platforms"]["wuaipojie"]["results"]]
    assert [r["status"] for r in reads] == ["skipped", "skipped"]
    assert all("read_top" in (r["error"] or "") for r in reads)
    assert result["summary"]["read_ok"] == 0


def test_hub_failure_marks_platform_failed_without_crashing():
    """8787 挂了时平台 ok=false 带原因，不抛异常。"""
    hub = FakeHub({}, {}, search_error="8787 connection refused")
    result = search_community(
        "x", platform_ids=["enshan"], hub=hub, platforms=PLATFORMS
    )
    block = result["platforms"]["enshan"]
    assert block["ok"] is False
    assert "connection refused" in block["error"]
    assert result["summary"]["results_total"] == 0


def test_invalid_args_raise_value_error():
    """非法参数要拒绝：空查询、limit 越界。"""
    hub = FakeHub({}, {})
    with pytest.raises(ValueError):
        search_community("  ", hub=hub, platforms=PLATFORMS)
    with pytest.raises(ValueError):
        search_community("x", limit=0, hub=hub, platforms=PLATFORMS)
    with pytest.raises(ValueError):
        search_community("x", read_top=99, hub=hub, platforms=PLATFORMS)


def test_read_url_field_used_for_fetch_and_stripped(monkeypatch):
    """HN 这类外链候选：读取用 read_url（站内页），输出里不带 read_url 字段。"""
    import community_search.engine as eng

    platform = {
        "id": "hackernews",
        "name": "Hacker News",
        "category": "开发者/技术综合",
        "domains": ["news.ycombinator.com"],
        "search": {"method": "api", "adapter": "hackernews"},
        "read": {"method": "web_fetch"},
        "browser_fallback": False,
    }
    monkeypatch.setattr(
        eng,
        "search_platform",
        lambda plat, q, limit, hub, **kwargs: [
            {
                "title": "HyperOS",
                "url": "https://example.org/article",
                "author": None,
                "snippet": None,
                "read_url": "https://news.ycombinator.com/item?id=111",
            }
        ],
    )
    hub = FakeHub(
        {},
        pages={
            "https://news.ycombinator.com/item?id=111": {
                "title": "HyperOS",
                "text": LONG_TEXT,
                "via": "readability",
            }
        }
    )
    r = search_community(
        "hyperos", platform_ids=["hackernews"], limit=3, read_top=1, hub=hub, platforms=[platform]
    )
    item = r["platforms"]["hackernews"]["results"][0]
    assert item["url"] == "https://example.org/article"
    assert "read_url" not in item
    assert item["read"]["status"] == "ok"


def test_budget_exceeded_skips_read_with_reason(monkeypatch):
    """整体预算耗尽后不再读正文，条目跳过并写明预算原因。"""
    seq = iter([0.0, 0.0, 1000.0])

    def fake_mono():
        return next(seq)

    monkeypatch.setattr("community_search.engine.time.monotonic", fake_mono)
    hub = FakeHub(
        results_by_domain={
            "52pojie.cn": [{"title": "a", "url": "https://www.52pojie.cn/thread-1-1.html"}]
        },
        pages={"https://www.52pojie.cn/thread-1-1.html": {"title": "", "text": LONG_TEXT}},
    )
    r = search_community(
        "x",
        platform_ids=["wuaipojie"],
        limit=3,
        read_top=1,
        budget_s=10,
        hub=hub,
        platforms=[PLATFORMS[1]],
    )
    block = r["platforms"]["wuaipojie"]
    assert block["ok"] is True
    read = block["results"][0]["read"]
    assert read["status"] == "skipped"
    assert "时间预算" in read["error"]


def test_browser_read_stops_after_consecutive_failures():
    """同一平台浏览器兜底连续失败 2 次后，后续条目不再尝试浏览器。"""
    platform = dict(PLATFORMS[0], browser_fallback=True)
    urls = [f"https://www.right.com.cn/forum/thread-{i}-1.html" for i in range(3)]
    hub = FakeHub(
        results_by_domain={
            "right.com.cn": [{"title": f"t{i}", "url": u} for i, u in enumerate(urls)]
        },
        pages={u: {"title": "", "text": "请完成安全验证", "via": "readability"} for u in urls},
    )
    calls = []

    def failing_browser(plat, url):
        calls.append(url)
        raise BrowserError("浏览器被拦截")

    r = search_community(
        "x",
        platform_ids=["enshan"],
        limit=5,
        read_top=3,
        hub=hub,
        platforms=[platform],
        browser_read_fn=failing_browser,
    )
    assert len(calls) == 2
    reads = [x["read"] for x in r["platforms"]["enshan"]["results"]]
    assert all(x["status"] == "failed" for x in reads)
    assert "连续 2 次" in reads[2]["error"]
    assert r["summary"]["read_failed"] == 3


def test_explicit_actions_chain_and_metadata_are_used():
    """显式 actions 工具链优先于旧字段派生；输出带 kind/tier，方便上层按类型筛选。"""
    platform = {
        "id": "demo",
        "name": "Demo",
        "kind": "social",
        "tier": "experimental",
        "category": "测试",
        "domains": ["demo.example"],
        "search": {"method": "site"},
        "read": {"method": "web_fetch"},
        "actions": {
            "search": [
                {"method": "site"},
                {"method": "browser", "adapter": "demo", "role": "fallback"},
            ],
            "read": [{"method": "browser"}],
        },
    }
    hub = FakeHub(results_by_domain={}, pages={})

    def fake_bsearch(plat, query, limit):
        # 引擎应把步骤里的 adapter 注入 platform.search.browser_adapter 再调用
        assert (plat.get("search") or {}).get("browser_adapter") == "demo"
        return [{"title": "动态", "url": "https://demo.example/p/1", "author": "a", "snippet": "s"}]

    def fake_bread(plat, url):
        return {"status": "ok", "via": "browser:ego", "chars": 500, "title": "动态", "excerpt": "正文"}

    r = search_community(
        "x",
        platform_ids=["demo"],
        limit=3,
        read_top=1,
        hub=hub,
        platforms=[platform],
        browser_search_fn=fake_bsearch,
        browser_read_fn=fake_bread,
    )
    block = r["platforms"]["demo"]
    assert block["kind"] == "social"
    assert block["tier"] == "experimental"
    # site 返回 0 条 → 自动走工具链第二步 browser 兜底
    assert block["search_via"] == "browser:fallback"
    assert block["count"] == 1
    # read 工具链只写 browser：直接走注入的浏览器读取
    assert block["results"][0]["read"]["status"] == "ok"
    assert block["results"][0]["read"]["via"] == "browser:ego"


def test_browser_fallback_search_failure_marks_platform_not_ok():
    """站点搜索 0 条后浏览器兜底失败：平台 ok=false，不出现 ok=True+error 的矛盾状态。"""
    xhs = {
        "id": "xiaohongshu",
        "name": "小红书",
        "category": "数码/手机/路由",
        "domains": ["xiaohongshu.com"],
        "search": {"method": "site", "browser_adapter": "xiaohongshu"},
        "read": {"method": "web_fetch"},
        "browser_fallback": True,
    }
    hub = FakeHub(results_by_domain={}, pages={})

    def boom(platform, query, limit):
        raise BrowserError("小红书未登录")

    r = search_community(
        "小米13",
        platform_ids=["xiaohongshu"],
        hub=hub,
        platforms=[xhs],
        browser_search_fn=boom,
    )
    block = r["platforms"]["xiaohongshu"]
    assert block["ok"] is False
    assert "浏览器搜索兜底失败" in block["error"]
    assert "小红书未登录" in block["error"]
    assert block["results"] == []

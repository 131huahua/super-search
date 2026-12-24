# -*- coding: utf-8 -*-
"""阶段 3 测试：登录态三态、搜索方式、源开关/梯子开关、平台分类与结果清洗。"""

import pytest

from community_search.adapters import AdapterError, clean_text
from community_search.engine import search_community
from community_search.registry import load_platforms, platform_catalog

LONG_TEXT = "正文内容。" * 200


class FakeHub:
    """假 8787：按 site: 域名返回固定结果，按 URL 返回固定页面。"""

    def __init__(self, results=None, pages=None):
        self.results = results or []
        self.pages = pages or {}
        self.search_queries = []

    def search(self, query, max_results=10):
        self.search_queries.append(query)
        return {"results": self.results}

    def fetch(self, url):
        page = self.pages.get(url)
        if isinstance(page, Exception):
            raise page
        return page or {"url": url, "title": "", "text": LONG_TEXT, "links": [], "via": "readability"}


def mk(pid="demo", **extra):
    """构造一个最小平台 dict；默认 site 搜 + web_fetch 读。"""
    base = {
        "id": pid,
        "name": "演示平台",
        "kind": "community",
        "tier": "first",
        "category": "测试",
        "primary_category": "社区/问答",
        "tags": ["测试"],
        "region": "cn",
        "default_egress": "cn",
        "login_mode": "none",
        "domains": ["example.com"],
        "search": {"method": "site"},
        "read": {"method": "web_fetch"},
        "needs_login_in_browser": False,
        "browser_fallback": False,
    }
    base.update(extra)
    return base


def test_registry_taxonomy_and_catalog_fields():
    """55 个平台都补齐三态登录、主分类+多标签、地区与默认出口，源目录透出这些字段。"""
    platforms = load_platforms()
    assert len(platforms) == 55
    for p in platforms:
        assert p["login_mode"] in ("none", "optional", "required")
        assert p["primary_category"]
        assert isinstance(p["tags"], list) and p["tags"]
        assert p["region"] in ("cn", "global")
        assert p["default_egress"] in ("cn", "global")

    by_id = {item["id"]: item for item in platform_catalog(platforms)}
    # GitHub 既属开源/开发者，也带 AI 标签（允许重复方向）
    assert by_id["github"]["primary_category"] == "开发者/开源"
    assert "AI" in by_id["github"]["tags"]
    assert "开源" in by_id["github"]["tags"]
    assert by_id["github"]["default_egress"] == "global"
    # 小红书匿名可搜但可选登录
    assert by_id["xiaohongshu"]["login_mode"] == "required"
    assert by_id["linuxdo"]["login_mode"] == "optional"
    assert by_id["coolapk"]["login_mode"] == "none"
    assert by_id["hackernews"]["region"] == "global"
    assert by_id["linuxdo"]["region"] == "cn"


def test_default_login_is_anonymous_and_marks_mode():
    """默认 login=no：可选登录平台按原链匿名搜索，结果标注 login_mode/login_used。"""
    p = mk(
        "xhs",
        login_mode="optional",
        needs_login_in_browser=True,
        browser_fallback=True,
        actions={
            "search": [
                {"method": "site"},
                {"method": "browser", "adapter": "xhs_demo", "role": "fallback"},
            ],
            "read": [{"method": "web_fetch"}],
        },
    )
    browser_calls = []
    hub = FakeHub(results=[{"title": "T", "url": "https://example.com/a", "snippet": "s"}])
    res = search_community(
        "评测",
        platform_ids=["xhs"],
        read_top=0,
        hub=hub,
        platforms=[p],
        browser_search_fn=lambda platform, q, limit: browser_calls.append(platform["id"]) or [],
    )
    block = res["platforms"]["xhs"]
    assert block["ok"] is True
    assert browser_calls == []  # 默认不登录，不会主动走浏览器登录搜索
    assert block["search_via"] == "web_search:site"
    assert block["login_mode"] == "optional"
    assert block["login_used"] is False
    assert block["login_fallback"] is None


def test_login_yes_optional_prefers_browser_and_marks_used():
    """login=yes 且平台可选登录：浏览器搜索提前并用登录态，结果标 login_used=True。"""
    p = mk(
        "xhs",
        login_mode="optional",
        needs_login_in_browser=True,
        browser_fallback=True,
        actions={
            "search": [
                {"method": "site"},
                {"method": "browser", "adapter": "xhs_demo", "role": "fallback"},
            ],
            "read": [{"method": "web_fetch"}],
        },
    )
    calls = []

    def fake_browser(platform, q, limit):
        calls.append(platform["id"])
        return [{"title": "B", "url": "https://example.com/b", "snippet": "b"}]

    hub = FakeHub(results=[{"title": "S", "url": "https://example.com/s", "snippet": "s"}])
    res = search_community(
        "评测",
        platform_ids=["xhs"],
        read_top=0,
        hub=hub,
        platforms=[p],
        login="yes",
        browser_search_fn=fake_browser,
    )
    block = res["platforms"]["xhs"]
    assert block["ok"] is True
    assert calls == ["xhs"]
    assert block["login_used"] is True
    assert block["search_via"] == "browser:live"


def test_login_yes_optional_login_failure_falls_back_to_anonymous():
    """可选登录平台 browser 报未登录时，自动回退后面的匿名步骤并写明原因。"""
    p = mk(
        "xhs",
        login_mode="optional",
        needs_login_in_browser=True,
        browser_fallback=True,
        actions={
            "search": [
                {"method": "site"},
                {"method": "browser", "adapter": "xhs_demo", "role": "fallback"},
            ],
            "read": [{"method": "web_fetch"}],
        },
    )

    def failing_browser(platform, q, limit):
        raise AdapterError("小红书未登录：先在 ego lite 里打开 xiaohongshu.com 登录一次")

    hub = FakeHub(results=[{"title": "S", "url": "https://example.com/s", "snippet": "s"}])
    res = search_community(
        "评测",
        platform_ids=["xhs"],
        read_top=0,
        hub=hub,
        platforms=[p],
        login="yes",
        browser_search_fn=failing_browser,
    )
    block = res["platforms"]["xhs"]
    assert block["ok"] is True
    assert block["search_via"] == "web_search:site"
    assert block["login_used"] is False
    assert "登录态不可用" in (block["login_fallback"] or "")


def test_required_login_platform_blocks_anonymous_and_works_with_login():
    """必须登录的平台：login=no 直接说明需要登录；login=yes 走浏览器搜索成功。"""
    p = mk(
        "req",
        login_mode="required",
        needs_login_in_browser=True,
        search={"method": "browser", "browser_adapter": "req_demo"},
        read={"method": "web_fetch"},
    )
    hub = FakeHub()
    anon = search_community("x", platform_ids=["req"], read_top=0, hub=hub, platforms=[p])
    block = anon["platforms"]["req"]
    assert block["ok"] is False
    assert "需要登录态" in block["error"]

    logged = search_community(
        "x",
        platform_ids=["req"],
        read_top=0,
        hub=hub,
        platforms=[p],
        login="yes",
        browser_search_fn=lambda platform, q, limit: [
            {"title": "R", "url": "https://example.com/r", "snippet": "r"}
        ],
    )
    b2 = logged["platforms"]["req"]
    assert b2["ok"] is True
    assert b2["login_used"] is True


def test_search_method_direct_and_browser_filter_chains():
    """search_method=direct 只用非浏览器步骤；browser 只用浏览器步骤。"""
    p = mk(
        "dual",
        browser_fallback=True,
        actions={
            "search": [
                {"method": "site"},
                {"method": "browser", "adapter": "dual_demo", "role": "fallback"},
            ],
            "read": [
                {"method": "web_fetch"},
                {"method": "browser", "role": "fallback"},
            ],
        },
    )
    seen = []

    def fake_browser(platform, q, limit):
        seen.append("browser")
        return [{"title": "B", "url": "https://example.com/b", "snippet": "b"}]

    hub = FakeHub(results=[{"title": "S", "url": "https://example.com/s", "snippet": "s"}])
    direct = search_community(
        "x",
        platform_ids=["dual"],
        read_top=0,
        hub=hub,
        platforms=[p],
        search_method="direct",
        browser_search_fn=fake_browser,
    )
    assert direct["platforms"]["dual"]["ok"] is True
    assert direct["platforms"]["dual"]["search_via"] == "web_search:site"
    assert seen == []

    browser = search_community(
        "x",
        platform_ids=["dual"],
        read_top=0,
        hub=hub,
        platforms=[p],
        search_method="browser",
        browser_search_fn=fake_browser,
    )
    assert browser["platforms"]["dual"]["ok"] is True
    assert seen == ["browser"]

    # site-only 平台强制 browser → 明确报错
    site_only = mk("siteonly")
    res = search_community(
        "x", platform_ids=["siteonly"], read_top=0, hub=hub, platforms=[site_only], search_method="browser"
    )
    assert res["platforms"]["siteonly"]["ok"] is False
    assert "浏览器搜索适配器" in res["platforms"]["siteonly"]["error"]


def test_disabled_platform_and_proxy_off_are_skipped_with_reason():
    """源开关关闭 / 梯子总开关关闭：对应平台不搜索并写明原因。"""
    cn = mk("cnp", default_egress="cn")
    global_p = mk("glb", region="global", default_egress="global")
    hub = FakeHub(results=[{"title": "T", "url": "https://example.com/a", "snippet": "s"}])

    disabled = search_community(
        "x",
        platform_ids=["cnp"],
        read_top=0,
        hub=hub,
        platforms=[cn],
        disabled_platforms=["cnp"],
    )
    assert disabled["platforms"]["cnp"]["ok"] is False
    assert "平台已禁用" in disabled["platforms"]["cnp"]["error"]
    assert hub.search_queries == []

    proxied = search_community(
        "x",
        platform_ids=["glb", "cnp"],
        read_top=0,
        hub=hub,
        platforms=[global_p, cn],
        proxy_off=True,
    )
    assert proxied["platforms"]["glb"]["ok"] is False
    assert "梯子总开关已关闭" in proxied["platforms"]["glb"]["error"]
    assert proxied["platforms"]["cnp"]["ok"] is True


def test_clean_text_strips_html_entities_zero_width_and_controls():
    raw = "  <b>你好</b>&amp;世界\u200b\u00a0  \n  第二行\x07  "
    out = clean_text(raw)
    assert out == "你好 &世界 第二行"
    assert clean_text(None) == ""
    cut = clean_text("第一句。第二句很长很长。第三句", max_chars=12)
    assert cut.endswith("…")
    assert "第一句。" in cut

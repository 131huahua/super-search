# -*- coding: utf-8 -*-
"""平台注册表与作用域解析测试。"""

import pytest

from community_search.registry import (
    RegistryError,
    load_platforms,
    platform_actions,
    platform_catalog,
    resolve_scope,
)


def test_load_platforms_has_55_platforms():
    """超聚合注册表应有 55 个平台（19 个默认池 + 36 个新增），id 不重复。"""
    platforms = load_platforms()
    assert len(platforms) == 55
    ids = [p["id"] for p in platforms]
    assert len(ids) == len(set(ids))
    assert {"coolapk", "enshan", "xiaohongshu", "linuxdo", "nodeseek", "xda", "reddit"} <= set(ids)
    # 新增的社交/视频/问答/主机社区平台必须在册，后续加平台只改 platforms.json。
    assert {
        "zhihu",
        "weibo",
        "douyin",
        "bilibili",
        "twitter",
        "juejin",
        "hostloc",
        "chiphell",
        "lowendtalk",
        "servethehome",
        "kanxue",
        # 第二批：国产社区/开发者/安全/财经/资讯 + 海外缺口源
        "tieba",
        "douban",
        "hupu",
        "smzdm",
        "sspai",
        "xueqiu",
        "nowcoder",
        "csdn",
        "cnblogs",
        "segmentfault",
        "oschina",
        "freebuf",
        "xz",
        "36kr",
        "ithome",
        "wechat",
        "toutiao",
        "kuaishou",
        "youtube",
        "tiktok",
        "github",
        "arxiv",
        "polymarket",
        "devto",
        "bluesky",
    } <= set(ids)


def test_resolve_scope_none_returns_default_pool_only():
    """不指定平台时只返回默认池（tier=first）；optional/experimental 必须点名。"""
    platforms = load_platforms()
    first_ids = [p["id"] for p in platforms if p.get("tier", "first") == "first"]
    assert len(first_ids) == 19
    assert [p["id"] for p in resolve_scope(None, platforms)] == first_ids
    assert [p["id"] for p in resolve_scope([], platforms)] == first_ids


def test_resolve_scope_explicit_can_pick_optional_and_experimental():
    """显式点名可选/实验性平台时仍能取到（作用域锁定只约束“没点名”的情况）。"""
    platforms = load_platforms()
    scope = resolve_scope(["douyin", "zhihu", "weibo"], platforms)
    assert [p["id"] for p in scope] == ["douyin", "zhihu", "weibo"]


def test_platform_actions_derived_from_legacy_fields():
    """旧字段派生：site+browser_adapter+fallback 得到 site→browser 工具链；read 按 fallback 追加浏览器。"""
    platforms = {p["id"]: p for p in load_platforms()}
    xhs = platform_actions(platforms["xiaohongshu"])
    assert [s["method"] for s in xhs["search"]] == ["site", "browser"]
    assert xhs["search"][1]["adapter"] == "xiaohongshu"
    assert xhs["search"][1]["role"] == "fallback"
    assert [s["method"] for s in xhs["read"]] == ["web_fetch", "browser"]

    plain = platform_actions(platforms["openuserjs"])
    assert plain["read"] == [{"method": "web_fetch"}]


def test_platform_actions_explicit_manifest_wins():
    """新平台显式写 actions 时原样生效，不被旧字段派生覆盖。"""
    platforms = {p["id"]: p for p in load_platforms()}
    actions = platform_actions(platforms["douyin"])
    assert [s["method"] for s in actions["search"]] == ["site"]
    assert [s["method"] for s in actions["read"]] == ["web_fetch", "browser"]


def test_platform_catalog_exposes_capabilities_and_tiers():
    """源目录要能告诉调用方：层级、kind、能力、动作链、是否需登录、是否默认池。"""
    catalog = platform_catalog(load_platforms())
    by_id = {item["id"]: item for item in catalog}
    douyin = by_id["douyin"]
    assert douyin["kind"] == "video"
    assert douyin["tier"] == "experimental"
    assert douyin["default_enabled"] is False
    assert douyin["needs_login"] is True
    assert douyin["capabilities"] == ["search", "read", "trending"]
    assert [s["method"] for s in douyin["actions"]["read"]] == ["web_fetch", "browser"]
    assert by_id["linuxdo"]["default_enabled"] is True
    # 热榜动作进入源目录能力（v2ex / HN / B站 / 抖音 / 头条）
    assert "trending" in by_id["v2ex"]["capabilities"]
    assert "trending" in by_id["hackernews"]["capabilities"]
    assert "trending" in by_id["douyin"]["capabilities"]
    # 掘金搜索升级为官方 API，不再走 site:
    assert by_id["juejin"]["actions"]["search"][0]["adapter"] == "juejin"


def test_load_platforms_rejects_bad_tier_and_empty_actions():
    """非法 tier 或空 actions 要在加载时报错，而不是运行时静默跳过。

    为什么不直接用 pytest 的 tmp_path：本机 Temp 目录有权限限制，pytest 建临时目录会 WinError 5；
    写到 tests 目录下的临时文件并在 finally 清理，测试不依赖外部临时目录权限。
    """
    import json
    from pathlib import Path

    base = {
        "id": "x",
        "name": "X",
        "tier": "first",
        "category": "测试",
        "domains": ["x.example"],
        "search": {"method": "site"},
        "read": {"method": "web_fetch"},
        "needs_login_in_browser": False,
    }
    temp = Path(__file__).with_name(".tmp_registry_validation.json")
    try:
        temp.write_text(json.dumps({"platforms": [{**base, "tier": "nope"}]}), encoding="utf-8")
        with pytest.raises(RegistryError):
            load_platforms(temp)

        temp.write_text(
            json.dumps({"platforms": [{**base, "actions": {"search": []}}]}), encoding="utf-8"
        )
        with pytest.raises(RegistryError):
            load_platforms(temp)

        # 漏写 tier 不能静默进默认池
        missing_tier = {k: v for k, v in base.items() if k != "tier"}
        temp.write_text(json.dumps({"platforms": [missing_tier]}), encoding="utf-8")
        with pytest.raises(RegistryError):
            load_platforms(temp)
    finally:
        temp.unlink(missing_ok=True)


def test_platform_actions_explicit_only_overrides_that_action():
    """显式 actions 只写 trending 时，search/read 仍从旧字段派生，不会退化成裸 web_fetch。"""
    platform = {
        "id": "future",
        "name": "Future",
        "tier": "experimental",
        "category": "测试",
        "domains": ["future.example"],
        "search": {"method": "site"},
        "read": {"method": "web_fetch"},
        "browser_fallback": True,
        "needs_login_in_browser": False,
        "actions": {"trending": [{"method": "api", "adapter": "future_trending"}]},
    }
    actions = platform_actions(platform)
    assert actions["trending"] == [{"method": "api", "adapter": "future_trending"}]
    assert [s["method"] for s in actions["search"]] == ["site"]
    assert [s["method"] for s in actions["read"]] == ["web_fetch", "browser"]


def test_resolve_scope_empty_default_pool_raises():
    """没有任何 first 级平台时不能返回空作用域，必须报注册表错误。"""
    only_optional = [
        {
            "id": "x",
            "name": "X",
            "tier": "optional",
            "category": "测试",
            "domains": ["x.example"],
            "search": {"method": "site"},
            "read": {"method": "web_fetch"},
            "needs_login_in_browser": False,
        }
    ]
    with pytest.raises(RegistryError):
        resolve_scope(None, only_optional)


def test_resolve_scope_locks_to_named_platform():
    """点名恩山时只返回恩山——作用域锁定的基础。"""
    platforms = load_platforms()
    scope = resolve_scope(["enshan"], platforms)
    assert [p["id"] for p in scope] == ["enshan"]


def test_resolve_scope_unknown_raises_not_silently_all():
    """未知平台 id 必须报错，不能悄悄退化成查全部。"""
    platforms = load_platforms()
    with pytest.raises(RegistryError) as excinfo:
        resolve_scope(["enshan", "nope"], platforms)
    assert "nope" in str(excinfo.value)


def test_resolve_scope_blank_id_raises_not_empty_scope():
    """空白平台 id 必须报错，不能解析成空作用域（与作用域锁定规则冲突）。"""
    platforms = load_platforms()
    with pytest.raises(RegistryError):
        resolve_scope([" "], platforms)

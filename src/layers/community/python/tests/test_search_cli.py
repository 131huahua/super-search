# -*- coding: utf-8 -*-
"""CLI 测试：参数校验、退出码、--json 输出干净。"""

import json

import search as cli


def _fake_result(ok=True):
    """构造一个最小结果，避免 CLI 测试真的去搜。"""
    return {
        "query": "小米13",
        "scope": ["enshan"],
        "fetched_at": "2026-12-17T21:00:00+08:00",
        "platforms": {
            "enshan": {
                "id": "enshan",
                "name": "恩山无线论坛",
                "category": "数码/手机/路由",
                "search_via": "web_search:site",
                "ok": ok,
                "count": 1 if ok else 0,
                "error": None if ok else "boom",
                "results": [
                    {
                        "title": "帖子",
                        "url": "https://www.right.com.cn/forum/thread-1-1.html",
                        "author": None,
                        "snippet": "摘要",
                        "read": {
                            "status": "failed",
                            "via": None,
                            "chars": 0,
                            "title": "",
                            "excerpt": None,
                            "error": "被拦截",
                        },
                    }
                ]
                if ok
                else [],
            }
        },
        "summary": {
            "platforms_total": 1,
            "platforms_with_results": 1 if ok else 0,
            "results_total": 1 if ok else 0,
            "read_ok": 0,
            "read_failed": 1 if ok else 0,
        },
    }


def test_cli_json_stdout_parses(monkeypatch, capsys):
    """--json 时 stdout 只有一个可解析的 JSON 对象。"""
    monkeypatch.setattr(cli, "search_community", lambda *a, **kw: _fake_result())
    code = cli.main(["小米13", "--platforms", "enshan", "--json", "--read-top", "1"])
    assert code == 0
    out = capsys.readouterr().out
    data = json.loads(out)
    assert data["query"] == "小米13"
    assert data["platforms"]["enshan"]["results"][0]["read"]["error"] == "被拦截"


def test_cli_returns_1_when_all_platforms_fail(monkeypatch):
    """所有平台 ok=false → 退出码 1。"""
    monkeypatch.setattr(cli, "search_community", lambda *a, **kw: _fake_result(ok=False))
    assert cli.main(["小米13", "--platforms", "enshan", "--json"]) == 1


def test_cli_unknown_platform_exit_2(capsys):
    """未知平台 id → 退出码 2，stderr 有提示，不启动搜索。"""
    code = cli.main(["小米13", "--platforms", "nope"])
    assert code == 2
    assert "未知平台" in capsys.readouterr().err


def test_cli_bad_limit_or_read_top_exit_2():
    """limit / read_top 越界 → 退出码 2。"""
    assert cli.main(["小米13", "--limit", "0"]) == 2
    assert cli.main(["小米13", "--limit", "31"]) == 2
    assert cli.main(["小米13", "--read-top", "11"]) == 2


def test_cli_human_output_contains_platform_and_read_status(monkeypatch, capsys):
    """不带 --json 时输出人类可读行，含平台名、条数与读取失败原因。"""
    monkeypatch.setattr(cli, "search_community", lambda *a, **kw: _fake_result())
    code = cli.main(["小米13", "--platforms", "enshan"])
    assert code == 0
    out = capsys.readouterr().out
    assert "恩山无线论坛" in out
    assert "读取失败" in out
    assert "被拦截" in out


def test_cli_registry_error_exit_1(monkeypatch, capsys):
    """platforms.json 坏了属于环境错误 → 退出码 1、stderr 写注册表错误（不是参数错误 2）。"""
    from community_search.registry import RegistryError

    def boom():
        raise RegistryError("坏掉的 platforms.json")

    monkeypatch.setattr(cli, "load_platforms", boom)
    assert cli.main(["小米13", "--json"]) == 1
    err = capsys.readouterr().err
    assert "注册表错误" in err


def test_cli_blank_platforms_exit_2(capsys):
    """--platforms 全是空白不能静默变成全部平台。"""
    assert cli.main(["小米13", "--platforms", " , "]) == 2
    assert "参数错误" in capsys.readouterr().err


def test_cli_human_shows_error_on_ok_branch(monkeypatch, capsys):
    """ok=true 但带 error（如兜底提示）也要在人类输出里显示，不能藏掉。"""
    res = _fake_result()
    res["platforms"]["enshan"]["error"] = "有警告"
    monkeypatch.setattr(cli, "search_community", lambda *a, **kw: res)
    assert cli.main(["小米13", "--platforms", "enshan"]) == 0
    assert "有警告" in capsys.readouterr().out


def test_cli_list_platforms_json_and_human(capsys):
    """--list-platforms 不搜索：JSON 用顶层 sources，含新增的抖音/微博/知乎与工具链。"""
    code = cli.main(["--list-platforms", "--json"])
    assert code == 0
    data = json.loads(capsys.readouterr().out)
    by_id = {p["id"]: p for p in data["sources"]}
    assert {"douyin", "weibo", "zhihu"} <= set(by_id)
    assert by_id["douyin"]["kind"] == "video"
    assert [s["method"] for s in by_id["douyin"]["actions"]["read"]] == ["web_fetch", "browser"]

    # 传 --platforms 时只列点名的那几个（作用域锁定同样适用于目录）
    code_filtered = cli.main(["--list-platforms", "--platforms", "douyin,zhihu", "--json"])
    assert code_filtered == 0
    filtered = json.loads(capsys.readouterr().out)
    assert [p["id"] for p in filtered["sources"]] == ["douyin", "zhihu"]

    code2 = cli.main(["--list-platforms"])
    assert code2 == 0
    human = capsys.readouterr().out
    assert "[experimental] douyin" in human
    assert "search=site" in human


def test_cli_missing_query_without_list_flag_exit_2(capsys):
    """不带 --list-platforms 又没给关键词 → 参数错误退出码 2。"""
    assert cli.main(["--json"]) == 2
    assert "缺少搜索关键词" in capsys.readouterr().err


def test_cli_trending_json_and_human(monkeypatch, capsys):
    """--trending 不要求搜索词；--json 输出热榜结构，人类输出带跨平台热点与源列表。"""
    fake = {
        "fetched_at": "2026-12-21T20:00:00+08:00",
        "query": None,
        "scope": ["v2ex"],
        "sources": {
            "v2ex": {
                "id": "v2ex", "name": "V2EX", "kind": "board", "ok": True, "count": 1,
                "error": None, "via": "v2ex_hot",
                "items": [{"rank": 1, "title": "示例热帖", "url": "https://www.v2ex.com/t/1", "hot_value": 12, "label": "技术"}],
            }
        },
        "topics": [{"title": "示例热点", "url": "https://example.com", "platform_count": 2, "score": 1.5, "mentions": [{"platform": "v2ex", "label": "V2EX", "rank": 1, "title": "示例热帖", "url": "", "hot_value": 12}]}],
        "summary": {"sources_total": 1, "sources_with_items": 1, "items_total": 1, "topics_total": 1},
    }
    monkeypatch.setattr(cli, "trending_community", lambda **kw: fake)
    assert cli.main(["--trending", "--json"]) == 0
    data = json.loads(capsys.readouterr().out)
    assert data["summary"]["items_total"] == 1
    assert cli.main(["--trending"]) == 0
    human = capsys.readouterr().out
    assert "跨平台热点" in human and "示例热帖" in human

    failed = {**fake, "sources": {"v2ex": {**fake["sources"]["v2ex"], "ok": False, "error": "boom", "items": [], "count": 0}}}
    monkeypatch.setattr(cli, "trending_community", lambda **kw: failed)
    assert cli.main(["--trending", "--json"]) == 1

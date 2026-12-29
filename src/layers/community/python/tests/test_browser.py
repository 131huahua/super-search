# -*- coding: utf-8 -*-
"""ego lite 浏览器模块测试（不真的开浏览器，用 monkeypatch 替换 run_ego_script）。"""

import json
from pathlib import Path

import pytest

from community_search import browser
from community_search.browser import (
    BrowserError,
    browser_read,
    browser_search_platform,
    ego_argv,
    parse_ego_json,
    unique_space,
)


def test_unique_space_is_unique_and_prefixed():
    """space 名唯一且带前缀。"""
    a = unique_space("xhs")
    b = unique_space("xhs")
    assert a != b
    assert a.startswith("community-xhs-")


def test_parse_ego_json_and_missing():
    """能从输出中取 EGOJSON；没有时抛 BrowserError 并带输出片段。"""
    payload = parse_ego_json("noise\nEGOJSON{\"ok\": true}\nlast\n")
    assert payload == {"ok": True}
    with pytest.raises(BrowserError) as excinfo:
        parse_ego_json("just noise")
    assert "ego 没有返回数据" in str(excinfo.value)


def test_ego_argv_missing_raises(monkeypatch):
    """找不到 ego-browser 时抛 BrowserError，信息含提示。"""
    monkeypatch.setattr(browser, "EGO_CANDIDATES", ())
    monkeypatch.setattr(browser.shutil, "which", lambda name: None)
    with pytest.raises(BrowserError) as excinfo:
        ego_argv()
    assert "找不到 ego-browser" in str(excinfo.value)


def test_generic_cli_path_walks_up_ancestors(monkeypatch):
    """通用浏览器 CLI 路径逐级向上查找，不依赖固定 parents[5] 层数。"""
    import tempfile

    with tempfile.TemporaryDirectory() as raw:
        root = Path(raw)
        cli = root / "dist" / "layers" / "browser" / "cli.js"
        cli.parent.mkdir(parents=True)
        cli.write_text("// cli", encoding="utf-8")
        nested = root / "deep" / "nested" / "community_search" / "browser.py"
        nested.parent.mkdir(parents=True)
        nested.write_text("", encoding="utf-8")
        monkeypatch.delenv("SUPER_SEARCH_BROWSER_CLI", raising=False)
        monkeypatch.setattr(browser, "__file__", str(nested))
        assert browser._generic_cli_path() == cli

        custom = root / "custom-cli.js"
        custom.write_text("// custom", encoding="utf-8")
        monkeypatch.setenv("SUPER_SEARCH_BROWSER_CLI", str(custom))
        assert browser._generic_cli_path() == custom


def test_browser_read_ok_payload(monkeypatch):
    """ego 返回 ok=true 时规整成与 web_fetch 同构的读取结果。"""
    monkeypatch.setattr(
        browser,
        "run_ego_script",
        lambda script, timeout_s=90: "EGOJSON"
        + json.dumps({"ok": True, "title": "帖子", "text": "正文内容" * 50, "blocked": None}),
    )
    info = browser_read({"id": "linuxdo", "domains": ["linux.do"], "browser_read": [".cooked"]}, "https://linux.do/t/topic/1")
    assert info["status"] == "ok"
    assert info["via"] == "browser:ego"
    assert info["chars"] == 200
    assert info["title"] == "帖子"
    assert info["error"] is None


def test_browser_read_blocked_and_short_raise(monkeypatch):
    """被拦截/正文过短要抛 BrowserError，不冒充成功。"""
    monkeypatch.setattr(
        browser,
        "run_ego_script",
        lambda script, timeout_s=90: "EGOJSON"
        + json.dumps({"ok": False, "error": "浏览器页面被拦截：滑动验证"}),
    )
    with pytest.raises(BrowserError) as excinfo:
        browser_read({"id": "enshan", "domains": ["right.com.cn"], "browser_read": ["td.t_f"]}, "https://www.right.com.cn/x")
    assert "滑动验证" in str(excinfo.value)


def test_browser_search_xiaohongshu_payload(monkeypatch):
    """小红书浏览器搜索结果归一化，未登录时抛带提示的错误。"""
    monkeypatch.setattr(
        browser,
        "run_ego_script",
        lambda script, timeout_s=90: "EGOJSON"
        + json.dumps(
            {
                "loginWall": False,
                "rows": [
                    {"title": "小米13 拍照", "href": "/explore/abc123", "author": "某人", "likes": "12"},
                    {"title": "重复", "href": "/explore/abc123", "author": "x", "likes": "1"},
                ],
            },
            ensure_ascii=False,
        ),
    )
    rows = browser_search_platform(
        {"id": "xiaohongshu", "search": {"browser_adapter": "xiaohongshu"}}, "小米13", 5
    )
    assert len(rows) == 1
    assert rows[0]["url"] == "https://www.xiaohongshu.com/explore/abc123"
    assert rows[0]["snippet"] == "12赞"

    monkeypatch.setattr(
        browser,
        "run_ego_script",
        lambda script, timeout_s=90: "EGOJSON" + json.dumps({"loginWall": True, "rows": []}),
    )
    with pytest.raises(BrowserError) as excinfo:
        browser_search_platform(
            {"id": "xiaohongshu", "search": {"browser_adapter": "xiaohongshu"}}, "小米13", 5
        )
    assert "未登录" in str(excinfo.value)


def test_browser_search_scriptcat_filters_hot_fallback(monkeypatch):
    """ScriptCat 搜无关词会退回热门脚本；不命中的必须被过滤掉。"""
    rows_payload = {
        "rows": [
            {"title": "ABC超星学习通网课助手", "href": "/zh-CN/script-show-page/2827"},
            {"title": "HyperOS 小工具", "href": "/zh-CN/script-show-page/9999"},
        ]
    }
    monkeypatch.setattr(
        browser,
        "run_ego_script",
        lambda script, timeout_s=90: "EGOJSON" + json.dumps(rows_payload, ensure_ascii=False),
    )
    rows = browser_search_platform(
        {"id": "scriptcat", "search": {"browser_adapter": "scriptcat"}}, "hyperos", 5
    )
    assert [r["title"] for r in rows] == ["HyperOS 小工具"]
    assert rows[0]["url"] == "https://scriptcat.org/zh-CN/script-show-page/9999"

    rows_none = browser_search_platform(
        {"id": "scriptcat", "search": {"browser_adapter": "scriptcat"}}, "小米13", 5
    )
    assert rows_none == []


def test_browser_read_rejects_out_of_scope_url():
    """浏览器兜底也必须过域名守卫：域外链接不能在已登录的 ego 里打开。"""
    with pytest.raises(BrowserError) as excinfo:
        browser_read(
            {"id": "enshan", "domains": ["right.com.cn"], "browser_read": ["td.t_f"]},
            "https://evil.example/x",
        )
    assert "域名范围" in str(excinfo.value)


def test_run_ego_script_timeout_kills_process_tree(monkeypatch):
    """超时要杀进程树（Windows 走 taskkill /T），而不是只杀直接子进程。"""
    import subprocess

    class FakeProc:
        pid = 4242
        returncode = None

        def __init__(self):
            self.calls = 0

        def communicate(self, input=None, timeout=None):
            self.calls += 1
            if self.calls == 1:
                raise subprocess.TimeoutExpired(cmd="ego", timeout=timeout)
            return (b"", b"")

    killed = []
    monkeypatch.setattr(browser, "ego_argv", lambda: ["ego-browser.exe"])
    monkeypatch.setattr(browser.subprocess, "Popen", lambda *a, **kw: FakeProc())
    monkeypatch.setattr(browser.os, "name", "nt")
    monkeypatch.setattr(
        browser.subprocess,
        "run",
        lambda cmd, **kw: killed.append(cmd),
    )
    with pytest.raises(BrowserError) as excinfo:
        browser.run_ego_script("console.log('x')", timeout_s=1)
    assert "超时" in str(excinfo.value)
    assert killed and "/T" in killed[0] and "4242" in killed[0]


def test_browser_js_parses_without_ego_syntax_errors():
    """生成的四段 JS 都包含 finally 式关闭（finish 在 try 外兜底），且中文只走数据通道。"""
    for template in (browser._READ_JS, browser._XHS_SEARCH_JS, browser._REDDIT_SEARCH_JS, browser._SCRIPTCAT_SEARCH_JS):
        assert "if (task)" in template
        assert "task.finish({ keep: [] })" in template
    script = browser._READ_JS.replace("__SPACE__", '"s"').replace("__URL__", '"https://a"')
    script = script.replace("__SELECTORS__", "[]").replace("__HARD_PATTERNS__", "[]").replace("__LOGIN_PATTERNS__", "[]").replace("__MIN_CHARS__", "100")
    assert script.isascii()
    # evaluate 只传一个参数对象（实测传两个时第二个是 undefined）
    assert "}, {\n    selectors: selectors," in script


def test_browser_read_rejects_out_of_scope_final_url(monkeypatch):
    """浏览器跳转到域外/内网地址时，读正文必须拒绝。"""
    monkeypatch.setattr(
        browser,
        "run_ego_script",
        lambda script, timeout_s=90: "EGOJSON"
        + json.dumps({"ok": True, "title": "x", "text": "正文" * 300, "url": "http://127.0.0.1/admin", "blocked": None}),
    )
    with pytest.raises(BrowserError) as excinfo:
        browser_read({"id": "linuxdo", "domains": ["linux.do"], "browser_read": [".cooked"]}, "https://linux.do/t/topic/1")
    assert "域名范围内" in str(excinfo.value)


def test_wait_challenge_helper_injected_into_all_ego_scripts():
    """四个 ego 脚本都注入 Cloudflare 等待函数，并在 goto 后调用它（纯 ASCII）。"""
    for template in (browser._READ_JS, browser._XHS_SEARCH_JS, browser._REDDIT_SEARCH_JS, browser._SCRIPTCAT_SEARCH_JS):
        rendered = browser._inject_wait(template)
        assert "__WAIT_CHALLENGE__" not in rendered
        assert "async function __waitChallenge(page, settleMs)" in rendered
        assert "await __waitChallenge(page," in rendered
        assert "waitForTimeout(3500)" not in rendered
        assert "25" in rendered or "25000" in rendered
        assert rendered.isascii()
    # 渲染真实读取脚本（替换全部数据占位符后）也应保持可注入且纯 ASCII
    script = browser._READ_JS.replace("__SPACE__", '"s"').replace("__URL__", '"https://a"')
    script = script.replace("__SELECTORS__", "[]").replace("__HARD_PATTERNS__", "[]").replace("__LOGIN_PATTERNS__", "[]").replace("__MIN_CHARS__", "100")
    script = browser._inject_wait(script)
    assert script.isascii()

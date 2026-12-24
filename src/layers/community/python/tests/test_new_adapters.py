# -*- coding: utf-8 -*-
"""第二批平台新适配器单测：掘金 / GitHub / arXiv / Polymarket（不联网）。"""

import pytest

from community_search.adapters import (
    AdapterError,
    ReadError,
    read_url,
    search_arxiv,
    search_github,
    search_juejin,
    search_polymarket,
)


def test_search_juejin_normalizes_and_filters():
    """掘金 API：取 article_info，命中的保留，未命中查询词的丢弃。"""
    def fake_get(url):
        assert "api.juejin.cn/search_api" in url
        return {
            "data": [
                {
                    "result_type": 2,
                    "result_model": {
                        "article_id": "7324",
                        "article_info": {"article_id": "7324", "title": "小米13 评测", "brief_content": "HyperOS 体验"},
                        "author_user_info": {"user_name": "作者A"},
                    },
                },
                {
                    "result_model": {
                        "article_info": {"article_id": "9999", "title": "无关文章", "brief_content": "别的"},
                    }
                },
            ]
        }

    items = search_juejin("小米13", 5, get_json=fake_get)
    assert len(items) == 1
    assert items[0]["title"] == "小米13 评测"
    assert items[0]["url"] == "https://juejin.cn/post/7324"
    assert items[0]["author"] == "作者A"
    assert items[0]["snippet"].startswith("HyperOS")


def test_search_github_repos_then_issues():
    """GitHub：先仓库后 Issue，合并去重并按查询词过滤。"""
    def fake_get(url):
        if "search/repositories" in url:
            return {
                "items": [
                    {"full_name": "demo/ai-kit", "html_url": "https://github.com/demo/ai-kit", "description": "AI toolkit", "owner": {"login": "demo"}},
                    {"full_name": "other/nope", "html_url": "https://github.com/other/nope", "description": "unrelated"},
                ]
            }
        assert "search/issues" in url
        return {
            "items": [
                {"title": "ai-kit issue", "html_url": "https://github.com/demo/ai-kit/issues/1", "body": "bug", "user": {"login": "reporter"}},
            ]
        }

    items = search_github("ai-kit", 5, get_json=fake_get)
    assert [i["url"] for i in items] == [
        "https://github.com/demo/ai-kit",
        "https://github.com/demo/ai-kit/issues/1",
    ]
    assert items[1]["author"] == "reporter"


def test_search_arxiv_parses_atom_without_xml_parser():
    """arXiv：用正则解析 Atom XML 字段（不引入 XML 解析器），优先取 link alternate。"""
    atom = """<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <id>https://arxiv.org/abs/2612.00001v1</id>
        <title>AI &amp; Agents
          for Everyone</title>
        <summary>A short abstract.</summary>
        <link href="https://arxiv.org/abs/2612.00001" rel="alternate" type="text/html"/>
        <author><name>Alice</name></author>
        <author><name>Bob</name></author>
      </entry>
    </feed>"""

    seen_url = {}

    def fake_text(url):
        seen_url["url"] = url
        return atom

    items = search_arxiv("AI Agents", 3, get_text=fake_text)
    assert len(items) == 1
    assert items[0]["title"] == "AI & Agents for Everyone"
    assert items[0]["url"] == "https://arxiv.org/abs/2612.00001"
    assert items[0]["author"] == "Alice, Bob"
    assert items[0]["snippet"] == "A short abstract."
    # 查询放进 all:"..."；清洗掉语法字符与布尔运算符；纯操作符查询直接返回空
    assert "all%3A%22AI+Agents%22" in seen_url["url"]
    assert search_arxiv(" : OR + ", 3, get_text=fake_text) == []
    items2 = search_arxiv("AI: OR +Agents", 3, get_text=fake_text)
    assert items2 and items2[0]["title"].startswith("AI")


def test_search_polymarket_maps_event_links():
    """Polymarket：把事件 slug 映射为 /event/<slug> 链接。"""
    def fake_get(url):
        assert "gamma-api.polymarket.com/public-search" in url
        return {
            "events": [
                {"title": "Election 2028", "slug": "election-2028", "description": "Who wins?"},
            ]
        }

    items = search_polymarket("election", 3, get_json=fake_get)
    assert items[0]["title"] == "Election 2028"
    assert items[0]["url"] == "https://polymarket.com/event/election-2028"

    # 查询词不命中的事件被 matches_query 过滤掉
    def unrelated(url):
        return {"events": [{"title": "Weather tomorrow", "slug": "weather", "description": "sunny"}]}

    assert search_polymarket("election", 3, get_json=unrelated) == []


def test_search_github_partial_failure_keeps_results_and_both_fail_raises():
    """GitHub：一个接口失败但另一个有结果时保留结果；两个都失败才抛 AdapterError。"""

    def repo_only(url):
        if "repositories" in url:
            return {"items": [{"full_name": "demo/tool", "html_url": "https://github.com/demo/tool", "description": "tool"}]}
        raise RuntimeError("issues 403")

    items = search_github("tool", 5, get_json=repo_only)
    assert [i["url"] for i in items] == ["https://github.com/demo/tool"]

    def both_fail(url):
        raise RuntimeError("api down")

    with pytest.raises(AdapterError):
        search_github("tool", 5, get_json=both_fail)


def test_read_url_checks_redirect_target_and_login_wall_only_when_short():
    """read_url：重定向到域外要拒绝；登录墙文案只在正文很短时才算拦截。"""

    class Hub:
        def __init__(self, page):
            self.page = page

        def fetch(self, url):
            return self.page

    platform = {"id": "pcbeta", "domains": ["bbs.pcbeta.com"]}
    long_text = "帖子正文内容。" * 100

    # 302 到域外：即使初始 URL 在域内，最终 URL 也必须被作用域锁定拒绝
    with pytest.raises(ReadError):
        read_url(
            platform,
            "https://bbs.pcbeta.com/thread-1.html",
            Hub({"url": "https://evil.example/redirected", "text": long_text, "title": "t"}),
        )

    # 正常长帖里带「请 登录 后使用快捷导航」不应再被误判为登录墙
    ok = read_url(
        platform,
        "https://bbs.pcbeta.com/thread-2.html",
        Hub({"url": "https://bbs.pcbeta.com/thread-2.html", "text": "请 登录 后使用快捷导航\n" + long_text, "title": "t"}),
    )
    assert ok["status"] == "ok"


def test_search_github_code_with_token(monkeypatch):
    """带 token 时 GitHub 搜索会追加代码搜索；匿名不搜代码。"""
    from community_search import adapters as ad

    calls = []
    def fake_get(url):
        calls.append(url)
        if "search/repositories" in url:
            return {"items": []}
        if "search/issues" in url:
            return {"items": []}
        assert "search/code" in url
        return {"items": [{"name": "x.py", "path": "src/x.py", "html_url": "https://github.com/demo/repo/blob/HEAD/src/x.py", "repository": {"full_name": "demo/repo"}}]}

    monkeypatch.setattr(ad, "_github_token", lambda force=False: "tok")
    items = ad.search_github("deepseek", 5, get_json=fake_get, include_code=True)
    assert any("search/code" in c for c in calls)
    assert items[0]["title"] == "demo/repo: src/x.py"
    assert items[0]["url"].endswith("/blob/HEAD/src/x.py")

    # 无 token 时即使 include_code=True 也不打代码搜索
    calls.clear()
    monkeypatch.setattr(ad, "_github_token", lambda force=False: None)
    monkeypatch.setattr(ad, "search_github", ad.search_github)
    ad.search_github("deepseek", 5, get_json=lambda u: (calls.append(u), {"items": []})[1], include_code=True)
    assert not any("search/code" in c for c in calls)


def test_read_github_repo_issue_blob_via_api(monkeypatch):
    """github 链接用 API 读：仓库 README / Issue / blob 文件，不再抓 HTML。"""
    from community_search import adapters as ad
    import base64

    def fake_json(url, headers=None):
        if url.endswith("/repos/demo/repo"):
            return {"full_name": "demo/repo", "description": "desc", "stargazers_count": 3, "forks_count": 1, "language": "Python", "updated_at": "2026-01-01", "topics": ["ai"]}
        if url.endswith("/repos/demo/repo/readme"):
            return {"encoding": "base64", "content": base64.b64encode(b"# Demo\n" + b"readme body " * 10).decode()}
        if "/repos/demo/repo/issues/7" in url and "/comments" not in url:
            return {"title": "Bug title", "state": "open", "user": {"login": "alice"}, "updated_at": "2026-01-02", "body": "issue body " * 10}
        if "/repos/demo/repo/issues/7/comments" in url:
            return [{"user": {"login": "bob"}, "body": "comment body"}]
        if "/repos/demo/repo/contents/src/x.py" in url:
            return {"encoding": "base64", "content": base64.b64encode(b"print('hi')\n" * 10).decode()}
        raise AssertionError("unexpected " + url)

    monkeypatch.setattr(ad, "http_get_any_json", fake_json)
    r1 = ad.read_github("https://github.com/demo/repo")
    assert r1["via"] == "github_api" and "readme body" in r1["excerpt"] or r1["chars"] > 40
    r2 = ad.read_github("https://github.com/demo/repo/issues/7")
    assert r2["via"] == "github_api" and r2["title"].startswith("demo/repo #7")
    r3 = ad.read_github("https://github.com/demo/repo/blob/main/src/x.py")
    assert r3["via"] == "github_api" and r3["title"] == "demo/repo: src/x.py"


def test_read_github_rejects_path_traversal(monkeypatch):
    """GitHub blob 链接里的 .. / %2e%2e / 非法 owner 要被拒绝，不能拼进 API 路径。"""
    from community_search import adapters as ad
    import pytest

    called = []
    monkeypatch.setattr(ad, "http_get_any_json", lambda url, headers=None: called.append(url) or {})
    for bad in [
        "https://github.com/demo/repo/blob/main/../../user",
        "https://github.com/demo/repo/blob/main/%2e%2e/%2e%2e/user",
        "https://github.com/demo/repo/blob/main/a/./b",
        "https://github.com/..%2fother/repo",
        "https://github.com/demo/repo/blob/main/a%2fb",
    ]:
        with pytest.raises(ad.ReadError):
            ad.read_github(bad)
    assert called == []


def test_host_in_scope_rejects_parser_differential_urls():
    """作用域校验拒绝 userinfo/反斜杠/控制字符/编码主机/非法端口等歧义 URL。"""
    from community_search.adapters import host_in_scope

    domains = ["github.com"]
    assert host_in_scope("https://github.com/a/b", domains)
    assert host_in_scope("https://api.github.com/x", domains)
    for bad in [
        "https://github.com@evil.com/",
        "https://github.com:443@evil.com/",
        "https://evil.com\\@github.com/",
        "https://github.com\n.evil.com/",
        "https://github.com:bad/",
        "https://github.com%2e.evil.com/",
        "https://evilgithub.com/",
        "file://github.com/a",
        "https://github.com../",
        " https://github.com/",
    ]:
        assert not host_in_scope(bad, domains), bad

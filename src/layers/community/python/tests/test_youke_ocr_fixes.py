# -*- coding: utf-8 -*-
"""youke OCR 修复回归测试（不联网，全部用假响应/假 HTTP 方法）。

覆盖本次针对 OCR findings 修掉的行为：CLI 参数/能力清单、
HttpClient 限速与 host 头、BaseAdapter.iter_search、手机适配器 cookie 隔离、
各平台解析健壮性等。全部直接构造适配器并替换网络方法，不访问外网。
"""

import io
import json
import time
import warnings
from contextlib import redirect_stderr, redirect_stdout

import pytest
import requests

from youke import HttpClient, HttpError, Item, SearchPage, cli
from youke.adapters.bilibili import BilibiliAdapter, _clean, _pic, mixin_key
from youke.adapters.coolapk import CoolApkAdapter
from youke.adapters.netease import NeteaseAdapter
from youke.adapters.weibo import PAGE_SIZE, WeiboAdapter
from youke.core.base import BaseAdapter
from youke.experimental import douyin as douyin_mod
from youke.experimental.douyin import DouyinAdapter
from youke.experimental.xiaohongshu import XiaohongshuAdapter
from youke.experimental.zhihu import ZhihuAdapter


class _Resp:
    """最小假响应：只带调用方会读的 status_code/headers/text。"""

    def __init__(self, status_code=200, headers=None, text=""):
        self.status_code = status_code
        self.headers = headers or {}
        self.text = text


# ---------------------------------------------------------------- CLI / 核心
def test_open_honors_retries_without_other_flags():
    """只传 --retries 时也必须新建 HttpClient，否则设置被默认 retries=2 吞掉。"""
    args = cli.build_parser().parse_args(["search", "coolapk", "微信", "--retries", "5"])
    api = cli._open(args)
    assert api.http.retries == 5


def test_main_maps_value_error_to_usage_exit():
    """非法 --type 触发的 ValueError 应返回 EXIT_USAGE(2)，而不是 EXIT_UNKNOWN(1)。"""
    err = io.StringIO()
    with redirect_stderr(err):
        rc = cli.main(["search", "coolapk", "微信", "--type", "false"])
    assert rc == cli.EXIT_USAGE


def test_capabilities_hides_inherited_base_methods():
    """capabilities 不应把未覆盖的 BaseAdapter.suggest 当成 B 站支持的能力。"""
    args = cli.build_parser().parse_args(["capabilities", "bilibili", "--json"])
    buf = io.StringIO()
    with redirect_stdout(buf):
        rc = cli.cmd_capabilities(args)
    assert rc == 0
    names = [row["method"] for row in json.loads(buf.getvalue())]
    assert "search" in names and "detail" in names
    assert "suggest" not in names and "iter_search" not in names


def test_iter_search_ignores_caller_page_kwarg():
    """iter_search 自带页码；调用方误传 page 不应抛重复关键字 TypeError。"""
    calls = []

    class Dummy(BaseAdapter):
        name = "dummy"

        def search(self, keyword, page=1, **kw):
            calls.append((page, kw))
            return SearchPage(items=[Item(title=str(page))], page=page, has_more=page < 2)

    api = Dummy(http=HttpClient())
    titles = [it.title for it in api.iter_search("x", pages=2, page=99)]
    assert titles == ["1", "2"]
    assert [c[0] for c in calls] == [1, 2]


def test_http_host_headers_specificity_beats_insertion_order():
    """子域 host 头必须覆盖父域，且与注册先后无关。"""
    http = HttpClient()
    http.set_host_headers("api.bilibili.com", {"X-Test": "child"})
    http.set_host_headers("bilibili.com", {"X-Test": "parent"})
    assert http._merge_host_headers("https://api.bilibili.com/x", None)["X-Test"] == "child"
    assert http._merge_host_headers("https://www.bilibili.com/x", None)["X-Test"] == "parent"


def test_http_last_at_updated_on_network_exception():
    """请求抛网络异常时也要刷新 _last_at，避免重试立即发出绕过 delay。"""
    http = HttpClient(retries=0)

    def boom(*args, **kwargs):
        raise requests.RequestException("boom")

    http._session.request = boom
    before = time.time()
    with pytest.raises(HttpError):
        http.request("GET", "https://example.com/")
    assert http._last_at >= before


def test_experimental_load_warns_only_once_for_failed_module():
    """同一失败模块重复 load() 不重复告警、不重复尝试导入。"""
    from youke import experimental

    name = "_ocr_missing_mod"
    experimental.MODULES[name] = "definitely_not_a_real_module_ocr"
    try:
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            experimental.load(name)
            experimental.load(name)
        assert len(caught) == 1
    finally:
        experimental.MODULES.pop(name, None)
        experimental._failed.pop(name, None)


# ---------------------------------------------------------------- CoolApk
def test_coolapk_auto_preserves_explicit_zero_total():
    """auto 搜索两池都明确报 total=0 时应保留 0，不能归成 None。"""
    api = CoolApkAdapter()
    row = {
        "entityType": "apk", "apkname": "foo", "packageName": "foo",
        "title": "foo", "id": "1", "url": "/apk/foo", "_queryTotal": 0,
    }
    api._search_rows = lambda *a, **kw: [dict(row)]
    page = api._search_auto("foo", page=1)
    assert page.total == 0


# ---------------------------------------------------------------- Bilibili
def test_bilibili_mixin_key_rejects_short_input():
    """img_key/sub_key 不足 64 字符时明确报错，而不是静默算出错 key。"""
    with pytest.raises(ValueError):
        mixin_key("short", "key")
    assert len(mixin_key("a" * 32, "b" * 32)) == 32


def test_bilibili_get_mixin_checks_both_urls():
    """nav 缺 sub_url 时给清晰 RuntimeError，而不是 KeyError。"""
    http = HttpClient()
    http.set_cookie("buvid3", "x", domain=".bilibili.com")
    api = BilibiliAdapter(http=http)
    api.http.get_json = lambda *a, **kw: {
        "data": {"wbi_img": {"img_url": "https://i0.hdslb.com/bfs/wbi/abc.png"}}
    }
    with pytest.raises(RuntimeError, match="wbi_img"):
        api._get_mixin(refresh=True)


def test_bilibili_clean_and_pic_are_safe():
    """标题剥掉任意 HTML 标签/实体；图片只接受 http(s) 或协议相对地址。"""
    assert _clean('<em class="keyword">B站</em><font color="red">x</font>&#x27;&amp;') == "B站x'&"
    assert _pic("//i0.hdslb.com/bfs/a.jpg") == "https://i0.hdslb.com/bfs/a.jpg"
    assert _pic("https://i0.hdslb.com/a.jpg") == "https://i0.hdslb.com/a.jpg"
    assert _pic("javascript:alert(1)") == ""


def test_bilibili_cookie_goes_to_jar_not_global_header():
    """传入 cookie 写按域 jar，不写全局 Cookie 头污染共享 session。"""
    http = HttpClient()
    http.set_cookie("buvid3", "x", domain=".bilibili.com")
    BilibiliAdapter(http=http, cookie="SESSDATA=abc")
    assert "Cookie" not in http._session.headers
    assert http.cookies.get("SESSDATA", domain=".bilibili.com") == "abc"


# ---------------------------------------------------------------- Netease
def test_netease_cookie_goes_to_jar_not_global_header():
    """网易云 cookie 同样按域写入 jar，避免共享 HttpClient 串平台。"""
    http = HttpClient()
    NeteaseAdapter(http=http, cookie="MUSIC_U=abc")
    assert "Cookie" not in http._session.headers
    assert http.cookies.get("MUSIC_U", domain="music.163.com") == "abc"


def test_netease_detail_keeps_requested_id():
    """detail 返回的 id 以入参为准，不被异常响应里的 song id 覆盖。"""
    api = NeteaseAdapter()
    api.http.get_json = lambda *a, **kw: {"songs": [{"id": 999, "name": "x"}]}
    api.song_url = lambda song_id: None
    out = api.detail("123")
    assert out["id"] == 123 and out["found"] is True


def test_netease_song_url_validates_location_host():
    """song_url 只返回 *.music.126.net 的直链，拒绝外部地址；且经 HttpClient.request。"""
    api = NeteaseAdapter()
    seen = {}

    def fake_request(method, url, **kw):
        seen["method"] = method
        seen["allow_redirects"] = kw.get("allow_redirects")
        return _Resp(302, {"Location": "https://m801.music.126.net/a.mp3"})

    api.http.request = fake_request
    assert api.song_url(1) == "https://m801.music.126.net/a.mp3"
    assert seen["allow_redirects"] is False

    api.http.request = lambda *a, **kw: _Resp(302, {"Location": "https://evil.example/a.mp3"})
    assert api.song_url(2) is None

    api.http.request = lambda *a, **kw: _Resp(302, {"Location": "http://music.163.com/404"})
    assert api.song_url(3) is None


# ---------------------------------------------------------------- Weibo
def test_weibo_has_more_uses_45_page_size():
    """has_more 按每页 45 条计算：total=50 时第 2 页应结束。"""
    api = WeiboAdapter(http=HttpClient(), cookie="SUB=x")
    payload = {"ok": 1, "statuses": [{"text": "hi"}], "total_number": 50}
    api.http.get_json = lambda *a, **kw: payload
    assert api.search("k", page=1).has_more is True
    assert api.search("k", page=2).has_more is False
    assert PAGE_SIZE == 45


def test_weibo_resets_ready_when_ticket_invalid():
    """ok!=1 后 _ready 必须复位，下次 search 才会重新 bootstrap。"""
    api = WeiboAdapter(http=HttpClient(), cookie="SUB=x")
    api.http.get_json = lambda *a, **kw: {"ok": -100, "url": "https://passport.weibo.com/"}
    with pytest.raises(RuntimeError):
        api.search("k")
    assert api._ready is False


def test_weibo_cookie_and_xsrf_headers_are_scoped():
    """cookie 进 jar；X-XSRF-TOKEN 只走 weibo.com host 头，不写全局头。"""
    http = HttpClient()
    text = 'gen_callback({"retcode":20000000,"data":{"tid":"abc=="}})'

    api = WeiboAdapter(http=http)
    api._gen_visitor = lambda: ("sub", "subp")

    def fake_get(url, **kw):
        if url.rstrip("/") == "https://passport.weibo.com/visitor":
            pass
        http.set_cookie("XSRF-TOKEN", "tok123", domain=".weibo.com")
        return _Resp(200, text=text)

    api.http.get = fake_get
    api.bootstrap()
    assert "X-XSRF-TOKEN" not in http._session.headers
    assert http._merge_host_headers("https://weibo.com/ajax/x", None)["X-XSRF-TOKEN"] == "tok123"

    http2 = HttpClient()
    api2 = WeiboAdapter(http=http2, cookie="SUB=abc")
    api2.bootstrap()
    assert "Cookie" not in http2._session.headers
    assert http2.cookies.get("SUB", domain=".weibo.com") == "abc"


def test_weibo_gen_visitor_parses_tid_with_special_chars():
    """tid 正则只取引号内的值，允许 base64 的 =/+ 等字符。"""
    api = WeiboAdapter(http=HttpClient())

    def fake_post(*a, **kw):
        return _Resp(200, text='cb({"data":{"tid":"Y7+abc=="}})')

    api.http.post = fake_post
    api.http.get = lambda *a, **kw: _Resp(200)
    api.http.set_cookie("SUB", "sub", domain=".weibo.com")
    api.http.set_cookie("SUBP", "subp", domain=".weibo.com")
    pair = api._gen_visitor()
    assert pair == ("sub", "subp")


# ---------------------------------------------------------------- Douyin
def test_douyin_hot_only_falls_back_on_signer_unavailable():
    """签名器缺失才降级裸请求；网络 HttpError 必须冒泡，不能重发一次。"""
    http = HttpClient()
    api = DouyinAdapter(http=http)
    api._ready = True
    api._ms_token = "ms"
    api._ttwid = ""
    called = {"fallback": 0}

    def raise_http(url, **kw):
        called["fallback"] += 1
        return {"data": {"word_list": []}}

    api.http.get_json = raise_http
    api._get_signed = lambda *a, **kw: (_ for _ in ()).throw(HttpError("network"))
    with pytest.raises(HttpError):
        api.hot()
    assert called["fallback"] == 0

    api._get_signed = lambda *a, **kw: (_ for _ in ()).throw(
        douyin_mod._SignerUnavailable("missing")
    )
    assert api.hot() == []
    assert called["fallback"] == 1


def test_douyin_search_cookie_goes_to_jar_not_global_header():
    """抖音 search 传 cookie 写入 .douyin.com jar，不改全局 Cookie 头。"""
    http = HttpClient()
    api = DouyinAdapter(http=http, cookie="sessionid=abc")
    api._ready = True
    api._ms_token = "ms"
    api._ttwid = ""
    api._get_signed = lambda *a, **kw: {"status_code": 0, "data": [], "has_more": False}
    api.search("k")
    assert "Cookie" not in http._session.headers
    assert http.cookies.get("sessionid", domain=".douyin.com") == "abc"


# ---------------------------------------------------------------- Xiaohongshu
def test_xiaohongshu_set_anon_cookies_keeps_other_platforms():
    """_set_anon_cookies 只清小红书域 cookie，不抹掉共享 jar 里的微博票据。"""
    http = HttpClient()
    http.set_cookie("SUB", "keep", domain=".weibo.com")
    api = XiaohongshuAdapter(http=http, cookie="web_session=abc")
    api._set_anon_cookies()
    assert http.cookies.get("SUB", domain=".weibo.com") == "keep"
    assert http.cookies.get("web_session", domain=".xiaohongshu.com") == "abc"
    assert http.cookies.get("a1", domain=".xiaohongshu.com") == api._a1


def test_xiaohongshu_parse_state_preserves_undefined_in_strings():
    """只把字符串字面量之外的 undefined 替成 null，不改正文内容。"""
    html = (
        '<script>window.__INITIAL_STATE__='
        '{"note":"undefined","word":"my undefined text","bare":undefined,"n":{"x":1}}'
        "</script>"
    )
    state = XiaohongshuAdapter._parse_state(html)
    assert state["note"] == "undefined"
    assert state["word"] == "my undefined text"
    assert state["bare"] is None
    assert state["n"] == {"x": 1}


# ---------------------------------------------------------------- Zhihu
def test_zhihu_hot_tolerates_null_target_and_subobjects():
    """热榜条目 target/titleArea 为 null 时跳过/降级，不抛 AttributeError。"""
    http = HttpClient()
    api = ZhihuAdapter(http=http)
    api._warm = True
    api.http.get_json = lambda *a, **kw: {
        "data": [
            {"target": None},
            {"target": {"title": "ok", "metricsArea": None}},
            {"target": {"titleArea": {"text": "TA"}, "imageArea": None}},
        ]
    }
    items = api.hot(limit=5)
    assert [it.title for it in items] == ["", "ok", "TA"]


def test_zhihu_parse_items_handles_null_question():
    """_parse_items 遇到 question=None 不抛错，也不拼出 /question/None/。"""
    payload = {
        "data": [
            {"object": {"type": "answer", "question": None, "id": 9}},
            {"object": {"type": "answer", "question": {"id": 123, "name": "Q"}, "id": 10}},
        ]
    }
    items = ZhihuAdapter._parse_items(payload)
    assert items[0].url == ""
    assert items[1].url == "https://www.zhihu.com/question/123/answer/10"


def test_zhihu_search_cookie_goes_to_jar_not_global_header():
    """知乎 search 传 cookie 写入 .zhihu.com jar，不写全局 Cookie 头。"""
    http = HttpClient()
    api = ZhihuAdapter(http=http, cookie="z_c0=abc")
    api._warm = True
    api.http.get = lambda *a, **kw: _Resp(403, text="40353")
    with pytest.raises(NotImplementedError):
        api.search("测试")
    assert "Cookie" not in http._session.headers
    assert http.cookies.get("z_c0", domain=".zhihu.com") == "abc"

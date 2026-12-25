# -*- coding: utf-8 -*-
"""命令行入口。

    python -m youke list
    python -m youke search coolapk 微信 --type apk
    python -m youke search coolapk 原神 --type game   # 游戏在独立搜索池，必须用 game
    python -m youke search coolapk 原神 --type auto   # 应用+游戏一起搜
    python -m youke search douyin 美食 --cookie "sessionid=xxx"
    python -m youke hot douyin
    python -m youke explore xiaohongshu
    python -m youke suggest zhihu 三星堆
    python -m youke detail coolapk com.tencent.mm
    python -m youke doctor

设计取舍：默认输出人看的表格，--json 输出机器用的 JSON（含 raw，方便二次开发）。
"""
from __future__ import annotations

import argparse
import inspect
import json
import os
import sys
import traceback
from typing import Any, Dict, List

from .core import (
    TIER_EXPERIMENTAL,
    AuthRequired,
    BaseAdapter,
    EndpointMissing,
    HttpError,
    NotSupported,
    RequestRejected,
    RiskControl,
)
from .core.registry import all_adapters, get, has, names, tier_of

#: 退出码约定。脚本里可以直接 `if rc == 4` 判「要登录」然后去补 cookie。
EXIT_OK = 0
EXIT_UNKNOWN = 1        # 没预料到的异常
EXIT_USAGE = 2          # 参数不对 / 没有这个方法
EXIT_NETWORK = 3        # 网络层失败（超时、DNS、5xx）
EXIT_AUTH = 4           # 需要登录态
EXIT_RISK = 5           # 撞风控/验证码
EXIT_REJECTED = 6       # 请求不合格（签名错、头不全）
EXIT_GONE = 7           # 端点没了
EXIT_UNSUPPORTED = 8    # 这个平台不提供该能力


def _fmt_row(it) -> str:
    title = (it.title or "").replace("\n", " ")[:56]
    sub = (it.subtitle or "").replace("\n", " ")[:34]
    return "  %-56s | %-34s | %s" % (title, sub, it.url[:64])


def cmd_list(args) -> int:
    show_all = bool(getattr(args, "all", False))
    if show_all:
        from . import enable_experimental

        enable_experimental()
    print("%-14s %-13s %-7s %-6s %s" % ("NAME", "TIER", "LOGIN", "STATUS", "NOTE"))
    for n in names(include_experimental=show_all):
        cls = get(n)
        note = (cls.note or "")[:66]
        tier = tier_of(n)
        status = "ok" if tier != TIER_EXPERIMENTAL else "partial"
        print("%-14s %-13s %-7s %-6s %s"
              % (n, tier, "yes" if cls.needs_login else "no", status, note))
    if not show_all:
        print()
        print("实验性平台（有登录墙/签名门槛，默认不加载）：youke list --all")
    return 0


#: 环境变量兜底，方便把 CLI 塞进脚本/cron 而不必每次写全参数。
ENV_COOKIE = "HIDDENAPI_COOKIE"
ENV_PROXY = "HIDDENAPI_PROXY"
ENV_DELAY = "HIDDENAPI_DELAY"
ENV_TIMEOUT = "HIDDENAPI_TIMEOUT"


def _env_float(key: str, default: float = 0.0) -> float:
    raw = (os.environ.get(key) or "").strip()
    try:
        return float(raw) if raw else default
    except ValueError:
        return default


def _open(args):
    opts: Dict[str, Any] = {}
    cookie = args.cookie or os.environ.get(ENV_COOKIE, "")
    if cookie:
        opts["cookie"] = cookie
    proxy = getattr(args, "proxy", None) or os.environ.get(ENV_PROXY, "")
    delay = getattr(args, "delay", 0.0) or _env_float(ENV_DELAY)
    timeout = getattr(args, "timeout", 0.0) or _env_float(ENV_TIMEOUT, 20.0)
    retries = getattr(args, "retries", 2)
    # retries 也要纳入判断：只传 --retries 时若不构造 HttpClient，
    # BaseAdapter 会自建默认 retries=2 的实例，--retries 设置被静默丢弃。
    if proxy or delay or timeout != 20.0 or retries != 2:
        from .core import HttpClient

        opts["http"] = HttpClient(
            proxy=proxy or None,
            delay=delay,
            timeout=timeout or 20.0,
            retries=retries,
        )
    # 名字可能在实验区还没 import，先试一次
    if not has(args.platform):
        from . import enable_experimental

        try:
            enable_experimental(args.platform)
        except KeyError:
            pass
    cls = get(args.platform)
    return cls(**opts)


def cmd_search(args) -> int:
    api = _open(args)
    extra: Dict[str, Any] = {}
    if getattr(args, "type", None):
        extra["type"] = args.type
    if getattr(args, "cursor", None):
        extra["last_item"] = args.cursor
    page = api.search(args.keyword, page=args.page, **extra)
    if args.json:
        print(json.dumps(page.to_dict(with_raw=True), ensure_ascii=False, indent=2))
    else:
        head = "[%s] %r page=%d count=%d has_more=%s" % (
            api.name, args.keyword, page.page, len(page.items), page.has_more)
        if page.total is not None:
            head += " total≈%d" % page.total
        print(head)
        pools = page.raw.get("pools")
        if pools:
            print("  搜了两个池: " + "  ".join(
                "%s=%d条%s" % (k, v.get("count", 0),
                               "(与关键词无关，已丢弃)" if v.get("skipped") else "")
                for k, v in pools.items()))
        for it in page.items:
            print(_fmt_row(it))
    return 0


def cmd_hot(args) -> int:
    api = _open(args)
    if not hasattr(api, "hot"):
        print("%s 没有 hot() 方法" % api.name, file=sys.stderr)
        return 2
    limit = getattr(args, "limit", 0) or 0
    try:
        items: List[Any] = api.hot(limit=limit) if limit else api.hot()
    except TypeError:
        items = api.hot()
    if args.json:
        print(json.dumps([i.to_dict(with_raw=True) for i in items], ensure_ascii=False, indent=2))
    else:
        print("[%s] 热榜 %d 条" % (api.name, len(items)))
        for i, it in enumerate(items, 1):
            print("  %2d. %-40s %s" % (i, (it.title or "")[:40], it.subtitle or ""))
    return 0


def cmd_explore(args) -> int:
    """平台的 feed/探索流（小红书 explore、知乎 hot 之类免登录兜底）。"""
    api = _open(args)
    fn = getattr(api, "explore", None) or getattr(api, "hot", None)
    if fn is None:
        print("%s 没有 explore()/hot()" % api.name, file=sys.stderr)
        return 2
    items: List[Any] = fn(limit=args.limit) if args.limit else fn()
    if args.json:
        print(json.dumps([i.to_dict(with_raw=True) for i in items], ensure_ascii=False, indent=2))
    else:
        print("[%s] explore %d 条" % (api.name, len(items)))
        for i, it in enumerate(items, 1):
            print("  %2d. %-56s %s" % (i, (it.title or "")[:56], (it.subtitle or "")[:34]))
    return 0


def cmd_suggest(args) -> int:
    api = _open(args)
    fn = getattr(api, "suggest", None)
    if fn is None:
        print("%s 没有 suggest()" % api.name, file=sys.stderr)
        return 2
    words: List[str] = fn(args.keyword)
    if args.json:
        print(json.dumps(words, ensure_ascii=False, indent=2))
    else:
        print("[%s] suggest %d 条" % (api.name, len(words)))
        for i, w in enumerate(words, 1):
            print("  %2d. %s" % (i, w))
    return 0


def cmd_call(args) -> int:
    """通用方法调用：youke call coolapk rank_list --page 2 --kw catid=7"""
    api = _open(args)
    fn = getattr(api, args.method, None)
    if not callable(fn):
        avail = sorted(
            n for n in dir(api)
            if not n.startswith("_") and callable(getattr(api, n))
            and n not in ("to_dict", "detail")
        )
        print("%s 没有方法 %r。可用：%s" % (api.name, args.method, ", ".join(avail)), file=sys.stderr)
        return 2
    kw: Dict[str, Any] = {}
    # 位置参数按方法签名的第一个形参名绑定，而不是硬编码成 id_ ——
    # 这样 call coolapk comments com.tencent.mm 和 call coolapk user_feeds 123 都能用
    if args.arg is not None:
        try:
            sig = inspect.signature(fn)
            pos = [
                p for p in sig.parameters.values()
                if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)
            ]
            kw[pos[0].name if pos else "id_"] = args.arg
        except (TypeError, ValueError):
            kw["id_"] = args.arg
    if args.page:
        kw["page"] = args.page
    for pair in args.kw or []:
        if "=" not in pair:
            print("--kw 需要 key=value，收到 %r" % pair, file=sys.stderr)
            return EXIT_USAGE
        k, v = pair.split("=", 1)
        kw[k] = int(v) if v.lstrip("-").isdigit() else v
    try:
        res = fn(**kw)
    except TypeError as exc:
        print("参数不对：%s（%s）" % (exc, args.method), file=sys.stderr)
        return EXIT_USAGE
    if hasattr(res, "to_dict"):
        d = res.to_dict(with_raw=args.json)
    elif isinstance(res, list) and res and hasattr(res[0], "to_dict"):
        d = [x.to_dict(with_raw=args.json) for x in res]
    else:
        d = res
    if args.json:
        print(json.dumps(d, ensure_ascii=False, indent=2)[:40000])
    else:
        if isinstance(d, dict) and "items" in d:
            print("[%s.%s] page=%s count=%d cursor=%s"
                  % (api.name, args.method, d.get("page"), len(d.get("items") or []), d.get("cursor")))
            for it in d["items"]:
                print("  %-52s | %-30s | %s"
                      % ((it.get("title") or "")[:52], (it.get("subtitle") or "")[:30], it.get("url", "")[:56]))
        elif isinstance(d, list):
            print("[%s.%s] %d 条" % (api.name, args.method, len(d)))
            for i, x in enumerate(d[:30], 1):
                if isinstance(x, dict):
                    print("  %2d. %s" % (i, json.dumps(x, ensure_ascii=False)[:150]))
                else:
                    print("  %2d. %s" % (i, str(x)[:150]))
        else:
            print(json.dumps(d, ensure_ascii=False, indent=2)[:20000])
    return 0


def cmd_detail(args) -> int:
    api = _open(args)
    j = api.detail(args.id)
    print(json.dumps(j, ensure_ascii=False, indent=2)[:20000])
    return 0


def cmd_capabilities(args) -> int:
    """列出某平台适配器的方法清单（纯反射，不联网，不用维护）。

        youke capabilities coolapk

    为什么值得有这个：这个库里最反直觉的一点是「某个平台能干什么，全看适配器上有哪些方法」，
    而酷安有 20+ 个方法。靠读源码找方法太慢，这里一次列全，附首行 docstring。
    """
    from . import enable_experimental

    if not has(args.platform):
        try:
            enable_experimental(args.platform)
        except KeyError:
            pass
    cls = get(args.platform)
    hidden = {"to_dict", "iter_search"}
    rows = []
    for name in sorted(dir(cls)):
        if name.startswith("_") or name in hidden:
            continue
        attr = getattr(cls, name)
        if not callable(attr):
            continue
        # 基类默认实现（如未覆盖的 detail/suggest 抛 NotSupported）不是适配器
        # 真正提供的能力，不列出来，避免 capabilities 误导使用者。
        if hasattr(BaseAdapter, name) and attr is getattr(BaseAdapter, name):
            continue
        try:
            sig = str(inspect.signature(attr))
        except (TypeError, ValueError):
            sig = "(...)"
        doc = (inspect.getdoc(attr) or "").strip().splitlines()
        first = doc[0] if doc else ""
        rows.append((name, sig, first[:88]))
    if args.json:
        print(json.dumps(
            [{"method": n, "signature": s, "summary": d} for n, s, d in rows],
            ensure_ascii=False, indent=2,
        ))
        return EXIT_OK
    print("[%s] %d 个方法  (%s)" % (cls.name, len(rows), cls.note or ""))
    for name, sig, first in rows:
        print("  %-16s %s" % (name, sig))
        if first:
            print("  %-16s   %s" % ("", first))
    return EXIT_OK


def cmd_doctor(args) -> int:
    print("python:", sys.version.split()[0])
    # 左边是给人看的名字，右边是真正能 __import__ 的模块名。
    # 以前这里直接拿 "pycryptodome" 去 import —— 这个发行名根本没有同名模块（真名是 Crypto），
    # 于是装好了也永远显示 MISSING，把排查方向带偏。
    for label, mod in (("requests", "requests"), ("bcrypt", "bcrypt"), ("pycryptodome", "Crypto")):
        try:
            __import__(mod)
            print("  %-14s ok" % label)
        except Exception:  # noqa: BLE001
            miss = "MISSING"
            if label == "bcrypt":
                miss += '    -> pip install "youke[coolapk]"'
            elif label == "pycryptodome":
                miss += '    -> pip install "youke[netease]"'
            print("  %-14s %s" % (label, miss))
    from . import enable_experimental

    if getattr(args, "all", False):
        enable_experimental()
    print("adapters(stable):", ", ".join(names()) or "(none)")
    exp = names(include_experimental=True)
    exp = [n for n in exp if tier_of(n) == TIER_EXPERIMENTAL]
    print("adapters(experimental):", ", ".join(exp) or "(none)")
    print()
    print("-- 连通性自测 --")
    from . import open_adapter

    probes = [
        ("coolapk", lambda a: a.search("微信", type="apk")),
        ("douyin", lambda a: a.hot(limit=5)),
        ("bilibili", lambda a: a.search("测试")),
        ("netease", lambda a: a.search("测试")),
        ("weibo", lambda a: a.search("测试")),
        ("zhihu", lambda a: a.suggest("测试")),
        ("xiaohongshu", lambda a: a.explore(limit=5)),
    ]
    for name, fn in probes:
        if not has(name):
            print("  %-10s SKIP (未注册)" % name)
            continue
        try:
            res = fn(open_adapter(name))
            n = len(res) if hasattr(res, "__len__") else -1
            print("  %-10s OK   (%s 条)" % (name, n))
        except Exception as exc:  # noqa: BLE001
            print("  %-10s FAIL %s: %s" % (name, type(exc).__name__, str(exc)[:110]))
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="youke",
        description="把 APP 里有、网页上没有的隐藏接口做成统一 Python 调用层",
    )
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("list", help="列出所有平台适配器")
    sp.add_argument("--all", action="store_true", help="连实验性平台一起列")
    sp.set_defaults(fn=cmd_list)

    def common(x):
        x.add_argument("--cookie", default="", help="登录态 Cookie 字符串（或 HIDDENAPI_COOKIE）")
        x.add_argument("--proxy", default=None, help="http://127.0.0.1:7890（或 HIDDENAPI_PROXY）")
        x.add_argument("--delay", type=float, default=0.0, help="请求间隔秒，防封（或 HIDDENAPI_DELAY）")
        x.add_argument("--timeout", type=float, default=0.0, help="单请求超时秒，默认 20")
        x.add_argument("--retries", type=int, default=2, help="网络错误重试次数，默认 2")
        x.add_argument("--json", action="store_true", help="输出 JSON（含 raw）")

    sp = sub.add_parser("search", help="搜索")
    sp.add_argument("platform")
    sp.add_argument("keyword")
    sp.add_argument("--page", type=int, default=1)
    sp.add_argument(
        "--type", default=None,
        help="如 coolapk 的 apk/game/feed/user/dyh，或 auto（应用+游戏一起搜）",
    )
    sp.add_argument(
        "--cursor", default=None,
        help="翻页游标。酷安已确认无效（服务端丢弃 lastItem），翻页请用 --page",
    )
    common(sp)
    sp.set_defaults(fn=cmd_search)

    sp = sub.add_parser("hot", help="热榜/热门")
    sp.add_argument("platform")
    sp.add_argument("--limit", type=int, default=0, help="条数上限，0 = 平台默认")
    common(sp)
    sp.set_defaults(fn=cmd_hot)

    sp = sub.add_parser("explore", help="探索流/热门（免登录兜底）")
    sp.add_argument("platform")
    sp.add_argument("--limit", type=int, default=0, help="条数上限，0 = 平台默认")
    common(sp)
    sp.set_defaults(fn=cmd_explore)

    sp = sub.add_parser("suggest", help="搜索联想词")
    sp.add_argument("platform")
    sp.add_argument("keyword")
    common(sp)
    sp.set_defaults(fn=cmd_suggest)

    sp = sub.add_parser("detail", help="详情")
    sp.add_argument("platform")
    sp.add_argument("id")
    common(sp)
    sp.set_defaults(fn=cmd_detail)

    sp = sub.add_parser("call", help="通用方法调用（酷安加深端点都从这里进）")
    sp.add_argument("platform")
    sp.add_argument("method", help="如 coolapk 的 rank_list/hot_list/comments/categories/tag_list/user_feeds")
    sp.add_argument("arg", nargs="?", default=None, help="位置参数（一般是 id / 包名 / 标签）")
    sp.add_argument("--page", type=int, default=0)
    sp.add_argument("--kw", action="append", metavar="k=v", help="额外关键字参数，可重复")
    common(sp)
    sp.set_defaults(fn=cmd_call)

    sp = sub.add_parser("capabilities", help="列出某平台适配器支持的所有方法")
    sp.add_argument("platform")
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(fn=cmd_capabilities)

    sp = sub.add_parser("doctor", help="环境与连通性自检")
    sp.add_argument("--all", action="store_true", help="连实验性平台一起探活")
    sp.set_defaults(fn=cmd_doctor)
    return p


#: 异常类型 -> (退出码, 给人看的一句话建议)。顺序有意义：子类要排在父类前面。
_HINTS = [
    (AuthRequired, EXIT_AUTH,
     "需要登录态：--cookie \"k=v; k2=v2\" 或环境变量 HIDDENAPI_COOKIE"),
    (RiskControl, EXIT_RISK,
     "撞风控：--delay 2 降速、--proxy 换出口，或补登录态后重试"),
    (RequestRejected, EXIT_REJECTED,
     "请求不合格（签名/请求头），是代码问题，看 docs/ 下对应平台的 VERIFY 文档"),
    (EndpointMissing, EXIT_GONE,
     "端点已被官方下线，需要重新逆向找新端点"),
    (NotSupported, EXIT_UNSUPPORTED,
     "该平台不提供这个能力，按异常里的 hint 换条路"),
    (HttpError, EXIT_NETWORK,
     "网络层失败：检查网络或 --proxy 换出口"),
    (ValueError, EXIT_USAGE,
     "参数不对：检查子命令参数（如 --type 是否在该平台允许范围内）"),
]


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    debug = bool(os.environ.get("HIDDENAPI_DEBUG"))
    try:
        return args.fn(args)
    except Exception as exc:  # noqa: BLE001
        for exc_type, code, hint in _HINTS:
            if isinstance(exc, exc_type):
                print("[%s] %s" % (type(exc).__name__, exc), file=sys.stderr)
                body = getattr(exc, "body", "")
                if body:
                    print("响应片段: %s" % body[:400], file=sys.stderr)
                print("怎么办: %s" % hint, file=sys.stderr)
                if debug:
                    traceback.print_exc()
                return code
        print("[%s] %s" % (type(exc).__name__, exc), file=sys.stderr)
        if debug:
            traceback.print_exc()
        return EXIT_UNKNOWN


if __name__ == "__main__":
    raise SystemExit(main())

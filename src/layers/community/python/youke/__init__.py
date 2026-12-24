# -*- coding: utf-8 -*-
"""youke —— 把"APP 里有、网页上没有"的隐藏接口，做成统一的 Python 调用层。

    from youke import open_adapter
    api = open_adapter("coolapk")
    page = api.search("微信", type="apk")
    for it in page.items:
        print(it.title, it.extra.get("apkname"))

设计原则：
  1. 一个平台一个 adapter，统一 search()/detail()/suggest()
  2. 签名算法单独放 signers/，可独立复用
  3. 不登录就说不登录，被风控就说被风控 —— 绝不把失败伪装成"0 条结果"
  4. 主包只装「装上就能用」的平台；有登录墙的放 experimental/，默认不加载
"""
from __future__ import annotations

from typing import Any, List, Optional

from .core import (
    DEFAULT_UA,
    MOBILE_UA,
    TIER_EXPERIMENTAL,
    TIER_STABLE,
    AuthRequired,
    BaseAdapter,
    EndpointMissing,
    HiddenApiError,
    HttpClient,
    HttpError,
    Item,
    NotSupported,
    RequestRejected,
    RiskControl,
    SearchPage,
    all_adapters,
    get,
    names,
    tier_of,
)

def _resolve_version() -> str:
    """版本号只认安装元数据，别在源码里手写第二份。

    以前这里写死 "0.2.1"，而 PyPI 上发的是 1.0.0 —— 用户装了 1.0.0，`youke.__version__`
    却回 0.2.1，报 bug 时对不上号。现在读 dist-info，源码直接跑（没装）时退回 dev 标记。
    """
    try:
        from importlib.metadata import PackageNotFoundError, version
    except ImportError:  # Python < 3.8，本项目要求 >=3.9，纯兜底
        return "0+unknown"
    for dist in ("youke", "hiddenapi"):  # hiddenapi 是历史发行名
        try:
            return version(dist)
        except PackageNotFoundError:
            continue
        except Exception:  # noqa: BLE001
            break
    return "0+source"


__version__ = _resolve_version()

# 触发稳定适配器自动注册（失败只 warn）
from . import adapters  # noqa: E402,F401
from . import experimental  # noqa: E402


def enable_experimental(*which: str) -> List[str]:
    """显式开启实验性平台（有登录墙 / native 签名门槛的那些）。

        enable_experimental()          # 全部
        enable_experimental("zhihu")   # 只开知乎

    不调用也能用：open_adapter() 发现名字在实验区时会自动加载一次。
    """
    if not which:
        return experimental.load(None)
    out: List[str] = []
    for w in which:
        out.extend(experimental.load(w))
    return out


def open_adapter(name: str, http: Optional[HttpClient] = None, **opts: Any) -> BaseAdapter:
    """按名字创建适配器实例。

    Parameters
    ----------
    name : 平台名，如 "coolapk" / "bilibili" / "netease" / "weibo"
           也可以是实验性的 "douyin" / "zhihu" / "xiaohongshu"（会自动加载）
    http : 复用已有 HttpClient（想共享代理/限速时用）
    cookie : 登录态 Cookie 字符串，传给需要登录的平台
    """
    from .core.registry import has

    if not has(name):
        # 名字可能在实验区还没被 import，试一次再失败
        try:
            experimental.load(name)
        except KeyError:
            pass
    cls = get(name)
    return cls(http=http, **opts)


def search(name: str, keyword: str, page: int = 1, **opts: Any) -> SearchPage:
    """一行搜索：search("coolapk", "微信", type="apk")"""
    adapter_opts = {k: opts.pop(k) for k in list(opts) if k in ("cookie", "http", "proxy", "delay")}
    return open_adapter(name, **adapter_opts).search(keyword, page=page, **opts)


__all__ = [
    "open_adapter", "search", "enable_experimental",
    "BaseAdapter", "Item", "SearchPage", "HttpClient", "HttpError",
    # 失败类型：调用方应该按这五个分别 catch，而不是笼统的 RuntimeError
    "HiddenApiError", "AuthRequired", "RiskControl", "RequestRejected",
    "EndpointMissing", "NotSupported",
    "DEFAULT_UA", "MOBILE_UA",
    "get", "names", "all_adapters", "tier_of",
    "TIER_STABLE", "TIER_EXPERIMENTAL",
    "__version__",
]

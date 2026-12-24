# -*- coding: utf-8 -*-
"""异常体系 —— 「失败要能被程序分辨」，而不是一律 RuntimeError。

设计动机：这个库最怕的事是把「请求头没发全，服务端假装成功返回 0 条」
当成「真没数据」。所以每种失败都有独立类型，调用方可以精确 catch。

    AuthRequired     需要登录态（给了 cookie 就能过）
    RiskControl      撞风控/验证码（登录也未必能过，得换 IP 或降速）
    RequestRejected  请求本身不合格（签名错、头不全）—— 改代码能解决
    EndpointMissing  端点没了（官方下线或改名）—— 得重新逆向
    NotSupported     这个能力本适配器根本不提供

前四个都继承 HiddenApiError(RuntimeError)，老代码 except RuntimeError 照样兜得住；
NotSupported 继承 NotImplementedError，语义上区别于「我失败了」。
"""
from __future__ import annotations

from typing import Any, Dict, Optional


class HiddenApiError(RuntimeError):
    """所有「请求发出去但没拿到想要的东西」的基类。

    Attributes
    ----------
    platform : 平台名
    detail   : 服务端原话（截断后的 message）
    payload  : 原始响应 dict（排查用，别在业务里依赖）
    """

    def __init__(self, msg: str, platform: str = "", detail: str = "",
                 payload: Optional[Dict[str, Any]] = None):
        super().__init__(msg)
        self.platform = platform
        self.detail = detail
        self.payload = payload or {}

    def __str__(self) -> str:
        base = str(self.args[0]) if self.args else ""
        if self.platform:
            base = "[%s] %s" % (self.platform, base)
        if self.detail:
            base += " | 服务端原话: %s" % self.detail
        return base


class AuthRequired(HiddenApiError):
    """需要登录态。给 open_adapter(cookie=...) 就能过的那一类。"""


class RiskControl(HiddenApiError):
    """撞风控：验证码、设备指纹、频率限制。换 IP / 降速 / 换登录态才有戏。"""


class RequestRejected(HiddenApiError):
    """请求本身不合格：签名错了、头没发全、参数不对。改代码能解决。"""


class EndpointMissing(HiddenApiError):
    """端点不存在了（官方下线/改名）。改代码解决不了，得重新逆向。"""


class NotSupported(NotImplementedError):
    """本适配器不提供这个能力。与「请求失败」在语义上分开。"""

    def __init__(self, msg: str, platform: str = "", hint: str = ""):
        super().__init__(msg)
        self.platform = platform
        self.hint = hint

    def __str__(self) -> str:
        base = str(self.args[0]) if self.args else ""
        if self.platform:
            base = "[%s] %s" % (self.platform, base)
        if self.hint:
            base += " 可用替代: %s" % self.hint
        return base

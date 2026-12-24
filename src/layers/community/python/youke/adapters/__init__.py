# -*- coding: utf-8 -*-
"""稳定平台适配器：装上就能用，search() 直接出数据。

import 时自动注册。某个平台的依赖缺失时只 warn，不影响其它平台可用。
有登录墙/native 签名门槛的平台不在这里，见 youke.experimental。
"""
from __future__ import annotations

import os
import warnings

_BUILTIN = (
    "coolapk",
    "bilibili",
    "netease",
    "weibo",
)

_loaded = []
_failed = {}

for _mod in _BUILTIN:
    # 只对"文件在、导入却失败"的情况报警；未实现的平台静默跳过
    _path = os.path.join(os.path.dirname(__file__), _mod + ".py")
    if not os.path.exists(_path):
        continue
    try:
        __import__("%s.%s" % (__name__, _mod), fromlist=["*"])
        _loaded.append(_mod)
    except Exception as _exc:  # noqa: BLE001
        _failed[_mod] = "%s: %s" % (type(_exc).__name__, _exc)

if _failed:
    warnings.warn(
        "youke: 以下适配器未加载（依赖缺失或平台改版）：%s" % _failed,
        RuntimeWarning,
        stacklevel=2,
    )

__all__ = list(_loaded)

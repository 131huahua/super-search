# -*- coding: utf-8 -*-
"""取凭据：先环境变量，再回退到 HKCU\\Environment。

做什么：按变量名拿一个凭据值，拿不到返回空串。
输入：变量名，如 "TUNIU_API_KEY"。
输出：字符串（可能为空），永不抛异常。

为什么必须回退注册表：
    环境变量是在进程**启动那一刻**从父进程拷贝过来的。
    把新 key 写进 HKCU 之后，已经在跑的 Claude / DSH / hub-api
    它们的子进程读到的还是旧环境，表现为「明明配了却说没配」。
    回退到注册表，新凭据对下一次调用立刻生效，不用重启整个客户端。
    这也仍然符合「凭据只进 HKCU，不落仓库」的规矩——只是把读法放宽了一道。

为什么不用 os.environ.setdefault 顺手改写：
    改写只影响本进程，还会让「到底从哪来的」变得不可追；
    这里只读不写，谁配的、写在哪，一目了然。
"""

from __future__ import annotations

import os

try:
    import winreg
except ImportError:                     # 非 Windows 环境下退回纯环境变量
    winreg = None


def get(name: str) -> str:
    """取凭据。输入变量名；输出去空白后的值，没有则空串。"""
    value = (os.environ.get(name) or "").strip()
    if value or winreg is None:
        return value
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Environment") as key:
            value, _ = winreg.QueryValueEx(key, name)
    except OSError:                     # 键不存在、无权限，都当没配
        return ""
    return str(value or "").strip()


def has(name: str) -> bool:
    """是否配了。输入变量名；输出布尔。"""
    return bool(get(name))

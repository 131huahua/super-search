# -*- coding: utf-8 -*-
"""实验性平台：接口能摸到，但被登录墙或 native 签名挡住，只保留了能跑的那部分。

为什么单独放一个包
------------------
主包承诺「装上就能用」。这三个平台做不到这一点：
  * douyin       —— 搜索过签名后卡 status_code=2483「请先登录」；拿不到 App 级 X-Argus
  * zhihu        —— search_v3 被强制登录墙拦截（40353），不是签名问题
  * xiaohongshu  —— search/notes 需要真实 web_session（code -101）

它们能提供的免登录能力（热榜 / 联想词 / 探索流）是真的，但**默认不加载**：
一个包里一半接口不能用的挫败感，比只提供四个能用的平台更伤。想用就显式打开。

用法
----
    from youke import open_adapter, enable_experimental
    enable_experimental()                 # 全部打开
    enable_experimental("zhihu")          # 只开一个
    api = open_adapter("zhihu")

或者单次调用时让 open_adapter 自己加载（它是懒的）：

    open_adapter("zhihu")                 # 自动 import，无需先 enable
"""
from __future__ import annotations

import os
import warnings
from typing import Dict, List, Optional

#: 实验性平台名 -> 模块名（目前同名）
MODULES: Dict[str, str] = {
    "douyin": "douyin",
    "zhihu": "zhihu",
    "xiaohongshu": "xiaohongshu",
}

_loaded: List[str] = []
_failed: Dict[str, str] = {}


def available() -> List[str]:
    """文件实际存在的实验性平台。"""
    here = os.path.dirname(__file__)
    return [n for n, m in MODULES.items() if os.path.exists(os.path.join(here, m + ".py"))]


def load(name: Optional[str] = None) -> List[str]:
    """导入并注册实验性适配器。输入：平台名或 None（全部）；输出：当前已加载名单。

    已失败过的模块不再每次重试/重复告警：导入失败通常是缺依赖或缺文件，
    每次 open_adapter 都重新 __import__ 只会刷屏 warnings。
    """
    targets = available() if name is None else ([name] if name in MODULES else [])
    if name is not None and name not in MODULES:
        raise KeyError("没有实验性平台 %r，可选：%s" % (name, available()))
    newly_failed: Dict[str, str] = {}
    for n in targets:
        if n in _loaded or n in _failed:
            continue
        mod = MODULES[n]
        try:
            __import__("%s.%s" % (__name__, mod), fromlist=["*"])
            _loaded.append(n)
            _failed.pop(n, None)
        except Exception as exc:  # noqa: BLE001
            _failed[n] = "%s: %s" % (type(exc).__name__, exc)
            newly_failed[n] = _failed[n]
    # 只对本轮新失败的模块告警，避免已失败项在后续 load() 里被反复提示。
    if newly_failed:
        warnings.warn(
            "youke.experimental: 未加载 %s" % newly_failed, RuntimeWarning, stacklevel=2
        )
    return list(_loaded)


def loaded() -> List[str]:
    return list(_loaded)

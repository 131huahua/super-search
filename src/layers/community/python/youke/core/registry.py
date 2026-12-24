# -*- coding: utf-8 -*-
"""适配器注册表：@register 装饰器 + 名字查找 + 分级。

新增平台时不用改任何中心文件，只要在 adapters/（或 experimental/）下被 import 时 register 上就行。

分级（tier）：
  stable       主包承诺「装上就能用」，search() 直接返回数据
  experimental 接口能摸到，但被登录墙/native 签名挡住，默认不加载
"""
from __future__ import annotations

from typing import Dict, List, Type

from .base import TIER_EXPERIMENTAL, TIER_STABLE, BaseAdapter

_REGISTRY: Dict[str, Type[BaseAdapter]] = {}
_ALIASES: Dict[str, str] = {}


def register(cls: Type[BaseAdapter]) -> Type[BaseAdapter]:
    if not getattr(cls, "name", ""):
        raise ValueError("%s 缺少 name 属性" % cls.__name__)
    _REGISTRY[cls.name] = cls
    for alias in getattr(cls, "aliases", ()) or ():
        # 必须和 resolve() 用同一套归一化，否则含大写 ASCII 的别名（如 'B站'）
        # 存进去是原样、查出来已被 lower() 成 'b站'，永远命中不了
        _ALIASES[alias.strip().lower()] = cls.name
    return cls


def resolve(name: str) -> str:
    """别名 -> 正式名（不做存在性检查）。大小写与首尾空格都不敏感，中文别名安全。"""
    key = name.strip().lower()
    return _ALIASES.get(key, key)


def get(name: str) -> Type[BaseAdapter]:
    key = resolve(name)
    if key not in _REGISTRY:
        raise KeyError(
            "未知平台 %r，可用：%s" % (name, ", ".join(sorted(_REGISTRY)) or "(空)")
        )
    return _REGISTRY[key]


def has(name: str) -> bool:
    return resolve(name) in _REGISTRY


def names(include_experimental: bool = False) -> List[str]:
    out = []
    for n, cls in _REGISTRY.items():
        tier = getattr(cls, "tier", TIER_STABLE)
        if not include_experimental and tier == TIER_EXPERIMENTAL:
            continue
        out.append(n)
    return sorted(out)


def tier_of(name: str) -> str:
    return getattr(get(name), "tier", TIER_STABLE)


def all_adapters() -> Dict[str, Type[BaseAdapter]]:
    return dict(_REGISTRY)

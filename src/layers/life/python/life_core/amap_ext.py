# -*- coding: utf-8 -*-
"""高德扩展：复用 life_core.amap 的限速与 key 解析，补逆地理编码。

做什么：地理编码、路线、逆地理（坐标→城市名/可读地名）。
输入：坐标或地址。
输出：统一 {ok, data, source, note} 或字符串/None。
为什么内置：从原 hub 的 amap_ext 迁入 life_core，随 Super Search 打包，不依赖仓库外目录。
"""

from __future__ import annotations

from typing import Any

from . import amap


def _wrap(fn, *args, **kwargs) -> dict:
    """调 nearby_mcp 的函数并包成统一形状。输入函数与参数；输出 {ok,...}。"""
    try:
        return {"ok": True, "data": fn(*args, **kwargs), "source": "amap", "note": ""}
    except Exception as e:                      # 网络/key 问题都退成结构化错误
        return {"ok": False, "data": None, "source": "amap", "note": str(e)[:300]}


def geocode(address: str, city: str = "") -> dict:
    """地址 → 坐标。输入地址/城市；输出统一结果（data 含 lon/lat）。"""
    return _wrap(amap.geocode, address, city)


def route(origin: str, destination: str, mode: str = "driving",
          city: str = "") -> dict:
    """算路线。输入 "lon,lat" 两端与模式；输出距离/耗时。"""
    return _wrap(amap.route, origin, destination, mode, city)


def regeo_city(lat: float, lon: float) -> str | None:
    """坐标 → 城市名。输入 GCJ-02 坐标；输出城市名或 None。

    为什么单独一个函数：12306 与飞猪要的是城市名，不是完整地址；
    直辖市返回的 city 字段常为空，要退回 province。
    """
    payload = amap.http_json(
        f"{amap.AMAP_REST}/v3/geocode/regeo",
        {"key": amap.load_key(), "location": f"{lon:.6f},{lat:.6f}", "extensions": "all"},
    )
    amap._check(payload, "逆地理编码")
    comp = (payload.get("regeocode") or {}).get("addressComponent") or {}
    city = comp.get("city") or comp.get("province") or ""
    if isinstance(city, list):          # 高德对空值有时给 [] 而不是 ""
        city = ""
    return str(city).rstrip("市") or None


def regeo_name(lat: float, lon: float) -> str | None:
    """坐标 → 可读地名（商圈/建筑/小区）。

    输入 GCJ-02 坐标；输出名字或 None。
    为什么先取建筑/小区再退商圈：常去点最理想的名字是「XX 大厦」「XX 小区」，
    没有具体楼名时才退到「江汉路」「光谷」这种片区名。
    为什么 extensions=all：base 模式不返回 building/neighborhood，只有 all 才有。
    """
    payload = amap.http_json(
        f"{amap.AMAP_REST}/v3/geocode/regeo",
        {"key": amap.load_key(), "location": f"{lon:.6f},{lat:.6f}", "extensions": "all"},
    )
    amap._check(payload, "逆地理编码")
    rc = payload.get("regeocode") or {}
    comp: dict[str, Any] = rc.get("addressComponent") or {}
    for key in ("building", "neighborhood"):
        node = comp.get(key) or {}
        if isinstance(node, dict) and node.get("name"):
            return str(node["name"])
    areas = comp.get("businessAreas") or []
    if areas and areas[0].get("name"):
        return str(areas[0]["name"])
    addr = rc.get("formatted_address")
    return addr[:24] if addr else None

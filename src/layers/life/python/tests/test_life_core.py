# -*- coding: utf-8 -*-
"""生活服务 Python 层回归测试。

做什么：覆盖 OCR 复核中确认的真实缺陷——高德 v4 骑行状态码、逆地理限速与字段归一、
滴滴 URL key 判断与通知响应、定位库列/类型校验、缓存连接关闭、日期规范化、
周边缓存距离与大 limit 复用。
输入：pytest；输出：断言结果。
为什么在这里：life_core 被 Node 桥接调用，纯 Python 逻辑用 pytest 直接验证更快也更稳。
"""

from __future__ import annotations

import json
import sqlite3
import time
from datetime import date, datetime as real_datetime
from pathlib import Path

import pytest

import life_bridge
from life_core import amap, amap_ext, db, didi, train


# ---------------------------------------------------------------- 高德 amap

def test_open_now_handles_unpadded_hours(monkeypatch):
    """无前导零的营业时间（9:00-22:00）也要按分钟数正确比较。"""

    class FixedDatetime:
        fixed = real_datetime(2026, 12, 25, 10, 0)

        @classmethod
        def now(cls):
            return cls.fixed

    monkeypatch.setattr(amap, "datetime", FixedDatetime)
    assert amap._open_now("9:00-22:00") is True
    assert amap._open_now("09:00-22:00") is True
    assert amap._open_now("8:00-9:30") is False
    FixedDatetime.fixed = real_datetime(2026, 12, 25, 23, 30)
    assert amap._open_now("22:00-5:00") is True
    assert amap._open_now("9:00-22:00") is False


def test_as_text_normalizes_structured_values():
    """结构化字段不能把 Python repr 透给模型。"""
    assert amap._as_text("ok") == "ok"
    assert amap._as_text([]) == ""
    assert amap._as_text(None) == ""
    assert amap._as_text({"name": "光谷"}) == "光谷"
    assert amap._as_text({"name": []}) == ""
    assert amap._as_text({"other": 1}) == ""
    assert amap._as_text(5) == "5"


def test_route_v4_bicycling_status_and_non_dict_data(monkeypatch):
    """v4 bicycling 用 errcode/errmsg；成功与失败都要按 v4 口径判断。"""
    monkeypatch.setattr(amap, "load_key", lambda: "test-key")
    monkeypatch.setattr(amap, "_throttle", lambda: None)

    monkeypatch.setattr(amap, "http_json", lambda url, params, timeout=15: {
        "errcode": 0,
        "errmsg": "OK",
        "data": {"paths": [{"distance": "1200", "duration": "300"}]},
    })
    res = amap.route("116.3,39.9", "116.4,39.9", "bicycling")
    assert res["mode"] == "bicycling"
    assert res["distance_m"] == 1200
    assert res["duration_s"] == 300

    monkeypatch.setattr(amap, "http_json", lambda url, params, timeout=15: {
        "errcode": 10001,
        "errmsg": "INVALID_USER_KEY",
    })
    with pytest.raises(amap.AmapError) as exc:
        amap.route("116.3,39.9", "116.4,39.9", "bicycling")
    message = str(exc.value)
    assert "INVALID_USER_KEY" in message
    assert "errcode=10001" in message
    assert "key 无效" in message  # 复用了 10001 的修复提示

    monkeypatch.setattr(amap, "http_json", lambda url, params, timeout=15: {
        "errcode": 0,
        "errmsg": "OK",
        "data": [],  # 异常结构：data 不是 dict 也不能抛 AttributeError
    })
    with pytest.raises(amap.AmapError, match="没规划出"):
        amap.route("116.3,39.9", "116.4,39.9", "bicycling")


# ---------------------------------------------------------------- 高德扩展 amap_ext

def test_regeo_city_throttles_and_falls_back_from_list_city(monkeypatch):
    """逆地理编码要走统一限速；city 为非空列表时仍回退 province。"""
    throttled = []
    monkeypatch.setattr(amap_ext.amap, "load_key", lambda: "k")
    monkeypatch.setattr(amap_ext.amap, "_throttle", lambda: throttled.append(1))
    monkeypatch.setattr(amap_ext.amap, "http_json", lambda url, params, timeout=15: {
        "status": "1", "info": "OK", "infocode": "10000",
        "regeocode": {"addressComponent": {"city": ["北京市"], "province": "北京"}},
    })
    assert amap_ext.regeo_city(39.9, 116.3) == "北京"
    assert len(throttled) == 1


def test_regeo_name_handles_malformed_areas_and_throttles(monkeypatch):
    """businessAreas 元素不是 dict / name 不是字符串时不崩，且走限速。"""
    throttled = []
    monkeypatch.setattr(amap_ext.amap, "load_key", lambda: "k")
    monkeypatch.setattr(amap_ext.amap, "_throttle", lambda: throttled.append(1))
    responses = iter([
        {
            "status": "1", "info": "OK", "infocode": "10000",
            "regeocode": {
                "addressComponent": {
                    "businessAreas": [[], {"name": ["光谷"]}],
                },
                "formatted_address": "武汉市洪山区珞喻路",
            },
        },
        {
            "status": "1", "info": "OK", "infocode": "10000",
            "regeocode": {
                "addressComponent": {
                    "neighborhood": {"name": []},
                    "businessAreas": [[], {"name": "江汉路"}],
                },
                "formatted_address": "武汉市",
            },
        },
    ])
    monkeypatch.setattr(amap_ext.amap, "http_json", lambda url, params, timeout=15: next(responses))
    assert amap_ext.regeo_name(30.5, 114.3) == "武汉市洪山区珞喻路"[:24]
    assert amap_ext.regeo_name(30.5, 114.3) == "江汉路"
    assert len(throttled) == 2


# ---------------------------------------------------------------- 滴滴 didi

def test_didi_endpoint_and_available_parse_real_key_param(monkeypatch):
    """monkey=/apikey= 不能被当成已带 key；尾随空白 URL 要 strip。"""
    monkeypatch.setattr(didi.creds, "get", lambda name: "K+1")
    monkeypatch.setattr(didi.creds, "has", lambda name: False)

    monkeypatch.setenv("DIDI_MCP_URL", "https://example.test/mcp?monkey=1")
    assert didi._endpoint() == "https://example.test/mcp?monkey=1&key=K%2B1"
    assert didi.available() is False

    monkeypatch.setenv("DIDI_MCP_URL", "https://example.test/mcp?apikey=x")
    assert didi._endpoint() == "https://example.test/mcp?apikey=x&key=K%2B1"
    assert didi.available() is False

    monkeypatch.setenv("DIDI_MCP_URL", "  https://example.test/mcp?key=abc  ")
    assert didi._endpoint() == "https://example.test/mcp?key=abc"
    assert didi.available() is True

    monkeypatch.setenv("DIDI_MCP_URL", "   ")
    assert didi._endpoint() == didi.DEFAULT_BASE + "?key=K%2B1"

    monkeypatch.delenv("DIDI_MCP_URL", raising=False)
    assert didi._endpoint() == didi.DEFAULT_BASE + "?key=K%2B1"


def test_didi_price_number_prefers_yuan_segment():
    """priceText 同时含距离和金额时不能把距离当价格。"""
    assert didi._price_number("约 1.2 公里，约 25 元") == 25
    assert didi._price_number("约 73 元") == 73
    assert didi._price_number("¥25-30") == 25
    assert didi._price_number("暂无") is None


def test_didi_post_notification_does_not_return_sse_event(monkeypatch):
    """无 id 的通知请求不能把服务端 SSE 事件当成结果返回。"""

    class FakeResponse:
        headers = {}

        def __init__(self, body: str):
            self._body = body

        def read(self) -> bytes:
            return self._body.encode("utf-8")

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    class FakeOpener:
        def __init__(self, body: str):
            self.body = body

        def open(self, req, timeout=20):
            return FakeResponse(self.body)

    monkeypatch.setattr(didi, "_endpoint", lambda: "https://example.test/mcp")
    monkeypatch.setattr(didi, "_OPENER", FakeOpener(
        'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n'
    ))
    assert didi._post({"jsonrpc": "2.0", "method": "notifications/initialized"}, "sid-1") == (
        None, "sid-1", ""
    )

    # 普通请求仍按 id 匹配结果
    body = (
        'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n'
        'data: {"jsonrpc":"2.0","id":2,"result":{"ok":1}}\n\n'
    )
    monkeypatch.setattr(didi, "_OPENER", FakeOpener(body))
    resp, sid, err = didi._post({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, None)
    assert err == ""
    assert resp == {"jsonrpc": "2.0", "id": 2, "result": {"ok": 1}}
    assert sid is None


# ---------------------------------------------------------------- 数据层 db

def _make_location_db(path: Path, columns: str, values: tuple) -> None:
    """建一个测试用 location.db。输入路径、列定义 SQL 与一行值；无输出。"""
    path.unlink(missing_ok=True)
    conn = sqlite3.connect(path)
    try:
        conn.execute(f"CREATE TABLE location ({columns})")
        placeholders = ",".join("?" for _ in values)
        conn.execute(f"INSERT INTO location VALUES ({placeholders})", values)
        conn.commit()
    finally:
        conn.close()


def test_latest_location_requires_columns_and_numeric_ts(monkeypatch, tmp_path):
    """缺列或 ts 非数字时抛带说明的 LookupError；字符串数字也能解析。"""
    path = tmp_path / "location.db"
    monkeypatch.setattr(db, "LOCATION_DB", path)

    _make_location_db(path, "ts INTEGER, lat REAL", (int(time.time() * 1000), 23.2))
    with pytest.raises(LookupError, match="lon"):
        db.latest_location()

    _make_location_db(path, "ts TEXT, lat REAL, lon REAL", ("bad", 23.2, 113.3))
    with pytest.raises(LookupError, match="location.ts"):
        db.latest_location()

    columns = (
        "ts TEXT, lat REAL, lon REAL, gcj_lat REAL, gcj_lon REAL, "
        "stale INTEGER, acc REAL, source TEXT, tracker TEXT"
    )
    _make_location_db(
        path,
        columns,
        (str(int(time.time() * 1000)), 23.2, 113.3, 23.21, 113.31, 0, 12.5, "module", "t"),
    )
    loc = db.latest_location()
    assert loc["lat"] == 23.21 and loc["lon"] == 113.31
    assert loc["coordinate_system"] == "gcj02"
    assert loc["source"] == "module"


def test_cache_conn_closes_connection_when_create_table_fails(monkeypatch, tmp_path):
    """建表失败也不能泄漏已经打开的 SQLite 连接。"""
    monkeypatch.setattr(db, "CACHE_DB", tmp_path / "nearby.db")
    closed = []

    class FakeConn:
        def execute(self, *args, **kwargs):
            raise sqlite3.OperationalError("boom")

        def close(self):
            closed.append(True)

    monkeypatch.setattr(db.sqlite3, "connect", lambda path: FakeConn())
    with pytest.raises(sqlite3.OperationalError):
        db._cache_conn()
    assert closed == [True]


# ---------------------------------------------------------------- 12306 train

def test_prep_normalizes_date_and_reads_today_once(monkeypatch):
    """_prep 返回补零日期，且空日期只取一次「今天」。"""
    calls = {"today": 0}
    fixed_today = date(2026, 1, 5)

    def fake_today():
        calls["today"] += 1
        return fixed_today

    monkeypatch.setattr(train, "_today", fake_today)
    monkeypatch.setattr(train, "resolve_station", lambda name: {"name": name, "code": "AAA"})

    day, origin, dest = train._prep("广州南", "深圳北", "2026-1-5")
    assert day == "2026-01-05"
    assert calls["today"] == 1
    assert origin["code"] == "AAA" and dest["code"] == "AAA"

    calls["today"] = 0
    day, _, _ = train._prep("广州南", "深圳北", "")
    assert day == "2026-01-05"
    assert calls["today"] == 1


def test_location_geocode_rejects_missing_coordinates(monkeypatch):
    """高德地理编码成功但没返回坐标时走失败，不能把 None 写进摘要和 items。"""
    monkeypatch.setattr(amap_ext, "geocode", lambda address, city="": {
        "ok": True, "data": {"formatted_address": "某地"}, "source": "amap", "note": "",
    })
    res = life_bridge.service_location({"mode": "geocode", "address": "某地"})
    assert res["ok"] is False
    assert "有效坐标" in res["note"]


# ---------------------------------------------------------------- 桥接 near by 缓存

def test_nearby_cache_recomputes_distance_and_respects_limit(monkeypatch, tmp_path):
    """缓存命中时按本次中心重算距离；缓存 limit 不够重新拉取。"""
    monkeypatch.setattr(db, "CACHE_DB", tmp_path / "nearby.db")
    calls = []

    poi_a = {
        "name": "A", "poi_id": "a", "cat": "", "cat_group": "吃",
        "dist_m": 100, "rating": "", "cost": "", "opentime_today": "",
        "open_now": None, "tel": "", "tag": "", "business_area": "",
        "address": "", "lon": 113.3002, "lat": 23.2002,
    }
    poi_b = {
        "name": "B", "poi_id": "b", "cat": "", "cat_group": "吃",
        "dist_m": 200, "rating": "", "cost": "", "opentime_today": "",
        "open_now": None, "tel": "", "tag": "", "business_area": "",
        "address": "", "lon": 113.3005, "lat": 23.2005,
    }

    def fake_around(lon, lat, radius=1000, cat="all", keyword="", page=1, page_size=25):
        calls.append((lat, lon, page))
        return [dict(poi_a), dict(poi_b)]

    monkeypatch.setattr(amap, "around", fake_around)

    first = life_bridge.service_nearby({
        "lat": 23.2, "lon": 113.3, "radius": 1000, "cat": "吃", "limit": 2,
    })
    assert first["ok"] is True
    assert len(calls) == 1
    assert first["items"][0]["distance_m"] == 100

    # 同一 0.001 度网格内的另一个中心：应命中缓存，但距离按新中心重算
    second = life_bridge.service_nearby({
        "lat": 23.2004, "lon": 113.3004, "radius": 1000, "cat": "吃", "limit": 2,
    })
    assert second["ok"] is True
    assert len(calls) == 1
    assert second["meta"]["cached"] is True
    assert second["meta"]["center"] == {"lat": 23.2004, "lon": 113.3004}
    # 新中心离 B 更近：距离要按新中心重算并重新排序，而不是沿用旧中心的 A=100/B=200
    assert second["items"][0]["name"] == "B"
    assert second["items"][0]["distance_m"] < 30
    assert second["items"][1]["distance_m"] < 60

    # 小 limit 可复用现有缓存（不触发新请求）
    small = life_bridge.service_nearby({
        "lat": 23.2004, "lon": 113.3004, "radius": 1000, "cat": "吃", "limit": 1,
    })
    assert small["ok"] is True
    assert len(calls) == 1
    assert len(small["items"]) == 1

    # 大 limit 超过缓存里上次的 limit：必须重新拉，不能少返回或误命中
    large = life_bridge.service_nearby({
        "lat": 23.2004, "lon": 113.3004, "radius": 1000, "cat": "吃", "limit": 3,
    })
    assert large["ok"] is True
    assert len(calls) == 2
    assert large["meta"]["cached"] is False
    assert len(large["items"]) == 2  # fake API 只有两条，但确实重新请求了

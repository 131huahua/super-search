#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""数据层：读手机定位 + 存周边搜索结果缓存。

做什么：
    1. 从 phone-hub 的 location.db 读最新一条定位（只读，不写别人的库）
    2. 维护自己的 nearby.db，缓存高德周边搜索结果，省额度

输入：
    无命令行参数；被 server.py / amap.py 调用

输出：
    latest_location() → dict；cache_get/cache_put 读写 SQLite

为什么这么设计：
    - location.db 用 mode=ro 打开：那是 phone-hub 的库，我们只是借来看，
      绝不能因为一个 bug 把它写坏。
    - 优先 gcj_lat/gcj_lon：高德 POI 接口要的就是 GCJ-02，库里现成有，
      直接用比再做一次坐标转换稳（转换代码本身也会引入误差）。
    - 缓存键按 0.001 度网格取整（约 100 米）：同一栋楼里走动不会因为
      坐标差几十米就打穿缓存，但换条街就会命中新键，不会拿到错误的店。
"""

from __future__ import annotations

import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path

import os

# 数据目录默认在 ~/.websearch/life/；部署到别的机器/别的定位来源时用环境变量覆盖，
# 源码里不写死个人路径。定位库只读，缓存库自建。
def _default_data_dir() -> Path:
    return Path(os.environ.get("SUPER_LIFE_DATA_DIR") or (Path.home() / ".websearch" / "life"))


LOCATION_DB = Path(
    os.environ.get("SUPER_LIFE_LOCATION_DB") or str(_default_data_dir() / "location.db")
).expanduser()
CACHE_DB = Path(
    os.environ.get("SUPER_LIFE_NEARBY_DB") or str(_default_data_dir() / "nearby.db")
).expanduser()

# 超过这个秒数就把定位标记为「可能过期」。
# 手机锁屏进入 Doze 后模块会停止上报（交接文档已知坑 #7），
# 5 分钟是「还基本可信」和「多半已经睡了」的分界。
STALE_AFTER_S = 300

# 缓存有效期：同一位置 5 分钟内复用。
CACHE_TTL_S = 300

# 网格精度：3 位小数 ≈ 110 米（纬度）/ 100 米（北纬 23 度的经度）
GRID_DECIMALS = 3


def latest_location() -> dict:
    """读 location.db 里最新一条定位。

    输入：无
    输出：dict，字段见下面 return；库不存在或没有数据时抛 FileNotFoundError / LookupError
    为什么不用 ORDER BY rowid：ts 是上报时间戳（毫秒），比自增 rowid 更可信——
    队列补传的旧点 rowid 更新但 ts 更早，按 ts 排才对。
    """
    if not LOCATION_DB.exists():
        raise FileNotFoundError(f"找不到定位库：{LOCATION_DB}")

    # 列名以 PRAGMA 实测为准：source 表示来源（module/colota），stale 是入库端打的标记。
    # 用 `select *` 加列名映射而不是写死列顺序——phone-hub 改表结构时不会静默错位。
    conn = sqlite3.connect(f"file:{LOCATION_DB}?mode=ro", uri=True)
    try:
        row = conn.execute("SELECT * FROM location ORDER BY ts DESC LIMIT 1").fetchone()
        cols = [d[1] for d in conn.execute("PRAGMA table_info(location)")]
    finally:
        conn.close()

    if not row:
        raise LookupError("location.db 里一条定位都没有")

    r = dict(zip(cols, row))
    missing = [name for name in ("ts", "lat", "lon") if name not in r]
    if missing:
        raise LookupError(f"location 表缺少必需列：{', '.join(missing)}")
    # ts 必须能转成数字：SQLite 动态类型下可能是字符串/None，直接除法会抛无上下文的
    # TypeError；转 float 同时兼容字符串数字，失败时抛带列名的 LookupError。
    try:
        ts = float(r["ts"]) / 1000.0
    except (TypeError, ValueError):
        raise LookupError(f"location.ts 不是数字时间戳：{r['ts']!r}") from None
    lat, lon = r["lat"], r["lon"]
    gcj_lat, gcj_lon = r.get("gcj_lat"), r.get("gcj_lon")

    # 高德要 GCJ-02；库里没有转换值时退回原始 WGS-84（会有几百米偏移，但总比没有强）
    use_gcj = gcj_lat is not None and gcj_lon is not None

    age = max(0.0, time.time() - ts)

    # 两个 stale 来源取并集：入库端已经判定过期的，或者时间太旧的
    ingest_stale = bool(r.get("stale"))
    too_old = age > STALE_AFTER_S

    return {
        "lat": gcj_lat if use_gcj else lat,
        "lon": gcj_lon if use_gcj else lon,
        "ts": datetime.fromtimestamp(ts, tz=timezone.utc).astimezone().isoformat(timespec="seconds"),
        "age_seconds": int(age),
        "accuracy_m": r.get("acc"),
        "source": r.get("source"),
        "tracker": r.get("tracker"),
        "coordinate_system": "gcj02" if use_gcj else "wgs84",
        "stale": ingest_stale or too_old,
        "note": _staleness_note(age) if not ingest_stale else "入库时已被标记为过期点",
    }


def _staleness_note(age_s: float) -> str:
    """把「多久没更新」翻译成一句人话，给 agent 直接引用。

    输入：距上次定位的秒数
    输出：中文字符串
    为什么返回给 agent 而不是自己判断要不要报：判断该不该提醒用户是模型的事，
    数据层只负责把事实说清楚，不越界。
    """
    if age_s <= 60:
        return "定位新鲜"
    if age_s <= STALE_AFTER_S:
        return f"定位 {int(age_s)} 秒前，可用"
    if age_s <= 1800:
        return f"定位已 {int(age_s / 60)} 分钟未更新，手机可能锁屏休眠了，位置未必准"
    return f"定位已 {int(age_s / 60)} 分钟未更新，很可能不是当前位置，请让用户确认"


def grid_key(lat: float, lon: float, radius: int, cat: str, keyword: str) -> str:
    """把一次查询归一成一个缓存键。

    输入：中心坐标、半径、品类、关键词
    输出：字符串键
    为什么带上 radius 和 cat：同样坐标查 300 米和查 3 公里返回的完全不是一回事，
    不能共用一份结果；品类同理。
    """
    return "|".join([
        f"{lat:.{GRID_DECIMALS}f}",
        f"{lon:.{GRID_DECIMALS}f}",
        str(int(radius)),
        cat,
        (keyword or "").strip(),
    ])


def _cache_conn() -> sqlite3.Connection:
    """打开（必要时创建）缓存库。

    输入：无
    输出：sqlite3.Connection
    为什么建表失败要手动 close：调用方拿到连接后才进 try/finally，
    若 CREATE TABLE 在这里抛异常，连接还没交出去就泄漏了。
    """
    CACHE_DB.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(CACHE_DB)
    try:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS poi_cache ("
            "  k TEXT PRIMARY KEY,"
            "  payload TEXT NOT NULL,"
            "  created_at INTEGER NOT NULL"
            ")"
        )
    except Exception:
        conn.close()
        raise
    return conn


def cache_get(key: str) -> str | None:
    """取缓存。输入键；输出 JSON 字符串或 None（没命中或已过期）。"""
    conn = _cache_conn()
    try:
        row = conn.execute(
            "SELECT payload, created_at FROM poi_cache WHERE k = ?", (key,)
        ).fetchone()
        if not row:
            return None
        payload, created_at = row
        if time.time() - created_at > CACHE_TTL_S:
            # 过期就顺手删掉，避免表越滚越大
            conn.execute("DELETE FROM poi_cache WHERE k = ?", (key,))
            conn.commit()
            return None
        return payload
    finally:
        conn.close()


def cache_put(key: str, payload: str) -> None:
    """写缓存。输入键与 JSON 字符串；输出无。同键覆盖。"""
    conn = _cache_conn()
    try:
        conn.execute(
            "INSERT INTO poi_cache (k, payload, created_at) VALUES (?, ?, ?) "
            "ON CONFLICT(k) DO UPDATE SET payload = excluded.payload, "
            "created_at = excluded.created_at",
            (key, payload, int(time.time())),
        )
        conn.commit()
    finally:
        conn.close()


def cache_stats() -> dict:
    """缓存概况，给自检用。输入无；输出条数与最老/最新时间。"""
    conn = _cache_conn()
    try:
        n, oldest, newest = conn.execute(
            "SELECT COUNT(*), MIN(created_at), MAX(created_at) FROM poi_cache"
        ).fetchone()
    finally:
        conn.close()
    return {"entries": n or 0, "oldest": oldest, "newest": newest}

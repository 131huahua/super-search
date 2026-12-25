#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Super Search 生活服务桥（内置版）：调用随仓库打包的 scripts/life_core 模块。

做什么：从 stdin 读一个 JSON 请求（service = train / train_transfers / train_sale_time / train_decide / taxi / nearby / location / route），按 service 调用
        本仓库内置的 life_core（12306 train.py、高德 amap.py/amap_ext.py、滴滴 didi.py、定位 db.py），
        把结果归一化成统一的 {service, ok, source, note, summary, items, meta} 结构写到 stdout。
输入：stdin JSON；输出：stdout JSON（UTF-8）；stderr 只写诊断信息。
为什么全部内置：对外分发时只交付 Super Search 一个包，不依赖仓库外的个人 hub / nearby_mcp 目录，
        也不在源码里写死任何个人路径。数据位置与凭据通过环境变量配置：
        SUPER_LIFE_DATA_DIR / SUPER_LIFE_LOCATION_DB / SUPER_LIFE_NEARBY_DB / SUPER_LIFE_STATION_CACHE
        AMAP_KEY（或 SUPER_LIFE_AMAP_KEY） / DIDI_MCP_KEY / DIDI_MCP_URL。
为什么结果永远返回合法 JSON（包括业务失败）：Node 侧用 zod 校验输出；抛栈会变成不可读的进程错误，
        ok=false + note 能把「没配 key / 定位过期 / 12306 反爬」等真实原因带回给模型。
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

# 让 `from life_core import ...` 在任意 cwd 下都能找到同目录的内置模块
sys.path.insert(0, str(Path(__file__).resolve().parent))


def _fail(service: str, source: str, note: str) -> dict:
    """构造统一的失败结果。输入 service/source/原因；输出 LifeResult dict。"""
    return {
        "service": service,
        "ok": False,
        "source": source,
        "note": str(note)[:500],
        "summary": f"生活服务调用失败（{service}）：{str(note)[:300]}",
        "items": [],
        "meta": {},
    }


def _fmt_train(t: dict) -> str:
    """把一趟车压成一行可读摘要。输入 train dict；输出字符串。"""
    seats = t.get("seats") or {}
    prices = t.get("prices") or {}
    seat_bits = []
    for seat in list(prices.keys())[:3] or list(seats.keys())[:3]:
        p = prices.get(seat) or {}
        price = p.get("price")
        list_price = p.get("list_price")
        left = seats.get(seat, "")
        seg = f"{seat} {left}".strip()
        if price is not None:
            seg += f" ¥{price}"
            if list_price is not None and list_price != price:
                seg += f"（公布 ¥{list_price}）"
        seat_bits.append(seg)
    head = f"{t.get('train', '?')} {t.get('depart', '?')}→{t.get('arrive', '?')} {t.get('from_station', '')}→{t.get('to_station', '')} {t.get('duration', '')}".strip()
    return head + (" ｜ " + " / ".join(seat_bits) if seat_bits else "")


def service_train(req: dict) -> dict:
    """查火车票（12306，内置 life_core.train）。"""
    origin = str(req.get("from") or "").strip()
    dest = str(req.get("to") or "").strip()
    if not origin or not dest:
        return _fail("train", "12306", "train 需要 from 和 to（出发站/到达站）")
    date = str(req.get("date") or "").strip()
    try:
        limit = max(1, min(50, int(req.get("limit") or 10)))
    except (TypeError, ValueError):
        return _fail("train", "12306", "limit 必须是 1–50 的整数")
    from life_core import train

    try:
        data = train.query(
            from_station=origin, to_station=dest, date=date, train_types="", limit=limit
        )
    except Exception as exc:  # noqa: BLE001 - 12306 反爬/网络错误归一成可读失败
        return _fail("train", "12306", f"12306 查询失败：{exc}")
    if not isinstance(data, dict):
        return _fail("train", "12306", "12306 返回结构异常")
    trains = data.get("trains") or []
    items = []
    for t in trains:
        items.append(
            {
                "train": t.get("train"),
                "from_station": t.get("from_station"),
                "to_station": t.get("to_station"),
                "depart": t.get("depart"),
                "arrive": t.get("arrive"),
                "duration": t.get("duration"),
                "seats": t.get("seats") or {},
                "prices": t.get("prices") or {},
            }
        )
    date_text = data.get("date") or date or "今天"
    summary = f"{origin} → {dest}（{date_text}）共 {len(items)} 趟。"
    if items:
        summary += " 前几趟：" + "；".join(_fmt_train(t) for t in items[:3])
    if data.get("note"):
        summary += f" 备注：{str(data.get('note'))[:160]}"
    meta = {
        "from": data.get("from") or origin,
        "to": data.get("to") or dest,
        "date": date_text,
        "count": data.get("count", len(items)),
        "currency": data.get("currency") or "CNY",
    }
    return {
        "service": "train",
        "ok": True,
        "source": "12306",
        "note": str(data.get("note") or ""),
        "summary": summary,
        "items": items,
        "meta": meta,
    }


def service_taxi(req: dict) -> dict:
    """打车估价（内置 life_core.didi，只读估价，不会下单）。"""
    try:
        coords = [float(req[k]) for k in ("from_lng", "from_lat", "to_lng", "to_lat")]
    except (KeyError, TypeError, ValueError):
        return _fail("taxi", "didi", "taxi 需要 from_lng/from_lat/to_lng/to_lat 四个数字坐标")
    city = str(req.get("city") or "").strip()
    from_name = str(req.get("from_name") or "出发地").strip()
    to_name = str(req.get("to_name") or "目的地").strip()
    from life_core import didi

    res = didi.estimate(coords[0], coords[1], coords[2], coords[3], city, from_name, to_name)
    if not res.get("ok"):
        return _fail("taxi", "didi", res.get("note") or "滴滴估价失败")
    raw_items = res.get("items") or []
    items = [
        {
            "product": it.get("product"),
            "category": it.get("category"),
            "price_text": it.get("price_text"),
            "price": it.get("price"),
        }
        for it in raw_items
    ]
    summary = f"滴滴估价 {from_name} → {to_name}" + (f"（{city}）" if city else "") + f"：{len(items)} 种车型。"
    if items:
        summary += " " + "；".join(
            f"{it['product'] or '车型'} {it['price_text'] or ''}".strip() for it in items[:3]
        )
    return {
        "service": "taxi",
        "ok": True,
        "source": "didi",
        "note": str(res.get("note") or ""),
        "summary": summary,
        "items": items,
        "meta": {
            "from": {"lng": coords[0], "lat": coords[1], "name": from_name},
            "to": {"lng": coords[2], "lat": coords[3], "name": to_name},
            "city": city,
            "trace_id": res.get("trace_id"),
        },
    }


def _haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """两点间球面直线距离（米）。输入两个 GCJ-02 纬度/经度；输出米数。

    为什么缓存命中时要重算：缓存键按 0.001 度网格（约 100 米）共享，命中时本次
    请求中心可能已在同网格内挪了位置；不重算就会把旧中心的 distance_m 当成新中心的。
    高德 nearby 返回的 distance 本身就是中心点到 POI 的直线距离，口径一致。
    """
    radius = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlmb = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dlmb / 2) ** 2
    return 2 * radius * math.asin(min(1.0, math.sqrt(a)))


def service_nearby(req: dict) -> dict:
    """附近搜索（内置 life_core.amap 高德周边 + db 缓存；不传坐标用手机最新定位）。"""
    from life_core import amap, db

    lat = req.get("lat")
    lon = req.get("lon")
    if (lat is None) != (lon is None):
        return _fail("nearby", "amap", "lat 和 lon 要么都给，要么都不给（都不给用手机当前定位）")
    center_from = "argument"
    loc_info = None
    if lat is None or lon is None:
        try:
            loc_info = db.latest_location()
        except Exception as exc:  # noqa: BLE001 - 定位库缺失/无数据都转成可读失败
            return _fail("nearby", "phone-hub", f"读取最新定位失败：{exc}")
        lat, lon = loc_info["lat"], loc_info["lon"]
        center_from = "location_db"
    try:
        lat = float(lat)
        lon = float(lon)
        radius = max(50, min(5000, int(req.get("radius") or 1000)))
        limit = max(1, min(50, int(req.get("limit") or 10)))
    except (TypeError, ValueError):
        return _fail("nearby", "amap", "lat/lon/radius/limit 必须是数字")
    cat = str(req.get("cat") or req.get("category") or "all").strip() or "all"
    keyword = str(req.get("keyword") or "").strip()
    try:
        key = db.grid_key(lat, lon, radius, cat, keyword)
        cached = db.cache_get(key)
        usable = None
        if cached:
            try:
                candidate = json.loads(cached)
            except ValueError:
                candidate = None
            if isinstance(candidate, dict):
                cached_pois = candidate.get("pois") or []
                cached_limit = candidate.get("limit")
                # 缓存里存的是上一次请求按 limit 截断后的结果：只有上次请求的上限不小于
                # 本次 limit（或旧缓存条数本身已够）时才复用，否则会把「上次只要 5 条」
                # 误当成「总共只有 5 条」，大 limit 请求少返回。
                enough = (cached_limit >= limit if isinstance(cached_limit, int)
                          else len(cached_pois) >= limit)
                if enough:
                    usable = candidate
        if usable is not None:
            result = usable
            result["cached"] = True
            result["center_from"] = center_from
            raw_pois = result.get("pois") or []
            cached_center = result.get("center") if isinstance(result.get("center"), dict) else None
            # 同一网格内坐标命中缓存时，pois 里的 dist_m 是按首次请求中心算的；
            # 中心变了就用每条 POI 自带的坐标按本次中心重算，避免距离与本次 center 矛盾。
            if cached_center is not None:
                try:
                    center_changed = (
                        abs(float(cached_center.get("lat")) - lat) > 1e-9
                        or abs(float(cached_center.get("lon")) - lon) > 1e-9
                    )
                except (TypeError, ValueError):
                    center_changed = False
                if center_changed:
                    for p in raw_pois:
                        if p.get("lat") is not None and p.get("lon") is not None:
                            p["dist_m"] = int(round(_haversine_m(
                                lat, lon, float(p["lat"]), float(p["lon"])
                            )))
                    raw_pois.sort(key=lambda x: x.get("dist_m") or 0)
            pois = raw_pois[:limit]
            result["pois"] = pois
            result["count"] = len(pois)
            was_cached = True
        else:
            pois = []
            pages = 1 if limit <= 25 else 2
            for page in range(1, pages + 1):
                batch = amap.around(
                    lon=lon, lat=lat, radius=radius, cat=cat, keyword=keyword, page=page, page_size=25
                )
                pois.extend(batch)
                if len(pois) >= limit or len(batch) < 25:
                    break
            pois.sort(key=lambda x: x.get("dist_m") or 0)
            pois = pois[:limit]
            was_cached = False
            db.cache_put(
                key,
                json.dumps(
                    {
                        "center": {"lat": lat, "lon": lon},
                        "radius": radius,
                        "cat": cat,
                        "keyword": keyword,
                        "limit": limit,
                        "count": len(pois),
                        "pois": pois,
                    },
                    ensure_ascii=False,
                ),
            )
    except Exception as exc:  # noqa: BLE001 - 高德额度/无 key/网络错误都归一成失败
        return _fail("nearby", "amap", f"高德周边搜索失败：{exc}")

    items = [
        {
            "name": p.get("name"),
            "category": p.get("cat_group") or p.get("cat"),
            "distance_m": p.get("dist_m"),
            "rating": p.get("rating") or None,
            "cost": p.get("cost") or None,
            "open_now": p.get("open_now"),
            "address": p.get("address"),
            "tel": p.get("tel") or None,
            "lon": p.get("lon"),
            "lat": p.get("lat"),
        }
        for p in pois
    ]
    where = "手机当前定位" if center_from == "location_db" else "指定坐标"
    summary = f"{where}（{lat:.4f},{lon:.4f}）周边 {radius}m · 品类 {cat}"
    if keyword:
        summary += f" · 关键词「{keyword}」"
    summary += f"：找到 {len(items)} 个结果" + ("（命中缓存）" if was_cached else "") + "。"
    if items:
        summary += " 前几个：" + "；".join(
            f"{it['name']}（{it['distance_m']}m" + (f"，评分 {it['rating']}" if it["rating"] else "") + "）"
            for it in items[:3]
        )
    meta = {
        "center": {"lat": lat, "lon": lon},
        "center_from": center_from,
        "radius": radius,
        "cat": cat,
        "keyword": keyword,
        "cached": was_cached,
        "count": len(items),
    }
    if loc_info is not None:
        meta["location"] = {
            "ts": loc_info.get("ts"),
            "age_seconds": loc_info.get("age_seconds"),
            "stale": loc_info.get("stale"),
            "note": loc_info.get("note"),
            "coordinate_system": loc_info.get("coordinate_system"),
        }
        if loc_info.get("note"):
            summary += f" 定位提示：{loc_info.get('note')}"
    return {
        "service": "nearby",
        "ok": True,
        "source": "amap",
        "note": str((loc_info or {}).get("note") or ""),
        "summary": summary,
        "items": items,
        "meta": meta,
    }


def service_location(req: dict) -> dict:
    """定位服务：current=当前手机定位（含地名）；geocode=地址转坐标（高德，内置 life_core）。"""
    mode = str(req.get("mode") or "current").strip() or "current"
    if mode == "geocode":
        address = str(req.get("address") or "").strip()
        if not address:
            return _fail("location", "amap", "location mode=geocode 需要 address")
        city = str(req.get("city") or "").strip()
        try:
            from life_core import amap_ext

            res = amap_ext.geocode(address, city)
        except Exception as exc:  # noqa: BLE001
            return _fail("location", "amap", f"高德地理编码失败：{exc}")
        if not res.get("ok"):
            return _fail("location", "amap", res.get("note") or "高德地理编码失败")
        data = res.get("data") or {}
        # 高德成功返回但没给解析坐标时（字段缺失/异常结构）不能把 None 写进摘要和 items，
        # 否则模型会当成有效坐标；明确按失败返回。
        if not isinstance(data, dict) or data.get("lat") is None or data.get("lon") is None:
            return _fail("location", "amap", "高德地理编码没有返回有效坐标")
        item = {
            "name": data.get("formatted_address") or address,
            "address": address,
            "lon": data.get("lon"),
            "lat": data.get("lat"),
            "level": data.get("level"),
            "city": data.get("city") or city,
        }
        summary = f"「{address}」→ {item['name']}（{item['lat']}, {item['lon']}，GCJ-02）"
        return {
            "service": "location",
            "ok": True,
            "source": "amap",
            "note": "",
            "summary": summary,
            "items": [item],
            "meta": {"mode": "geocode", **item},
        }

    # current：读内置 life_core.db（默认 ~/.websearch/life/location.db，可用环境变量指向 phone-hub 等）
    from life_core import db

    try:
        loc = db.latest_location()
    except Exception as exc:  # noqa: BLE001
        return _fail("location", "phone-hub", f"读取最新定位失败：{exc}")
    place_name = None
    city = None
    note_extra = ""
    try:
        from life_core import amap_ext

        place_name = amap_ext.regeo_name(loc["lat"], loc["lon"])
        city = amap_ext.regeo_city(loc["lat"], loc["lon"])
    except Exception as exc:  # noqa: BLE001 - 逆地理失败不影响返回坐标
        note_extra = f"逆地理失败：{str(exc)[:120]}"
    item = {
        "name": place_name or "",
        "city": city or "",
        "lat": loc.get("lat"),
        "lon": loc.get("lon"),
        "coordinate_system": loc.get("coordinate_system"),
        "ts": loc.get("ts"),
        "age_seconds": loc.get("age_seconds"),
        "accuracy_m": loc.get("accuracy_m"),
        "stale": loc.get("stale"),
        "source": loc.get("source"),
        "note": loc.get("note"),
    }
    summary = "当前定位："
    if place_name:
        summary += f"{place_name}" + (f"（{city}）" if city else "")
    else:
        summary += f"({loc.get('lat')}, {loc.get('lon')})"
    summary += f" ｜ {loc.get('age_seconds')} 秒前 ｜ {loc.get('note') or ''}"
    if note_extra:
        summary += f" ｜ {note_extra}"
    note = str(loc.get("note") or "")
    if note_extra:
        note = (note + "；" + note_extra).strip("；")
    return {
        "service": "location",
        "ok": True,
        "source": "phone-hub",
        "note": note,
        "summary": summary,
        "items": [item],
        "meta": {"mode": "current", **item},
    }



def service_train_transfers(req: dict) -> dict:
    """查 A→B 中转换乘方案（12306，内置 life_core.train）。"""
    origin = str(req.get("from") or "").strip()
    dest = str(req.get("to") or "").strip()
    if not origin or not dest:
        return _fail("train_transfers", "12306", "train_transfers 需要 from 和 to（出发站/到达站）")
    date = str(req.get("date") or "").strip()
    middle = str(req.get("middle_station") or "").strip()
    try:
        limit = max(1, min(20, int(req.get("limit") or 5)))
    except (TypeError, ValueError):
        return _fail("train_transfers", "12306", "limit 必须是 1–20 的整数")
    from life_core import train

    try:
        data = train.query_transfers(
            from_station=origin, to_station=dest, date=date,
            middle_station=middle, limit=limit, max_pages=2, with_list_price=False,
        )
    except Exception as exc:  # noqa: BLE001
        return _fail("train_transfers", "12306", f"12306 中转查询失败：{exc}")
    plans = data.get("transfers") or []
    items = []
    for plan in plans:
        segs = []
        for s in plan.get("segments") or []:
            segs.append({
                "train": s.get("train"),
                "from_station": s.get("from_station"),
                "to_station": s.get("to_station"),
                "depart": s.get("depart"),
                "arrive": s.get("arrive"),
                "duration": s.get("duration"),
                "seats": s.get("seats") or {},
                "prices": s.get("prices") or {},
            })
        items.append({
            "middle_station": plan.get("middle_station"),
            "depart": plan.get("depart"),
            "arrive": plan.get("arrive"),
            "total_duration": plan.get("total_duration"),
            "wait_time": plan.get("wait_time"),
            "same_train": bool(plan.get("same_train")),
            "cross_station": bool(plan.get("cross_station")),
            "segments": segs,
        })
    date_text = data.get("date") or date or "今天"
    summary = f"{origin} → {dest}（{date_text}）中转方案 {len(items)} 个。"
    if items:
        p0 = items[0]
        seg_txt = " / ".join(f"{s['train']} {s['depart']}→{s['arrive']}" for s in p0["segments"])
        summary += f" 首个方案：{seg_txt}，换乘 {p0['middle_station']}，等候 {p0['wait_time']}，全程 {p0['total_duration']}"
        if p0["same_train"]:
            summary += "（同车分段）"
        if p0["cross_station"]:
            summary += "（同城换站，需自行市内交通）"
    if data.get("note"):
        summary += f" 备注：{str(data.get('note'))[:160]}"
    return {
        "service": "train_transfers",
        "ok": True,
        "source": "12306",
        "note": str(data.get("note") or ""),
        "summary": summary,
        "items": items,
        "meta": {"from": data.get("from") or origin, "to": data.get("to") or dest,
                 "date": date_text, "count": len(items)},
    }


def service_train_sale_time(req: dict) -> dict:
    """查车站/城市起售时间（12306，内置 life_core.train）。"""
    station = str(req.get("station") or "").strip()
    if not station:
        return _fail("train_sale_time", "12306", "train_sale_time 需要 station（车站或城市名）")
    from life_core import train

    try:
        data = train.sale_time(station)
    except Exception as exc:  # noqa: BLE001
        return _fail("train_sale_time", "12306", f"12306 起售时间查询失败：{exc}")
    matches = data.get("matches") or []
    items = [{"name": m.get("name"), "code": m.get("code"), "sale_time": m.get("sale_time")} for m in matches]
    if not items and data.get("station"):
        s = data["station"]
        items = [{"name": s.get("name"), "code": s.get("code"), "sale_time": s.get("sale_time")}]
    head = items[0] if items else {}
    summary = f"{station} 起售时间：{head.get('name', station)} {head.get('sale_time', '?')}"
    if len(items) > 1:
        summary += "；同城/同名站：" + "、".join(f"{it['name']} {it['sale_time']}" for it in items[:5])
    if data.get("note"):
        summary += f" 备注：{str(data.get('note'))[:160]}"
    return {
        "service": "train_sale_time",
        "ok": True,
        "source": "12306",
        "note": str(data.get("note") or ""),
        "summary": summary,
        "items": items,
        "meta": {"station": station, "date": data.get("date"), "count": len(items)},
    }


def service_train_decide(req: dict) -> dict:
    """给「坐哪趟」的三档结论（最快/最便宜/最稳，内置 life_core.train.decide）。"""
    origin = str(req.get("from") or "").strip()
    dest = str(req.get("to") or "").strip()
    if not origin or not dest:
        return _fail("train_decide", "12306", "train_decide 需要 from 和 to（出发站/到达站）")
    from life_core import train

    try:
        data = train.decide(
            from_station=origin, to_station=dest,
            date=str(req.get("date") or "").strip(),
            depart_after=str(req.get("depart_after") or "").strip(),
            depart_before=str(req.get("depart_before") or "").strip(),
            arrive_before=str(req.get("arrive_before") or "").strip(),
            prefer=str(req.get("prefer") or "balance").strip() or "balance",
            seat=str(req.get("seat") or "二等座").strip() or "二等座",
        )
    except Exception as exc:  # noqa: BLE001
        return _fail("train_decide", "12306", f"12306 选车决策失败：{exc}")
    picks = data.get("picks") or []
    items = []
    for p in picks:
        item = {
            "tier": p.get("tier"), "train": p.get("train"), "depart": p.get("depart"),
            "arrive": p.get("arrive"), "duration": p.get("duration"), "seat": p.get("seat"),
            "price": p.get("price"), "left": p.get("left"), "buyable": p.get("buyable"),
            "recommended": bool(p.get("recommended")), "why": p.get("why"), "tradeoff": p.get("tradeoff"),
        }
        if p.get("transfer"):
            item["transfer"] = p["transfer"]
        items.append(item)
    summary = f"{origin} → {dest}（{data.get('date')}，基准：{data.get('basis')}）推荐：{data.get('recommended') or '—'}。"
    if items:
        summary += " 三档：" + "；".join(
            f"{it['tier']} {it['train']} {it['depart']}→{it['arrive']} {it['seat'] or ''} ¥{it['price']}"
            for it in items[:3]
        )
    if data.get("note"):
        summary += f" 备注：{str(data.get('note'))[:160]}"
    return {
        "service": "train_decide",
        "ok": True,
        "source": "12306",
        "note": str(data.get("note") or ""),
        "summary": summary,
        "items": items,
        "meta": {
            "from": data.get("from") or origin, "to": data.get("to") or dest,
            "date": data.get("date"), "basis": data.get("basis"), "prefer": data.get("prefer"),
            "recommended": data.get("recommended"), "counts": data.get("counts") or {},
            "alternatives": data.get("alternatives") or [], "assumptions": data.get("assumptions") or [],
        },
    }


def service_route(req: dict) -> dict:
    """高德路线规划（内置 life_core.amap_ext）：支持坐标或地址（地址先地理编码）。"""
    from life_core import amap_ext

    mode = str(req.get("mode") or "walking").strip() or "walking"
    if mode not in ("walking", "driving", "bicycling", "transit"):
        return _fail("route", "amap", f"route.mode 只能是 walking/driving/bicycling/transit，收到 {mode}")
    city = str(req.get("city") or "").strip()

    def _coord(lng_key: str, lat_key: str, text_key: str, label: str):
        if req.get(lng_key) is not None and req.get(lat_key) is not None:
            return f"{float(req[lng_key])},{float(req[lat_key])}", ""
        text = str(req.get(text_key) or "").strip()
        if not text:
            return None, f"route 需要 {lng_key}/{lat_key} 坐标，或 {text_key} 地址"
        geo = amap_ext.geocode(text, city)
        if not geo.get("ok"):
            return None, f"{label}地址地理编码失败：{geo.get('note') or ''}"
        d = geo.get("data") or {}
        if d.get("lon") is None or d.get("lat") is None:
            return None, f"{label}地址没有解析出坐标：{text}"
        return f"{d['lon']},{d['lat']}", ""

    origin, err = _coord("from_lng", "from_lat", "from", "起点")
    if err:
        return _fail("route", "amap", err)
    dest, err = _coord("to_lng", "to_lat", "to", "终点")
    if err:
        return _fail("route", "amap", err)
    if mode == "transit" and not city:
        return _fail("route", "amap", "route mode=transit 需要 city（如「广州」）")
    res = amap_ext.route(origin, dest, mode, city)
    if not res.get("ok"):
        return _fail("route", "amap", res.get("note") or "高德路线规划失败")
    data = res.get("data") or {}
    item = {
        "mode": data.get("mode") or mode,
        "distance_m": data.get("distance_m"),
        "duration_s": data.get("duration_s"),
        "duration_text": data.get("duration_text"),
        "origin": origin,
        "destination": dest,
    }
    if data.get("cost_per_person") is not None:
        item["cost_per_person"] = data.get("cost_per_person")
    if data.get("lines"):
        item["lines"] = data.get("lines")
    if data.get("walking_m") is not None:
        item["walking_m"] = data.get("walking_m")
    summary = f"{mode} 路线：距离 {item['distance_m']}m，约 {item['duration_text']}"
    if item.get("cost_per_person") is not None:
        summary += f"，票价约 ¥{item['cost_per_person']}"
    if item.get("lines"):
        summary += "，线路：" + " / ".join(item["lines"][:5])
    return {
        "service": "route",
        "ok": True,
        "source": "amap",
        "note": "",
        "summary": summary,
        "items": [item],
        "meta": {"mode": mode, "city": city, "count": 1},
    }


HANDLERS = {
    "train": service_train,
    "train_transfers": service_train_transfers,
    "train_sale_time": service_train_sale_time,
    "train_decide": service_train_decide,
    "route": service_route,
    "taxi": service_taxi,
    "nearby": service_nearby,
    "location": service_location,
}


def main() -> int:
    """入口：从 stdin 读 JSON 请求并分派。输入无命令行参数；输出 JSON 到 stdout。

    为什么出错也 exit 0：Node 侧把「业务失败」当正常结构化结果消费（ok=false），
    只有 stdout 不是 JSON 才是真正的进程级错误。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw or "{}")
    except ValueError as exc:
        print(json.dumps(_fail("unknown", "", f"请求不是合法 JSON：{exc}"), ensure_ascii=False))
        return 0
    service = str(req.get("service") or "").strip()
    handler = HANDLERS.get(service)
    if handler is None:
        print(
            json.dumps(
                _fail(service or "unknown", "", f"未知生活服务：{service}（可用：train/train_transfers/train_sale_time/train_decide/taxi/nearby/location/route）"),
                ensure_ascii=False,
            )
        )
        return 0
    try:
        result = handler(req)
    except Exception as exc:  # noqa: BLE001 - 任何未预期异常都要变成结构化失败
        result = _fail(service, "", f"{type(exc).__name__}: {exc}")
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""高德 Web 服务 API 封装。

做什么：
    把高德三个接口包成三个函数——周边搜索、地理编码、路线规划。
    统一处理 key 读取、坐标系、错误码。

输入：
    各函数的参数（见下面每个函数）
    key 从环境变量 AMAP_KEY（或 SUPER_LIFE_AMAP_KEY）读，取不到时回退 HKCU\Environment；不写死在代码里

输出：
    dict / list，已清洗成中文友好字段

为什么这么设计：
    - 显式关代理：本机默认走 Clash（TUN + fake-ip），restapi.amap.com 是国内服务，
      走境外出口容易超时或被风控。照抄 weather.py 的 http_json 做法。
    - 坐标系一律 GCJ-02：高德 POI 返回的坐标就是 GCJ-02，传进去的也必须是，
      所以调用方（server.py）只从 db.latest_location() 拿 gcj 值。
    - 额度纪律：周边搜索个人认证只有 5,000 次/月（基础LBS 是 150,000，差 30 倍），
      所以搜索请求之间强制 1.4 秒间隔——开源项目实测连发 4 个就限流。
"""

from __future__ import annotations

import gzip
import json
import os
import re
import time
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

AMAP_REST = "https://restapi.amap.com"

# 品类 → 高德 POI 分类码。码表见《POI 分类码表》，
# 顶层码足够用，细分码会让 types 串得很长还容易漏。
CAT_TYPES = {
    "吃": "050000",      # 餐饮服务
    "买": "060000",      # 购物服务
    "生活": "070000",    # 生活服务
    "玩乐": "080000|110000",  # 体育休闲 + 风景名胜
}
CAT_ALL = "|".join(CAT_TYPES.values())

# 两次高德请求之间的最小间隔（秒）。
# 开源项目注释原话：「连发 4 个就 CUQPS_HAS_EXCEEDED_THE_LIMIT，别调小」。
MIN_GAP_S = 1.4
_last_call_at = 0.0


class AmapError(RuntimeError):
    """高德接口返回错误时抛这个，带 infocode 方便排查。"""


def _env_or_registry(name: str) -> str:
    """取一个凭据：先环境变量，再回退 HKCU\\Environment（Windows）。

    输入：变量名；输出：去空白后的值，取不到为空串。
    为什么回退注册表：用户级 setx 之后，已在运行的常驻服务进程环境不会刷新；
    直接读 HKCU 可让新 key 立刻生效，且不把任何个人路径/密钥写进仓库。
    """
    value = (os.environ.get(name) or "").strip()
    if value:
        return value
    if os.name == "nt":
        try:
            import winreg

            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Environment") as k:
                value, _ = winreg.QueryValueEx(k, name)
            return str(value or "").strip()
        except OSError:
            return ""
    return ""


def load_key() -> str:
    """读高德 key：优先 SUPER_LIFE_AMAP_KEY，其次 AMAP_KEY（环境变量或 HKCU 用户变量）。

    输入：无；输出：key 字符串；没有就抛 AmapError 并说清怎么配置/申请。
    """
    for name in ("SUPER_LIFE_AMAP_KEY", "AMAP_KEY"):
        key = _env_or_registry(name)
        if key:
            return key
    raise AmapError(
        "未设置高德 key。请设环境变量 AMAP_KEY（或 SUPER_LIFE_AMAP_KEY）："
        "申请步骤：https://lbs.amap.com/ → 控制台 → 应用管理 → 创建应用 → 添加 Key → "
        "服务平台必须选「Web服务」（选成「Web端(JS API)」调不通 restapi）。"
        "个人认证后才是 5,000 次/月。"
    )


def _throttle() -> None:
    """保证两次请求之间至少隔 MIN_GAP_S 秒。输入无；输出无。"""
    global _last_call_at
    wait = MIN_GAP_S - (time.time() - _last_call_at)
    if wait > 0:
        time.sleep(wait)
    _last_call_at = time.time()


def http_json(url: str, params: dict, timeout: int = 15) -> dict:
    """GET 一个高德接口并解析成 dict。

    输入：URL、参数 dict、超时秒数
    输出：解析后的 dict
    为什么显式构造 ProxyHandler({})：本机开着 Clash TUN，走代理调国内接口会超时。
    为什么按 Content-Encoding 解压：和风那边踩过「强制 gzip」的坑，
    高德目前不压缩，但按头解一次是零成本保险。
    """
    full = url + "?" + urllib.parse.urlencode(params, safe="|")
    req = urllib.request.Request(
        full, headers={"User-Agent": "nearby-mcp/1.0", "Accept-Encoding": "identity"}
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=timeout) as resp:
        raw = resp.read()
        if resp.headers.get("Content-Encoding", "").lower() == "gzip":
            raw = gzip.decompress(raw)
    return json.loads(raw.decode("utf-8"))


# 高德错误码 → 人话 + 怎么修。只列真踩过或高频的，其余原样透出。
# 10009 是第一次接就踩的：key 建的时候「服务平台」选成了 Web端(JS API)/Android，
# 这种 key 调 restapi 一定失败，必须另建一个「Web服务」类型的。
_INFOCODE_HINT = {
    "10001": "key 无效或已被删除，去控制台核对",
    "10003": "今天这个 key 的调用量已经超了日上限，明天再来，或换 key",
    "10004": "请求太频繁（QPS 限制），放慢——本模块已强制 1.4 秒间隔",
    "10009": "这个 key 绑的不是「Web服务」平台。去控制台给同一个应用"
             "再加一个 key，服务平台选「Web服务」",
    "10010": "IP 访问超限",
    "10019": "请求来源 IP 与 key 绑定的 IP 白名单不符",
    "10021": "这个 key 没开通对应服务，去控制台「服务管理」里开通",
}


def _check(payload: dict, what: str) -> dict:
    """统一检查高德 v3 的状态字段。

    输入：返回体、出错时说明用途的短词
    输出：原样返回 payload
    为什么单独抽出来：高德失败时 HTTP 仍是 200，只在 body 里给 status=0 +
    infocode，不主动检查就会静默拿到空数组，比报错更难查。
    """
    if str(payload.get("status")) != "1":
        code = str(payload.get("infocode") or "")
        hint = _INFOCODE_HINT.get(code)
        tail = f" → {hint}" if hint else ""
        raise AmapError(
            f"高德{what}失败：{payload.get('info')} "
            f"(infocode={code}){tail}"
        )
    return payload


def _check_v4(payload: dict, what: str) -> dict:
    """统一检查高德 v4 的状态字段。

    输入：返回体、出错时说明用途的短词
    输出：原样返回 payload
    为什么不复用 _check：v4 成功长这样 `{"errcode":0,"errmsg":"OK","data":...}`，
    根本没有 status=1/infocode；继续用 v3 的检查会把正常结果当失败，
    报出「高德...失败：None (infocode=)」。errcode 与 v3 的 infocode 同码表，可复用提示。
    """
    if str(payload.get("errcode")) != "0":
        code = str(payload.get("errcode") or "")
        hint = _INFOCODE_HINT.get(code)
        tail = f" → {hint}" if hint else ""
        raise AmapError(
            f"高德{what}失败：{payload.get('errmsg') or payload.get('info') or ''} "
            f"(errcode={code}){tail}"
        )
    return payload


def around(lon: float, lat: float, radius: int = 1000, cat: str = "all",
           keyword: str = "", page: int = 1, page_size: int = 25) -> list[dict]:
    """周边搜索。

    输入：中心经度、纬度（必须是 GCJ-02）、半径米、品类、关键词、页码、每页条数
    输出：POI 列表，每项已清洗成扁平 dict，按高德返回顺序（我们请求 distance 排序）

    为什么一次传多个 types 而不是分品类各请求一次：
    个人认证的搜索额度只有 5,000 次/月，分 5 次打等于额度除以 5，
    而且连发必被 CUQPS 限流。types 支持用 | 连接，一次就能拿全品类。
    """
    # 未知品类直接报错，别静默退回全品类——
    # 模型传了 "餐饮" 却拿到一屏便利店，比报错难查得多。
    # 参数校验放在读 key 之前：这样无论有没有 key，传错参数都能立刻看到真正的原因。
    if cat == "all":
        types = CAT_ALL
    elif cat in CAT_TYPES:
        types = CAT_TYPES[cat]
    else:
        raise AmapError(
            f"不认识的品类 {cat!r}，可选："
            + " / ".join(list(CAT_TYPES) + ["all"])
        )
    key = load_key()

    params = {
        "key": key,
        "location": f"{lon:.6f},{lat:.6f}",   # 高德要「经度在前」
        "radius": str(int(radius)),
        "types": types,
        "show_fields": "business,photos,navi",
        "sortrule": "distance",
        "page_size": str(max(1, min(25, page_size))),
        "page_num": str(max(1, page)),
    }
    if keyword:
        params["keywords"] = keyword

    _throttle()
    payload = _check(http_json(f"{AMAP_REST}/v5/place/around", params), "周边搜索")

    out: list[dict] = []
    for p in payload.get("pois") or []:
        loc = str(p.get("location") or "")
        if "," not in loc:
            continue          # 没坐标的点没法算距离，直接丢掉，别硬塞
        plon, plat = loc.split(",", 1)
        biz = p.get("business") or {}

        # 高德的 distance 只在周边搜索时有值；没有就用直线距离兜底算一次
        dist = p.get("distance")
        try:
            dist_m = int(float(dist)) if dist not in (None, "") else None
        except (TypeError, ValueError):
            dist_m = None

        opentime = biz.get("opentime_today") or ""

        out.append({
            "name": p.get("name") or "",
            "poi_id": p.get("id") or "",
            "cat": p.get("type") or "",
            "cat_group": _cat_group(p.get("typecode") or ""),
            "dist_m": dist_m,
            "rating": biz.get("rating") or "",
            "cost": biz.get("cost") or "",
            "opentime_today": opentime,
            # 算好再给，别让调用方拿字符串自己比。凌晨一点问「有什么吃的」时，
            # 把营业到 05:00 的烧烤店判成关门，是最容易犯又最不容易发现的错。
            "open_now": _open_now(opentime),
            "tel": _as_text(biz.get("tel")),
            "tag": biz.get("tag") or "",
            "business_area": biz.get("business_area") or "",
            "address": _as_text(p.get("address")),
            "lon": float(plon),
            "lat": float(plat),
        })
    return out


def _hhmm_min(text: str) -> int:
    """把 HH:MM 转成当天分钟数。输入时间串；输出分钟数。

    为什么不用字符串比较：高德偶尔返回不带前导零的 "9:00-22:00"，
    字符串比较会认为 "9:00" > "18:20"，把营业中的店判成已关门。
    """
    hour, minute = text.split(":", 1)
    return int(hour) * 60 + int(minute)


def _open_now(spec: str) -> bool | None:
    """按当前时刻判断此刻是否营业。

    输入：高德 opentime_today，格式如 "10:00-22:30"，一天多段时用空格分隔，
          如 "10:10-15:00 17:00-21:30"；跨零点写 "16:00-05:00"
    输出：True / False / None（没有营业时间，未知）

    为什么不用简单的字符串区间比较：跨零点的时段（烧烤摊 16:00-05:00）
    起点大于终点，直接 `a <= now <= b` 恒为假，会把正在营业的宵夜店判成关门；
    且高德偶有 "9:00" 无前导零写法，所以统一拆成分钟数再比。
    为什么跨零点用「或」而不是「与」：那是两段不连续的区间，落在任一段内都算营业。
    """
    if not spec:
        return None
    now_dt = datetime.now()
    now = now_dt.hour * 60 + now_dt.minute
    for start, end in re.findall(r"(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})", spec):
        start_min, end_min = _hhmm_min(start), _hhmm_min(end)
        if start_min <= end_min:
            if start_min <= now <= end_min:
                return True
        elif now >= start_min or now <= end_min:   # 跨零点
            return True
    return False


def _as_text(value) -> str:
    """高德有些字段成功时返回空数组 [] 而不是空字符串，统一成 str。

    输入：任意值
    输出：字符串（空数组 / 结构化 dict 无 name 时 → ""）
    为什么 dict 不直接 str：Python 字典 repr 会带单引号和花括号进模型上下文，
    宁可当成无值；若 dict 带 name 字段则取它。
    """
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        name = value.get("name")
        return name if isinstance(name, str) else ""
    if isinstance(value, (list, tuple)):
        return ""      # 高德用 [] 表示「没有」，直接 str([]) 会变成 "[]"
    return "" if value is None else str(value)


def _cat_group(typecode: str) -> str:
    """把高德 typecode 归到我们页面上的四类。

    输入：typecode 字符串，如 "050500"
    输出："吃" / "买" / "生活" / "玩乐" / "其它"
    """
    if not typecode:
        return "其它"
    head = typecode[:2]
    if head == "05":
        return "吃"
    if head == "06":
        return "买"
    if head == "07":
        return "生活"
    if head in ("08", "11"):
        return "玩乐"
    return "其它"


def geocode(address: str, city: str = "") -> dict:
    """地址转坐标（GCJ-02）。

    输入：地址文本、可选城市名
    输出：{lon, lat, formatted_address, level}
    为什么用 v3 而不是 v5：地理编码没有 v5，v3 就是这个接口。
    """
    key = load_key()
    params = {"key": key, "address": address}
    if city:
        params["city"] = city

    _throttle()
    payload = _check(http_json(f"{AMAP_REST}/v3/geocode/geo", params), "地理编码")
    geocodes = payload.get("geocodes") or []
    if not geocodes:
        raise AmapError(f"高德找不到这个地址：{address}")

    g = geocodes[0]
    loc = str(g.get("location") or "")
    if "," not in loc:
        raise AmapError(f"高德返回的坐标格式异常：{loc!r}")
    lon, lat = loc.split(",", 1)
    return {
        "lon": float(lon),
        "lat": float(lat),
        "formatted_address": g.get("formatted_address") or "",
        "level": g.get("level") or "",
        "city": g.get("city") or "",
    }


# 路线规划：不同出行方式对应不同接口和不同的返回结构，在这里集中收口
_ROUTE_ENDPOINTS = {
    "walking": ("/v3/direction/walking", "route"),
    "driving": ("/v3/direction/driving", "route"),
    "bicycling": ("/v4/direction/bicycling", "data"),
}


def route(origin: str, destination: str, mode: str = "walking",
          city: str = "") -> dict:
    """算两地之间的耗时。

    输入：
        origin / destination：{"lon,lat"} 字符串（经度在前，GCJ-02）
        mode：walking / driving / bicycling / transit
        city：仅 transit 需要（公交规划必须知道城市）
    输出：{mode, distance_m, duration_s, duration_text}
          transit 另带 cost_per_person（每人票价，元）、lines（换乘线路名）、walking_m
    为什么 transit 单独处理：公交接口要多传 city，且返回结构里
    换乘段是嵌套的，这里取总耗时、票价与线路名，不展开每段细节。
    """
    key = load_key()

    fare = None
    lines: list[str] = []
    walking_m = None
    if mode == "transit":
        if not city:
            raise AmapError("公交规划需要 city 参数（如「厦门」）")
        _throttle()
        payload = _check(
            http_json(f"{AMAP_REST}/v3/direction/transit/integrated", {
                "key": key, "origin": origin,
                "destination": destination, "city": city,
            }),
            "公交规划",
        )
        transits = ((payload.get("route") or {}).get("transits") or [])
        if not transits:
            raise AmapError("高德没规划出公交路线（可能这段距离没有公交）")
        t = transits[0]
        dist = t.get("distance")
        dur = t.get("duration")
        # 票价是每人，单位元；换乘线路名从各段的 busline 里取
        try:
            fare = float(t.get("cost")) if t.get("cost") is not None else None
        except (TypeError, ValueError):
            fare = None
        try:
            walking_m = int(float(t.get("walking_distance")))
        except (TypeError, ValueError):
            walking_m = None
        for seg in t.get("segments") or []:
            for line in ((seg.get("bus") or {}).get("buslines") or []):
                name = line.get("name")
                if name and name not in lines:
                    lines.append(name)
    else:
        if mode not in _ROUTE_ENDPOINTS:
            raise AmapError(f"不支持的出行方式：{mode}（可选 walking/driving/bicycling/transit）")
        path, wrapper = _ROUTE_ENDPOINTS[mode]
        _throttle()
        raw = http_json(f"{AMAP_REST}{path}", {
            "key": key, "origin": origin, "destination": destination,
        })
        # v4 bicycling 用 errcode/errmsg，v3 walking/driving 用 status/infocode；
        # 混用检查器会把正常骑行路线当失败。
        payload = _check_v4(raw, f"{mode} 路线规划") if mode == "bicycling" \
            else _check(raw, f"{mode} 路线规划")
        paths_body = payload.get(wrapper)
        paths = (paths_body.get("paths") if isinstance(paths_body, dict) else None) or []
        if not paths:
            raise AmapError(f"高德没规划出 {mode} 路线")
        dist = paths[0].get("distance")
        dur = paths[0].get("duration")

    try:
        dist_m = int(float(dist))
        dur_s = int(float(dur))
    except (TypeError, ValueError) as exc:
        raise AmapError(f"高德返回的路线数据不完整：distance={dist!r} duration={dur!r}") from exc

    result = {
        "mode": mode,
        "distance_m": dist_m,
        "duration_s": dur_s,
        "duration_text": _human_duration(dur_s),
    }
    if mode == "transit":
        # 票价/换乘线路只对公交有意义；加上但不改变原有四个字段
        result["cost_per_person"] = fare
        result["lines"] = lines
        result["walking_m"] = walking_m
    return result


def _human_duration(seconds: int) -> str:
    """把秒数说成人话。输入秒；输出如「8 分钟」「1 小时 20 分钟」。"""
    if seconds < 60:
        return f"{seconds} 秒"
    minutes = seconds // 60
    if minutes < 60:
        return f"{minutes} 分钟"
    return f"{minutes // 60} 小时 {minutes % 60} 分钟"

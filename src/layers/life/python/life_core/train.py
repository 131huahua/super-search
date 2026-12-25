#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""12306 余票 + 两套票价（执行票价 / 公布票价）。

做什么：
    查一条线路的车次、时刻、余票，并同时给出两个价格：
      price       —— 当天执行票价（实际付的钱，会随日期浮动）
      list_price  —— 公布票价（挂牌价，是所有折扣的上限）
      discount    —— 两者之比，看得出这趟打了几折

输入：
    from_station / to_station：中文站名、城市名、拼音、简拼或三字码
    date：YYYY-MM-DD，缺省今天，只接受今天 ~ 今天+14 天

输出：
    dict，见 query() 的 docstring

为什么这么设计：
    - 12306 的两套价在**两个不同接口**里，缺一不可：
        otn/leftTicket/queryI                  车次 + 余票 + 第 39 字段的执行票价
        otn/leftTicketPrice/queryAllPublicPrice 公布票价
      只报公布价会高估（京沪二等 795 vs 实付 598），只报执行价又看不出折扣力度。
    - 执行票价不能按固定下标取：记录从 35 段涨到 59 段只用了两年，
      改成「按形状找价目串」，12306 再加字段也不会静默取错。
    - 车站表缓存在本地：3423 个站一周也变不了几次，没必要每次去拉。
    - 这个模块被 stdio 的 MCP 服务调用，**绝对不能 print 到 stdout**（那是 JSON-RPC 通道），
      排查信息一律写 stderr。
"""

from __future__ import annotations

import http.cookiejar
import json
import os
import re
import sys
import time
from datetime import date as _date
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import HTTPCookieProcessor, Request, build_opener

BASE = "https://kyfw.12306.cn"
URL_INIT = f"{BASE}/otn/leftTicket/init"
URL_LEFT = f"{BASE}/otn/leftTicket/queryI"
URL_PUBLIC = f"{BASE}/otn/leftTicketPrice/queryAllPublicPrice"
URL_TRANSFER = f"{BASE}/lcquery/queryG"
URL_STATIONS = f"{BASE}/otn/resources/js/framework/station_name.js"

# 车站表缓存：默认放在用户数据目录 ~/.websearch/life/train_stations.json，
# 可用 SUPER_LIFE_STATION_CACHE 或 SUPER_LIFE_DATA_DIR 覆盖（不写死个人机器路径）
def _default_data_dir() -> Path:
    return Path(os.environ.get("SUPER_LIFE_DATA_DIR") or (Path.home() / ".websearch" / "life"))


STATION_CACHE = Path(
    os.environ.get("SUPER_LIFE_STATION_CACHE") or str(_default_data_dir() / "train_stations.json")
).expanduser()
STATION_TTL_S = 7 * 86400

# 缓存时长：余票 1 分钟内复用；公布票价只在调价时变，6 小时足够
LEFT_TTL_S = 60
PUBLIC_TTL_S = 6 * 3600

# 12306 是浏览器接口，头必须像浏览器；Referer 指回 init，否则容易吃 302 到错误页
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36"
    ),
    "Referer": f"{BASE}/otn/leftTicket/init",
    "Accept": "application/json, text/javascript, */*; q=0.01",
    "Accept-Language": "zh-CN,zh;q=0.9",
    "X-Requested-With": "XMLHttpRequest",
    "Connection": "keep-alive",
}

# 席别代码 → 中文。9/P/M/O/D 是动车组，1/3/4/6 是普速，W 是无座。
SEAT_NAMES = {
    "9": "商务座",
    "P": "特等座",
    "M": "一等座",
    "O": "二等座",
    "D": "优选一等座",
    "6": "高级软卧",
    "4": "软卧",
    "3": "硬卧",
    "2": "软座",
    "1": "硬座",
    "W": "无座",
}

# 余票列在记录里的位置（20–34 区间）。已用 G/Z 车实测核对：
# Z281 seat_types=1431，[23]软卧 [26]无座 [28]硬卧 [29]硬座 全部对上。
SEAT_COLUMNS = {
    21: "高级软卧",
    23: "软卧",
    24: "软座",
    25: "特等座",
    26: "无座",
    28: "硬卧",
    29: "硬座",
    30: "二等座",
    31: "一等座",
    32: "商务座",
    33: "动卧",
}

# 共享一个带 cookie 的 opener：12306 的会话靠 init 下发的那几个 cookie 维持，
# 每次新建 opener 会丢掉它们，查询成功率明显下降。
_opener = build_opener(HTTPCookieProcessor(http.cookiejar.CookieJar()))
_last_init = 0.0
_cache: dict[str, tuple[float, object]] = {}
_stations: list[dict] | None = None
_code_map: dict[str, str] | None = None


# ---------------------------------------------------------------- 网络小工具

def _get(url: str, timeout: int = 10) -> str:
    """发一个 GET，按 UTF-8 返回文本。输入 URL；输出解码后的字符串。

    为什么用 utf-8-sig：12306 时不时在 JSON 前塞 BOM，用 utf-8 解会让
    json.loads 直接报 "Unexpected UTF-8 BOM"。
    """
    with _opener.open(Request(url, headers=HEADERS), timeout=timeout) as resp:
        return resp.read().decode("utf-8-sig", errors="replace")


def _get_json(url: str) -> dict:
    """请求并解析 JSON。输入 URL；输出 dict。

    为什么单独判一次：反爬触发时 12306 回的是 HTML 错误页而不是 4xx/5xx，
    直接 json.loads 会抛一个看不懂的解析错误，不如给出明确原因。
    """
    body = _get(url)
    if not body.lstrip().startswith("{"):
        raise RuntimeError(
            "12306 返回的不是 JSON（多半被反爬拦了或接口改路径），"
            "稍等几分钟再试，别连续重试"
        )
    return json.loads(body)


def _ensure_session() -> None:
    """确保持有 12306 的会话 cookie（10 分钟内不重复取）。输入无；输出无。

    为什么要 init：leftTicket 是登录域下的接口，直接打偶尔会 302 到错误页；
    先访问 init 拿到 cookie 再查，成功率明显高（drfccv 版也是这么做的）。
    """
    global _last_init
    if time.time() - _last_init < 600:
        return
    _get(URL_INIT)
    _last_init = time.time()


def _cached(key: str, ttl: int, producer):
    """带 TTL 的内存缓存。输入 键/秒数/生产函数；输出值。

    为什么只放内存：这个进程跟着会话活，跨会话复用意义不大；
    真正需要跨进程的是车站表，那个单独落盘。
    """
    hit = _cache.get(key)
    if hit and hit[0] > time.time():
        return hit[1]
    value = producer()
    _cache[key] = (time.time() + ttl, value)
    return value


# ---------------------------------------------------------------- 车站表

def _load_station_cache() -> list[dict] | None:
    """读本地车站表；不存在或过期返回 None。"""
    if not STATION_CACHE.exists():
        return None
    try:
        blob = json.loads(STATION_CACHE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if time.time() - blob.get("fetched_at", 0) > STATION_TTL_S:
        return None
    return blob.get("stations") or None


def _fetch_stations() -> list[dict]:
    """从 12306 拉车站表并落盘。输入无；输出 [{name, code, pinyin, py_short}]。

    为什么解析 JS 而不是找个 JSON：12306 没有公开的车站 JSON，
    station_name.js 里 `@id|站名|三字码|全拼|简拼|序号|区域|城市|...` 是唯一稳定来源。
    """
    raw = _get(URL_STATIONS)
    m = re.search(r"'(.*?)'", raw, re.S)
    if not m:
        raise RuntimeError("车站表格式变了，解析不出来")
    stations = []
    for chunk in m.group(1).split("@"):
        parts = chunk.split("|")
        if len(parts) < 5 or not parts[1]:
            continue
        stations.append({
            "name": parts[1].strip(),
            "code": parts[2].strip(),
            "pinyin": parts[3].strip(),
            "py_short": parts[4].strip(),
        })
    STATION_CACHE.parent.mkdir(parents=True, exist_ok=True)
    STATION_CACHE.write_text(
        json.dumps({"fetched_at": time.time(), "stations": stations}, ensure_ascii=False),
        encoding="utf-8",
    )
    return stations


def stations() -> list[dict]:
    """车站表（内存 → 磁盘 → 网络）。输入无；输出列表。"""
    global _stations
    if _stations:
        return _stations
    _stations = _load_station_cache() or _fetch_stations()
    return _stations


def _clean(name: str) -> str:
    """去掉用户顺手带的「站」字。输入站名；输出干净站名。

    只去掉长度大于 2 的尾字，避免把「站」字开头的怪名字（不存在）误伤。
    """
    q = (name or "").strip()
    if len(q) > 2 and q.endswith("站"):
        q = q[:-1]
    return q


def resolve_station(name: str) -> dict | None:
    """站名/城市名/拼音/简拼/三字码 → 车站。输入字符串；输出车站 dict 或 None。

    为什么精确匹配优先：用户输「上海」时，12306 里真的有个叫「上海」的车站
    （SHH），不能因为「上海虹桥」更常被搜到就抢答——多站城市由 12306 的
    城市码自己展开（查 BJP 会带出北京南/北京西）。
    """
    q = _clean(name)
    if not q:
        return None
    table = stations()
    if re.fullmatch(r"[A-Za-z]{3}", q):          # 三字码
        for s in table:
            if s["code"].upper() == q.upper():
                return s
    for s in table:                              # 中文精确
        if s["name"] == q:
            return s
    low = q.lower()
    for s in table:                              # 拼音 / 简拼精确
        if s["pinyin"] == low or s["py_short"] == low:
            return s
    return None


def suggest_stations(name: str, limit: int = 5) -> list[dict]:
    """找不到站时给候选。输入原名；输出最多 limit 个车站。

    为什么返回候选而不是报「无效」：用户打「北京」以外的东西（「上海市」），
    模型拿到候选就能自己纠正，不用来回问一遍。
    """
    q = _clean(name).lower()
    if not q:
        return []
    hits = []
    for s in stations():
        if q in s["name"].lower() or q in s["pinyin"] or q in s["py_short"]:
            hits.append(s)
            if len(hits) >= limit:
                break
    return hits


# ---------------------------------------------------------------- 记录解析

def _decode_fare_block(field: str) -> dict[str, float]:
    """解一条价目串。输入原始串；输出 {席别: 元}，不是价目串就返回空字典。

    价目串长这样（10 字符一段）：`O055300021`
        第 1 位   席别代码（O=二等座）
        第 2–6 位 票价，单位「角」，05530 → 553.0 元
        后 4 位   数量/标记，不用管

    为什么单独抽出来：余票接口的价目串藏在记录第 39 段，中转接口每段自带一个
    yp_info 字符串，两边格式一模一样，解码只该写一遍。
    """
    if len(field) < 10 or len(field) % 10:
        return {}
    blocks = [field[i:i + 10] for i in range(0, len(field), 10)]
    if not all(b[1:6].isdigit() for b in blocks):
        return {}
    fares: dict[str, float] = {}
    for b in blocks:
        seat = SEAT_NAMES.get(b[0])
        if seat and seat not in fares:          # 同一席别会重复出现（尾数不同），留第一个
            fares[seat] = int(b[1:6]) / 10
    return fares


def parse_fares(parts: list[str]) -> dict[str, float]:
    """从一条 leftTicket 记录里解出执行票价。输入切好的字段列表；输出 {席别: 元}。

    为什么按形状找而不是写死 parts[39]：字段数从 35 涨到 59 只用了两年，
    写死早晚出错；形状检查（长度是 10 的倍数 + 每段 2–6 位是数字）能稳定命中，
    命中多个时取最长的（39 号比 47 号全）。
    """
    best: dict[str, float] = {}
    for field in parts:
        fares = _decode_fare_block(field)
        if len(fares) > len(best):
            best = fares
    return best


def parse_seats(parts: list[str]) -> dict[str, str]:
    """从记录里取余票。输入字段列表；输出 {席别: 有/无/数字/*}。

    `*` 是 12306 的「还没到起售时间」，不是没票，调用方别把它当 0。
    """
    seats = {}
    for idx, seat in SEAT_COLUMNS.items():
        value = parts[idx] if idx < len(parts) else ""
        if value:
            seats[seat] = value
    return seats


def _left_tickets(from_code: str, to_code: str, day: str) -> list[list[str]]:
    """查余票原始记录（带缓存）。输入三字码与日期；输出字段列表的列表。"""
    def produce():
        _ensure_session()
        qs = urlencode({
            "leftTicketDTO.train_date": day,
            "leftTicketDTO.from_station": from_code,
            "leftTicketDTO.to_station": to_code,
            "purpose_codes": "ADULT",
        })
        data = _get_json(f"{URL_LEFT}?{qs}")
        return [raw.split("|") for raw in data.get("data", {}).get("result", [])]

    return _cached(f"left|{from_code}|{to_code}|{day}", LEFT_TTL_S, produce)


def _public_prices(from_code: str, to_code: str, day: str) -> dict[str, dict[str, float]]:
    """查公布票价（带缓存）。输入三字码与日期；输出 {车次号: {席别: 元}}。

    接口返回的 price 字段单位也是角，÷10 才是元；不售的席别是 "--"，直接跳过。
    """
    field_map = {
        "wz_price": "无座",
        "yz_price": "硬座",
        "yw_price": "硬卧",
        "rw_price": "软卧",
        "gr_price": "高级软卧",
        "ze_price": "二等座",
        "zy_price": "一等座",
        "swz_price": "商务座",
        "tdz_price": "特等座",
        "dw_price": "动卧",
    }

    def produce():
        _ensure_session()
        qs = urlencode({
            "leftTicketDTO.train_date": day,
            "leftTicketDTO.from_station": from_code,
            "leftTicketDTO.to_station": to_code,
            "purpose_codes": "ADULT",
        })
        data = _get_json(f"{URL_PUBLIC}?{qs}")
        out: dict[str, dict[str, float]] = {}
        for item in data.get("data", []) or []:
            dto = item.get("queryLeftNewDTO") or {}
            code = dto.get("station_train_code")
            if not code:
                continue
            prices = {}
            for key, seat in field_map.items():
                raw = dto.get(key)
                if raw and raw != "--" and str(raw).isdigit():
                    prices[seat] = int(raw) / 10
            if prices:
                out[code] = prices
        return out

    return _cached(f"public|{from_code}|{to_code}|{day}", PUBLIC_TTL_S, produce)


# ---------------------------------------------------------------- 对外入口

def _today() -> _date:
    """今天（按本机时区）。单独抽出来是为了测试时能一眼看出边界。"""
    return datetime.now().date()


def _prep(from_station: str, to_station: str, date: str) -> tuple[str, dict, dict]:
    """校验日期、把站名换成车站记录。输入站名与日期；输出 (规范化日期, 出发站, 到达站)。

    为什么抽成函数：直达和中转两套查询的前置校验完全一样，
    各写一遍迟早出现「直达能查、中转报格式错」这种不一致。
    为什么返回 d.isoformat() 而不是原始输入：strptime 接受 2026-1-5，
    12306 的 train_date 只认补零的 YYYY-MM-DD；同时「今天」只取一次，避免跨零点两次取值不一致。
    """
    today = _today()
    day = date.strip() or today.isoformat()
    try:
        d = datetime.strptime(day, "%Y-%m-%d").date()
    except ValueError:
        raise ValueError(f"日期格式应为 YYYY-MM-DD，收到 {day!r}")

    if d < today:
        raise ValueError(f"{day} 已经过去了，12306 查不到历史车次")
    if d > today + timedelta(days=14):
        raise ValueError(
            f"{day} 超出预售期：12306 只卖到今天起 15 天内（最远 {(today + timedelta(days=14)).isoformat()}）"
        )

    origin = resolve_station(from_station)
    if origin is None:
        raise ValueError(_station_error("出发站", from_station))
    dest = resolve_station(to_station)
    if dest is None:
        raise ValueError(_station_error("到达站", to_station))
    return d.isoformat(), origin, dest


def query(from_station: str, to_station: str, date: str = "",
          train_types: str = "", limit: int = 0) -> dict:
    """查一条线路的车次、余票和两套票价。

    输入：
        from_station / to_station: 站名、城市名、拼音或三字码
        date: YYYY-MM-DD，空字符串表示今天
        train_types: 车次首字母过滤，如 "G,D"，空表示全部
        limit: 最多返回多少趟，0 表示全部
    输出：
        {date, from, to, count, currency, note, trains[]}
        trains[] 每项含 train / from_station / to_station / depart / arrive /
        duration / seats / prices{席别: {price, list_price, discount}}

    为什么日期只放到 +14：12306 预售期是 15 天（含今天），查更远的日子它也不给。
    """
    day, origin, dest = _prep(from_station, to_station, date)

    records = _left_tickets(origin["code"], dest["code"], day)
    public = _public_prices(origin["code"], dest["code"], day)

    # 车次首字母过滤（G/D/Z/T/K…）
    wanted = {t.strip().upper() for t in train_types.split(",") if t.strip()}

    trains = []
    for parts in records:
        if len(parts) < 36:
            continue                      # 记录残缺（12306 偶发），跳过而不是崩
        code = parts[3]
        if wanted and not any(code.upper().startswith(w) for w in wanted):
            continue

        actual = parse_fares(parts)
        listed = public.get(code, {})
        prices = {}
        for seat, fare in actual.items():
            list_price = listed.get(seat)
            prices[seat] = {
                "price": fare,
                "list_price": list_price,
                "discount": round(fare / list_price, 2) if list_price else None,
            }
        # 执行价缺失（少数车次没这个字段）时退回公布价，至少有个数
        for seat, list_price in listed.items():
            prices.setdefault(seat, {"price": None, "list_price": list_price, "discount": None})

        trains.append({
            "train": code,
            "from_station": _station_name(parts[6], origin["name"]),
            "to_station": _station_name(parts[7], dest["name"]),
            "depart": parts[8],
            "arrive": parts[9],
            "duration": parts[10],
            "seats": parse_seats(parts),
            "prices": prices,
        })

    if limit and limit > 0:
        trains = trains[:limit]

    note = "price=当天执行票价（实付）；list_price=公布票价（挂牌价/折扣上限）；" \
           "discount=price÷list_price；list_price 为 null 表示该车次没公布这个区段的票价；" \
           "余票里的 * 表示还没到起售时间"
    if any("*" in t["seats"].values() for t in trains):
        note += "；本次查询有车次未起售（余票为 *）"

    return {
        "date": day,
        "from": {"input": from_station, "name": origin["name"], "code": origin["code"]},
        "to": {"input": to_station, "name": dest["name"], "code": dest["code"]},
        "count": len(trains),
        "currency": "CNY",
        "note": note,
        "trains": trains,
    }


# 中转接口里每段的席别字段 → 中文（和余票接口的列位置不同，这里是按名字给的）
TRANSFER_SEAT_FIELDS = {
    "swz_num": "商务座",
    "tz_num": "特等座",
    "zy_num": "一等座",
    "ze_num": "二等座",
    "gr_num": "高级软卧",
    "rw_num": "软卧",
    "rz_num": "软座",
    "yw_num": "硬卧",
    "yz_num": "硬座",
    "wz_num": "无座",
    "srrb_num": "动卧",
}


def _transfer_page(from_code: str, to_code: str, day: str, middle_code: str,
                   result_index: int, is_show_wz: bool) -> dict:
    """取一页中转方案。输入三字码、日期、中转站、页码偏移；输出 data 字典。

    为什么一页一页取：12306 把方案按 10 条一页给，一次只回一页；
    取多了是浪费请求，取少了会漏掉「第二程更早」的方案。
    """
    _ensure_session()
    qs = urlencode({
        "train_date": day,
        "from_station_telecode": from_code,
        "to_station_telecode": to_code,
        "middle_station": middle_code,
        "result_index": str(result_index),
        "can_query": "Y",
        "isShowWZ": "Y" if is_show_wz else "N",
        "purpose_codes": "00",
        "channel": "E",
    })
    return _get_json(f"{URL_TRANSFER}?{qs}").get("data") or {}


def query_transfers(from_station: str, to_station: str, date: str = "",
                    middle_station: str = "", is_show_wz: bool = False,
                    limit: int = 10, max_pages: int = 3,
                    with_list_price: bool = True,
                    max_price_lookups: int = 6) -> dict:
    """查 A→B 的中转换乘方案，每段给余票和执行票价。

    输入：
        from_station / to_station：站名、城市名、拼音或三字码
        date：YYYY-MM-DD，空表示今天
        middle_station：限定中转站（可选），空表示让 12306 自己找
        is_show_wz：是否把「只剩无座」的方案也算进来
        limit：最多返回几个方案（默认 10；传 0 表示翻满 max_pages 页）
        max_pages：最多翻几页，一页 10 个方案（默认 3 页 = 30 个候选）
        with_list_price：是否补公布票价（要按区段多查，默认开）
        max_price_lookups：补公布票价时最多查几个区段（默认 6）

    输出：
        {date, from, to, count, note, transfers[]}
        transfers[] 每项：middle_station / wait_time / total_duration /
        depart / arrive / same_train / cross_station / segments[]
        （same_train=true 是同一趟车分段；cross_station=true 是同城换站，
          要自己坐地铁/打车，wait_time 不扣这段市内交通时间）
        segments[] 每项：train / from_station / to_station / depart / arrive /
        duration / seats / prices

    为什么默认要补公布票价：只给执行价看不出打了几折；但中转接口本身只有
    执行价（每段的 yp_info），公布价得按「区段」再查，所以设了查询上限——
    超过上限的方案就只给执行价，并在 note 里说清楚。
    """
    day, origin, dest = _prep(from_station, to_station, date)

    middle_code = ""
    if middle_station.strip():
        mid = resolve_station(middle_station)
        if mid is None:
            raise ValueError(_station_error("中转站", middle_station))
        middle_code = mid["code"]

    # limit=0 当作「翻满 max_pages 页」而不是 0 条：跟 train_tickets 的
    # 「0 表示全部」保持同一种直觉，免得调用方传 0 却只拿到 1 个方案。
    cap = limit if limit and limit > 0 else max(1, max_pages) * 10

    plans: list[dict] = []
    seen: set[str] = set()
    index = 0
    for _ in range(max(1, max_pages)):
        data = _transfer_page(origin["code"], dest["code"], day, middle_code,
                              index, is_show_wz)
        chunk = data.get("middleList") or []
        for plan in chunk:
            # 同一组车次+同一中转站会重复出现，按第一程/第二程编号去重
            key = f"{plan.get('first_train_no')}|{plan.get('second_train_no')}|{plan.get('middle_station_code')}"
            if key in seen:
                continue
            seen.add(key)
            plans.append(plan)
        if len(chunk) < 10 or len(plans) >= cap:
            break
        index += 10

    plans = plans[:cap]

    # 公布票价按「区段」查：同一区段只查一次，超过上限就放弃，别把 12306 打急
    pair_prices: dict[tuple[str, str], dict[str, dict[str, float]]] = {}
    if with_list_price:
        pairs: list[tuple[str, str]] = []
        for plan in plans:
            for seg in plan.get("fullList") or []:
                pair = (seg.get("from_station_telecode", ""), seg.get("to_station_telecode", ""))
                if pair[0] and pair[1] and pair not in pairs:
                    pairs.append(pair)
        for pair in pairs[:max(0, max_price_lookups)]:
            try:
                pair_prices[pair] = _public_prices(pair[0], pair[1], day)
            except Exception as exc:          # 某一区段查不到不该毁掉整个结果
                sys.stderr.write(f"[train] 公布票价查询失败 {pair}: {exc}\n")

    transfers = []
    for plan in plans:
        segments = []
        for seg in plan.get("fullList") or []:
            code = seg.get("station_train_code", "")
            fares = _decode_fare_block(seg.get("yp_info") or "")
            listed = pair_prices.get(
                (seg.get("from_station_telecode", ""), seg.get("to_station_telecode", "")), {}
            ).get(code, {})
            prices = {}
            for seat, fare in fares.items():
                list_price = listed.get(seat)
                prices[seat] = {
                    "price": fare,
                    "list_price": list_price,
                    "discount": round(fare / list_price, 2) if list_price else None,
                }
            for seat, list_price in listed.items():
                prices.setdefault(seat, {"price": None, "list_price": list_price, "discount": None})

            seats = {name: seg[key] for key, name in TRANSFER_SEAT_FIELDS.items()
                     if seg.get(key) not in ("", "--", None)}
            segments.append({
                "train": code,
                "from_station": seg.get("from_station_name", ""),
                "to_station": seg.get("to_station_name", ""),
                "depart": seg.get("start_time", ""),
                "arrive": seg.get("arrive_time", ""),
                "duration": seg.get("lishi", ""),
                "seats": seats,
                "prices": prices,
            })

        transfers.append({
            "middle_station": plan.get("middle_station_name", ""),
            "wait_time": plan.get("wait_time", ""),
            "total_duration": plan.get("all_lishi", ""),
            "depart": plan.get("start_time", ""),
            "arrive": plan.get("arrive_time", ""),
            "same_train": plan.get("same_train") == "Y",
            # same_station='1' 表示两段在**同一个城市的不同车站**（如武汉站换汉口站），
            # 要自己坐地铁/打车过去；wait_time 只算钟点差，不扣这段市内交通时间。
            "cross_station": plan.get("same_station") == "1",
            "segments": segments,
        })

    note = "price=该段当天执行票价（实付）；list_price=公布票价；" \
           "discount=price÷list_price（null 表示该区段没公布票价）；" \
           "wait_time 是换乘等待时间；同一方案的两段票价要相加才是全程花费；" \
           "cross_station=true 表示同城不同站换乘，wait_time 不含市内交通时间"
    if not with_list_price:
        note += "；本次没有补公布票价（with_list_price=false）"
    else:
        missing = [p for p in pair_prices if not pair_prices[p]]
        if len(pair_prices) >= max_price_lookups:
            note += f"；为控制请求数最多只补了 {max_price_lookups} 个区段的公布票价"
        if missing:
            note += "；部分区段没查到公布票价"

    return {
        "date": day,
        "from": {"input": from_station, "name": origin["name"], "code": origin["code"]},
        "to": {"input": to_station, "name": dest["name"], "code": dest["code"]},
        "count": len(transfers),
        "currency": "CNY",
        "note": note,
        "transfers": transfers,
    }


def _station_error(role: str, name: str) -> str:
    """拼一句「认不出站」的错误，带候选或退路。输入角色与原名；输出错误文案。

    为什么分两种写法：有候选就直接列出来，模型能自己纠正；
    一个候选都没有时（错别字太离谱），列个空列表等于没说，改成给方法。
    """
    candidates = [s["name"] for s in suggest_stations(name)]
    if candidates:
        return f"{role}「{name}」认不出来，候选：{'、'.join(candidates)}"
    return (f"{role}「{name}」认不出来，也没有相近的车站；"
            f"试试完整站名（如「北京南」）、城市名（如「北京」）或简拼（如「bj」）")


def _station_name(code: str, fallback: str) -> str:
    """三字码 → 站名。输入码与兜底名；输出站名。

    为什么要有兜底：车站表是缓存，万一 12306 新开站没同步，
    显示码本身也比显示空字符串有用。
    为什么建字典：54 趟车 × 3423 站逐个比一遍没必要，建一次留着用。
    """
    global _code_map
    if _code_map is None:
        _code_map = {s["code"]: s["name"] for s in stations()}
    return _code_map.get(code) or code or fallback


# ---------------------------------------------------------------- 起售时间

URL_SALE_TIME = "https://kyfw.12306.cn/index/otn/index12306/queryAllCacheSaleTime"


def _sale_table() -> list[dict]:
    """全站起售时间表。输入无；输出 [{station_name, station_telecode, sale_time, start_date, stop_date}]。

    为什么缓存 30 天：起售时间是铁路按车站定的规则，一年也改不了几次；
    这张表有三千多行，每次查都拉一遍既慢又容易被反爬记上一笔。
    """
    def fetch() -> list[dict]:
        _ensure_session()
        payload = _get_json(URL_SALE_TIME)
        rows = payload.get("data") or []
        return [r for r in rows if r.get("station_name") and r.get("sale_time")]

    return _cached("sale_time_table", 30 * 86400, fetch)


def _sale_valid(row: dict, today: str) -> bool:
    """这条起售时间今天是否有效。输入行与 YYYYMMDD；输出布尔。

    为什么判有效期：表里同一车站可能有多条（调整前后各一条），
    只用 stop_date 过滤会把刚生效的新条目漏掉、把过期的旧条目留下。
    """
    start = str(row.get("start_date") or "00000000")
    stop = str(row.get("stop_date") or "99991231")
    return start <= today <= stop


def _fmt_sale(value: str) -> str:
    """'0900' → '09:00'。输入四位字符串；输出 HH:MM（异常原样返回）。"""
    text = str(value or "").strip()
    return f"{text[:2]}:{text[2:4]}" if len(text) == 4 and text.isdigit() else text


def sale_time(station: str) -> dict:
    """查车站的起售时间。

    输入：站名、城市名、拼音或三字码。
    输出：{station:{name, code, sale_time}, matches:[...], date, note}
    为什么允许「城市名」：问「武汉几点起售」时，用户其实想知道各站分别几点，
    只回一个站会漏信息；这里把同城匹配到的站一起列出来，由调用方挑。
    """
    if not (station or "").strip():
        raise ValueError("要查哪个车站的起售时间？给个站名或城市名")

    today = _today().strftime("%Y%m%d")
    table = [r for r in _sale_table() if _sale_valid(r, today)]
    exact = resolve_station(station)

    matches: list[dict] = []
    if exact:
        matches = [r for r in table
                   if r["station_name"] == exact["name"]
                   or r.get("station_telecode") == exact["code"]]

    # 没认出来、或者是城市名：按名字包含关系找人
    if not matches:
        q = _clean(station)
        matches = [r for r in table if q and q in r["station_name"]]
        # 城市名通常只覆盖名字里带城市名的站，再补一次拼音/简拼匹配
        if not matches:
            codes = {s["code"] for s in suggest_stations(station)}
            matches = [r for r in table if r.get("station_telecode") in codes]

    if not matches:
        raise ValueError(_station_error("车站", station))

    # 同城多站时按站名排序，结果可复现
    matches.sort(key=lambda r: r["station_name"])
    first = matches[0]
    return {
        "station": {
            "name": first["station_name"],
            "code": first.get("station_telecode"),
            "sale_time": _fmt_sale(first["sale_time"]),
        },
        "matches": [{"name": r["station_name"], "code": r.get("station_telecode"),
                     "sale_time": _fmt_sale(r["sale_time"])} for r in matches[:12]],
        "date": _today().isoformat(),
        "note": "起售时间按车站统一（C/D/G 字头与车站一致，不再单独起售）；"
                "铁路可能临时调整，准确时间以车站公告为准",
    }


# ---------------------------------------------------------------- 决策层
#
# 上面那些函数回答「有什么车」，这一段回答「我坐哪趟」。
# 为什么单独一层：车次是事实，选哪趟是判断。判断必须能对用户讲清
# 「为什么不是另外两趟」，所以三档固定、每档附一句代价，
# 而不是用一组权重算一个总分——权重写在代码里，用户永远不知道哪项被压掉了。

# 三档的名字固定，调用方（和模型）按这三个词引用；不要临时改叫「最优/次优」，
# 否则用户听到的和接口里说的对不上。
TIERS = ("最快", "最便宜", "最稳")

# 每档为什么被选中。措辞直接抄进 why，避免「最稳」两个字让人以为是在算风险分。
TIER_REASONS = {
    "最快": "候选里历时最短",
    "最便宜": "候选里最便宜",
    "最稳": "现在买得到、发车到达都在正常时段、不用换乘",
}


def _hm(text: str) -> int:
    """'08:15' → 495。输入 HH:MM；输出当天的分钟数。

    为什么容忍 '8:15' 和 '0815'：模型和人都爱省那个前导 0，
    为格式报一次错、再问一遍，比直接认下来贵得多。
    """
    s = (text or "").strip()
    m = re.fullmatch(r"(\d{1,2})[:：]?(\d{2})", s)
    if not m:
        raise ValueError(f"时间要写成 HH:MM，收到 {text!r}")
    h, mi = int(m.group(1)), int(m.group(2))
    if h > 23 or mi > 59:
        raise ValueError(f"时间超出范围：{text!r}")
    return h * 60 + mi


def _dur_min(text: str) -> int:
    """'04:32' → 272。输入历时字符串；输出分钟数，解析不了返回 0。

    返回 0 而不是抛错：历时字段偶尔为空，这时这条车次不可比较，
    由调用方当作「不能用」跳过；为一个字段崩掉整次查询不值得。
    """
    m = re.fullmatch(r"(\d{1,3}):(\d{2})", (text or "").strip())
    return int(m.group(1)) * 60 + int(m.group(2)) if m else 0


def _buyable(value: str) -> bool:
    """这个余票值「现在」能不能买到。输入余票串；输出布尔。

    为什么 '*' 算买不到：它表示还没到起售时间，用户此刻点不进去。
    把它当有票，会给出一个「最稳」却根本下不了单的车次。
    为什么空串也算买不到：12306 没给就是不知道，宁可少推一趟也不瞎推。
    """
    v = (value or "").strip()
    if not v or v in ("无", "--", "*"):
        return False
    if v.isdigit():
        return int(v) > 0
    return v == "有"          # 「有」是 20 张以上


def _is_night(depart_min: int, arrive_abs: int) -> bool:
    """是不是夜车。输入发车分钟与到达绝对分钟（相对发车日 0 点）；输出布尔。

    为什么不只看发车时间：22:30 发、23:40 到，和 22:30 发、次日 07:00 到，
    对用户是两件事；跨过零点才算真的夜里在车上。
    """
    return depart_min >= 22 * 60 or depart_min < 6 * 60 or arrive_abs >= 24 * 60


def _seat_of(prices: dict, wanted: str, night: bool) -> tuple[str | None, float | None, bool]:
    """挑一个席别并给出它的价。输入价格表/想要的席别/是否夜车；输出 (席别, 元, 是否估值)。

    为什么夜车优先卧铺：坐一夜的硬座和躺一夜的硬卧不是一个东西，
    按「最便宜」选出 K 字头硬座，用户半夜就明白被坑了。
    为什么最后退回公布价：执行价个别车次缺失，给个上限价的估值也比没有强，
    但要标成估值，别让用户以为那就是实付。
    """
    def actual(seat: str) -> float | None:
        rec = prices.get(seat) or {}
        val = rec.get("price")
        return round(float(val), 1) if val is not None else None

    if wanted and actual(wanted) is not None:
        return wanted, actual(wanted), False

    order = (("硬卧", "软卧") if night else ()) + (wanted, "硬座", "二等座", "硬卧", "软卧")
    for seat in order:
        if seat and actual(seat) is not None:
            return seat, actual(seat), False

    cands = []
    for seat, rec in prices.items():
        val = rec.get("price")
        estimated = False
        if val is None:
            val, estimated = rec.get("list_price"), True
        if val is not None:
            cands.append((float(val), estimated, seat))
    if not cands:
        return None, None, False
    val, estimated, seat = min(cands)
    return seat, round(val, 1), estimated


def _candidate(train: dict, wanted_seat: str) -> dict | None:
    """把一条原始车次压成决策用的候选。输入车次 dict 与席别；输出候选，缺东西返回 None。

    为什么先算「到达绝对分钟」：跨零点的车 arrive 比 depart 小，
    直接比字符串会把次日早上到当成当天早上到，时间窗一筛就全错。
    """
    try:
        dep = _hm(train.get("depart"))
    except ValueError:
        return None
    dur = _dur_min(train.get("duration"))
    if not dur:
        return None
    arrive_abs = dep + dur
    night = _is_night(dep, arrive_abs)
    seat, fare, estimated = _seat_of(train.get("prices") or {}, wanted_seat, night)
    if seat is None or fare is None:
        return None
    left = (train.get("seats") or {}).get(seat, "")
    return {
        "train": train.get("train"),
        "from_station": train.get("from_station"),
        "to_station": train.get("to_station"),
        "depart": train.get("depart"),
        "arrive": train.get("arrive"),
        "arrive_day": arrive_abs // 1440,
        "duration": train.get("duration"),
        "duration_min": dur,
        "seat": seat,
        "price": fare,
        "price_estimated": estimated,
        "left": left,
        "buyable": _buyable(left),
        "night": night,
        "depart_min": dep,
        "arrive_abs": arrive_abs,
    }


def _steady_score(c: dict) -> tuple:
    """「稳」的字典序排序键，越大越稳。输入候选；输出可比较的元组。

    稳的定义（能对用户一句话讲清）：
        现在真的买得到 → 不用换乘 → 发车在 07:00–21:00 → 当天到且不算太晚
        → 历时短 → 便宜。
    为什么用元组而不是加权求和：每一档都是独立的一条理由，加权重之后
    「贵 20 块」和「要换乘」会互相抵消，用户就没法理解为什么它赢。
    """
    normal_depart = 7 * 60 <= c["depart_min"] <= 21 * 60
    same_day = c["arrive_day"] == 0
    not_too_late = (c["arrive_abs"] % 1440) <= 23 * 60
    tr = c.get("transfer") or {}
    no_fuss = not tr or bool(tr.get("same_train")) or not tr.get("cross_station")
    return (c["buyable"], no_fuss, normal_depart, same_day and not_too_late,
            -c["duration_min"], -c["price"])


def _add_tradeoffs(picks: list[dict]) -> None:
    """给每条挑好的车加一句「比另外两档多什么少什么」。原地修改，无返回值。

    为什么只说价格和历时：做决定时人只问得动这两件事，
    其余（几点的车、哪个站）字段里都有，塞进这句话只会让人读不完。
    """
    for p in picks:
        parts = []
        for q in picks:
            if q is p:
                continue
            dp = p["price"] - q["price"]
            dt = p["duration_min"] - q["duration_min"]
            bits = []
            if abs(dp) >= 0.5:
                bits.append(f"{'贵' if dp > 0 else '省'} {abs(dp):.0f} 元")
            if dt:
                h, m = divmod(abs(dt), 60)
                span = (f"{h} 小时" if h else "") + (f" {m} 分" if m and h else (f"{m} 分" if m else "整"))
                bits.append(f"{'慢' if dt > 0 else '快'} {span}")
            # 档名加「」包住：合并档会写成「最快·最稳」，不加括号读起来像半句话
            parts.append(f"比「{q['tier']}」{'，'.join(bits)}" if bits
                         else f"和「{q['tier']}」基本一样")
        p["tradeoff"] = "；".join(parts)
        p["why"] = "；".join(TIER_REASONS[t] for t in p["tier"].split("·"))


def _tiers(pool: list[dict]) -> list[dict]:
    """从候选池里挑三档。输入已过硬约束的候选；输出最多三条，每档带 why/tradeoff。

    为什么允许两档是同一趟：真的存在「最快又最便宜」的车；
    拆成两条重复的车次只会让用户以为看错了，合成一条写成「最快·最便宜」更清楚。
    """
    if not pool:
        return []
    fastest = min(pool, key=lambda c: (c["duration_min"], not c["buyable"], c["price"]))
    cheapest = min(pool, key=lambda c: (c["price"], not c["buyable"], c["duration_min"]))
    steadiest = max(pool, key=_steady_score)

    picked: dict[str, dict] = {}
    order: list[str] = []
    for tier, cand in (("最快", fastest), ("最便宜", cheapest), ("最稳", steadiest)):
        key = cand["train"]
        if key in picked:
            picked[key]["tier"] += "·" + tier
            continue
        picked[key] = dict(cand, tier=tier)
        order.append(key)
    result = [picked[k] for k in order]
    _add_tradeoffs(result)
    return result


def _transfer_candidates(origin: dict, dest: dict, day: str, seat: str,
                         allow_night: bool) -> list[dict]:
    """直达买不到时，把中转方案折成同一套候选。输入首末站/日期/席别；输出候选列表。

    为什么折成同一套：三档的判定只该写一遍；中转和直达只差两件事——
    价格要逐段累加，「稳」还多看一条换乘要不要出站。
    为什么不补公布票价：兜底场景只关心「能不能走、多少钱」，多打一轮接口不值。
    """
    try:
        data = query_transfers(origin["name"], dest["name"], day,
                               limit=12, with_list_price=False)
    except Exception as exc:          # 兜底失败不该毁掉整个决策
        sys.stderr.write(f"[train] 中转兜底失败：{exc}\n")
        return []

    out: list[dict] = []
    for plan in data.get("transfers") or []:
        try:
            dep = _hm(plan.get("depart"))
        except ValueError:
            continue
        dur = _dur_min(plan.get("total_duration"))
        if not dur:
            continue
        arrive_abs = dep + dur
        night = _is_night(dep, arrive_abs)
        if night and not allow_night:
            continue

        total, estimated, priced, buyable_all = 0.0, False, True, True
        seats: list[str] = []
        labels: list[str] = []
        for seg in plan.get("segments") or []:
            s, fare, est = _seat_of(seg.get("prices") or {}, seat, night)
            if fare is None:
                priced = False
                break
            total += fare
            estimated = estimated or est
            seats.append(s or seat)
            labels.append(seg.get("train", ""))
            if not _buyable((seg.get("seats") or {}).get(s or seat, "")):
                buyable_all = False
        if not priced or not labels:
            continue

        out.append({
            "train": "+".join(labels),
            "from_station": (plan.get("segments") or [{}])[0].get("from_station", ""),
            "to_station": (plan.get("segments") or [{}])[-1].get("to_station", ""),
            "depart": plan.get("depart"),
            "arrive": plan.get("arrive"),
            "arrive_day": arrive_abs // 1440,
            "duration": plan.get("total_duration"),
            "duration_min": dur,
            "seat": "/".join(dict.fromkeys(x for x in seats if x)),
            "price": round(total, 1),
            "price_estimated": estimated,
            "left": "中转",
            "buyable": buyable_all,
            "night": night,
            "depart_min": dep,
            "arrive_abs": arrive_abs,
            "transfer": {
                "middle_station": plan.get("middle_station", ""),
                "wait_time": plan.get("wait_time", ""),
                "same_train": bool(plan.get("same_train")),
                "cross_station": bool(plan.get("cross_station")),
            },
        })
    return out


def decide(from_station: str, to_station: str, date: str = "",
           depart_after: str = "", depart_before: str = "",
           arrive_before: str = "", prefer: str = "balance",
           seat: str = "二等座", allow_night: bool = True,
           max_duration_min: int = 0, with_transfer: bool = True) -> dict:
    """把「坐哪趟」直接给出三档结论，而不是甩一张车次表。

    输入：
        from_station / to_station: 站名、城市名、拼音、简拼或三字码
        date: YYYY-MM-DD，空表示今天（只到今天 +14 天）
        depart_after / depart_before: 发车时段，HH:MM，空表示不限
        arrive_before: 最晚几点到，HH:MM，空表示不限；**只认当天到达**
        prefer: time / money / balance，决定把哪一档标成推荐
        seat: 主看哪个席别，默认二等座；没有就按卧铺/硬座/最低价退
        allow_night: 是否接受夜车（22 点后发车、6 点前发车或跨零点）
        max_duration_min: 历时上限（分钟），0 表示不限
        with_transfer: 直达一张都买不到时，是否自动转查中转

    输出：
        {date, from, to, basis, prefer, counts, picks[], recommended,
         alternatives[], assumptions[], currency, note}
        picks[] 每项：tier（最快/最便宜/最稳，可能是「最快·最便宜」）/
            train / depart / arrive / arrive_day / duration / seat / price /
            price_estimated / left / buyable / night / why / tradeoff
            （中转方案另带 transfer{middle_station, wait_time, same_train, cross_station}）

    为什么先筛后排序：约束是用户说了算的硬条件，排序是我给的判断。
    先拿约束把候选池砍到合法范围，再在池子里选三档，
    这样「最便宜的其实赶不上」这种事不会发生。
    为什么不返回全部车次：这一层的存在意义就是不给全量；
    要看全量调 query() 或 train_tickets。
    """
    if prefer not in ("balance", "time", "money"):
        raise ValueError(f"prefer 只能是 balance / time / money，收到 {prefer!r}")

    raw = query(from_station, to_station, date)
    day, origin, dest = raw["date"], raw["from"], raw["to"]

    after = _hm(depart_after) if depart_after.strip() else None
    before = _hm(depart_before) if depart_before.strip() else None
    by_arrival = _hm(arrive_before) if arrive_before.strip() else None
    if after is not None and before is not None and after > before:
        raise ValueError("depart_after 比 depart_before 晚，时间窗是空的")

    pool: list[dict] = []
    dropped: dict[str, int] = {}
    no_price = 0

    def drop(reason: str) -> None:
        """记一笔「因为什么被筛掉」。输入原因；无输出。"""
        dropped[reason] = dropped.get(reason, 0) + 1

    for t in raw["trains"]:
        cand = _candidate(t, seat)
        if cand is None:
            no_price += 1          # 缺时刻或缺价，无法参与比较
            continue
        if after is not None and cand["depart_min"] < after:
            drop(f"早于 {depart_after} 发车")
            continue
        if before is not None and cand["depart_min"] > before:
            drop(f"晚于 {depart_before} 发车")
            continue
        if by_arrival is not None and (cand["arrive_day"] > 0
                                       or cand["arrive_abs"] > by_arrival):
            drop(f"{arrive_before} 前到不了")
            continue
        if max_duration_min and cand["duration_min"] > max_duration_min:
            drop(f"超过 {max_duration_min} 分钟")
            continue
        if not allow_night and cand["night"]:
            drop("夜车")
            continue
        pool.append(cand)

    direct_pool = len(pool)
    direct_buyable = sum(1 for c in pool if c["buyable"])
    basis = "直达"
    if (not pool or direct_buyable == 0) and with_transfer:
        alt = _transfer_candidates(origin, dest, day, seat, allow_night)
        if alt:
            pool, basis = alt, "中转"

    picks = _tiers(pool)

    # 推荐哪一档：balance 落到「最稳」，因为稳就是「买得到、不折腾」，
    # 用户不满意随时可以改口说「我要最快的」——三档都在眼前，不藏东西。
    want = {"time": "最快", "money": "最便宜", "balance": "最稳"}[prefer]
    recommended = ""
    for p in picks:
        hit = want in p["tier"].split("·")
        p["recommended"] = hit
        if hit:
            recommended = p["train"]
    if picks and not recommended:          # 想要的档被合并进别的条目了
        picks[0]["recommended"] = True
        recommended = picks[0]["train"]

    shown = {p["train"] for p in picks}
    rest = [c for c in pool if c["train"] not in shown]
    rest.sort(key=_steady_score, reverse=True)
    alternatives = [{k: c[k] for k in ("train", "depart", "arrive", "duration",
                                      "seat", "price", "left", "buyable")}
                    for c in rest[:5]]

    assumptions: list[str] = []
    if after is None and before is None:
        assumptions.append("没给发车时段，全天都算")
    if by_arrival is None:
        assumptions.append("没给最晚到达时间；跨零点的车只受「夜车」开关管")
    if not max_duration_min:
        assumptions.append("没限历时")
    stars = sum(1 for c in pool if str(c.get("left", "")).strip() == "*")
    if stars:
        assumptions.append(f"{stars} 趟还没到起售时间（余票 *），按「现在买不到」处理")
    estimated = sum(1 for c in pool if c.get("price_estimated"))
    if estimated:
        assumptions.append(f"{estimated} 趟缺当天执行价，按公布价估值")
    other_seats = sorted({c["seat"] for c in pool if c["seat"] != seat})
    if other_seats and other_seats != [None]:
        assumptions.append(f"部分车次没有{seat}，改按 {'/'.join(str(s) for s in other_seats)} 算价")

    note = "三档是同一个候选池里的三种挑法，不是三个推荐；" \
           "price 是所选席别的当天执行票价（price_estimated=true 表示是公布价估值）；" \
           "最稳=现在买得到+不用换乘+发车到达都在正常时段"
    if basis == "中转":
        note += f"；直达筛完剩 {direct_pool} 趟、其中能买的 {direct_buyable} 趟，已改看中转"
    if pool and not any(c["buyable"] for c in pool):
        note += "；注意：候选里没有一趟现在买得到（未起售或售罄）"
    if not pool:
        note += "；按这些约束一趟都没有——先说放宽哪一条（时间窗 / 夜车 / 历时 / 席别），" \
                "别把「没车」当成结论"

    return {
        "date": day,
        "from": origin,
        "to": dest,
        "basis": basis,
        "prefer": prefer,
        "counts": {"total": raw["count"], "eligible": len(pool),
                   "no_price": no_price, "dropped": dropped},
        "picks": picks,
        "recommended": recommended,
        "alternatives": alternatives,
        "assumptions": assumptions,
        "currency": "CNY",
        "note": note,
    }


__all__ = ["query", "query_transfers", "sale_time", "decide", "resolve_station",
           "suggest_stations", "parse_fares", "parse_seats"]


if __name__ == "__main__":
    # 直接跑一眼看效果：python -X utf8 src/layers/life/python/life_core/train.py 北京南 上海虹桥 2026-12-06
    argv = sys.argv[1:] or ["北京南", "上海虹桥", ""]
    result = query(*argv[:3])
    out = json.dumps(result, ensure_ascii=False, indent=2)
    sys.stderr.write(f"[train] {result['count']} 趟\n")
    print(out)

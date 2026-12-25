# -*- coding: utf-8 -*-
"""滴滴官方 MCP 适配（只读：估价 + 地图）。

做什么：按 MCP Streamable HTTP 协议与滴滴托管服务握手，列出工具、调用估价。
输入：环境变量 DIDI_MCP_URL（完整端点，可带 ?key=）与 DIDI_MCP_KEY。
输出：统一 {ok, data, source, note}。
为什么 key 从环境变量来：官方把 key 放在 URL query 上，
    写进配置文件等于把凭据提交进仓库；这里只在运行时拼。
为什么第一阶段只放 estimate：
    taxi_create_order 一旦被模型误调就是真下单；本模块只允许白名单工具。
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

from . import creds

DEFAULT_BASE = "https://mcp.didichuxing.com/mcp-servers"
ALLOWED = {
    "taxi_estimate",
    "maps_textsearch",
    "maps_regeocode",
    "maps_place_around",
    "maps_direction_driving",
    "maps_direction_walking",
    "maps_direction_transit",
    "maps_direction_bicycling",
}

# 显式关代理：与 amap.http_json 同一做法。本机默认走 Clash，滴滴托管端点在国内，
# 套代理出口容易 20 秒超时，症状恰好是「明明配了 key 却一直失败」。
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _url_has_query_key(url: str) -> bool:
    """判断 URL 查询串里是否已有非空的 key 参数。

    输入：完整 URL；输出布尔。
    为什么解析 query 而不是用 `"key=" in url`：`?monkey=1`、`?apikey=x` 都包含子串
    `key=`，子串判断会误以为 URL 已带 key 而不再附加 DIDI_MCP_KEY。
    """
    try:
        query = urllib.parse.urlsplit(url).query
    except ValueError:
        return False
    return any(urllib.parse.parse_qs(query, keep_blank_values=True).get("key") or [])


def _endpoint() -> str:
    """拼端点。输入无；输出 URL。为什么在运行时拼：key 不能落到磁盘上。"""
    # strip：用户把 DIDI_MCP_URL 带尾随空白时，直接拼接会粘出非法 URL；空值回退默认端点。
    url = (os.environ.get("DIDI_MCP_URL") or DEFAULT_BASE).strip() or DEFAULT_BASE
    key = creds.get("DIDI_MCP_KEY")
    if key and not _url_has_query_key(url):
        # key 必须百分号编码：里面出现 + & = 时，+ 会被解成空格、& 会注入伪参数，
        # 症状是「明明配了 key 却鉴权失败」
        url += ("&" if "?" in url else "?") + "key=" + urllib.parse.quote(key, safe="")
    return url


def available() -> bool:
    """是否配置了 key。输入无；输出布尔。"""
    return bool(creds.has("DIDI_MCP_KEY") or _url_has_query_key(os.environ.get("DIDI_MCP_URL", "")))


def _post(payload: dict, session_id: str | None = None) -> tuple[dict | None, str | None, str]:
    """发一条 JSON-RPC。

    输入：请求体、可选 session id。
    输出：(响应对象或 None, 新 session id, 错误文本)。
    为什么自己解析 SSE：MCP Streamable HTTP 默认回 text/event-stream，
    每一行 `data: {...}` 才是消息体。
    """
    req = urllib.request.Request(
        _endpoint(),
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            **({"Mcp-Session-Id": session_id} if session_id else {}),
        },
    )
    try:
        with _OPENER.open(req, timeout=20) as resp:
            sid = resp.headers.get("Mcp-Session-Id") or session_id
            body = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        return None, session_id, f"HTTP {e.code}: {detail}"
    except Exception as e:
        return None, session_id, f"请求失败：{e}"

    # 通知（无 id，如 notifications/initialized）协议上没有响应体，不要去 SSE/JSON 里
    # 猜一条当结果——否则服务端推来的通知对象会被调用方误当成调用结果。
    want_id = payload.get("id")
    if want_id is None:
        return None, sid, ""

    text = body.strip()
    if text.startswith("{"):
        try:
            return json.loads(text), sid, ""
        except json.JSONDecodeError:
            return None, sid, f"响应不是 JSON：{text[:200]}"

    # SSE：服务端可能先推 progress 通知再推结果，必须认 id 匹配的那条；
    # 拿第一条 data: 会把「进度」当成「结果」，表现为调用成功但 data 是空的。
    fallback = None
    for line in text.splitlines():
        if not line.startswith("data:"):
            continue
        chunk = line[5:].strip()
        if not chunk:
            continue
        try:
            obj = json.loads(chunk)
        except json.JSONDecodeError:
            continue
        if want_id is not None and obj.get("id") == want_id:
            return obj, sid, ""
        fallback = obj
    if fallback is not None:
        return fallback, sid, ""
    return None, sid, f"响应里没有 JSON：{text[:200]}"


def _rpc(method: str, params: dict | None = None) -> dict:
    """一次完整调用（含握手）。输入方法名与参数；输出统一结果。"""
    if not available():
        return {"ok": False, "data": None, "source": "didi",
                "note": "未配置 DIDI_MCP_KEY；先到滴滴 MCP 控制台激活 Key 再写进环境变量"}
    init, sid, err = _post({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2025-03-26", "capabilities": {},
                   "clientInfo": {"name": "life-hub", "version": "0.1"}},
    })
    if err:
        return {"ok": False, "data": None, "source": "didi", "note": err}
    if isinstance(init, dict) and init.get("error"):
        return {"ok": False, "data": init, "source": "didi",
                "note": str(init["error"].get("message", "initialize 失败"))}

    # 通知：不需要响应，失败也不影响后续（协议允许服务端忽略）
    _post({"jsonrpc": "2.0", "method": "notifications/initialized"}, sid)

    resp, _, err = _post({"jsonrpc": "2.0", "id": 2, "method": method,
                          "params": params or {}}, sid)
    if err:
        return {"ok": False, "data": None, "source": "didi", "note": err}
    if isinstance(resp, dict) and resp.get("error"):
        return {"ok": False, "data": resp, "source": "didi",
                "note": str(resp["error"].get("message", "调用失败"))}
    return {"ok": True, "data": resp.get("result") if isinstance(resp, dict) else resp,
            "source": "didi", "note": ""}


def list_tools() -> dict:
    """列工具（验证 key 与端点）。输入无；输出工具名与描述。"""
    res = _rpc("tools/list")
    if not res["ok"]:
        return res
    tools = (res["data"] or {}).get("tools") or []
    return {**res, "tools": [{"name": t.get("name"),
                              "description": (t.get("description") or "")[:120]}
                             for t in tools]}


def call_tool(name: str, arguments: dict) -> dict:
    """调一个白名单工具。输入工具名与参数；输出结果。

    为什么白名单：写工具（下单/取消）在代码层就挡掉，
    不指望提示词每次都记得「不要下单」。
    """
    if name not in ALLOWED:
        return {"ok": False, "data": None, "source": "didi",
                "note": f"{name} 不在只读白名单里（第一阶段只允许估价与地图）"}
    return _rpc("tools/call", {"name": name, "arguments": arguments})


def estimate(from_lng: float, from_lat: float, to_lng: float, to_lat: float,
             city: str = "", from_name: str = "出发地",
             to_name: str = "目的地") -> dict:
    """打车估价。输入起终点经纬度与名称；输出归一化后的车型价格。

    为什么坐标要转成字符串：官方文档明确「数字参数必须用字符串传递」，
    传 float 会触发 -32010 参数校验失败。
    为什么必须有 from_name/to_name：taxi_estimate 把它俩列为必填，
    只给坐标会被拒。
    为什么参数名用 lng/lat：高德与滴滴都是经度在前，
    写反了会得到「在赤道附近」的荒谬价格且不报错。
    """
    args = {
        "from_lng": f"{from_lng:.6f}", "from_lat": f"{from_lat:.6f}",
        "to_lng": f"{to_lng:.6f}", "to_lat": f"{to_lat:.6f}",
        "from_name": from_name or "出发地", "to_name": to_name or "目的地",
    }
    if city:
        args["city"] = city
    res = call_tool("taxi_estimate", args)
    if not res["ok"]:
        return res

    # 官方返回两条通道：content[0].text 给人看，structuredContent 给程序取字段
    data = res.get("data") or {}
    structured = data.get("structuredContent") if isinstance(data, dict) else None
    if not isinstance(structured, dict):
        structured = {}
    items = []
    for it in structured.get("items") or []:
        if not isinstance(it, dict):
            continue
        items.append({
            "product": it.get("productName"),
            "category": it.get("productCategory"),
            "price_text": it.get("priceText"),
            "price": _price_number(it.get("priceText")),
        })
    return {**res, "items": items, "trace_id": structured.get("traceId"),
            "raw": data}


def _price_number(text) -> float | None:
    """从价格文本里取金额。输入价格文本；输出数字或 None。

    为什么优先找「元」前面的数字：priceText 可能同时写距离与金额
    （如「约 1.2 公里，约 25 元」），只取第一个数字会把距离当价格；
    没有「元」时（如「¥25-30」）退回第一个数字（区间取下限）。
    """
    s = str(text or "")
    m = re.search(r"(\d+(?:\.\d+)?)\s*元", s) or re.search(r"(\d+(?:\.\d+)?)", s)
    return float(m.group(1)) if m else None

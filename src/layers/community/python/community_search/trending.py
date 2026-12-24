# -*- coding: utf-8 -*-
"""社区热榜（trending）与跨平台同频热点合并。

做什么：
- 从各平台公开热榜接口抓取榜单（不登录、不读 Cookie）：V2EX 热门、Hacker News 首页、
  B站热门、今日头条热榜、百度热搜、抖音热榜；
- 把不同平台对同一事件的相似标题合并成「跨平台热点」（借鉴 last30days-cn 的显著词 + IDF 思路，
  独立重写）：标题归一化 / 包含 / 二元组 Dice，加上 IDF 加权显著词重合，按登上平台数排序。
输入：平台 id（可选，默认全部有 trending 动作的平台 + 独立热榜源）、每榜条数、可选主题词。
输出：{fetched_at, query, scope, sources: {...}, topics: [...], summary: {...}}。
为什么单独一个模块：热榜是「发现」而不是「搜索」，接口形态、失败语义、排序方式都与
    site:/api 搜索不同；放一起会让 adapters.py 越塞越杂，也让单测不好注入假数据。
"""

from __future__ import annotations

import concurrent.futures
import html
import math
import re
import urllib.parse
from datetime import datetime
from functools import lru_cache
from typing import Callable

from .adapters import http_get_any_json, matches_query
from .registry import RegistryError, load_platforms, platform_actions

_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0 Safari/537.36"
)

# 独立热榜源：百度热搜没有对应的“社区平台”可搜索，只作为热榜源存在。
_STANDALONE_SOURCES = {
    "baidu": {"name": "百度热搜", "adapter": "baidu_hot"},
}


def _now_iso() -> str:
    """当前本地时间（带时区偏移）的 ISO 字符串。输入无；输出如 2026-12-21T20:00:00+08:00。"""
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _to_int(value: object) -> int | None:
    """把热榜里的热度值（可能是数字/字符串/带“万”）尽量转成 int。

    输入：任意值；输出：int 或 None。
    为什么需要：头条/抖音/B站的热度字段有的是字符串；取不到就返回 None，前端照常显示标题。
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return int(value)
    if isinstance(value, str):
        digits = re.sub(r"[^\d]", "", value)
        return int(digits) if digits else None
    return None


def _fetch_json(url: str, headers: dict | None = None):
    """带浏览器 UA 抓 JSON（热榜接口大多要求 Referer/UA）。输入：URL、可选头；输出：JSON。"""
    req_headers = {"User-Agent": _BROWSER_UA, "Accept": "application/json, text/plain, */*"}
    if headers:
        req_headers.update(headers)
    return http_get_any_json(url, timeout_s=15, headers=req_headers)


def _clip_text(value: object) -> str:
    """把任意字段压成单行文本。输入：任意值；输出：去标签、反转义、压空白后的字符串。"""
    return re.sub(r"\s+", " ", html.unescape(str(value or ""))).strip()


def hot_v2ex(limit: int, fetch_json: Callable = _fetch_json) -> list[dict]:
    """V2EX 热门主题。输入：条数、可注入 JSON GET；输出：统一热榜条目列表。"""
    data = fetch_json("https://www.v2ex.com/api/topics/hot.json")
    items: list[dict] = []
    for index, row in enumerate(data if isinstance(data, list) else [], start=1):
        if not isinstance(row, dict):
            continue
        title = _clip_text(row.get("title"))
        if not title:
            continue
        node = row.get("node") if isinstance(row.get("node"), dict) else {}
        items.append(
            {
                "rank": index,
                "title": title,
                "url": str(row.get("url") or ""),
                "hot_value": _to_int(row.get("replies")),
                "label": _clip_text(node.get("title") or node.get("name")),
            }
        )
        if len(items) >= limit:
            break
    return items


def hot_hackernews(limit: int, fetch_json: Callable = _fetch_json) -> list[dict]:
    """Hacker News 首页（Algolia front_page，免 key）。输入：条数；输出：热榜条目列表。"""
    data = fetch_json(f"https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage={limit}")
    hits = data.get("hits", []) if isinstance(data, dict) else []
    items: list[dict] = []
    for index, row in enumerate(hits, start=1):
        if not isinstance(row, dict):
            continue
        title = _clip_text(row.get("title") or row.get("story_title"))
        if not title:
            continue
        object_id = str(row.get("objectID") or "")
        link = row.get("url") or (
            f"https://news.ycombinator.com/item?id={object_id}" if object_id else ""
        )
        items.append(
            {
                "rank": index,
                "title": title,
                "url": str(link),
                "hot_value": _to_int(row.get("points")),
                "label": f"{row.get('num_comments') or 0} comments",
            }
        )
        if len(items) >= limit:
            break
    return items


def hot_bilibili(limit: int, fetch_json: Callable = _fetch_json) -> list[dict]:
    """B站热门视频（popular 接口）。输入：条数；输出：热榜条目列表。"""
    data = fetch_json(
        f"https://api.bilibili.com/x/web-interface/popular?ps={max(1, min(limit, 30))}&pn=1",
        headers={"Referer": "https://www.bilibili.com/"},
    )
    rows = (((data or {}).get("data") or {}).get("list") or []) if isinstance(data, dict) else []
    items: list[dict] = []
    for index, row in enumerate(rows, start=1):
        if not isinstance(row, dict):
            continue
        title = _clip_text(row.get("title"))
        if not title:
            continue
        bvid = str(row.get("bvid") or "")
        url = row.get("short_link_v2") or (f"https://www.bilibili.com/video/{bvid}" if bvid else "")
        stat = row.get("stat") if isinstance(row.get("stat"), dict) else {}
        owner = row.get("owner") if isinstance(row.get("owner"), dict) else {}
        items.append(
            {
                "rank": index,
                "title": title,
                "url": str(url),
                "hot_value": _to_int(stat.get("view")),
                "label": _clip_text(owner.get("name")),
            }
        )
        if len(items) >= limit:
            break
    return items


def hot_toutiao(limit: int, fetch_json: Callable = _fetch_json) -> list[dict]:
    """今日头条热榜。输入：条数；输出：热榜条目列表。"""
    data = fetch_json(
        "https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc",
        headers={"Referer": "https://www.toutiao.com/"},
    )
    rows = (data or {}).get("data", []) if isinstance(data, dict) else []
    items: list[dict] = []
    for index, row in enumerate(rows, start=1):
        if not isinstance(row, dict):
            continue
        title = _clip_text(row.get("Title"))
        if not title:
            continue
        url = str(row.get("Url") or "")
        if "toutiao.com/trending/" in url:
            url = url.split("?", 1)[0]
        items.append(
            {
                "rank": index,
                "title": title,
                "url": url,
                "hot_value": _to_int(row.get("HotValue")),
                "label": _clip_text(row.get("Label")),
            }
        )
        if len(items) >= limit:
            break
    return items


def hot_baidu(limit: int, fetch_json: Callable = _fetch_json) -> list[dict]:
    """百度热搜（移动端实时榜接口）。输入：条数；输出：热榜条目列表。"""
    data = fetch_json(
        "https://top.baidu.com/api/board?platform=wise&tab=realtime",
        headers={"Referer": "https://top.baidu.com/"},
    )
    cards = (((data or {}).get("data") or {}).get("cards") or []) if isinstance(data, dict) else []

    # 百度榜单结构是 cards[].content[].content[]，递归收集带 word 字段的条目，
    # 这样接口层级微调时不会整榜解析失败。
    entries: list[dict] = []

    def walk(node: object) -> None:
        if isinstance(node, dict):
            if node.get("word"):
                entries.append(node)
                return
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    for card in cards:
        walk((card or {}).get("content"))

    items: list[dict] = []
    for index, row in enumerate(entries, start=1):
        title = _clip_text(row.get("word") or row.get("query"))
        if not title:
            continue
        label = "置顶" if row.get("isTop") else _clip_text(row.get("newHotName") or row.get("hotTag"))
        items.append(
            {
                "rank": index,
                "title": title,
                "url": str(row.get("url") or ("https://www.baidu.com/s?wd=" + urllib.parse.quote(title))),
                "hot_value": _to_int(row.get("hotScore") or row.get("hotValue")),
                "label": label,
            }
        )
        if len(items) >= limit:
            break
    return items


def hot_douyin(limit: int, fetch_json: Callable = _fetch_json) -> list[dict]:
    """抖音热榜（匿名接口）。输入：条数；输出：热榜条目列表。"""
    data = fetch_json(
        "https://www.douyin.com/aweme/v1/web/hot/search/list/",
        headers={"Referer": "https://www.douyin.com/"},
    )
    rows = ((((data or {}).get("data") or {}).get("word_list")) or []) if isinstance(data, dict) else []
    items: list[dict] = []
    for index, row in enumerate(rows, start=1):
        if not isinstance(row, dict):
            continue
        title = _clip_text(row.get("word"))
        if not title:
            continue
        sentence_id = row.get("sentence_id")
        url = (
            f"https://www.douyin.com/hot/{sentence_id}"
            if sentence_id
            else "https://www.douyin.com/search/" + urllib.parse.quote(title)
        )
        # 抖音 position 是偏移编码（可能为负/浮点/0），直接 int 会得到负数排名；
        # 用接口返回顺序 index 作为稳定排名。
        items.append(
            {
                "rank": index,
                "title": title,
                "url": url,
                "hot_value": _to_int(row.get("hot_value")),
                "label": "",
            }
        )
        if len(items) >= limit:
            break
    return items


# 适配器名 → 抓取函数；platforms.json 的 actions.trending[].adapter 引用这里的键。
HOT_ADAPTERS = {
    "v2ex_hot": hot_v2ex,
    "hackernews_hot": hot_hackernews,
    "bilibili_hot": hot_bilibili,
    "toutiao_hot": hot_toutiao,
    "baidu_hot": hot_baidu,
    "douyin_hot": hot_douyin,
}


def _available_hot_sources(platforms: list[dict]) -> list[dict]:
    """枚举可用的热榜源：平台 manifest 里带 trending 动作的 + 独立热榜源。

    输入：平台列表；输出：[{id,name,adapter,via_platform}]。
    为什么同时保留独立源：百度热搜没有对应的社区搜索平台，但它是中文热榜的重要来源。
    """
    sources: list[dict] = []
    seen: set[str] = set()
    for platform in platforms:
        trending_steps = platform_actions(platform).get("trending") or []
        if not trending_steps:
            continue
        adapter = str(trending_steps[0].get("adapter") or "")
        if not adapter:
            continue
        pid = str(platform["id"])
        seen.add(pid)
        sources.append(
            {
                "id": pid,
                "name": str(platform.get("name") or pid),
                "adapter": adapter,
                "via_platform": True,
            }
        )
    for sid, meta in _STANDALONE_SOURCES.items():
        if sid in seen:
            continue
        sources.append(
            {
                "id": sid,
                "name": meta["name"],
                "adapter": meta["adapter"],
                "via_platform": False,
            }
        )
    return sources


# ── 跨平台同频热点合并（借鉴 last30days-cn 的显著词 + IDF 思路，独立重写） ──

_PUNCT_RE = re.compile(r"[\s#＃\"“”'‘’《》<>【】\[\]()（）,，.。!！?？:：;；、·…—\-_/|]+")
_FUNCTION_CHARS = set("如何评价怎么看为什么哪些是否这那我们他们你一个已经还就可以没有不因为所以如果但能会有的了在和与及吗呢吧啊")
SALIENT_MATCH_THRESHOLD = 0.45


@lru_cache(maxsize=1024)
def _norm_title(title: str) -> str:
    """归一化标题：去标点空白、转小写。输入：标题；输出：归一化字符串。

    加 lru_cache：merge_topics 两两比较时同一标题会被反复归一化，缓存后显著降低正则开销。
    """
    return _PUNCT_RE.sub("", (title or "").lower())


@lru_cache(maxsize=1024)
def _bigrams(text: str) -> set[str]:
    """字符二元组集合；长度 < 2 时返回自身。输入：归一化文本；输出：集合（带缓存）。"""
    if len(text) < 2:
        return {text} if text else set()
    return {text[i : i + 2] for i in range(len(text) - 1)}


def titles_match(a: str, b: str) -> bool:
    """便宜的近似重复判断：完全相同 / 包含 / 二元组 Dice ≥ 0.6。

    输入：两个标题；输出：是否像同一事件。
    """
    na, nb = _norm_title(a), _norm_title(b)
    if not na or not nb:
        return False
    if na == nb:
        return True
    if min(len(na), len(nb)) >= 4 and (na in nb or nb in na):
        return True
    sa, sb = _bigrams(na), _bigrams(nb)
    if not sa or not sb:
        return False
    return 2 * len(sa & sb) / (len(sa) + len(sb)) >= 0.6


def salient_terms(title: str) -> set[str]:
    """抽取显著词：中文连续片段二元组（跳过纯虚词）+ 英文/数字 token。

    输入：标题；输出：词集合。
    """
    text = (title or "").lower()
    terms: set[str] = set()
    for run in re.findall(r"[\u4e00-\u9fff]+", text):
        for i in range(len(run) - 1):
            pair = run[i : i + 2]
            if pair[0] in _FUNCTION_CHARS and pair[1] in _FUNCTION_CHARS:
                continue
            terms.add(pair)
    for token in re.findall(r"[a-z0-9]+", text):
        if len(token) >= 2:
            terms.add(token)
    return terms


def _idf_table(term_sets: list[set[str]]) -> dict[str, float]:
    """计算每个显著词的 IDF。输入：各标题词集合列表；输出：{词: idf}。"""
    total = max(1, len(term_sets))
    freq: dict[str, int] = {}
    for terms in term_sets:
        for term in terms:
            freq[term] = freq.get(term, 0) + 1
    return {term: math.log(total / count) for term, count in freq.items()}


def _salient_similarity(a: set[str], b: set[str], idf: dict[str, float]) -> float:
    """IDF 加权重合系数；至少共享 2 个显著词才计分。输入：两个词集合与 idf 表；输出：0–1。"""
    shared = a & b
    if len(shared) < 2:
        return 0.0
    weight = sum(idf.get(t, 0.0) for t in shared)
    denom = min(sum(idf.get(t, 0.0) for t in a), sum(idf.get(t, 0.0) for t in b))
    return weight / denom if denom > 0 else 0.0


def merge_topics(sources: dict[str, dict]) -> list[dict]:
    """把不同热榜里描述同一事件的中文条目合并成跨平台热点。

    输入：trending_community 的 sources 结果 dict；输出：按（平台数、热度分）降序的 topics 列表。
    为什么排除 hackernews：英文标题与中文榜几乎没有共同二元组，合并只会制造噪音。
    为什么需要 IDF：各平台对同一事件措辞差异大（“中国男足获亚运铜牌” vs “U23国足获亚运铜牌”），
    稀有词（“铜牌”“u23”）应比常见词（“中国”）权重高。
    """
    entries: list[tuple[str, dict, int]] = []
    for sid, block in sources.items():
        if sid == "hackernews" or not block.get("ok"):
            continue
        items = block.get("items") or []
        for item in items:
            if str(item.get("label") or "") == "置顶":
                continue
            entries.append((sid, item, len(items)))
    if len(entries) < 2:
        return []

    term_sets = [salient_terms(str(entry[1].get("title") or "")) for entry in entries]
    idf = _idf_table(term_sets)
    parent = list(range(len(entries)))

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for i in range(len(entries)):
        for j in range(i + 1, len(entries)):
            if entries[i][0] == entries[j][0]:
                continue
            if titles_match(str(entries[i][1].get("title") or ""), str(entries[j][1].get("title") or "")) or (
                _salient_similarity(term_sets[i], term_sets[j], idf) >= SALIENT_MATCH_THRESHOLD
            ):
                ri, rj = find(i), find(j)
                if ri != rj:
                    parent[rj] = ri

    groups: dict[int, list[int]] = {}
    for index in range(len(entries)):
        groups.setdefault(find(index), []).append(index)

    topics: list[dict] = []
    for members in groups.values():
        boards_hit = {entries[m][0] for m in members}
        if len(boards_hit) < 2:
            continue
        heat = 0.0
        best: tuple[float, dict] | None = None
        mentions: list[dict] = []
        for member in members:
            sid, item, size = entries[member]
            try:
                rank = max(1, int(item.get("rank") or 1))
            except (TypeError, ValueError):
                rank = 1
            # 位置分夹在 [0,1]：上游 rank 异常（0/负数/超过条数）不会把权重抬到 1 以上。
            position = max(0.0, min(1.0, 1.0 - (rank - 1) / max(1, size)))
            heat += position
            mentions.append(
                {
                    "platform": sid,
                    "label": sources[sid].get("name") or sid,
                    "rank": item.get("rank"),
                    "title": item.get("title"),
                    "url": item.get("url", ""),
                    "hot_value": item.get("hot_value"),
                }
            )
            if best is None or position > best[0]:
                best = (position, item)
        mentions.sort(key=lambda x: (x.get("rank") or 999))
        if best is None:
            continue
        topics.append(
            {
                "title": best[1].get("title") or "",
                "url": best[1].get("url") or "",
                "platform_count": len(boards_hit),
                "score": round(heat + 0.75 * (len(boards_hit) - 1), 2),
                "mentions": mentions,
            }
        )
    topics.sort(key=lambda t: (t["platform_count"], t["score"]), reverse=True)
    return topics


def trending_community(
    platform_ids: list[str] | None = None,
    limit: int = 10,
    query: str | None = None,
    platforms: list[dict] | None = None,
    fetch_json: Callable | None = None,
) -> dict:
    """抓取多平台热榜并合并跨平台热点。

    输入：
    - platform_ids：热榜源 id 列表（None/空 = 全部可用热榜源）；未知 id 抛 RegistryError。
    - limit：每个热榜最多取多少条（1–50）。
    - query：可选主题词，只保留标题/标签命中它的条目（仍做跨平台合并）。
    - platforms / fetch_json：测试注入用。
    输出：{fetched_at, query, scope, sources: {...}, topics: [...], summary: {...}}。
    为什么单个源失败不抛错：热榜接口经常被反爬/限流，失败要如实标在 sources[id].error，
    其余源照常返回，整体再给 summary，调用方能判断结果是否完整。
    """
    if not isinstance(limit, int) or not 1 <= limit <= 50:
        raise ValueError("limit 必须是 1–50 的整数")
    all_platforms = platforms if platforms is not None else load_platforms()
    available = _available_hot_sources(all_platforms)
    by_id = {item["id"]: item for item in available}
    if platform_ids:
        scope: list[dict] = []
        unknown: list[str] = []
        seen: set[str] = set()
        for raw in platform_ids:
            sid = str(raw).strip()
            if not sid or sid in seen:
                continue
            seen.add(sid)
            if sid not in by_id:
                unknown.append(sid)
            else:
                scope.append(by_id[sid])
        if unknown:
            raise RegistryError("未知热榜源 id：" + ", ".join(unknown) + "；可用 id：" + ", ".join(by_id))
    else:
        scope = available

    fetcher = fetch_json or _fetch_json
    topic = str(query or "").strip() or None

    # 没有任何带 trending 动作的源：直接返回空结构，不建空线程池、不假装成功抓到内容。
    if not scope:
        return {
            "fetched_at": _now_iso(),
            "query": topic,
            "scope": [],
            "sources": {},
            "topics": [],
            "summary": {
                "sources_total": 0,
                "sources_with_items": 0,
                "items_total": 0,
                "topics_total": 0,
            },
        }

    def fetch_one(source: dict) -> dict:
        """抓取单个热榜源并返回统一 entry；异常只写进该源 error，不抛出。

        输入：热榜源描述；输出：{id,name,kind,ok,count,error,via,items}。
        """
        sid = source["id"]
        entry = {
            "id": sid,
            "name": source["name"],
            "kind": "board",
            "ok": False,
            "count": 0,
            "error": None,
            "via": source["adapter"],
            "items": [],
        }
        adapter = HOT_ADAPTERS.get(source["adapter"])
        if adapter is None:
            entry["error"] = f"未知热榜适配器：{source['adapter']}"
            return entry
        try:
            # 有主题词时多抓一些再过滤，避免过滤完只剩一两条（上限 50）。
            raw_items = adapter(limit if not topic else min(50, max(limit * 3, 20)), fetcher)
            if topic:
                raw_items = [
                    item
                    for item in raw_items
                    if matches_query(topic, item.get("title"), item.get("label"))
                ]
            raw_items = raw_items[:limit]
            entry["ok"] = True
            entry["items"] = raw_items
            entry["count"] = len(raw_items)
        except Exception as exc:  # noqa: BLE001 - 单源失败要降级，不中断其它热榜
            entry["error"] = f"{type(exc).__name__}: {exc}"
        return entry

    # 各热榜并行抓取（每个源独立超时 15s），总耗时取决于最慢的源而不是 6 个源相加。
    results: dict[str, dict] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(8, len(scope)))) as pool:
        entries = list(pool.map(fetch_one, scope))
    items_total = 0
    with_items = 0
    for entry in entries:
        if entry["items"]:
            with_items += 1
            items_total += len(entry["items"])
        results[entry["id"]] = entry

    topics = merge_topics(results)
    return {
        "fetched_at": _now_iso(),
        "query": topic,
        "scope": [source["id"] for source in scope],
        "sources": results,
        "topics": topics,
        "summary": {
            "sources_total": len(scope),
            "sources_with_items": with_items,
            "items_total": items_total,
            "topics_total": len(topics),
        },
    }

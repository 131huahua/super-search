# -*- coding: utf-8 -*-
"""社区搜索编排引擎（超聚合版：每动作有序工具链 + 搜索 + 读正文 + 浏览器兜底）。

做什么：按固定流程对一个或多个平台执行「作用域锁定 → 搜索（按工具链逐级尝试）→
       读正文（按工具链逐级尝试）→ 汇总」。
输入：关键词、平台 id 列表（None=默认池 first 级）、条数 limit、每平台读取前 read_top 条、
      live（强制浏览器搜索）、budget_s（整体时间预算秒）、可注入的 hub / 浏览器函数（测试用）。
输出：含 platforms（每平台状态与结果）和 summary 的结构化 dict。
为什么读正文失败不把整条丢掉：用户需要看到“搜到了但读不到（原因）”的明确状态；
web_fetch 失败会自动尝试工具链里的下一级（默认是 ego lite 浏览器），全部失败才标 failed 并写原因。
为什么把方法写成「每动作有序工具链」：以后加抖音/微博/知乎等平台，或给平台换上游工具，
    只改 platforms.json 的 actions 或加一个适配器，不用改编排逻辑。
"""

from __future__ import annotations

import re
import time
from datetime import datetime

from .adapters import AdapterError, clean_text, read_url, search_platform
from .hub import HubClient
from .registry import load_platforms, platform_actions, platform_login_mode, resolve_scope

# 每种搜索方式在结果里怎么标注，方便调用方区分“搜索走的哪条路”。
_SEARCH_VIA = {
    "site": "web_search:site",
    "api": "api",
    "browser": "browser:ego",
}

# 同一平台浏览器兜底连续失败这么多次后，对剩余条目不再尝试浏览器，
# 避免恩山这种必弹滑块的平台按 read_top 反复开浏览器拖慢整个查询。
MAX_BROWSER_CONSECUTIVE_FAILURES = 2

# 默认整体时间预算（秒）。平台越多串行 + 浏览器兜底可能很久，
# 给一个上限：超预算后不再开始新的平台搜索/正文读取，并在结果里写明原因。
DEFAULT_BUDGET_S = 300.0

# 搜索方式：auto=按每平台工具链逐级尝试；direct=只用非浏览器步骤；browser=只用浏览器步骤
SEARCH_METHODS = ("auto", "direct", "browser")
# 登录态选择：默认 no（匿名）；yes 时才把需要登录的浏览器步骤提前
LOGIN_VALUES = ("no", "yes")
# 浏览器/读取错误文本里出现这些词，视为登录态失效（用于 optional 平台自动回退匿名）
LOGIN_ERROR_RE = re.compile(
    r"未登录|需要登录|请登录|登录态|登录墙|login required|not logged", re.IGNORECASE
)


def _now_iso() -> str:
    """当前本地时间（带时区偏移）的 ISO 字符串。输入无；输出如 2026-12-17T21:00:00+08:00。"""
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _clip(text: str, max_chars: int = 300) -> str:
    """截断长错误文本，避免把整页 HTML 塞进结果。输入：文本、上限；输出：截断文本。"""
    return text if len(text) <= max_chars else text[:max_chars] + "…"


def _normalize_read(info: dict) -> dict:
    """把读取结果补成固定六键，避免 MCP outputSchema 因缺键判失败。

    输入：read_url / browser_read 返回的 dict（或手写的失败/跳过信息）。
    输出：status/via/chars/title/excerpt/error 六键齐全的 dict。
    为什么所有分支都走这里：outputSchema 是单一契约，成功/失败/跳过三处手写容易漏键。
    """
    return {
        "status": info.get("status") or "ok",
        "via": info.get("via"),
        "chars": info.get("chars") or 0,
        "title": clean_text(info.get("title")),
        "excerpt": clean_text(info.get("excerpt")) or None,
        "error": info.get("error"),
    }


def _default_browser_search():
    """延迟导入默认浏览器搜索函数，避免测试 import engine 时就去检查 ego 路径。"""
    from .browser import browser_search_platform

    return browser_search_platform


def _default_browser_read():
    """延迟导入默认浏览器读取函数。"""
    from .browser import browser_read

    return browser_read


def _search_via(method: str, adapter: str | None, *, live: bool = False, fallback: bool = False) -> str:
    """把一次搜索步骤翻译成结果里的 search_via 标签。

    输入：方法名、适配器名、是否 live、是否兜底步骤。
    输出：如 web_search:site / api / browser:ego / browser:live / browser:fallback。
    为什么保留这些旧标签：已有调用方与测试按这些值区分「走的哪条路」，标签不能改名；
    未知方法用 "method" 或 "method:adapter" 兜底，方便以后加 vendor 等新步骤。
    """
    if method == "browser":
        if live:
            return "browser:live"
        if fallback:
            return "browser:fallback"
        return "browser:ego"
    if method == "site":
        return _SEARCH_VIA["site"]
    if method == "api":
        return _SEARCH_VIA["api"]
    if adapter:
        return f"{method}:{adapter}"
    return method or "unknown"


def _with_browser_adapter(platform: dict, adapter: str | None) -> dict:
    """返回一个把 browser_adapter 写进 search 的浅拷贝平台对象。

    输入：平台 dict、要使用的浏览器适配器名。
    输出：新平台 dict（原对象不改）。
    为什么需要：browser_search_platform 沿旧签名只接收 platform，工具链步骤里的
    adapter 要传进去，只能在拷贝上覆盖 search.browser_adapter，不能污染注册表原对象。
    """
    if not adapter:
        return platform
    copy = dict(platform)
    search_cfg = dict(platform.get("search") or {})
    search_cfg["browser_adapter"] = adapter
    copy["search"] = search_cfg
    return copy


def _order_steps(
    steps: list[dict],
    *,
    search_method: str,
    login: str,
    login_mode: str,
    live: bool,
    action: str,
) -> list[dict]:
    """按 search_method / login / live 调整工具链并返回新的步骤顺序。

    输入：原始步骤、方式、登录选择、平台登录三态、live（仅搜索用）、动作名。
    输出：新步骤列表（不修改原列表）。
    为什么集中一处：搜索与读正文都要遵守「direct 去掉浏览器、browser 只留浏览器、
    登录态可用时把浏览器步骤提前」这同一套规则，分散写两处容易口径漂移。
    """
    if search_method == "direct":
        ordered = [s for s in steps if str(s.get("method") or "") != "browser"]
        if not ordered:
            where = "搜索" if action == "search" else "读取正文"
            raise AdapterError(f"该平台不支持直接{where}（search_method=direct）")
        return ordered
    if search_method == "browser":
        ordered = [s for s in steps if str(s.get("method") or "") == "browser"]
        if not ordered:
            where = "搜索适配器" if action == "search" else "读正文适配器"
            raise AdapterError(f"该平台没有浏览器{where}（search_method=browser 不可用）")
        return ordered

    ordered = list(steps)
    prefer_browser = (login == "yes" and login_mode in ("optional", "required")) or (
        live and action == "search"
    )
    if prefer_browser:
        idx = next(
            (i for i, s in enumerate(ordered) if str(s.get("method") or "") == "browser"), None
        )
        if idx is not None and idx != 0:
            ordered = [ordered[idx]] + [s for i, s in enumerate(ordered) if i != idx]
    return ordered


def _run_search_chain(
    platform: dict,
    query: str,
    limit: int,
    live: bool,
    hub: HubClient,
    bsearch,
    *,
    search_method: str = "auto",
    login: str = "no",
    login_mode: str = "none",
    login_state: dict | None = None,
) -> tuple[list[dict], str]:
    """按平台 search 动作的有序工具链逐级尝试搜索。

    输入：平台、关键词、条数、live、HubClient、浏览器搜索函数、search_method、login、login_mode、login_state。
    输出：(候选列表, search_via)；login_state 里记录 login_used 与回退说明。
    为什么失败规则不完全一样：
    - 主步骤抛异常（接口挂了/未登录）直接报错，不偷偷换下一个源顶替（保持旧行为）；
      但显式步骤可以写 "on_error": true 表示异常也继续下一级（留给未来的 vendor 兜底）。
    - 主步骤成功但返回 0 条时，继续尝试后续兜底步骤（旧规则：site 搜不到再走浏览器）。
    - login=yes 且平台 optional/required 时把浏览器步骤提前；optional 平台浏览器报登录类错误时
      自动回退剩余匿名步骤并在 login_state["fallback"] 里写明原因。
    """
    if login_state is None:
        login_state = {"used": False, "fallback": []}
    steps = list(platform_actions(platform).get("search") or [])
    if not steps:
        raise AdapterError(f"平台 {platform.get('id')} 没有配置搜索动作")
    steps = _order_steps(
        steps,
        search_method=search_method,
        login=login,
        login_mode=login_mode,
        live=live,
        action="search",
    )

    last_via = "unknown"
    for index, step in enumerate(steps):
        method = str(step.get("method") or "")
        adapter = str(step["adapter"]) if step.get("adapter") else None
        fallback = index > 0 or step.get("role") == "fallback"
        using_login_browser = (
            method == "browser"
            and login == "yes"
            and login_mode in ("optional", "required")
        )
        is_live_step = (live or using_login_browser) and index == 0 and method == "browser"
        via = _search_via(method, adapter, live=is_live_step, fallback=fallback)
        try:
            if method == "browser":
                fn = bsearch or _default_browser_search()
                candidates = fn(_with_browser_adapter(platform, adapter), query, limit)
            else:
                candidates = search_platform(
                    platform, query, limit, hub, method=method, adapter_name=adapter
                )
        except Exception as exc:  # noqa: BLE001 - 单步失败按规则决定继续还是上报
            message = f"{type(exc).__name__}: {exc}"
            # 登录态失效自动回退：可选登录平台在 login=yes 下优先走了浏览器，
            # 浏览器报未登录/登录墙时继续尝试后面的匿名步骤，并记下回退原因。
            if (
                login == "yes"
                and login_mode == "optional"
                and method == "browser"
                and LOGIN_ERROR_RE.search(message)
                and index + 1 < len(steps)
            ):
                login_state["fallback"].append(f"登录态不可用，已回退匿名：{message[:160]}")
                last_via = via
                continue
            if fallback:
                prefix = "浏览器搜索兜底失败" if method == "browser" else f"{via} 兜底失败"
                raise AdapterError(f"{prefix}：{message}") from exc
            # 显式声明 on_error 的步骤允许异常后降级到后续步骤；旧平台不带该字段保持原行为。
            if step.get("on_error") and index + 1 < len(steps):
                last_via = via
                continue
            raise

        last_via = via
        if candidates or index == len(steps) - 1:
            if using_login_browser and candidates:
                login_state["used"] = True
            return candidates, via
        # 当前步骤成功但 0 条：继续下一级兜底（例如 site 没搜到再走浏览器搜索）。
    return [], last_via


class _ReadChainFailure(RuntimeError):
    """读正文工具链全部失败，消息里拼好每一级的原因。"""


def _read_with_chain(
    platform: dict,
    url: str,
    hub: HubClient,
    bread,
    browser_state: dict,
    *,
    search_method: str = "auto",
    login: str = "no",
    login_mode: str = "none",
    login_state: dict | None = None,
) -> dict:
    """按平台 read 动作的有序工具链逐级尝试读取正文。

    输入：平台、URL、HubClient、浏览器读函数、浏览器连续失败计数 dict、search_method/login/login_mode/login_state。
    输出：读取成功的结果 dict（含 status/via/chars/title/excerpt）；全部失败抛 _ReadChainFailure。
    为什么浏览器失败要计数：恩山这种必弹滑块的平台，按 read_top 反复开浏览器会把整个查询拖死。
    """
    if login_state is None:
        login_state = {"used": False, "fallback": []}
    steps = list(platform_actions(platform).get("read") or [{"method": "web_fetch"}])
    try:
        steps = _order_steps(
            steps,
            search_method=search_method,
            login=login,
            login_mode=login_mode,
            live=False,
            action="read",
        )
    except AdapterError as exc:
        raise _ReadChainFailure(str(exc)) from exc
    errors: list[tuple[str, str]] = []
    for step in steps:
        method = str(step.get("method") or "")
        if method == "web_fetch":
            try:
                return read_url(platform, url, hub)
            except Exception as exc:  # noqa: BLE001 - 记下本级原因，继续下一级
                errors.append(("web_fetch", _clip(f"{type(exc).__name__}: {exc}", 160)))
                continue
        if method == "browser":
            if browser_state["count"] >= MAX_BROWSER_CONSECUTIVE_FAILURES:
                errors.append(("browser", "skipped_consecutive"))
                continue
            try:
                fn = bread or _default_browser_read()
                info = fn(platform, url)
                browser_state["count"] = 0
                if login == "yes" and login_mode in ("optional", "required"):
                    login_state["used"] = True
                return info
            except Exception as exc:  # noqa: BLE001 - 浏览器失败也记原因
                message = f"{type(exc).__name__}: {exc}"
                if (
                    login == "yes"
                    and login_mode == "optional"
                    and LOGIN_ERROR_RE.search(message)
                ):
                    # 登录态失效：浏览器读不到不代表整条失败，继续尝试后面的 web_fetch 等匿名步骤
                    login_state["fallback"].append(f"登录态不可用，已回退匿名读取：{message[:160]}")
                    errors.append(("browser", _clip(message, 160)))
                    continue
                browser_state["count"] += 1
                errors.append(("browser", _clip(message, 160)))
                continue
        # 预留的动作方法（以后的 vendor / reader 等）：明确报未实现，不静默吞掉。
        errors.append((method or "unknown", "不支持的读取方法"))

    parts: list[str] = []
    web_error = next((msg for m, msg in errors if m == "web_fetch"), None)
    browser_error = next(
        (msg for m, msg in errors if m == "browser" and msg != "skipped_consecutive"), None
    )
    skipped_browser = any(m == "browser" and msg == "skipped_consecutive" for m, msg in errors)
    other_errors = [
        f"{m} 失败：{msg}" for m, msg in errors if m not in ("web_fetch", "browser")
    ]
    if web_error:
        parts.append(f"web_fetch 失败：{web_error}")
    if browser_error:
        parts.append(f"浏览器失败：{browser_error}")
    elif skipped_browser and web_error:
        parts.append(
            f"同一平台已连续 {MAX_BROWSER_CONSECUTIVE_FAILURES} 次浏览器兜底失败，跳过浏览器"
        )
    parts.extend(other_errors)
    if not parts:
        parts.append("读正文失败：没有可用的读取方法")
    raise _ReadChainFailure("；".join(parts))


def search_community(
    query: str,
    platform_ids: list[str] | None = None,
    limit: int = 10,
    read_top: int = 3,
    live: bool = False,
    budget_s: float = DEFAULT_BUDGET_S,
    hub: HubClient | None = None,
    platforms: list[dict] | None = None,
    browser_search_fn=None,
    browser_read_fn=None,
    search_method: str = "auto",
    login: str = "no",
    disabled_platforms: list[str] | None = None,
    proxy_off: bool = False,
) -> dict:
    """对指定平台范围执行一次社区搜索。

    输入：
    - query：关键词（不能为空）
    - platform_ids：用户点名的平台 id 列表；None/空 = 默认池（tier=first 的已注册平台）
    - limit：每平台最多返回多少条候选（1–30）
    - read_top：每平台最多读前多少条正文（0–10）；之后的条目标记 skipped
    - live：True 时对工具链里有 browser 步骤的平台优先走浏览器搜索（实时结果）
    - budget_s：整体时间预算（秒，>0）；超预算后剩余平台/正文不再执行并写明原因
    - hub：可注入的 8787 客户端；browser_search_fn / browser_read_fn：可注入的浏览器函数
    - platforms：可注入的平台列表
    输出：
    {
      "query": ..., "scope": [平台 id...], "fetched_at": ISO,
      "platforms": {id: {"id","name","kind","tier","category","search_via","ok","count","error","results":[...]}},
      "summary": {"platforms_total","platforms_with_results","results_total","read_ok","read_failed"}
    }
    为什么按平台分开 try/except：一个平台挂了不能拖垮其它平台；
    每个平台的失败都放进它自己的 error，不丢信息。
    """
    query = str(query or "").strip()
    if not query:
        raise ValueError("query 不能为空")
    if not isinstance(limit, int) or not 1 <= limit <= 30:
        raise ValueError("limit 必须是 1–30 的整数")
    if not isinstance(read_top, int) or not 0 <= read_top <= 10:
        raise ValueError("read_top 必须是 0–10 的整数")
    if not isinstance(budget_s, (int, float)) or budget_s <= 0:
        raise ValueError("budget_s 必须是正数")
    if search_method not in SEARCH_METHODS:
        raise ValueError("search_method 只能是 auto / direct / browser")
    if login not in LOGIN_VALUES:
        raise ValueError("login 只能是 no / yes")
    disabled = {str(x).strip() for x in (disabled_platforms or []) if str(x).strip()}

    all_platforms = platforms if platforms is not None else load_platforms()
    scope = resolve_scope(platform_ids, all_platforms)
    hub = hub or HubClient()
    bsearch = browser_search_fn
    bread = browser_read_fn
    deadline = time.monotonic() + float(budget_s)

    platform_results: dict[str, dict] = {}
    results_total = 0
    read_ok = 0
    read_failed = 0
    with_results = 0

    for platform in scope:
        pid = str(platform["id"])
        login_mode = platform_login_mode(platform)
        entry = {
            "id": pid,
            "name": platform.get("name") or pid,
            "kind": str(platform.get("kind") or "community"),
            "tier": str(platform.get("tier") or "first"),
            "category": platform.get("category") or "",
            "primary_category": str(platform.get("primary_category") or platform.get("category") or ""),
            "tags": [str(t) for t in (platform.get("tags") or [])],
            "region": str(platform.get("region") or "cn"),
            "default_egress": str(platform.get("default_egress") or platform.get("region") or "cn"),
            "login_mode": login_mode,
            "login_used": False,
            "login_fallback": None,
            "search_via": "unknown",
            "ok": False,
            "count": 0,
            "error": None,
            "results": [],
        }

        # 源开关关闭（配置 community.disabled）→ 明确跳过，不偷偷搜
        if pid in disabled:
            entry["error"] = "平台已禁用（源开关关闭）"
            platform_results[pid] = entry
            continue

        # 梯子总开关关闭（network.mode=direct-only）：默认走代理的平台直接跳过并说明
        if proxy_off and entry["default_egress"] == "global":
            entry["error"] = "梯子总开关已关闭（该平台默认走代理，未搜索）"
            platform_results[pid] = entry
            continue

        # 必须登录的平台在默认匿名模式下直接说明，不浪费请求
        if login_mode == "required" and login != "yes":
            entry["error"] = "该平台需要登录态：请使用 login=yes"
            platform_results[pid] = entry
            continue

        # 0) 整体预算：超时就别再开新的平台搜索；如实标记失败原因。
        if time.monotonic() > deadline:
            entry["error"] = f"超出整体时间预算（{budget_s:g}s），未搜索该平台"
            platform_results[pid] = entry
            continue

        login_state = {"used": False, "fallback": []}
        # 1) 搜索：按平台 search 动作的有序工具链逐级尝试。
        try:
            candidates, search_via = _run_search_chain(
                platform,
                query,
                limit,
                live,
                hub,
                bsearch,
                search_method=search_method,
                login=login,
                login_mode=login_mode,
                login_state=login_state,
            )
            entry["search_via"] = search_via
        except Exception as exc:  # noqa: BLE001 - 单平台失败要降级，不中断其它平台
            entry["error"] = _clip(f"{type(exc).__name__}: {exc}")
            entry["login_used"] = bool(login_state["used"])
            entry["login_fallback"] = "; ".join(login_state["fallback"]) or None
            platform_results[pid] = entry
            continue

        entry["ok"] = True
        entry["count"] = len(candidates)
        if candidates:
            with_results += 1

        # 2) 读取正文：按平台 read 动作的有序工具链（默认 web_fetch → 浏览器兜底）。
        browser_state = {"count": 0}
        for index, candidate in enumerate(candidates[:limit]):
            item = dict(candidate)
            # read_url 是适配器给的“读正文用 URL”（如 HN 的站内讨论页），只在内部用，输出前剥掉。
            read_target = str(item.pop("read_url", "") or item.get("url") or "")
            item["read"] = _normalize_read({"status": "skipped", "error": "超出 read_top，未读正文"})
            if index < read_top:
                if time.monotonic() > deadline:
                    item["read"] = _normalize_read(
                        {"status": "skipped", "error": f"超出整体时间预算（{budget_s:g}s），未读正文"}
                    )
                    entry["results"].append(item)
                    continue
                try:
                    read_info = _read_with_chain(
                        platform,
                        read_target,
                        hub,
                        bread,
                        browser_state,
                        search_method=search_method,
                        login=login,
                        login_mode=login_mode,
                        login_state=login_state,
                    )
                    item["read"] = _normalize_read(read_info)
                    read_ok += 1
                except _ReadChainFailure as exc:
                    item["read"] = _normalize_read(
                        {"status": "failed", "error": _clip(str(exc), 800)}
                    )
                    read_failed += 1
            entry["results"].append(item)
        results_total += len(entry["results"])
        entry["login_used"] = bool(login_state["used"])
        entry["login_fallback"] = "; ".join(login_state["fallback"]) or None
        platform_results[pid] = entry

    return {
        "query": query,
        "scope": [str(p["id"]) for p in scope],
        "fetched_at": _now_iso(),
        "platforms": platform_results,
        "summary": {
            "platforms_total": len(scope),
            "platforms_with_results": with_results,
            "results_total": results_total,
            "read_ok": read_ok,
            "read_failed": read_failed,
        },
    }

# -*- coding: utf-8 -*-
"""平台注册表读取与作用域解析（超聚合扩展版）。

做什么：读 platforms.json，校验必填字段与新增的超聚合字段，把用户给的平台 id
       解析成平台对象列表，并把平台描述投影成「源目录」（能力 / 动作工具链 / 认证 / 层级）。
输入：platforms.json 路径（可选）、用户指定的平台 id 列表。
输出：平台 dict 列表 / 索引 dict / 源目录列表。
为什么单独放一层：作用域锁定是硬规则，平台 id 不存在时必须立刻报错，
不能悄悄退化成“搜全网”或“搜所有平台”。
为什么新增 actions 字段而不是改掉旧 search/read：旧 19 个平台和已有测试都按
    search.method / read.method / browser_fallback 读取；保留旧字段并在本层派生
    actions，新旧两种写法都能跑，以后加平台/加动作（trending、comments…）只改清单。
"""

from __future__ import annotations

import json
from pathlib import Path

# 注册表默认就在项目根目录，和 search.py 同级。
REGISTRY_PATH = Path(__file__).resolve().parent.parent / "platforms.json"

# 每个平台条目必须具备的键：缺了直接报错，避免跑到一半才发现配置写漏。
_REQUIRED_KEYS = ("id", "name", "category", "domains", "search", "read")

# 平台接入层级：first=默认池（不点名也会搜）；optional=点名才搜（较稳但默认不跑）；
# experimental=点名才搜且可能随时失效（登录墙/签名/风控）。这是超聚合里防止
# 「平台越加越多、一次全量查询越来越慢」的闸门。
TIERS = ("first", "optional", "experimental")
DEFAULT_TIER = "first"


class RegistryError(ValueError):
    """注册表本身不合法（文件缺失、字段缺失、id 重复）。"""


def _validate_step(step: object, pid: str, action: str, index: int) -> dict:
    """校验并复制一条动作工具链步骤。

    输入：步骤对象（应为 dict）、平台 id、动作名、序号。
    输出：步骤 dict 的浅拷贝（含非空 method 字符串）。
    为什么单独校验：actions 是以后加平台的主要写入口，写错 method 时要在启动就报错，
    不能等运行时才抛 KeyError。
    """
    if not isinstance(step, dict):
        raise RegistryError(f"平台 {pid} 的 actions.{action}[{index}] 不是对象")
    method = step.get("method")
    if not isinstance(method, str) or not method.strip():
        raise RegistryError(f"平台 {pid} 的 actions.{action}[{index}] 缺少 method")
    return dict(step)


def _derive_actions(platform: dict) -> dict[str, list[dict]]:
    """从旧式 search/read/browser_fallback 字段派生 search/read 工具链。

    输入：平台 dict；输出：{"search": [...], "read": [...]}。
    为什么单独拆出来：显式 actions 只覆盖它写了的动作（例如以后只加 trending），
    没写的 search/read 仍要按旧字段派生，不能硬编码退化成只有 web_fetch。
    """
    search = platform.get("search") or {}
    method = str(search.get("method") or "")
    chain: list[dict] = []
    if method == "browser":
        # 旧写法：method=browser 表示搜索只能走浏览器，adapter 用 browser_adapter 或平台 id。
        chain.append(
            {
                "method": "browser",
                "adapter": str(search.get("browser_adapter") or platform.get("id") or ""),
            }
        )
    else:
        step: dict = {"method": method}
        if method == "api" and search.get("adapter"):
            step["adapter"] = str(search["adapter"])
        chain.append(step)
        # 旧写法里 browser_adapter + browser_fallback 表示站点搜索 0 条时再用浏览器搜。
        if search.get("browser_adapter") and platform.get("browser_fallback"):
            chain.append(
                {
                    "method": "browser",
                    "adapter": str(search["browser_adapter"]),
                    "role": "fallback",
                }
            )

    read_chain: list[dict] = [{"method": "web_fetch"}]
    if platform.get("browser_fallback"):
        read_chain.append({"method": "browser", "role": "fallback"})
    return {"search": chain, "read": read_chain}


def platform_actions(platform: dict) -> dict[str, list[dict]]:
    """返回平台每个动作的有序工具链。

    输入：平台 dict。
    输出：{动作名: [步骤 dict, ...]}，例如
          {"search": [{"method": "site"}, {"method": "browser", "adapter": "xiaohongshu", "role": "fallback"}],
           "read": [{"method": "web_fetch"}, {"method": "browser"}]}。
    为什么有派生逻辑：旧 19 个平台只写了 search.method/read.method/browser_fallback，
    这里统一翻译成「每动作有序工具链」；新平台若显式写了 actions，按动作覆盖派生结果，
    未写的标准动作仍沿用旧字段派生（只写 trending 也不会让 read 退化成裸 web_fetch）。
    """
    derived = _derive_actions(platform)
    explicit = platform.get("actions")
    if isinstance(explicit, dict) and explicit:
        # 显式 actions 优先：校验层已经保证格式，这里只复制一份避免调用方改到注册表原对象。
        merged = dict(derived)
        for action, steps in explicit.items():
            merged[str(action)] = [dict(step) for step in steps]
        return merged
    return derived


def platform_login_mode(platform: dict) -> str:
    """返回平台的登录态三态：none / optional / required。

    输入：平台 dict；输出：三态之一。
    为什么要有三态：用户要求默认不登录、可选登录的平台允许用户自己选，并在结果里标出区别。
    旧字段缺失时按 needs_login_in_browser / auth 推断：浏览器需要登录或 auth=browser_login
    视为 optional（匿名 site:/API 通常仍可发现内容），否则 none。
    """
    value = platform.get("login_mode")
    if isinstance(value, str) and value in ("none", "optional", "required"):
        return value
    needs_browser_login = bool(platform.get("needs_login_in_browser")) or platform.get("auth") == "browser_login"
    return "optional" if needs_browser_login else "none"


def platform_catalog(platforms: list[dict]) -> list[dict]:
    """把注册表投影成给调用方看的「源目录」。

    输入：平台列表。
    输出：每平台一条精简描述（不含实测长文本），供 MCP / HTTP / CLI 列举能力与接入方式。
    为什么要这个目录：以后平台会越来越多（抖音/微博/知乎…），调用方需要先知道
    有什么源、能做什么动作、要不要登录、是不是默认池，而不是靠猜 id。
    """
    catalog: list[dict] = []
    for platform in platforms:
        actions = platform_actions(platform)
        capabilities = platform.get("capabilities")
        if not isinstance(capabilities, list) or not capabilities:
            # 没显式声明能力时，以已实现的动作链为准，不虚报 trending/comments 等未接动作。
            capabilities = list(actions.keys())
        tier = str(platform.get("tier") or DEFAULT_TIER)
        needs_login = bool(platform.get("needs_login_in_browser"))
        category = str(platform.get("category") or "")
        login_mode = platform_login_mode(platform)
        region = str(platform.get("region") or "cn")
        catalog.append(
            {
                "id": str(platform["id"]),
                "name": str(platform.get("name") or platform["id"]),
                "kind": str(platform.get("kind") or "community"),
                "category": category,
                "primary_category": str(platform.get("primary_category") or category),
                "tags": [str(t) for t in (platform.get("tags") or [])],
                "tier": tier,
                "region": region,
                "default_egress": str(platform.get("default_egress") or region),
                "domains": [str(d) for d in platform.get("domains") or []],
                "capabilities": [str(c) for c in capabilities],
                "actions": actions,
                "auth": str(platform.get("auth") or ("browser_login" if needs_login else "none")),
                "needs_login": needs_login,
                "login_mode": login_mode,
                "default_enabled": tier == "first",
                "notes": str(platform["notes"]) if platform.get("notes") else None,
            }
        )
    return catalog


def load_platforms(path: Path | str | None = None) -> list[dict]:
    """读取并校验平台注册表。

    输入：platforms.json 路径；None 用默认路径。
    输出：平台 dict 列表（保持文件里的顺序）。
    为什么校验这么严：id 重复或字段缺失会让作用域解析变得不可预测，
    与其运行时静默跳过，不如启动就报错。
    """
    file_path = Path(path) if path else REGISTRY_PATH
    try:
        raw = file_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise RegistryError(f"读不到平台注册表 {file_path}：{exc}") from exc
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise RegistryError(f"平台注册表不是合法 JSON：{exc}") from exc

    platforms = data.get("platforms") if isinstance(data, dict) else None
    if not isinstance(platforms, list) or not platforms:
        raise RegistryError("平台注册表缺少非空的 platforms 数组")

    seen: set[str] = set()
    for index, item in enumerate(platforms):
        if not isinstance(item, dict):
            raise RegistryError(f"platforms[{index}] 不是对象")
        for key in _REQUIRED_KEYS:
            if not item.get(key):
                raise RegistryError(f"platforms[{index}] 缺少字段 {key}")
        pid = str(item["id"])
        if pid in seen:
            raise RegistryError(f"平台 id 重复：{pid}")
        seen.add(pid)
        if not isinstance(item["domains"], list) or not all(
            isinstance(d, str) and d for d in item["domains"]
        ):
            raise RegistryError(f"平台 {pid} 的 domains 必须是非空字符串数组")
        if not isinstance(item["search"], dict) or "method" not in item["search"]:
            raise RegistryError(f"平台 {pid} 的 search 缺少 method")
        if not isinstance(item["read"], dict) or "method" not in item["read"]:
            raise RegistryError(f"平台 {pid} 的 read 缺少 method")

        # tier 必填：漏写若默认进 first 默认池，会让一次全量查询意外变慢/撞风控，必须显式声明。
        if "tier" not in item:
            raise RegistryError(f"平台 {pid} 缺少字段 tier（first / optional / experimental）")
        tier = item.get("tier")
        if not isinstance(tier, str) or tier not in TIERS:
            raise RegistryError(
                f"平台 {pid} 的 tier 只能是 {' / '.join(TIERS)}，当前是 {tier!r}"
            )
        # needs_login_in_browser 必填：漏写被当成「免登录」会在目录里误导调用方。
        if "needs_login_in_browser" not in item:
            raise RegistryError(f"平台 {pid} 缺少字段 needs_login_in_browser")
        if not isinstance(item.get("needs_login_in_browser"), bool):
            raise RegistryError(f"平台 {pid} 的 needs_login_in_browser 必须是布尔值")
        kind = item.get("kind")
        if kind is not None and (not isinstance(kind, str) or not kind.strip()):
            raise RegistryError(f"平台 {pid} 的 kind 必须是非空字符串")
        capabilities = item.get("capabilities")
        if capabilities is not None and (
            not isinstance(capabilities, list)
            or not capabilities
            or not all(isinstance(c, str) and c.strip() for c in capabilities)
        ):
            raise RegistryError(f"平台 {pid} 的 capabilities 必须是非空字符串数组")
        auth = item.get("auth")
        if auth is not None and (not isinstance(auth, str) or not auth.strip()):
            raise RegistryError(f"平台 {pid} 的 auth 必须是非空字符串")
        # 2026-12-24 阶段 3 新字段：可选（旧测试夹具/最小平台表不写也能跑），写了就必须合法
        login_mode = item.get("login_mode")
        if login_mode is not None and login_mode not in ("none", "optional", "required"):
            raise RegistryError(f"平台 {pid} 的 login_mode 只能是 none / optional / required")
        primary_category = item.get("primary_category")
        if primary_category is not None and (
            not isinstance(primary_category, str) or not primary_category.strip()
        ):
            raise RegistryError(f"平台 {pid} 的 primary_category 必须是非空字符串")
        tags = item.get("tags")
        if tags is not None and (
            not isinstance(tags, list)
            or not all(isinstance(tag, str) and tag.strip() for tag in tags)
        ):
            raise RegistryError(f"平台 {pid} 的 tags 必须是非空字符串数组")
        region = item.get("region")
        if region is not None and region not in ("cn", "global"):
            raise RegistryError(f"平台 {pid} 的 region 只能是 cn / global")
        default_egress = item.get("default_egress")
        if default_egress is not None and default_egress not in ("cn", "global"):
            raise RegistryError(f"平台 {pid} 的 default_egress 只能是 cn / global")

        actions = item.get("actions")
        if actions is not None:
            if not isinstance(actions, dict) or not actions:
                raise RegistryError(f"平台 {pid} 的 actions 必须是非空对象")
            for action, steps in actions.items():
                if not isinstance(action, str) or not action.strip():
                    raise RegistryError(f"平台 {pid} 的 actions 存在空动作名")
                if not isinstance(steps, list) or not steps:
                    raise RegistryError(f"平台 {pid} 的 actions.{action} 必须是非空数组")
                for step_index, step in enumerate(steps):
                    _validate_step(step, pid, action, step_index)
    return platforms


def index_platforms(platforms: list[dict]) -> dict[str, dict]:
    """把平台列表变成 id → 平台对象的索引。输入：列表；输出：dict。"""
    return {str(p["id"]): p for p in platforms}


def resolve_scope(platform_ids: list[str] | None, platforms: list[dict]) -> list[dict]:
    """把用户指定的平台 id 解析成平台对象列表（作用域锁定的入口）。

    输入：platform_ids（None 或空列表 = 默认池：tier=first 的平台）、全部平台列表。
    输出：按用户给定顺序去重后的平台对象列表；未知 id 抛 RegistryError。
    为什么不认识的 id 不忽略：用户说“去某社区看”时写错 id，
    如果悄悄忽略就会变成查全部平台，违反作用域锁定。
    为什么默认只取 first：optional/experimental 平台越加越多（抖音/微博/知乎…），
    全量默认会把一次查询拖得很慢，还会撞登录墙/风控；要查它们就显式点名。
    """
    by_id = index_platforms(platforms)
    if not platform_ids:
        # 注入的简化平台列表（测试/脚本）可能不写 tier，按默认 first 处理；
        # 但默认池不能为空——空作用域会产出「0 平台成功」的假结果，必须显式报错。
        default_pool = [
            p for p in platforms if str(p.get("tier") or DEFAULT_TIER) == DEFAULT_TIER
        ]
        if not default_pool:
            raise RegistryError(
                "没有 tier=first 的平台：默认池为空，请显式指定平台 id 或修正注册表"
            )
        return default_pool

    resolved: list[dict] = []
    seen: set[str] = set()
    unknown: list[str] = []
    for raw in platform_ids:
        pid = str(raw).strip()
        # 空白 id 不能悄悄丢掉：全空白列表会解析成空作用域，产出“0 平台成功”的假结果，
        # 与作用域锁定规则冲突；直接报错让调用方修正输入。
        if not pid:
            raise RegistryError("平台 id 不能为空白字符串")
        if pid in seen:
            continue
        seen.add(pid)
        item = by_id.get(pid)
        if item is None:
            unknown.append(pid)
        else:
            resolved.append(item)
    if unknown:
        raise RegistryError(
            "未知平台 id：" + ", ".join(unknown) + "；可用 id：" + ", ".join(by_id)
        )
    return resolved

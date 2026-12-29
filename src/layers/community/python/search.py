# -*- coding: utf-8 -*-
"""社区搜索 CLI（M1/M2）。

做什么：解析命令行参数，调用 engine.search_community，输出 JSON 或人类可读摘要。
输入：query、--platforms（逗号分隔）、--limit、--read-top、--live、--budget-seconds、--json。
输出：stdout 结果；stderr 错误。退出码：0=至少一个平台搜索成功；1=全部平台失败或注册表问题；2=参数错误。
为什么用退出码区分“全部失败”：脚本被 agent 调用时，退出码比解析文本更可靠；
但部分平台失败仍返回 0，让调用方能读到每个平台各自的结果和失败原因。
为什么注册表错误返回 1 而不是 2：2 表示命令行参数写错，调用方会改参数重试；
platforms.json 缺失/损坏是环境问题，应让调用方知道去修文件。
"""

from __future__ import annotations

import argparse
import json
import sys

from community_search.engine import DEFAULT_BUDGET_S, search_community
from community_search.registry import (
    RegistryError,
    load_platforms,
    platform_catalog,
    resolve_scope,
)
from community_search.trending import trending_community


def _positive_float(text: str) -> float:
    """argparse 类型：只接受有限正数（拒绝 0/负数/nan/inf）。

    输入：命令行字符串；输出：float；非法抛 argparse.ArgumentTypeError（argparse 统一转退出码 2）。
    为什么不用普通 float：nan 比较恒为 False，会让 engine 的预算 deadline 检查彻底失效。
    """
    import math

    value = float(text)
    if not math.isfinite(value) or value <= 0:
        raise argparse.ArgumentTypeError("必须是正的有限数")
    return value


def build_parser() -> argparse.ArgumentParser:
    """构造参数解析器。输入无；输出 parser。

    为什么 --platforms 用逗号字符串而不是多次传参：agent/命令行拼起来更简单。
    为什么 query 设为可选：--list-platforms 只列源目录、不需要搜索词；
    真正的搜索仍由 main 校验 query 必须存在。
    """
    parser = argparse.ArgumentParser(description="本地社区搜索（搜索 + 读正文 + 浏览器兜底）")
    parser.add_argument("query", nargs="?", default=None, help="搜索关键词（以 - 开头时请放在 -- 之后）")
    parser.add_argument(
        "--list-platforms",
        action="store_true",
        help="不搜索，只输出源目录（平台/能力/动作工具链/层级/认证/是否需要登录）",
    )
    parser.add_argument(
        "--platforms",
        default="",
        help="逗号分隔的平台 id（如 enshan,wuaipojie）；留空=默认池（tier=first 的平台）",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=10,
        help="返回条数（搜索 1-30 / 热榜 1-50，默认 10）",
    )
    parser.add_argument(
        "--read-top", type=int, default=3, help="每平台读取正文前 N 条，0-10（默认 3）"
    )
    parser.add_argument(
        "--budget-seconds",
        type=_positive_float,
        default=DEFAULT_BUDGET_S,
        help=f"整体时间预算（秒，默认 {DEFAULT_BUDGET_S:g}）；超预算后剩余平台/正文不再执行",
    )
    parser.add_argument(
        "--live",
        action="store_true",
        help="对配置了浏览器搜索的平台（如小红书）强制走 ego lite 实时搜索",
    )
    parser.add_argument(
        "--search-method",
        choices=("auto", "direct", "browser"),
        default="auto",
        help="搜索方式：auto=按每平台工具链逐级（默认）；direct=只用非浏览器直搜/API；browser=只用 ego 浏览器",
    )
    parser.add_argument(
        "--login",
        choices=("no", "yes"),
        default="no",
        help="是否使用登录态：no=匿名（默认）；yes=可选登录平台优先走浏览器登录态，失效自动回退匿名",
    )
    parser.add_argument(
        "--disabled-platforms",
        default="",
        help="逗号分隔的禁用平台 id（源开关关闭）；被禁用平台会明确报错跳过",
    )
    parser.add_argument(
        "--no-proxy",
        action="store_true",
        help="梯子总开关关闭：默认走代理（default_egress=global）的平台跳过并说明",
    )
    parser.add_argument(
        "--trending",
        action="store_true",
        help="抓取各平台公开热榜并合并跨平台热点；query 可选，作为主题过滤（如 --trending AI）",
    )
    parser.add_argument("--json", action="store_true", help="输出完整 JSON（纯 stdout）")
    return parser


def format_human(result: dict) -> str:
    """把结果渲染成人类可读的多行文本。输入：search_community 返回 dict；输出：字符串。"""
    lines = [
        f"查询：{result['query']}（范围：{', '.join(result['scope'])}）",
        f"时间：{result['fetched_at']}  平台 {result['summary']['platforms_total']} 个，"
        f"有结果 {result['summary']['platforms_with_results']} 个，"
        f"正文读到 {result['summary']['read_ok']} 条 / 失败 {result['summary']['read_failed']} 条",
    ]
    for pid in result["scope"]:
        block = result["platforms"][pid]
        head = f"[{pid}] {block['name']}（{block['category']}）"
        if not block["ok"]:
            lines.append(f"{head}  搜索失败：{block['error']}")
            continue
        login_mode = block.get("login_mode") or "none"
        # 对外统一两档：不强制登录（细分 免登录/登录更佳/已用登录态）与 必须登录
        if login_mode == "optional":
            login_text = "不强制登录（已用登录态）" if block.get("login_used") else "不强制登录（登录更佳）"
        elif login_mode == "required":
            login_text = "必须登录"
        else:
            login_text = "不强制登录（免登录）"
        suffix = f"  ｜ {block['error']}" if block.get("error") else ""
        fb = f"  ｜ {block['login_fallback']}" if block.get("login_fallback") else ""
        lines.append(
            f"{head}  {block['count']} 条  via={block['search_via']} ｜ 登录要求 {login_text}{fb}{suffix}"
        )
        for index, item in enumerate(block["results"], 1):
            read = item.get("read") or {}
            if read.get("status") == "ok":
                read_text = f"读到正文 {read.get('chars')} 字（{read.get('via')}）"
            elif read.get("status") == "failed":
                read_text = f"读取失败：{read.get('error')}"
            else:
                read_text = f"未读正文：{read.get('error')}"
            lines.append(f"  {index}. {item['title']}  [{read_text}]")
            lines.append(f"     {item['url']}")
            if item.get("snippet"):
                lines.append(f"     {item['snippet'][:160]}")
    return "\n".join(lines)


def format_catalog(catalog: list[dict]) -> str:
    """把源目录渲染成人类可读的多行文本。

    输入：registry.platform_catalog 返回的列表；输出：字符串。
    为什么单独一个函数：--list-platforms 不带 --json 时也要能直接看，
    每行带 tier/kind/能力/工具链/是否需登录，一眼看出哪些是默认池、哪些要点名。
    """
    lines = [f"共 {len(catalog)} 个平台（[first]=默认池，[optional]/[experimental]=需点名）"]
    for item in catalog:
        actions = "；".join(
            f"{action}=" + "→".join(
                f"{step.get('method')}:{step.get('adapter')}" if step.get("adapter") else str(step.get("method"))
                for step in steps
            )
            for action, steps in item["actions"].items()
        )
        login_mode = item.get("login_mode") or ("optional" if item["needs_login"] else "none")
        login = {
            "none": "不强制登录（免登录）",
            "optional": "不强制登录（登录更佳）",
            "required": "必须登录",
        }.get(login_mode, login_mode)
        tags = ",".join(item.get("tags") or [])
        note = f" ｜ {item['notes']}" if item.get("notes") else ""
        lines.append(
            f"[{item['tier']}] {item['id']}（{item['name']} / {item['kind']} / "
            f"{item.get('primary_category') or item['category']}）"
            f" 能力 {','.join(item['capabilities'])} ｜ {actions} ｜ {login}"
            f" ｜ 出口 {item.get('default_egress') or item.get('region') or 'cn'}"
            + (f" ｜ 标签 {tags}" if tags else "")
            + f"{note}"
        )
    return "\n".join(lines)


def format_trending(result: dict) -> str:
    """把热榜结果渲染成人类可读文本。输入：trending_community 返回 dict；输出：多行文本。"""
    s = result.get("summary") or {}
    lines = [
        f"热榜：{result.get('fetched_at')} ｜ 源 {s.get('sources_total', 0)} 个，"
        f"有条目 {s.get('sources_with_items', 0)} 个，共 {s.get('items_total', 0)} 条 ｜ "
        f"跨平台热点 {s.get('topics_total', 0)} 组"
    ]
    if result.get("query"):
        lines.append(f"主题过滤：{result['query']}")
    topics = result.get("topics") or []
    if topics:
        lines.append("\n跨平台热点：")
        for index, topic in enumerate(topics[:15], 1):
            where = "、".join(f"{m.get('label')}#{m.get('rank')}" for m in topic.get("mentions") or [])
            lines.append(f"  {index}. {topic.get('title')}  [{topic.get('platform_count')} 个平台：{where}]")
    for sid in result.get("scope") or []:
        block = (result.get("sources") or {}).get(sid) or {}
        if not block.get("ok"):
            lines.append(f"\n[{sid}] {block.get('name', sid)}：失败 {block.get('error')}")
            continue
        lines.append(f"\n[{sid}] {block.get('name', sid)}（{block.get('count', 0)} 条，via {block.get('via')}）")
        for item in block.get("items") or []:
            hot = f" · 热度 {item.get('hot_value')}" if item.get("hot_value") is not None else ""
            label = f" · {item.get('label')}" if item.get("label") else ""
            lines.append(f"  {item.get('rank')}. {item.get('title')}{label}{hot}")
            if item.get("url"):
                lines.append(f"     {item.get('url')}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    """CLI 主入口。输入：参数列表（None 用 sys.argv）；输出：退出码 0/1/2。

    为什么仅在终端上强制 UTF-8：重定向/管道时让 Python 按环境（PYTHONIOENCODING
    或系统编码）输出，PowerShell 5.1 才不会把 UTF-8 字节按 GBK 解码后再转 UTF-16；
    MCP 调用方（WebSearch Hub）会显式传 PYTHONUTF8=1 / PYTHONIOENCODING=utf-8。
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            if stream.isatty():
                stream.reconfigure(encoding="utf-8")
        except Exception:  # noqa: BLE001 - 非标准流（如测试替换的流）没有 isatty/reconfigure
            pass

    parser = build_parser()
    args = parser.parse_args(argv)

    # 注册表问题属于环境错误：退出码 1，不按参数错误误导调用方。
    try:
        all_platforms = load_platforms()
    except RegistryError as exc:
        print(f"注册表错误：{exc}", file=sys.stderr)
        return 1

    # 只列源目录：不碰网络、不起搜索，给 MCP/面板/人一眼看清有哪些源与动作工具链。
    # 输出用顶层 sources（不是 platforms）：搜索结果的 platforms 是 id→对象 的 dict，
    # 这里若复用同名 key 会变成数组，下游按旧结构 parse 会直接类型错误。
    if args.list_platforms:
        try:
            listed_ids = [p.strip() for p in args.platforms.split(",") if p.strip()]
            if args.platforms.strip() and not listed_ids:
                raise ValueError("--platforms 不能为空")
            # 不传 --platforms 列全部（含 optional/experimental）；传了就只列点名的那几个并校验未知 id。
            selected = (
                resolve_scope(listed_ids, all_platforms) if listed_ids else all_platforms
            )
        except (RegistryError, ValueError) as exc:
            print(f"参数错误：{exc}", file=sys.stderr)
            return 2
        catalog = platform_catalog(selected)
        if args.json:
            print(json.dumps({"sources": catalog}, ensure_ascii=False, indent=2))
        else:
            print(format_catalog(catalog))
        return 0

    # 热榜模式：不要求搜索词；给了 query 就按主题过滤热榜条目。
    if args.trending:
        trending_ids = [p.strip() for p in args.platforms.split(",") if p.strip()]
        try:
            if args.platforms.strip() and not trending_ids:
                raise ValueError("--platforms 不能为空")
            result = trending_community(
                platform_ids=trending_ids or None,
                limit=args.limit,
                query=(args.query or "").strip() or None,
                platforms=all_platforms,
            )
        except (RegistryError, ValueError) as exc:
            print(f"参数错误：{exc}", file=sys.stderr)
            return 2
        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            print(format_trending(result))
        any_ok = any(block.get("ok") for block in (result.get("sources") or {}).values())
        return 0 if any_ok else 1

    if not args.query or not str(args.query).strip():
        print("参数错误：缺少搜索关键词（只想看有哪些平台请用 --list-platforms，热榜请用 --trending）", file=sys.stderr)
        return 2

    platform_ids = [p.strip() for p in args.platforms.split(",") if p.strip()]
    try:
        # 显式传了 --platforms 但全是空白时不能静默变成“默认池”。
        if args.platforms.strip() and not platform_ids:
            raise ValueError("--platforms 不能为空")
        # 作用域与参数校验统一交给 engine / resolve_scope（不再在 CLI 重复实现一份）。
        result = search_community(
            args.query,
            platform_ids=platform_ids or None,
            limit=args.limit,
            read_top=args.read_top,
            live=args.live,
            budget_s=args.budget_seconds,
            platforms=all_platforms,
            search_method=args.search_method,
            login=args.login,
            disabled_platforms=[x.strip() for x in args.disabled_platforms.split(",") if x.strip()],
            proxy_off=args.no_proxy,
        )
    except (RegistryError, ValueError) as exc:
        print(f"参数错误：{exc}", file=sys.stderr)
        return 2

    if args.json:
        # ensure_ascii=False 保留中文；--json 时 stdout 只打印这一行 JSON。
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(format_human(result))

    any_ok = any(block.get("ok") for block in result["platforms"].values())
    return 0 if any_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())

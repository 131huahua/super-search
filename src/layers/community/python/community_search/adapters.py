# -*- coding: utf-8 -*-
"""各平台的搜索适配器与正文读取器。

做什么：
- 搜索：按平台注册表的 search.method 分发——
  site：调 8787 web_search，查询词强制带 site:域名，并再按域名过滤结果（硬规则的作用域锁定）；
  api：走平台公开接口（酷安 youke / Hacker News Algolia / Stack Exchange / Level1Techs Discourse）；
  browser：M1 未实现，明确报“需要浏览器搜索”，不偷偷拿别站结果顶替。
- 读取：统一先走 8787 web_fetch，检查是否被拦截/正文过短；失败抛 ReadError，
  由上层标记 read.status=failed（M2 再接浏览器兜底）。
输入：平台配置 dict、查询词、条数、HubClient。
输出：候选条目列表 / 读取结果 dict。
为什么不把所有平台都塞进一个函数：不同平台接口形态差异大，
    拆开才能单测各自的解析逻辑；分发表只做路由。
"""

from __future__ import annotations

import base64
import html
import json
import os
import re
import shutil
import subprocess
import urllib.parse
import urllib.request

from .hub import HubClient


class AdapterError(RuntimeError):
    """搜索适配器失败（接口变了、需要浏览器、返回格式不对等）。"""


class ReadError(RuntimeError):
    """正文读取失败（被拦截、登录墙、正文过短、URL 越界等）。"""


# 判定“页面其实是被拦截页”的特征文案（2026-12-17 实测）：
# 恩山/远景=滑块验证、HostLoc=登录后使用快捷导航、Lobsters=Anubis 工作量证明。
# HARD 是无论正文多长都算拦截的强信号，web_fetch 与浏览器共用；
# LOGIN 只在“抽到的正文很短”时才算拦截，避免把带登录导航的正常帖子页误判
# （远景正常页面正文里就带「请 登录 后使用快捷导航」，但确实有帖子正文）。
HARD_BLOCK_PATTERNS = (
    "请完成安全验证",
    "请完成以下操作，验证您是真人",
    "请按住滑块",
    "拖动滑块验证",
    "滑动验证",
    "正在进行安全验证",
    "Just a moment",
    "Verify you are human",
    "Checking your browser",
    "Attention Required",
    "Anubis 来保护",
    "启用 Anubis",
    "请用酷安手机APP扫码查看详情",
)
LOGIN_WALL_PATTERNS = (
    "请 登录 后使用快捷导航",
    "请登录后使用快捷导航",
    "请先登录",
)
# web_fetch 拿到的是整页文本，没有选择器能剥离导航；实测 hostloc 的登录页
# 就是靠 LOGIN 文案识别出来的，所以这里两类都算。
BLOCK_PATTERNS = HARD_BLOCK_PATTERNS + LOGIN_WALL_PATTERNS

# 正文最少字数：低于这个值就视为没读到正文。
# 为什么取 400：卡饭被拦时只返回 336 字页脚，取 400 能把它识别成失败；
# 正常帖子页都在几百字以上。
MIN_READ_CHARS = 400

# 调公开接口时带一个常见浏览器 UA；Stack Exchange 等站点会拦空 UA。
_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"

_TAG_RE = re.compile(r"<[^>]+>")


def matches_query(query: str, *fields: object) -> bool:
    """检查结果是否真的命中查询词（粗过滤）。

    输入：查询词、若干文本字段。
    输出：查询词的任一词元（按空白切）出现在字段里（不区分大小写）时 True。
    为什么要有这层：Stack Exchange 等英文接口收到中文查询时可能返回无关的默认结果，
    不过滤就会把垃圾当命中；宁可返回 0 条，也不返回明显无关的内容。
    """
    tokens = [t for t in re.split(r"\s+", str(query or "").strip().lower()) if t]
    if not tokens:
        return True
    haystack = " ".join(str(f or "") for f in fields).lower()
    return any(token in haystack for token in tokens)


_ZERO_WIDTH_RE = re.compile(r"[\u200b-\u200f\u202a-\u202e\ufeff]")
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def strip_html(text: str | None) -> str:
    """把 HTML 片段压成纯文本。输入：HTML 字符串；输出：去标签、反转义、压空白的文本。"""
    if not text:
        return ""
    plain = html.unescape(_TAG_RE.sub(" ", str(text)))
    return re.sub(r"\s+", " ", plain).strip()


def clean_text(text: object, max_chars: int | None = None) -> str:
    """面向 AI 分析的结果清洗：去标签/实体/零宽与控制字符、压空白、可选截断。

    输入：任意值（None/str/其他会转 str）、可选最大长度；输出：干净单行文本。
    为什么在适配器统一清洗：不同平台吐出的标题/摘要常带 HTML、零宽字符或成片空白，
    模型读起来既费 token 又容易把导航词当正文；清洗一次，所有消费方（目录/正文/摘要）都受益。
    """
    if text is None:
        return ""
    plain = strip_html(str(text))
    plain = _ZERO_WIDTH_RE.sub("", plain)
    plain = _CONTROL_RE.sub(" ", plain)
    plain = re.sub(r"\s+", " ", plain).strip()
    if max_chars is not None and len(plain) > max_chars:
        # 尽量在句末/分号处截断，读起来比硬切更自然
        cut = plain[:max_chars]
        pos = max(cut.rfind(ch) for ch in "。！？；.!?;")
        if pos >= int(max_chars * 0.6):
            cut = cut[: pos + 1]
        plain = cut.rstrip() + "…"
    return plain


_SAFE_HOST_RE = re.compile(r"^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$")


def _safe_url_host(url: str) -> str:
    """严格提取 http(s) URL 的主机名；任何歧义（userinfo/反斜杠/控制字符/编码主机/IPv6/非法端口）都返回空串。

    输入：URL 字符串；输出：规范化小写主机名或 ""。
    为什么不能只用 urllib.parse：不同解析器对 `github.com@evil.com`、反斜杠、控制字符、
    百分号编码主机的处理不一致，浏览器/网关可能按另一个主机发请求；这里先做最保守的白名单校验。
    """
    original = str(url or "")
    # 不替调用方 strip 首尾空白：空白可能导致与浏览器/网关解析出不同主机
    if not original or original != original.strip() or "\\" in original:
        return ""
    raw = original
    if any(ord(ch) < 0x20 or ch == " " for ch in raw):
        return ""
    try:
        parsed = urllib.parse.urlsplit(raw)
    except ValueError:
        return ""
    if parsed.scheme.lower() not in ("http", "https"):
        return ""
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        return ""
    host = (parsed.hostname or "").lower()
    # 拒绝尾点、连续点、百分号编码主机与非法字符，避免 github.com../ 之类的歧义
    if not host or host.endswith(".") or ".." in host or "%" in host or not _SAFE_HOST_RE.match(host):
        return ""
    try:
        _ = parsed.port
    except ValueError:
        return ""
    return host


def host_in_scope(url: str, domains: list[str]) -> bool:
    """判断 URL 的主机是否属于平台域名范围（作用域锁定的最后一道门）。

    输入：URL、平台 domains 列表。
    输出：严格解析出的主机等于某个域名或是它的子域时 True。
    为什么用 _safe_url_host：拒绝 userinfo/反斜杠/控制字符/百分号编码等解析歧义，
    避免和浏览器/网关对同一 URL 的主机理解不一致而逃出作用域。
    """
    host = _safe_url_host(url)
    if not host:
        return False
    for domain in domains:
        d = str(domain or "").strip().lower().strip(".")
        if not d:
            continue
        if host == d or host.endswith("." + d):
            return True
    return False

def _normalize(
    title: object,
    url: object,
    author: object = None,
    snippet: object = None,
    read_url: str | None = None,
) -> dict:
    """把一个候选结果规整成统一字段。

    输入：原始字段、可选 read_url（读取正文用的站内 URL）。
    输出：title/url/author/snippet 四个标准键；给了 read_url 时额外带 read_url 键
    （engine 读取正文时优先用它，并在输出前剥掉，不进入 MCP 结构化结果）。
    """
    item = {
        "title": clean_text(title),
        "url": str(url or "").strip(),
        "author": clean_text(author) or None,
        "snippet": clean_text(snippet) or None,
    }
    if read_url:
        item["read_url"] = read_url
    return item


def http_get_text(url: str, timeout_s: int = 25, headers: dict | None = None) -> str:
    """GET 一个文本接口并返回原文。输入：URL、超时、可选请求头；输出：文本；失败抛 AdapterError。

    单独抽出来是为了 arXiv Atom XML 与测试注入；失败原因统一归 AdapterError。
    """
    req_headers = {"User-Agent": _UA, "Accept": "application/json, text/plain, */*"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            # 按响应声明的 charset 解码；没有声明时退回 utf-8，避免 GBK 页面被静默乱码。
            charset = resp.headers.get_content_charset() or "utf-8"
            return resp.read().decode(charset, errors="replace")
    except Exception as exc:  # noqa: BLE001 - 网络/HTTP 错误统一归 AdapterError
        raise AdapterError(f"请求接口失败 {url}：{type(exc).__name__}: {exc}") from exc


def http_get_any_json(url: str, timeout_s: int = 25, headers: dict | None = None):
    """GET 一个 JSON 接口，允许返回对象或数组（热榜/搜索接口形态不一）。

    输入：URL、超时、可选请求头；输出：解析后的 JSON；失败抛 AdapterError。
    """
    raw = http_get_text(url, timeout_s=timeout_s, headers=headers)
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise AdapterError(f"接口返回不是合法 JSON {url}：{raw[:200]}") from exc


def http_get_json(url: str, timeout_s: int = 25) -> dict:
    """GET 一个 JSON 对象接口并解析。输入：URL；输出：dict；失败抛 AdapterError。

    单独抽出来是为了测试时注入假实现，不真的联网；对象形状的约束保留给旧适配器。
    """
    data = http_get_any_json(url, timeout_s=timeout_s)
    if not isinstance(data, dict):
        raise AdapterError(f"接口返回不是 JSON 对象 {url}")
    return data


def search_coolapk(query: str, limit: int) -> list[dict]:
    """酷安搜索（youke 游客接口，type=feed 搜动态）。

    输入：关键词、条数；输出：候选列表。
    为什么用 type="feed"：用户要搜的是社区内容（帖子/动态），不是应用商店条目。
    """
    # 延迟导入：没装 youke 时其他平台仍能用，报错也更明确。
    try:
        from youke import HttpClient, open_adapter
    except Exception as exc:  # noqa: BLE001
        raise AdapterError(f"youke 未安装：{exc}") from exc
    api = open_adapter("coolapk", http=HttpClient(delay=1.2))
    page = api.search(query, type="feed")
    out: list[dict] = []
    for item in getattr(page, "items", []) or []:
        url = str(getattr(item, "url", "") or "").strip()
        title = strip_html(getattr(item, "title", "") or "")
        if not title and not url:
            continue
        out.append(
            _normalize(
                title or url,
                url,
                getattr(item, "author", None),
                getattr(item, "subtitle", None),
            )
        )
        if len(out) >= limit:
            break
    return out


def search_hackernews(query: str, limit: int, get_json=http_get_json) -> list[dict]:
    """Hacker News 搜索（Algolia 公开 API）。

    输入：关键词、条数、可注入的 JSON GET；输出：候选列表。
    """
    # Algolia hitsPerPage 上限 100；下限至少 1，避免 limit=0 拿到空结果却当成功。
    safe_limit = max(1, min(int(limit), 100))
    url = "https://hn.algolia.com/api/v1/search?" + urllib.parse.urlencode(
        {"query": query, "hitsPerPage": safe_limit}
    )
    data = get_json(url)
    out: list[dict] = []
    for hit in data.get("hits", []) or []:
        if not isinstance(hit, dict):
            continue
        object_id = str(hit.get("objectID") or "")
        title = hit.get("title") or hit.get("story_title") or object_id
        link = hit.get("url") or f"https://news.ycombinator.com/item?id={object_id}"
        snippet = hit.get("story_text") or hit.get("comment_text") or ""
        if not title or not matches_query(query, title, snippet):
            continue
        # 展示链接可能是站外文章，但正文读取必须留在 platform 的 domains 内，
        # 所以额外给出站内讨论页 read_url；engine 读取时优先用它。
        item_link = f"https://news.ycombinator.com/item?id={object_id}"
        out.append(
            _normalize(
                title,
                link,
                hit.get("author"),
                strip_html(snippet)[:300],
                read_url=item_link if object_id else None,
            )
        )
        if len(out) >= limit:
            break
    return out


def search_stackexchange(query: str, limit: int, get_json=http_get_json) -> list[dict]:
    """Stack Overflow 搜索（Stack Exchange API，带 body）。

    输入：关键词、条数、可注入的 JSON GET；输出：候选列表。
    为什么带 filter=withbody：API 默认不返回正文，摘要就只能空着。
    """
    url = "https://api.stackexchange.com/2.3/search/advanced?" + urllib.parse.urlencode(
        {
            "order": "desc",
            "sort": "relevance",
            "q": query,
            "site": "stackoverflow",
            "pagesize": limit,
            "filter": "withbody",
        }
    )
    data = get_json(url)
    out: list[dict] = []
    for item in data.get("items", []) or []:
        if not isinstance(item, dict):
            continue
        owner = item.get("owner") or {}
        body_text = strip_html(item.get("body"))
        # 中文查询在 Stack Exchange 上常返回无关结果（实测），不命中就丢弃。
        if not matches_query(query, item.get("title"), body_text):
            continue
        out.append(
            _normalize(
                item.get("title"),
                item.get("link"),
                owner.get("display_name") if isinstance(owner, dict) else None,
                body_text[:300],
            )
        )
        if len(out) >= limit:
            break
    return out


def search_level1techs(query: str, limit: int, get_json=http_get_json) -> list[dict]:
    """Level1Techs Forum 搜索（Discourse 的 /search.json）。

    输入：关键词、条数、可注入的 JSON GET；输出：候选列表。
    """
    url = "https://forum.level1techs.com/search.json?" + urllib.parse.urlencode({"q": query})
    data = get_json(url)
    # 逐条容错：单个 topic 的 id 不合法只跳过它，不让整个平台搜索降级成 0 条。
    topics: dict[int, dict] = {}
    for topic in data.get("topics", []) or []:
        if not isinstance(topic, dict):
            continue
        try:
            topics[int(topic["id"])] = topic
        except (KeyError, TypeError, ValueError):
            continue
    out: list[dict] = []
    seen: set[int] = set()
    for post in data.get("posts", []) or []:
        if not isinstance(post, dict):
            continue
        topic_id = post.get("topic_id")
        if not isinstance(topic_id, int) or topic_id in seen:
            continue
        topic = topics.get(topic_id) or {}
        title = topic.get("title") or f"Level1Techs topic {topic_id}"
        slug = topic.get("slug") or "topic"
        if not matches_query(query, title, post.get("blurb")):
            continue
        out.append(
            _normalize(
                title,
                f"https://forum.level1techs.com/t/{slug}/{topic_id}",
                post.get("username"),
                str(post.get("blurb") or "")[:300],
            )
        )
        seen.add(topic_id)
        if len(out) >= limit:
            break
    return out


_SITE_OP_RE = re.compile(r"(?:^|\s)-?site:\S+", re.I)


def sanitize_search_query(query: str) -> str:
    """清洗用户查询里的 site: 运算符与控制字符，防止破坏作用域锁定的 site: 限定。

    输入：原始查询词；输出：去运算符后的查询词（清洗后为空时回退原文）。
    为什么：用户输入 `小米 -site:right.com.cn` 会变成 `… -site:right.com.cn site:right.com.cn`，
    让搜索引擎排除目标站甚至改道；这里统一剥掉 site: 词再拼我们的域名限定。
    """
    raw = re.sub(r"[\x00-\x1f\x7f]", " ", str(query or ""))
    cleaned = re.sub(r"\s+", " ", _SITE_OP_RE.sub(" ", raw)).strip()
    return cleaned or raw.strip()


def search_site_via_hub(
    hub: HubClient, query: str, domains: list[str], limit: int
) -> list[dict]:
    """用 8787 通用搜索做 site: 限定搜索，并按域名过滤结果。

    输入：HubClient、关键词、平台域名列表、条数。
    输出：只属于这些域名的候选列表（按 URL 去重）。
    为什么 site: 写在 query 里：实测 8787 的 include_domains 会被引擎忽略；
    为什么多个域名逐个搜：一个平台可能主域/子域都收录（如 www.right.com.cn），
    逐个搜命中率更高，再去重合并。
    """
    out: list[dict] = []
    seen: set[str] = set()
    safe_query = sanitize_search_query(query)
    for domain in domains:
        search_query = f"{safe_query} site:{domain}"
        data = hub.search(search_query, max_results=min(limit * 2, 30))
        for row in data.get("results", []) or []:
            if not isinstance(row, dict):
                continue
            link = str(row.get("url") or "").strip()
            if not link or link in seen or not host_in_scope(link, domains):
                continue
            seen.add(link)
            out.append(_normalize(row.get("title"), link, row.get("author"), row.get("snippet")))
            if len(out) >= limit:
                return out
    return out


def search_juejin(query: str, limit: int, get_json=http_get_json) -> list[dict]:
    """掘金搜索（站点搜索 API，免登录）。

    输入：关键词、条数、可注入 JSON GET；输出：候选列表。
    为什么用 API 而不是 site:：实测 api.juejin.cn 直接返回标题/摘要/阅读数与文章 id，
    比搜索引擎 site:juejin.cn 稳定，也不会混入站外结果。
    """
    url = "https://api.juejin.cn/search_api/v1/search?" + urllib.parse.urlencode(
        {"query": query, "id_type": 0, "cursor": 0, "limit": max(1, min(limit * 2, 30))}
    )
    data = get_json(url)
    out: list[dict] = []
    for row in data.get("data", []) or []:
        if not isinstance(row, dict):
            continue
        model = row.get("result_model") if isinstance(row.get("result_model"), dict) else row
        info = model.get("article_info") if isinstance(model.get("article_info"), dict) else {}
        if not info:
            continue
        article_id = str(info.get("article_id") or "")
        title = strip_html(info.get("title") or "")
        brief = strip_html(info.get("brief_content") or "")[:300]
        if not article_id or not title or not matches_query(query, title, brief):
            continue
        author_info = model.get("author_user_info") if isinstance(model.get("author_user_info"), dict) else {}
        out.append(
            _normalize(
                title,
                f"https://juejin.cn/post/{article_id}",
                author_info.get("user_name"),
                brief,
            )
        )
        if len(out) >= limit:
            break
    return out


_GH_TOKEN_CACHE: str | None = None


def _github_token(force: bool = False) -> str | None:
    """取 GitHub token：优先环境变量 GITHUB_TOKEN / GH_TOKEN，其次本机 gh CLI 已登录凭据。

    输入 force 可清缓存重读；输出 token 字符串或 None。
    为什么兜底 gh auth token：复用本机 gh 已登录的账号，避免再让用户把 token 抄进配置；
      token 只留在进程内存与请求头里，不落日志/文档。
    """
    global _GH_TOKEN_CACHE
    if _GH_TOKEN_CACHE is not None and not force:
        return _GH_TOKEN_CACHE or None
    tok = (os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or "").strip()
    if not tok:
        gh = shutil.which("gh")
        if gh:
            try:
                proc = subprocess.run([gh, "auth", "token"], capture_output=True, text=True, timeout=6)
                if proc.returncode == 0:
                    tok = (proc.stdout or "").strip()
            except Exception:  # noqa: BLE001 - gh 不存在/超时都按无 token 走匿名
                tok = ""
    _GH_TOKEN_CACHE = tok
    return tok or None


def _github_headers(accept: str | None = None) -> dict:
    """构造 GitHub API 请求头（带 token 时加 Authorization）。输入可选 Accept；输出 headers dict。"""
    headers = {
        "Accept": accept or "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    tok = _github_token()
    if tok:
        headers["Authorization"] = f"Bearer {tok}"
    return headers


def _github_get_json(url: str):
    """默认 GitHub JSON GET：带推荐头与 token（有则认证，提额并可搜代码/私有仓库）。"""
    return http_get_any_json(url, headers=_github_headers())


def search_github(
    query: str,
    limit: int,
    get_json=_github_get_json,
    include_code: bool | None = None,
) -> list[dict]:
    """GitHub 搜索（仓库 + Issue/PR + 可选代码搜索，REST API）。

    输入：关键词、条数、可注入 JSON GET、include_code（None=有 token 时自动启用）；
    输出：候选列表。
    为什么仓库与 Issue 各查一次：用户问“某工具怎么用”时讨论多 Issue，问“某库”时仓库更相关；
    代码搜索只有带 token 才允许（匿名 API 直接 401/422）；单个接口失败不把已拿到的结果作废，
    只有全部接口都失败才抛 AdapterError（部分成功 ≠ 整体失败）。
    """
    out: list[dict] = []
    seen: set[str] = set()
    # 代码搜索只有带 token 才启用（匿名 API 不允许 /search/code）
    use_code = bool(_github_token()) and include_code is not False
    attempts: list[tuple[str, str]] = [
        (
            "https://api.github.com/search/repositories?"
            + urllib.parse.urlencode({"q": query, "sort": "stars", "order": "desc", "per_page": limit}),
            "repo",
        ),
        (
            "https://api.github.com/search/issues?"
            + urllib.parse.urlencode({"q": query, "sort": "updated", "order": "desc", "per_page": limit}),
            "issue",
        ),
    ]
    if use_code:
        attempts.append(
            (
                "https://api.github.com/search/code?"
                + urllib.parse.urlencode({"q": query, "per_page": limit}),
                "code",
            )
        )
    errors: list[str] = []
    for url, kind in attempts:
        if len(out) >= limit:
            break
        try:
            data = get_json(url)
        except Exception as exc:  # noqa: BLE001 - 单个接口失败继续尝试其它接口
            errors.append(f"{kind}: {type(exc).__name__}: {exc}")
            continue
        if not isinstance(data, dict):
            errors.append(f"{kind}: 返回不是 JSON 对象")
            continue
        items = data.get("items", []) or []
        for item in items:
            if not isinstance(item, dict):
                continue
            if kind == "repo":
                link = str(item.get("html_url") or "")
                title = str(item.get("full_name") or item.get("name") or "")
                snippet = strip_html(item.get("description") or "")[:300]
                author = (item.get("owner") or {}).get("login") if isinstance(item.get("owner"), dict) else None
            elif kind == "issue":
                link = str(item.get("html_url") or "")
                title = str(item.get("title") or "")
                snippet = strip_html(item.get("body") or "")[:300]
                author = (item.get("user") or {}).get("login") if isinstance(item.get("user"), dict) else None
            else:
                repo = item.get("repository") or {}
                full = str(repo.get("full_name") or "") if isinstance(repo, dict) else ""
                path = str(item.get("path") or "")
                link = str(item.get("html_url") or (f"https://github.com/{full}/blob/HEAD/{path}" if full and path else ""))
                title = f"{full}: {path}".strip(": ")
                snippet = path
                author = full.split("/")[0] if "/" in full else None
            if not link or not title or link in seen:
                continue
            # 代码搜索结果本身就是 API 按 query 匹配的，不再被标题词过滤误杀
            if kind != "code" and not matches_query(query, title, snippet):
                continue
            seen.add(link)
            out.append(_normalize(title, link, author, snippet))
            if len(out) >= limit:
                break
    if not out and len(errors) == len(attempts):
        raise AdapterError("GitHub 搜索失败：" + "；".join(errors))
    return out


def _github_result(url: str, title: str, text: str) -> dict:
    """构造与 read_url 同形状的 GitHub API 读取结果。输入 URL/标题/正文；输出 dict。"""
    text = re.sub(r"[ \t]+\n", "\n", str(text or "")).strip()
    if len(text) < 40:
        raise ReadError(f"GitHub API 返回正文过短（{len(text)} 字）")
    return {
        "status": "ok",
        "via": "github_api",
        "chars": len(text),
        "title": clean_text(title),
        "excerpt": clean_text(text[:600]),
        "error": None,
    }


def _github_content_text(url: str) -> str:
    """从 GitHub contents/readme JSON（base64 content）解出文本。输入 API URL；输出文本。

    为什么不用 Accept: raw 拿 302 到 raw.githubusercontent：裸 urllib 跟随跨域重定向时
    Authorization 处理不可靠，且 raw.githubusercontent 直连常被墙；JSON + base64 一步到位。
    """
    data = http_get_any_json(url, headers=_github_headers())
    if not isinstance(data, dict) or not isinstance(data.get("content"), str):
        raise ReadError("GitHub contents 接口返回异常")
    if data.get("encoding") == "base64":
        return base64.b64decode(data["content"]).decode("utf-8", errors="replace")
    return str(data.get("content") or "")


def read_github(url: str) -> dict:
    """用 GitHub REST API 直接读仓库 README / Issue/PR / 代码文件，替代抓 HTML 页面。

    输入：github.com 链接；输出：与 read_url 同形状；不可识别的链接抛 ReadError 让上层回落 web_fetch。
    """
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    if host not in ("github.com", "www.github.com"):
        raise ReadError(f"不是 github.com 链接：{url}")
    parts = [p for p in parsed.path.split("/") if p]
    if len(parts) < 2:
        raise ReadError(f"无法识别的 GitHub 链接：{url}")
    owner, repo = parts[0], parts[1]
    # owner/repo 必须是普通 GitHub 名称；拒绝 . / .. / 斜杠编码，避免拼进 API 路径后穿越到别的端点
    for name in (owner, repo):
        if name in (".", "..") or not re.fullmatch(r"[A-Za-z0-9_.-]+", name):
            raise ReadError(f"非法的 GitHub 仓库名：{url}")
    api = "https://api.github.com"
    # Issue / PR
    if len(parts) >= 4 and parts[2] in ("issues", "pull") and parts[3].isdigit():
        number = parts[3]
        issue = http_get_any_json(f"{api}/repos/{owner}/{repo}/issues/{number}", headers=_github_headers())
        if not isinstance(issue, dict):
            raise ReadError("GitHub issue 接口返回异常")
        bits = [
            f"# {issue.get('title') or ''}",
            f"状态：{issue.get('state') or '?'} ｜ 作者：{(issue.get('user') or {}).get('login') or '?'} ｜ 更新时间：{issue.get('updated_at') or '?'}",
            "",
            str(issue.get("body") or ""),
        ]
        try:
            comments = http_get_any_json(
                f"{api}/repos/{owner}/{repo}/issues/{number}/comments?per_page=5",
                headers=_github_headers(),
            )
            if isinstance(comments, list) and comments:
                bits.append("\n## 评论")
                for c in comments[:5]:
                    if isinstance(c, dict):
                        bits.append(f"- {(c.get('user') or {}).get('login') or '?'}：{clean_text(c.get('body') or '')[:500]}")
        except Exception:  # noqa: BLE001 - 评论拿不到不影响正文
            pass
        return _github_result(url, f"{owner}/{repo} #{number} {issue.get('title') or ''}", "\n".join(bits))
    # 代码文件 /blob/<ref>/<path>
    if len(parts) >= 5 and parts[2] == "blob":
        ref = parts[3]
        raw_segs = parts[4:]
        # 路径逐段校验：解码后不允许空段、. 或 ..（URL 编码的 %2e%2e 也要拦住），再逐段安全编码
        decoded = [urllib.parse.unquote(seg) for seg in raw_segs]
        if any(seg in ("", ".", "..") or "/" in seg or "\\" in seg for seg in decoded):
            raise ReadError(f"非法的 GitHub 文件路径：{url}")
        safe_path = "/".join(urllib.parse.quote(seg, safe="") for seg in raw_segs)
        raw = _github_content_text(
            f"{api}/repos/{owner}/{repo}/contents/{safe_path}?ref={urllib.parse.quote(ref, safe='')}"
        )
        return _github_result(url, f"{owner}/{repo}: {'/'.join(decoded)}", raw)
    # 仓库主页：描述 + README
    if len(parts) == 2:
        info = http_get_any_json(f"{api}/repos/{owner}/{repo}", headers=_github_headers())
        readme = ""
        try:
            readme = _github_content_text(f"{api}/repos/{owner}/{repo}/readme")
        except Exception:  # noqa: BLE001 - 没 README 的仓库也能返回描述
            readme = ""
        if not isinstance(info, dict):
            raise ReadError("GitHub repo 接口返回异常")
        desc = clean_text(info.get("description") or "")
        topics = ", ".join(info.get("topics") or []) if isinstance(info.get("topics"), list) else ""
        head = [
            f"# {info.get('full_name') or f'{owner}/{repo}'}",
            f"语言：{info.get('language') or '—'} ｜ Star：{info.get('stargazers_count', 0)} ｜ Fork：{info.get('forks_count', 0)} ｜ 更新：{info.get('updated_at') or '—'}",
        ]
        if desc:
            head.append(desc)
        if topics:
            head.append(f"Topics：{topics}")
        text = "\n".join(head) + (f"\n\n## README\n{readme}" if readme else "")
        return _github_result(url, str(info.get("full_name") or f"{owner}/{repo}"), text)
    raise ReadError(f"暂不支持用 GitHub API 读取该链接：{url}")


def _search_github_full(query: str, limit: int) -> list[dict]:
    """生产入口：GitHub 搜索带 token 时自动包含代码搜索。"""
    return search_github(query, limit, include_code=True)

def _xml_text(block: str, tag: str) -> str:
    """从 Atom XML 片段里取一个标签的文本（去标签、反转义、压空白）。

    输入：XML 片段、标签名；输出：纯文本（缺失时为空串）。
    为什么不用 ElementTree：外部 XML 解析器有 XXE / billion-laughs 风险，而本机 venv 没装
    defusedxml；arXiv Atom 结构稳定，用正则取字段足够且不引入 XML 解析攻击面。
    """
    match = re.search(rf"<{tag}\b[^>]*>(.*?)</{tag}>", block, re.S | re.I)
    if not match:
        return ""
    return re.sub(r"\s+", " ", html.unescape(_TAG_RE.sub(" ", match.group(1)))).strip()


def _atom_link(block: str) -> str:
    """从 arXiv Atom 条目里取可点击链接：优先 <link rel="alternate" href="...">，退回 <id>。

    输入：单个 <entry> XML 片段；输出：URL 字符串（找不到为空串）。
    为什么不能直接用 _xml_text(block, 'link')：Atom 的 <link> 是自闭合标签带 href 属性，没有文本。
    """
    for tag in re.findall(r"<link\b[^>]*>", block, re.I):
        href_match = re.search(r'href\s*=\s*"([^"]+)"', tag, re.I)
        if not href_match:
            continue
        if re.search(r'rel\s*=\s*"alternate"', tag, re.I) or "arxiv.org/abs/" in href_match.group(1):
            return html.unescape(href_match.group(1)).strip()
    return _xml_text(block, "id")


def search_arxiv(query: str, limit: int, get_text=http_get_text) -> list[dict]:
    """arXiv 论文搜索（Atom XML API，免 key）。

    输入：关键词、条数、可注入文本 GET；输出：候选列表。
    为什么不用 JSON：arXiv 官方查询接口只返回 Atom XML；用正则取字段，不引入 XML 解析器。
    """
    # 清洗 arXiv 查询语法字符与布尔运算符，避免用户输入被解析成字段限定或 400。
    term = re.sub(r'["\':+()\[\]{}^~]', " ", str(query or ""))
    term = re.sub(r"\b(?:AND|OR|ANDNOT|NOT)\b", " ", term)
    term = re.sub(r"\s+", " ", term).strip()
    if not term:
        return []
    url = "https://export.arxiv.org/api/query?" + urllib.parse.urlencode(
        {"search_query": f'all:"{term}"', "start": 0, "max_results": max(1, min(int(limit), 100)), "sortBy": "relevance"}
    )
    raw = get_text(url)
    if "<feed" not in raw and "<entry" not in raw:
        raise AdapterError(f"arXiv 返回不是 Atom XML：{raw[:200]}")
    out: list[dict] = []
    for block in re.findall(r"<entry\b.*?</entry>", raw, re.S | re.I):
        title = _xml_text(block, "title")
        link = _atom_link(block)
        summary = _xml_text(block, "summary")
        authors = [
            re.sub(r"\s+", " ", html.unescape(_TAG_RE.sub(" ", name))).strip()
            for name in re.findall(r"<(?:a:)?name\b[^>]*>(.*?)</(?:a:)?name>", block, re.S | re.I)
        ]
        author = ", ".join(x for x in authors if x) or None
        if not title or not link:
            continue
        out.append(_normalize(title, link, author, summary[:300]))
        if len(out) >= limit:
            break
    return out


def search_polymarket(query: str, limit: int, get_json=http_get_json) -> list[dict]:
    """Polymarket 预测市场搜索（Gamma public-search，免 key）。

    输入：关键词、条数、可注入 JSON GET；输出：候选列表。
    为什么映射到 /event/<slug>：搜索结果给的是事件对象，统一用网页可打开的 event 链接。
    """
    url = "https://gamma-api.polymarket.com/public-search?" + urllib.parse.urlencode(
        {"q": query, "limit_per_type": limit}
    )
    data = get_json(url)
    events = data.get("events", []) if isinstance(data, dict) else []
    out: list[dict] = []
    for item in events or []:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or "")
        slug = str(item.get("slug") or "")
        if not title or not slug:
            continue
        snippet = strip_html(item.get("description") or "")[:300]
        # 与其他适配器一致：public-search 在词不命中时可能回一批无关事件，按查询词过滤。
        if not matches_query(query, title, snippet):
            continue
        out.append(_normalize(title, f"https://polymarket.com/event/{slug}", None, snippet))
        if len(out) >= limit:
            break
    return out


# 平台适配器注册表：search.adapter 字符串 → 函数(query, limit) -> list[dict]。
_API_ADAPTERS = {
    "coolapk_youke": search_coolapk,
    "hackernews": search_hackernews,
    "stackexchange": search_stackexchange,
    "level1techs": search_level1techs,
    "juejin": search_juejin,
    "github": _search_github_full,
    "arxiv": search_arxiv,
    "polymarket": search_polymarket,
}


def search_platform(
    platform: dict,
    query: str,
    limit: int,
    hub: HubClient,
    *,
    method: str | None = None,
    adapter_name: str | None = None,
) -> list[dict]:
    """按平台配置或显式步骤执行搜索。

    输入：平台 dict、关键词、条数、HubClient；可选 method / adapter_name 覆盖平台默认配置
         （超聚合的 actions 工具链会传入具体步骤，而不是只看 platform.search）。
    输出：候选列表。
    分发三种已有 method：site（8787 web_search + 域名过滤）、api（公开接口）、
    browser（这里只负责报错，实际由 engine 调浏览器函数，避免 adapter 层反向依赖 browser 模块）。
    """
    search_cfg = platform.get("search") or {}
    chosen_method = method if method is not None else search_cfg.get("method")
    if chosen_method == "site":
        return search_site_via_hub(hub, query, list(platform.get("domains") or []), limit)
    if chosen_method == "api":
        name = str(
            adapter_name if adapter_name is not None else search_cfg.get("adapter") or ""
        )
        adapter = _API_ADAPTERS.get(name)
        if adapter is None:
            raise AdapterError(f"平台 {platform.get('id')} 配置了未知适配器：{name}")
        return adapter(query, limit)
    if chosen_method == "browser":
        raise AdapterError("该平台需要浏览器搜索；请由 engine 走浏览器函数")
    raise AdapterError(f"平台 {platform.get('id')} 的 search.method 未知：{chosen_method}")


def read_url(platform: dict, url: str, hub: HubClient) -> dict:
    """读取一条结果的正文（M1 只用 8787 web_fetch）。

    输入：平台 dict、URL、HubClient。
    输出：{status:"ok", via:"web_fetch", chars, title, excerpt}；失败抛 ReadError/HubError。
    为什么先查域名再抓：防止搜索结果把域外链接混进来后还去读它（违反作用域锁定）。
    """
    domains = list(platform.get("domains") or [])
    if not host_in_scope(url, domains):
        raise ReadError(f"URL 不在平台 {platform.get('id')} 的域名范围内：{url}")
    # GitHub：优先走 REST API 直接读 README/Issue/代码（不抓网页、结果更准）；不支持或失败再回落 web_fetch
    if platform.get("id") == "github":
        try:
            return read_github(url)
        except Exception:  # noqa: BLE001 - API 读取失败时保持原有 web_fetch→浏览器兜底链路
            pass
    page = hub.fetch(url)
    # 作用域锁定的第二道门：hub.fetch 会跟随重定向，最终落点可能跑到域外/内网；
    # 必须用响应里的最终 URL 再校验一次，否则 302 可绕过域名范围检查。
    # SSRF 说明：8787 网关 fetchPage 每一跳都先 assertSafeUrl（私有/回环/链路本地拒绝）
    # 并用 guardedLookup 防 DNS rebinding 后才发请求，重定向本身也是 manual 逐跳校验；
    # 这里再校验最终 URL 是第二道门，不是唯一防线。
    final_url = str(page.get("url") or url)
    if not host_in_scope(final_url, domains):
        raise ReadError(f"重定向后的 URL 不在平台 {platform.get('id')} 的域名范围内：{final_url}")
    text = re.sub(r"[ \t]+\n", "\n", str(page.get("text") or "")).strip()
    # 被拦截页有时也会返回 200 和一串文案：HARD 特征词任意长度都算拦截；
    # LOGIN 特征词只在正文过短时才算（远景正常帖子页里也带「请 登录 后使用快捷导航」）。
    for pattern in HARD_BLOCK_PATTERNS:
        if pattern in text:
            raise ReadError(f"页面被拦截（命中「{pattern}」）")
    if len(text) < MIN_READ_CHARS:
        for pattern in LOGIN_WALL_PATTERNS:
            if pattern in text:
                raise ReadError(f"页面被拦截（命中「{pattern}」）")
        raise ReadError(f"正文过短（{len(text)} 字，疑似被拦截或无正文）")
    return {
        "status": "ok",
        "via": "web_fetch",
        "chars": len(text),
        "title": clean_text(page.get("title")),
        "excerpt": clean_text(text[:800]),
        # 固定带上 error 键：MCP 的 outputSchema 要求 error: string|null，缺键会被判输出校验失败。
        "error": None,
    }

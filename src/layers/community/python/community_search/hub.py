# -*- coding: utf-8 -*-
"""本机 8787 Super Search（原 WebSearch Hub）的 HTTP 客户端。

做什么：用标准库 urllib 调 8787 的 /api/search 和 /api/fetch。
输入：查询词 / URL。
输出：解析后的 JSON dict；任何通信/HTTP/解析错误统一抛 HubError。
为什么不用 MCP 协议：8787 已经暴露了同一套引擎的 HTTP 路由（/api/search、/api/fetch），
    比在 Python 里实现 Streamable HTTP 的 MCP 握手简单可靠；也满足“搜索只走 8787”。
为什么只用标准库：少一个依赖，venv 里只需要 youke 和 pytest。
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request


class HubError(RuntimeError):
    """与 8787 通信失败或返回格式不对。"""


class HubClient:
    """8787 Super Search 的客户端。输入：base_url、超时；输出：搜索结果/抓取结果 dict。"""

    def __init__(self, base_url: str = "http://127.0.0.1:8787", timeout_s: int = 90):
        # 末尾斜杠去掉，拼 /api/... 时不会出现双斜杠。
        self.base_url = base_url.rstrip("/")
        self.timeout_s = timeout_s

    def _post(self, path: str, payload: dict) -> dict:
        """向 8787 发 JSON POST 并解析响应。

        输入：路径（/api/search 或 /api/fetch）、请求体 dict。
        输出：响应 JSON dict；失败抛 HubError（带 HTTP 状态码和响应体前 300 字）。
        """
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            self.base_url + path,
            data=body,
            headers={"Content-Type": "application/json; charset=utf-8"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_s) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            # 8787 的错误信息一般放在 JSON/文本 body 里，尽量带出来方便排查。
            detail = ""
            try:
                detail = exc.read().decode("utf-8", errors="replace")
            except Exception:  # noqa: BLE001 - 读错误体本身失败时不再掩盖原始错误
                detail = ""
            raise HubError(f"8787 {path} HTTP {exc.code}：{detail[:300]}") from exc
        except Exception as exc:  # noqa: BLE001 - 连接拒绝/超时都归为 HubError
            raise HubError(f"8787 {path} 请求失败：{type(exc).__name__}: {exc}") from exc
        try:
            data = json.loads(raw)
        except ValueError as exc:
            raise HubError(f"8787 {path} 返回不是合法 JSON：{raw[:300]}") from exc
        if not isinstance(data, dict):
            raise HubError(f"8787 {path} 返回不是 JSON 对象")
        return data

    def search(self, query: str, max_results: int = 10) -> dict:
        """调用 8787 多引擎搜索。

        输入：完整查询词（含 site: 限定）、最大条数。
        输出：含 results 数组的响应 dict；缺 results 视作失败。
        """
        data = self._post("/api/search", {"query": query, "max_results": max_results})
        if not isinstance(data.get("results"), list):
            raise HubError("8787 /api/search 响应缺少 results 数组")
        return data

    def fetch(self, url: str) -> dict:
        """调用 8787 抓取网页正文。

        输入：URL。
        输出：含 url/title/text/links/via 的 dict；缺 text 视作失败。
        """
        data = self._post("/api/fetch", {"url": url})
        if not isinstance(data.get("text"), str):
            raise HubError("8787 /api/fetch 响应缺少 text 字段")
        return data

# -*- coding: utf-8 -*-
"""HTTP 层：统一 UA、Cookie、重试、限速、JSON 解析。

所有 adapter 都通过 HttpClient 说话，不要在 adapter 里直接 requests.get，
这样换代理 / 加日志 / 打限速都只改这一个文件。
"""
from __future__ import annotations

import random
import threading
import time
from typing import Any, Dict, Optional

import requests
from urllib.parse import urlparse

DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

MOBILE_UA = (
    "Mozilla/5.0 (Linux; Android 13; M2012K11AC Build/TKQ1.220829.002) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
)


class HttpError(RuntimeError):
    """非 2xx、JSON 解析失败、或网络层失败。

    status 为 None 表示压根没拿到响应（超时 / DNS / 连接被拒）——
    调用方可以据此区分「对方服务器的问题」和「我这边的网络问题」。
    """

    def __init__(self, msg: str, status: Optional[int] = None, body: str = ""):
        super().__init__(msg)
        self.status = status
        self.body = body

    @property
    def is_network(self) -> bool:
        return self.status is None

    @property
    def is_rate_limited(self) -> bool:
        return self.status in (429, 503)


class HttpClient:
    """一个带重试和限速的 requests.Session 包装。

    Parameters
    ----------
    timeout : 单次请求超时（秒）
    retries : 网络错误重试次数（只重试连接类错误和 5xx）
    delay   : 每次请求之间的最小间隔（秒），防止被风控
    proxy   : 例如 "http://127.0.0.1:7890"
    """

    def __init__(
        self,
        timeout: float = 20.0,
        retries: int = 2,
        delay: float = 0.0,
        proxy: Optional[str] = None,
        user_agent: str = DEFAULT_UA,
        backoff: float = 1.0,
    ):
        self.timeout = timeout
        self.retries = retries
        self.delay = delay
        self.backoff = backoff
        self._session = requests.Session()
        self._session.headers.update(
            {
                "User-Agent": user_agent,
                "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            }
        )
        if proxy:
            self._session.proxies.update({"http": proxy, "https": proxy})
        self._last_at = 0.0
        # 按 host 隔离的默认头：适配器多平台共享一个 HttpClient 时互不污染
        self._host_headers: Dict[str, Dict[str, str]] = {}
        # 一个 HttpClient 常被多线程共享（demo_multi 就是这么用的）。
        # requests.Session 本身线程安全性没有承诺，限速状态更是共享变量，
        # 所以用一个锁把「等间隔 + 发请求」整体串起来：慢一点，但不会串包。
        self._lock = threading.RLock()

    # ------------------------------------------------------------------ cookie
    @property
    def cookies(self) -> requests.cookies.RequestsCookieJar:
        return self._session.cookies

    def set_cookie(self, name: str, value: str, domain: str = "") -> None:
        if domain:
            self._session.cookies.set(name, value, domain=domain)
        else:
            self._session.cookies.set(name, value)

    def set_cookie_string(self, raw: str, domain: str = "") -> int:
        """把一个浏览器复制出来的 "a=1; b=2" 字符串灌进 session。

        返回实际写入的条数。空串返回 0，不抛异常 —— 调用方常把 cookie 当可选参数传。
        """
        n = 0
        for part in (raw or "").split(";"):
            part = part.strip()
            if not part or "=" not in part:
                continue
            k, _, v = part.partition("=")
            k, v = k.strip(), v.strip()
            if not k:
                continue
            self.set_cookie(k, v, domain)
            n += 1
        return n

    def delete_cookie(self, name: str) -> int:
        """按名字删 cookie（所有域），返回删掉的条数。

        共享 HttpClient 时**不要用 cookies.clear()** —— 那会把别的平台刚拿到的
        票据一起抹掉（典型事故：微博换票时清空 jar，同时 B 站正在用的 buvid3 被清，
        于是 B 站的 nav 直接 403）。这里只精确删同名项。
        """
        doomed = [c for c in self._session.cookies if c.name == name]
        for c in doomed:
            try:
                self._session.cookies.clear(c.domain, c.path, c.name)
            except KeyError:
                pass
        return len(doomed)

    def update_headers(self, headers: Dict[str, str]) -> None:
        """改 session 全局头。

        警告：共享 HttpClient（demo_multi）时这会污染所有适配器 ——
        例如微博把 Referer 写进全局头，B 站的请求带着它直接 403。
        多平台共用时请改用 set_host_headers()。
        """
        self._session.headers.update(headers)

    def set_host_headers(self, host: str, headers: Dict[str, str]) -> None:
        """给某个域名单独设默认请求头（不污染 session 全局头）。

        host 匹配用「后缀匹配」：set_host_headers("bilibili.com", ...)
        对 api.bilibili.com 和 www.bilibili.com 都生效。
        请求级 headers 优先级 > host 头 > session 全局头。
        """
        key = host.lower().lstrip(".")
        merged = dict(self._host_headers.get(key, {}))
        merged.update(headers)
        self._host_headers[key] = merged

    def _merge_host_headers(self, url: str, headers: Optional[Dict[str, str]]) -> Optional[Dict[str, str]]:
        """按 URL 的 host 取出对应默认头，与请求级 headers 合并。

        输入：完整 URL、请求级 headers（可为 None）；输出：合并后的 headers 或 None。
        为什么按 key 长度升序：父域（bilibili.com）先铺底，子域（api.bilibili.com）
        后覆盖，保证结果只取决于「谁更具体」而不是注册顺序。
        """
        host = urlparse(url).hostname or ""
        merged: Dict[str, str] = {}
        for key in sorted(self._host_headers, key=len):
            hh = self._host_headers[key]
            if host == key or host.endswith("." + key):
                merged.update(hh)
        if headers:
            merged.update(headers)
        return merged or None

    # ------------------------------------------------------------------ request
    def _send(
        self,
        method: str,
        url: str,
        *,
        params: Optional[Dict[str, Any]] = None,
        data: Optional[Dict[str, Any]] = None,
        json: Optional[Any] = None,
        headers: Optional[Dict[str, str]] = None,
        timeout: Optional[float] = None,
        allow_redirects: bool = True,
    ) -> requests.Response:
        """真正发一次请求，含「最小间隔」节流。

        输入：HTTP 方法、URL、查询/表单/JSON、请求级头、超时、是否跟随重定向；
        输出：requests.Response；网络异常原样抛 requests.RequestException。
        锁只包住这一小段：多线程共享同一个 HttpClient 时不会串包、
        限速也不会被并发绕过；但重试的 sleep 在锁外，不会把别的线程堵死。
        """
        with self._lock:
            if self.delay:
                wait = self.delay - (time.time() - self._last_at)
                if wait > 0:
                    time.sleep(wait + random.uniform(0, self.delay * 0.3))
            try:
                resp = self._session.request(
                    method,
                    url,
                    params=params,
                    data=data,
                    json=json,
                    headers=self._merge_host_headers(url, headers),
                    timeout=timeout or self.timeout,
                    allow_redirects=allow_redirects,
                )
            finally:
                # 失败请求也要记发送时间，否则重试时会绕过 delay 间隔立刻再打。
                self._last_at = time.time()
            return resp

    def request(
        self,
        method: str,
        url: str,
        *,
        params: Optional[Dict[str, Any]] = None,
        data: Optional[Dict[str, Any]] = None,
        json: Optional[Any] = None,
        headers: Optional[Dict[str, str]] = None,
        timeout: Optional[float] = None,
        allow_status: tuple = (200,),
        allow_redirects: bool = True,
    ) -> requests.Response:
        """带重试与状态码校验的请求入口。

        输入：方法、URL、请求参数、请求头、超时、可接受状态码、是否跟随重定向；
        输出：requests.Response；非允许状态码或网络失败抛 HttpError。
        """
        last_exc: Optional[Exception] = None
        for attempt in range(self.retries + 1):
            try:
                resp = self._send(
                    method, url, params=params, data=data, json=json,
                    headers=headers, timeout=timeout,
                    allow_redirects=allow_redirects,
                )
                # 429/503 是「服务端让你慢点」，优先按 Retry-After 睡，其次指数退避
                if resp.status_code in (429, 503) and attempt < self.retries:
                    time.sleep(self._retry_after(resp, attempt))
                    continue
                if resp.status_code >= 500 and attempt < self.retries:
                    time.sleep(self.backoff * (attempt + 1))
                    continue
                if allow_status and resp.status_code not in allow_status:
                    raise HttpError(
                        "HTTP %s %s" % (resp.status_code, url),
                        status=resp.status_code,
                        body=resp.text[:800],
                    )
                return resp
            except HttpError:
                raise
            except requests.RequestException as exc:  # 网络类
                last_exc = exc
                if attempt < self.retries:
                    time.sleep(0.8 * (attempt + 1))
                    continue
                raise HttpError("request failed: %s" % exc) from exc
        raise HttpError("request failed: %s" % last_exc)

    def _retry_after(self, resp: requests.Response, attempt: int) -> float:
        """读 Retry-After 头（秒数形态），读不到就退回指数退避。上限 30s 防挂死。"""
        raw = (resp.headers.get("Retry-After") or "").strip()
        if raw.isdigit():
            return min(float(raw), 30.0)
        return min(self.backoff * (2 ** attempt), 30.0)

    # ------------------------------------------------------------------ 生命周期
    def close(self) -> None:
        """关掉底层连接池。用完不关会攒 socket，跑批量任务时容易吃满句柄。"""
        try:
            self._session.close()
        except Exception:  # noqa: BLE001
            pass

    def __enter__(self) -> "HttpClient":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    def get(self, url: str, **kw) -> requests.Response:
        return self.request("GET", url, **kw)

    def post(self, url: str, **kw) -> requests.Response:
        return self.request("POST", url, **kw)

    def get_json(self, url: str, **kw) -> Any:
        resp = self.get(url, **kw)
        try:
            return resp.json()
        except ValueError as exc:
            raise HttpError(
                "not json: %s" % url, status=resp.status_code, body=resp.text[:800]
            ) from exc

    def post_json(self, url: str, **kw) -> Any:
        resp = self.post(url, **kw)
        try:
            return resp.json()
        except ValueError as exc:
            raise HttpError(
                "not json: %s" % url, status=resp.status_code, body=resp.text[:800]
            ) from exc

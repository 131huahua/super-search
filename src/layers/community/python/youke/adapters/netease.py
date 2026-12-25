# -*- coding: utf-8 -*-
"""网易云音乐（music.163.com）适配器 —— weapi 双层 AES-128-CBC + 无填充 RSA。

算法出处 / 许可证
----------------
- weapi 加密流程（AES(nonce) -> AES(random16) -> RSA(random16) => encSecKey）
  出处: CharlesPikachu/DecryptLogin, MIT License
        https://github.com/CharlesPikachu/DecryptLogin
        （加密常量与 RSA 公钥同 musicdl/modules/utils/neteaseutils.py，MIT）
- 接口语义
  出处: Binaryify/NeteaseCloudMusicApi, MIT License
        https://github.com/Binaryify/NeteaseCloudMusicApi

常量
----
固定 nonce : 0CoJUm6Qyw8W8jud
IV         : 0102030405060708（两层共用）
RSA pubkey : e = 010001
RSA modulus: 00e0b509f6...b0a22b8e7（前端 core.js 值）

依赖: requests + pycryptodome
      pip install pycryptodome -i https://mirrors.aliyun.com/pypi/simple/

实测（2025-11，未登录）：
  ✅ /weapi/cloudsearch/get/web   weapi 加密搜索可用
  ✅ /api/search/get              明文兜底同样可用（weapi 不可用时自动回落）
  ✅ /song/media/outer/url?id=X.mp3  302 到 m*.music.126.net 直链
     · fee=0/8 的曲子能拿到直链；fee=1（VIP）会 302 到 /404，此时返回 None
"""
from __future__ import annotations

import base64
import binascii
import json
import os
import random
import string
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

from ..core.base import BaseAdapter, Item, SearchPage
from ..core.registry import register

try:
    from Crypto.Cipher import AES

    _HAS_CRYPTO = True
except Exception:  # pragma: no cover
    _HAS_CRYPTO = False

NONCE = b"0CoJUm6Qyw8W8jud"
IV = b"0102030405060708"
PUBKEY = "010001"
MODULUS = (
    "00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab1"
    "7a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870"
    "114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97d"
    "def52741d546b8e289dc6935b3ece0462db0a22b8e7"
)

WEAPI_SEARCH = "https://music.163.com/weapi/cloudsearch/get/web"
PLAIN_SEARCH = "https://music.163.com/api/search/get"
OUTER = "https://music.163.com/song/media/outer/url?id=%s.mp3"
SONG_DETAIL = "https://music.163.com/api/song/detail"
SONG_PAGE = "https://music.163.com/#/song?id=%s"


def _pad(text: bytes) -> bytes:
    n = 16 - len(text) % 16
    return text + bytes([n]) * n


def _aes(text: bytes, key: bytes) -> str:
    return base64.b64encode(AES.new(key, AES.MODE_CBC, IV).encrypt(_pad(text))).decode()


def _rsa(text: str, pubkey: str = PUBKEY, modulus: str = MODULUS) -> str:
    """无填充 RSA：text 反转后当大端整数做 m^e mod n。"""
    rs = pow(int(binascii.hexlify(text[::-1].encode()), 16), int(pubkey, 16), int(modulus, 16))
    return format(rs, "x").zfill(256)


def weapi_encrypt(payload: Dict[str, Any]) -> Dict[str, str]:
    """-> {"params": ..., "encSecKey": ...}"""
    if not _HAS_CRYPTO:
        raise RuntimeError(
            "pycryptodome 缺失：pip install pycryptodome -i https://mirrors.aliyun.com/pypi/simple/"
        )
    text = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode()
    secret = "".join(random.choice(string.ascii_letters + string.digits) for _ in range(16))
    params = _aes(_aes(text, NONCE).encode(), secret.encode())
    return {"params": params, "encSecKey": _rsa(secret)}


def _fmt_dur(ms: Optional[int]) -> str:
    if not ms:
        return ""
    return "%02d:%02d" % (ms // 60000, (ms // 1000) % 60)


@register
class NeteaseAdapter(BaseAdapter):
    name = "netease"
    aliases = ("网易云", "网易云音乐", "music.163.com")
    home = "https://music.163.com/"
    needs_login = False
    note = "weapi 双层 AES+RSA（移植 DecryptLogin, MIT）；搜索免登录，播放直链仅 fee 0/8 可用"

    def __init__(self, http: Optional[Any] = None, cookie: str = "", **opts: Any):
        super().__init__(http=http, cookie=cookie, **opts)
        self.http.set_host_headers(
            "music.163.com",
            {
                "Referer": "https://music.163.com/",
                "Origin": "https://music.163.com",
                "Accept": "*/*",
            }
        )
        if cookie:
            # 按域写入 cookie jar；全局 Cookie 头会污染共享 HttpClient 的其它平台
            self.http.set_cookie_string(cookie, domain="music.163.com")
        self.use_weapi = opts.get("use_weapi", True) and _HAS_CRYPTO
        for k, v in (
            ("os", "pc"),
            ("appver", "8.9.70"),
            ("channel", "netease"),
            ("NMTID", os.urandom(8).hex()),
        ):
            if not self.http.cookies.get(k):
                self.http.set_cookie(k, v, domain="music.163.com")

    # ---------------------------------------------------------- 归一化
    @staticmethod
    def _norm(s: Dict[str, Any]) -> Dict[str, Any]:
        artists = s.get("artists") or s.get("ar") or []
        album = s.get("album") or s.get("al") or {}
        dur = s.get("duration") or s.get("dt") or 0
        return {
            "id": s.get("id"),
            "name": s.get("name") or "",
            "artists": [a.get("name") for a in artists if a.get("name")],
            "artist_ids": [a.get("id") for a in artists],
            "album": album.get("name") or "",
            "album_id": album.get("id"),
            "duration_ms": dur,
            "duration": _fmt_dur(dur),
            "fee": s.get("fee"),
            "alias": s.get("alias") or s.get("alia") or [],
            "pic": album.get("picUrl") or "",
        }

    # ---------------------------------------------------------- search
    def search(self, keyword: str, page: int = 1, **kw: Any) -> SearchPage:
        """搜索单曲。kw: limit（默认 30）、type（1 单曲 / 10 专辑 / 1000 歌单）。"""
        limit = int(kw.get("limit") or 30)
        type_ = int(kw.get("type") or 1)
        offset = (page - 1) * limit
        raw: Dict[str, Any] = {}
        songs: List[Dict[str, Any]] = []
        if self.use_weapi:
            try:
                data = weapi_encrypt(
                    {
                        "s": keyword,
                        "type": type_,
                        "limit": limit,
                        "offset": offset,
                        "total": "true",
                        "csrf_token": "",
                    }
                )
                js = self.http.post_json(WEAPI_SEARCH, data=data)
                if js.get("code") == 200:
                    raw = js
                    songs = (js.get("result") or {}).get("songs") or []
            except Exception:
                songs = []
        if not songs:  # 明文回落
            js = self.http.get_json(
                PLAIN_SEARCH,
                params={"s": keyword, "type": type_, "limit": limit, "offset": offset},
            )
            if js.get("code") != 200:
                raise RuntimeError(
                    "netease search failed: code=%s msg=%s" % (js.get("code"), js.get("msg"))
                )
            raw = js
            songs = (js.get("result") or {}).get("songs") or []

        items: List[Item] = []
        for s in songs:
            n = self._norm(s)
            items.append(
                Item(
                    title=n["name"],
                    subtitle="%s · %s · %s" % ("/".join(n["artists"]), n["album"], n["duration"]),
                    url=SONG_PAGE % n["id"] if n["id"] else "",
                    image=n["pic"],
                    author="/".join(n["artists"]),
                    extra={
                        "song_id": n["id"],
                        "album": n["album"],
                        "album_id": n["album_id"],
                        "duration": n["duration"],
                        "duration_ms": n["duration_ms"],
                        "artists": n["artists"],
                        "artist_ids": n["artist_ids"],
                        "fee": n["fee"],
                        "alias": n["alias"],
                    },
                    raw=s,
                )
            )
        total = ((raw.get("result") or {}).get("songCount")) if raw else None
        if total is None:
            total = ((raw.get("result") or {}).get("songs") and None)
        has_more = len(items) >= limit
        if isinstance(total, int):
            has_more = offset + len(items) < total
        return SearchPage(
            items=items,
            page=page,
            has_more=has_more,
            cursor=str(page + 1) if has_more else None,
            total=total if isinstance(total, int) else None,
            raw=raw.get("result") if isinstance(raw.get("result"), dict) else {},
        )

    # ---------------------------------------------------------- detail
    def detail(self, id_: str, **kw: Any) -> Dict[str, Any]:
        """歌曲详情（/api/song/detail 明文）。"""
        sid = int(str(id_).strip())
        # 注意：/api/song/detail 的 ids 必须是纯整数数组 json（[123]），
        # 传 [{"id":123}]（/api/v3/song/detail 的 c 参数格式）会返回 code=400
        js = self.http.get_json(
            SONG_DETAIL, params={"ids": json.dumps([sid]), "id": sid}
        )
        songs = js.get("songs") or []
        out: Dict[str, Any] = {"id": sid, "found": bool(songs), "raw": js}
        if songs:
            info = self._norm(songs[0])
            # 以调用方请求的 id 为准：异常响应若带错 id，不能悄悄改写返回对象。
            info["id"] = sid
            out.update(info)
            out["url"] = SONG_PAGE % sid
            out["play_url"] = self.song_url(sid)
        return out

    # ---------------------------------------------------------- 直链
    def song_url(self, song_id: Any, **kw: Any) -> Optional[str]:
        """outer/url 302 直链。VIP(fee=1) 会跳 /404 -> 返回 None。

        输入：歌曲 id；输出：仅当跳转到 *.music.126.net 的 http(s) 直链，否则 None。
        为什么走 HttpClient.request 而不是直接 _session.get：统一拿限速/重试/代理，
        并校验 Location 主机，避免上游异常跳转被下游当成合法直链继续跟（SSRF/开放跳转面）。
        """
        url = OUTER % song_id
        # 不跟随跳转，直接读 Location（/404 表示该曲目不对外开放）
        try:
            resp = self.http.request(
                "GET", url,
                timeout=self.http.timeout,
                allow_redirects=False,
                allow_status=(200, 301, 302, 404),
            )
        except Exception:
            return None
        loc = resp.headers.get("Location") or ""
        if resp.status_code in (301, 302) and loc and "/404" not in loc:
            parsed = urlparse(loc)
            host = (parsed.hostname or "").lower()
            if parsed.scheme in ("http", "https") and (
                host == "music.126.net" or host.endswith(".music.126.net")
            ):
                return loc
        return None

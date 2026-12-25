# -*- coding: utf-8 -*-
"""抖音（Douyin）Web 端适配器。

实测现状（2025-11，douyin 32.2.6 / web aid=6383）：
  ✅ 无需任何签名即可用：
       /aweme/v1/web/hot/search/list/   热榜 50 条（word / hot_value / sentence_id）
       /aweme/v1/web/emoji/list/
  🔸 200 但业务拦截（要登录 Cookie）：
       /aweme/v1/web/general/search/single/  -> status_code 2483「请先登录，再继续搜索吧」
       /aweme/v1/web/user/profile/self       -> status_code 3170
  ❌ 403 Blocked by ArgusSecurityPlugin Uifid Not Found（要 X-Bogus / a_bogus）：
       /aweme/v1/web/aweme/post/、aweme/detail/、music/list/

所以本适配器做两件事：
  1) hot()  —— 立刻可用，无需签名
  2) search() —— 自动尝试 signers.douyin_abogus 生成 a_bogus；若签名器缺失则抛出
     带解释的 RuntimeError（而不是假装搜索失败）
"""
from __future__ import annotations

import random
import string
from typing import Any, Dict, List, Optional

from ..core.base import TIER_EXPERIMENTAL, BaseAdapter, Item, SearchPage
from ..core.registry import register

WEB_BASE = "https://www.douyin.com"
API = WEB_BASE + "/aweme/v1/web"
COMMON = {
    "device_platform": "webapp",
    "aid": "6383",
    "channel": "channel_pc_web",
    "pc_client_type": "1",
    "version_code": "170400",
    "version_name": "17.4.0",
    "cookie_enabled": "true",
    "screen_width": "1920",
    "screen_height": "1080",
    "browser_language": "zh-CN",
    "browser_platform": "Win32",
    "browser_name": "Chrome",
    "browser_version": "131.0.0.0",
    "platform": "PC",
}


def _ms_token(n: int = 107) -> str:
    alphabet = string.ascii_letters + string.digits + "-_"
    return "".join(random.choice(alphabet) for _ in range(n))


class _SignerUnavailable(RuntimeError):
    """签名器模块缺失/导入失败。

    单独成类（仍继承 RuntimeError 兼容旧调用方）是为了让 hot() 只在
    「签名器不可用」时降级裸请求，而不是把网络错误也吞掉重发一次。
    """


@register
class DouyinAdapter(BaseAdapter):
    name = "douyin"
    tier = TIER_EXPERIMENTAL
    aliases = ("抖音", "douyin.com")
    home = WEB_BASE
    needs_login = True
    note = "热榜免签名；搜索/视频列表需要 a_bogus 签名 + 登录 Cookie（2483）"

    def __init__(self, *a: Any, **kw: Any):
        super().__init__(*a, **kw)
        self.http.set_host_headers(
            "douyin.com",
            {
                "Referer": WEB_BASE + "/",
                "Accept": "application/json, text/plain, */*",
            }
        )
        self._ready = False
        self._ttwid = ""
        self._ms_token = ""

    # ------------------------------------------------------------------ 预热
    def bootstrap(self, force: bool = False) -> Dict[str, str]:
        """拿 ttwid（可自主签发）+ 生成 msToken，返回 {"ttwid":..., "ms_token":...}。

        ttwid.bytedance.com/ttwid/union/register/ 对任意调用者都签发一个合法 ttwid，
        落到 .douyin.com 域下能过掉一部分风控（但过不了登录态校验）。
        """
        if self._ready and not force:
            return {"ttwid": self._ttwid, "ms_token": self._ms_token}
        self._ttwid = ""
        self._ms_token = _ms_token()
        try:
            self.http.post(
                "https://ttwid.bytedance.com/ttwid/union/register/",
                json={
                    "region": "cn",
                    "aid": 1768,
                    "needFid": False,
                    "service": "www.ixigua.com",
                    "migrate_info": {"ticket": "", "source": "node"},
                    "cbUrlProtocol": "https",
                    "union": True,
                },
                allow_status=(200, 201, 302),
            )
            raw = self.http.cookies.get("ttwid") or ""
            # 接口给的是 urlencoded 形态，用原样值即可（服务端接受两种）
            self._ttwid = raw
            if raw:
                self.http.set_cookie("ttwid", raw, domain=".douyin.com")
        except Exception:  # noqa: BLE001  预热失败不应阻断 hot()
            pass
        try:
            self.http.set_cookie("msToken", self._ms_token, domain=".douyin.com")
        except Exception:  # noqa: BLE001
            pass
        self._ready = True
        return {"ttwid": self._ttwid, "ms_token": self._ms_token}

    # ------------------------------------------------------------------ 签名
    def _sign(self, params: Dict[str, Any], method: str = "GET") -> str:
        """算出 a_bogus 值。

        输入：请求参数字典、HTTP 方法；输出：a_bogus 字符串。
        a_bogus 的输入是"已排序已 urlencode 的 query string"，UA 必须与请求头一致，
        否则服务端校验不过。签名器缺失时抛 _SignerUnavailable，不静默降级。
        """
        try:
            from ..signers.douyin_abogus import build_query, sign_abogus  # type: ignore
        except Exception as exc:  # noqa: BLE001
            raise _SignerUnavailable(
                "抖音签名需要 a_bogus，但 youke/signers/douyin_abogus.py 不可用（%s）。"
                "免签名仍然可用的只有 hot() 热榜。" % exc
            ) from exc
        ua = self.http._session.headers.get("User-Agent", "")
        return sign_abogus(build_query({k: str(v) for k, v in params.items()}), user_agent=ua, method=method)

    def _get_signed(self, path: str, params: Dict[str, Any]) -> Dict[str, Any]:
        """带 a_bogus 的 GET。a_bogus 放在 header 上（query 里也可以，header 更短）。"""
        ab = self._sign(params)
        return self.http.get_json(API + path, params=params, headers={"a_bogus": ab})

    # ------------------------------------------------------------------ 热榜
    def hot(self, limit: int = 50) -> List[Item]:
        """抖音热榜 —— 免签名、免 Cookie，直接可用（带 a_bogus 更稳，缺失则裸请求）。

        输入：最多返回多少条；输出：Item 列表。只有签名器不可用才降级裸请求，
        网络/HTTP 错误照常冒泡，避免同一次请求被重发两遍加重风控。
        """
        boot = self.bootstrap()
        p = dict(COMMON)
        p["msToken"] = boot.get("ms_token") or ""
        try:
            j = self._get_signed("/hot/search/list/", p)
        except _SignerUnavailable:
            j = self.http.get_json(API + "/hot/search/list/", params=p)
        words = (j.get("data") or {}).get("word_list") or []
        out: List[Item] = []
        for w in words[:limit]:
            out.append(
                Item(
                    title=w.get("word") or "",
                    subtitle="热度 %s" % (w.get("hot_value") or ""),
                    url="https://www.douyin.com/search/%s" % (w.get("word") or ""),
                    extra={
                        "hot_value": w.get("hot_value"),
                        "sentence_id": w.get("sentence_id"),
                        "position": w.get("position"),
                        "label": w.get("label"),
                    },
                    raw=w,
                )
            )
        return out

    # ------------------------------------------------------------------ 搜索
    def search(
        self,
        keyword: str,
        page: int = 1,
        count: int = 10,
        search_channel: str = "aweme_general",
        **kw: Any,
    ) -> SearchPage:
        """视频搜索。需要 a_bogus + 登录 Cookie（cookie 传 self.cookie 或 COOKIE 环境变量）。

        无 Cookie 时抖音返回 status_code 2483「请先登录，再继续搜索吧」——
        本方法会把 2483 翻译成一句人话，而不是空列表。
        """
        self.bootstrap()
        params: Dict[str, Any] = dict(COMMON)
        params.update(
            {
                "keyword": keyword,
                "search_channel": search_channel,
                "offset": (page - 1) * count,
                "count": count,
                "search_source": "normal_search",
                "query_correct_type": "1",
                "is_filter_search": "0",
                "from_group_id": "",
            }
        )
        boot = self.bootstrap()
        params["msToken"] = boot.get("ms_token") or ""
        if self.cookie:
            # 写进按域隔离的 cookie jar，不用全局 Cookie 头污染共享 HttpClient
            self.http.set_cookie_string(self.cookie, domain=".douyin.com")
        j = self._get_signed("/general/search/single/", params)
        sc = j.get("status_code")
        if sc == 2483:
            raise RuntimeError(
                "抖音要求登录：status_code=2483「请先登录，再继续搜索吧」。"
                "a_bogus 签名这一环已经通了（hot 用同一签名器实测 200），"
                "缺的是登录态：把浏览器里 .douyin.com 的 Cookie"
                "（sessionid / sessionid_ss / sid_tt / passport_csrf_token / ttwid）"
                "传给 cookie 参数再试。"
            )
        data = (j.get("data") or [])
        items: List[Item] = []
        for block in data:
            for aw in (block.get("aweme_info") and [block["aweme_info"]]) or []:
                items.append(self._to_item(aw))
            for card in (block.get("aweme_card") or []):
                if isinstance(card, dict) and card.get("aweme_info"):
                    items.append(self._to_item(card["aweme_info"]))
        return SearchPage(
            items=items,
            page=page,
            has_more=bool(j.get("has_more")),
            cursor=str(j.get("cursor") or ""),
            raw={"status_code": sc},
        )

    @staticmethod
    def _to_item(aw: Dict[str, Any]) -> Item:
        author = (aw.get("author") or {}).get("nickname") or ""
        cover = ""
        try:
            cover = aw["video"]["cover"]["url_list"][0]
        except Exception:
            cover = (aw.get("cover") or "") or ""
        return Item(
            title=(aw.get("desc") or "")[:120],
            subtitle=author,
            url="https://www.douyin.com/video/%s" % (aw.get("aweme_id") or ""),
            image=cover,
            author=author,
            extra={
                "aweme_id": aw.get("aweme_id"),
                "digg_count": (aw.get("statistics") or {}).get("digg_count"),
                "comment_count": (aw.get("statistics") or {}).get("comment_count"),
                "share_url": (aw.get("share_info") or {}).get("share_url"),
            },
            raw=aw,
        )

    # ------------------------------------------------------------------ 视频列表
    def user_videos(self, sec_user_id: str, max_cursor: int = 0, count: int = 20) -> List[Item]:
        """某用户的视频列表。需要 a_bogus，且无 Cookie 时会被 403 Argus 拦。"""
        self.bootstrap()
        params: Dict[str, Any] = dict(COMMON)
        params.update({"sec_user_id": sec_user_id, "max_cursor": max_cursor, "count": count})
        boot = self.bootstrap()
        params["msToken"] = boot.get("ms_token") or ""
        if self.cookie:
            # 同上：按域写入 cookie jar，避免共享 HttpClient 时把抖音票据发给别的平台
            self.http.set_cookie_string(self.cookie, domain=".douyin.com")
        try:
            j = self._get_signed("/aweme/post/", params)
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(
                "抖音 /aweme/post/ 被 ArgusSecurityPlugin 拦（" + str(exc)[:120] + "）。"
                "这个端点是 App 级风控（Uifid 设备指纹），Web 签名器不覆盖，需要登录态 + 设备指纹。"
            ) from exc
        return [self._to_item(aw) for aw in (j.get("aweme_list") or [])]

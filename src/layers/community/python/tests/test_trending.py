# -*- coding: utf-8 -*-
"""热榜与跨平台同频热点合并单测（不联网，全部注入假 JSON）。"""

import pytest

from community_search.registry import RegistryError, load_platforms
from community_search.trending import (
    merge_topics,
    titles_match,
    trending_community,
)


def _fake_fetch(url: str, headers=None):
    """按 URL 分发各热榜接口的假响应；未覆盖的 URL 抛错模拟单源失败。"""
    if "v2ex.com/api/topics/hot.json" in url:
        return [
            {"title": "中国男足获亚运铜牌", "url": "https://www.v2ex.com/t/1", "replies": 50, "node": {"title": "体育"}},
            {"title": "一个普通热帖", "url": "https://www.v2ex.com/t/2", "replies": 10, "node": {"title": "生活"}},
        ]
    if "hn.algolia.com" in url:
        return {
            "hits": [
                {"title": "HN story", "url": "https://hn.example/1", "objectID": "1", "points": 100, "num_comments": 8},
            ]
        }
    if "api.bilibili.com/x/web-interface/popular" in url:
        return {
            "data": {
                "list": [
                    {"title": "U23国足获亚运铜牌", "bvid": "BV1", "stat": {"view": 999}, "owner": {"name": "UP主"}},
                ]
            }
        }
    if "toutiao.com/hot-event" in url:
        return {
            "data": [
                {
                    "Title": "塞尔维亚前总理武切维奇被捕",
                    "Url": "https://www.toutiao.com/trending/1?x=1",
                    "HotValue": "12345",
                    "Label": "热",
                }
            ]
        }
    if "top.baidu.com" in url:
        return {
            "data": {
                "cards": [
                    {"content": [{"content": [{"word": "百度热词", "url": "https://baidu.com/s?wd=x", "isTop": True}]}]}
                ]
            }
        }
    if "douyin.com/aweme" in url:
        return {
            "data": {
                "word_list": [
                    {"word": "塞尔维亚前总理武切维奇被捕", "sentence_id": "99", "hot_value": 888, "position": "-57.1"}
                ]
            }
        }
    raise RuntimeError(f"unexpected url {url}")


def test_trending_collects_six_boards_and_merges_topics():
    """六个热榜源全部解析成功；抖音/头条同一事件合并为跨平台热点。"""
    result = trending_community(limit=5, platforms=load_platforms(), fetch_json=_fake_fetch)
    assert result["scope"] == ["v2ex", "hackernews", "douyin", "bilibili", "toutiao", "baidu"]
    assert result["summary"]["sources_total"] == 6
    assert result["summary"]["sources_with_items"] == 6
    assert result["summary"]["items_total"] == 7
    assert result["sources"]["toutiao"]["items"][0]["url"] == "https://www.toutiao.com/trending/1"
    assert result["sources"]["toutiao"]["items"][0]["hot_value"] == 12345
    assert result["sources"]["baidu"]["items"][0]["rank"] == 1
    assert result["sources"]["douyin"]["items"][0]["url"] == "https://www.douyin.com/hot/99"
    # 抖音 position 是偏移编码（"-57.1"），rank 用接口顺序 index 而不是直接 int(position)
    assert result["sources"]["douyin"]["items"][0]["rank"] == 1

    # 抖音与头条标题完全相同 → 合并为一条平台数 2 的热点
    topics = result["topics"]
    assert len(topics) >= 2
    assert any(
        {m["platform"] for m in t["mentions"]} >= {"douyin", "toutiao"} for t in topics
    )
    # 中文近义标题（中国男足获亚运铜牌 vs U23国足获亚运铜牌）也应合并
    assert any(
        {m["platform"] for m in t["mentions"]} >= {"v2ex", "bilibili"} for t in topics
    )


def test_trending_topic_filter_keeps_matching_items():
    """--trending AI：按主题过滤后只保留命中条目。"""
    result = trending_community(
        limit=5, query="亚运", platforms=load_platforms(), fetch_json=_fake_fetch
    )
    v2ex_titles = [i["title"] for i in result["sources"]["v2ex"]["items"]]
    bili_titles = [i["title"] for i in result["sources"]["bilibili"]["items"]]
    assert v2ex_titles == ["中国男足获亚运铜牌"]
    assert bili_titles == ["U23国足获亚运铜牌"]
    assert result["sources"]["douyin"]["items"] == []


def test_trending_unknown_source_raises_and_single_failure_degrades():
    """未知热榜源报 RegistryError；单个源失败只记在 sources[id].error，其它源照常返回。"""
    platforms = load_platforms()
    with pytest.raises(RegistryError):
        trending_community(platform_ids=["nope"], platforms=platforms, fetch_json=_fake_fetch)

    def flaky_fetch(url, headers=None):
        if "toutiao.com/hot-event" in url:
            raise RuntimeError("toutiao blocked")
        return _fake_fetch(url, headers)

    result = trending_community(limit=3, platforms=platforms, fetch_json=flaky_fetch)
    assert result["sources"]["toutiao"]["ok"] is False
    assert "toutiao blocked" in result["sources"]["toutiao"]["error"]
    assert result["sources"]["v2ex"]["ok"] is True
    assert result["summary"]["sources_with_items"] == 5


def test_titles_match_and_merge_topics_need_two_platforms():
    """纯函数校验：Dice 近似标题；跨平台合并要求至少两个不同平台。"""
    assert titles_match("小米13 获好评", "小米13获好评")
    assert not titles_match("完全无关的两件事", "今天天气不错")

    sources = {
        "a": {"ok": True, "name": "A", "items": [{"rank": 1, "title": "同一事件标题", "url": "u1"}]},
        "b": {"ok": True, "name": "B", "items": [{"rank": 2, "title": "同一事件标题", "url": "u2"}]},
        "c": {"ok": True, "name": "C", "items": [{"rank": 1, "title": "孤立事件", "url": "u3"}]},
    }
    topics = merge_topics(sources)
    assert len(topics) == 1
    assert topics[0]["platform_count"] == 2
    assert {m["platform"] for m in topics[0]["mentions"]} == {"a", "b"}

#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
douyin_abogus.py --- 抖音 Web 端 a_bogus / X-Bogus 签名（纯 Python，无 Node，无编译依赖）

算法出处 / 许可证
------------------
1) a_bogus（主实现，本文件为移植版）
   - 源码: f2 (Johnserf-Seed/f2) v0.0.1.7, 文件 f2/utils/abogus.py
     https://github.com/Johnserf-Seed/f2  (pip: f2)
     License: Apache License 2.0
     原文头部: "@Author JohnserfSeed ... @License Apache License 2.0"
     改动: 去掉了对 gmssl 的依赖（内置纯 Python SM3），
           去掉类文档/示例，暴露 sign_abogus() 函数式入口，
           big_array 每次调用从常量深拷贝（避免跨请求状态污染）。
   - 交叉参考（JS 逆向分析，用于确认常量与字段顺序）:
     https://github.com/hanzheng1954/douyin-abogus-analysis
     https://github.com/brock7/douyin_sign
     https://github.com/jsnjzxy/abogus_cpp
     https://github.com/Evil0ctal/Douyin_TikTok_Download_API
       (crawlers/douyin/web/lib/douyin_web/abogus.py, Apache-2.0)
2) X-Bogus（旧版签名，抖音 Web 已基本弃用，保留用于兼容/对照）
   - 源码: f2 v0.0.1.7, f2/utils/xbogus.py, License: Apache License 2.0

算法结构（a_bogus）
-------------------
  1. params(string) -> sm3(sm3(params + "cus"))                      -> array1(32B)
     request(string, GET/POST) -> sm3(sm3(method + "cus"))           -> array2(32B)
     ua -> rc4(key=b"\x00\x01\x0e") -> 自定义 base64(character2)
        -> sm3(不加盐)                                                -> array3(32B)
  2. 把 时间戳/options/aid/pageId/指纹长度/上面三段哈希片段 塞进 ab_dir(dict)
  3. 按 sort_index 展开成 44 字节，再按 sort_index_2 求异或校验字节，接指纹 ASCII
  4. 前置 3 字节随机混淆串，transform_bytes()（对 big_array 做异或流 + 位置交换）
  5. 自定义 base64(character) 编码 -> "a_bogus=<43~44 字符>"

对外接口
--------
    sign_abogus(params: str) -> str
    sign_xbogus(params: str, user_agent: str) -> str
    build_query(params: dict) -> str            # 排序 + urlencode，喂给 sign_abogus
    gen_ms_token(n=107) -> str                  # 本地随机 msToken
    register_ttwid() -> str                     # 自主签发 ttwid
"""

from __future__ import annotations

import base64
import hashlib
import random
import string
import time
import urllib.parse
from typing import Dict, List, Optional, Union

__all__ = [
    "sign_abogus",
    "sign_xbogus",
    "build_query",
    "gen_ms_token",
    "register_ttwid",
    "DEFAULT_UA",
    "generate_fingerprint",
    "ABogus",
    "XBogus",
]

DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0"
)


# ---------------------------------------------------------------------------
# 纯 Python SM3（GB/T 32905-2016 / GM/T 0004-2012），替代 gmssl.sm3
# ---------------------------------------------------------------------------
_SM3_IV = (
    0x7380166F, 0x4914B2B9, 0x172442D7, 0xDA8A0600,
    0xA96F30BC, 0x163138AA, 0xE38DEE4D, 0xB0FB0E4E,
)


def _sm3_p0(x: int) -> int:
    return x ^ _rol(x, 9) ^ _rol(x, 17)


def _sm3_p1(x: int) -> int:
    return x ^ _rol(x, 15) ^ _rol(x, 23)


def _rol(x: int, n: int) -> int:
    n &= 31
    return ((x << n) | (x >> (32 - n))) & 0xFFFFFFFF if n else x & 0xFFFFFFFF


def _sm3_compress(v: List[int], block: bytes) -> None:
    w = [0] * 68
    w1 = [0] * 64
    for i in range(16):
        w[i] = (
            (block[i * 4] << 24)
            | (block[i * 4 + 1] << 16)
            | (block[i * 4 + 2] << 8)
            | block[i * 4 + 3]
        )
    for i in range(16, 68):
        w[i] = (
            _sm3_p1(w[i - 16] ^ w[i - 9] ^ _rol(w[i - 3], 15))
            ^ _rol(w[i - 13], 7)
            ^ w[i - 6]
        ) & 0xFFFFFFFF
    for i in range(64):
        w1[i] = w[i] ^ w[i + 4]

    a, b, c, d, e, f, g, h = v
    for j in range(64):
        if j < 16:
            ff = a ^ b ^ c
            gg = e ^ f ^ g
            tj = 0x79CC4519
        else:
            ff = (a & b) | (a & c) | (b & c)
            gg = (e & f) | ((~e & 0xFFFFFFFF) & g)
            tj = 0x7A879D8A
        ss1 = _rol((_rol(a, 12) + e + _rol(tj, j)) & 0xFFFFFFFF, 7)
        ss2 = ss1 ^ _rol(a, 12)
        tt1 = (ff + d + ss2 + w1[j]) & 0xFFFFFFFF
        tt2 = (gg + h + ss1 + w[j]) & 0xFFFFFFFF
        d = c
        c = _rol(b, 9)
        b = a
        a = tt1
        h = g
        g = _rol(f, 19)
        f = e
        e = _sm3_p0(tt2)
    v[0] ^= a
    v[1] ^= b
    v[2] ^= c
    v[3] ^= d
    v[4] ^= e
    v[5] ^= f
    v[6] ^= g
    v[7] ^= h


def sm3_digest(data: bytes) -> bytes:
    """返回 32 字节 SM3 摘要。"""
    v = list(_SM3_IV)
    bit_len = len(data) * 8
    msg = bytearray(data)
    msg.append(0x80)
    while len(msg) % 64 != 56:
        msg.append(0x00)
    msg += bit_len.to_bytes(8, "big")
    for i in range(0, len(msg), 64):
        _sm3_compress(v, bytes(msg[i : i + 64]))
    return b"".join(x.to_bytes(4, "big") for x in v)


# ---------------------------------------------------------------------------
# 字符串 / 随机 / 指纹工具
# ---------------------------------------------------------------------------
def _to_char_str(arr: List[int]) -> str:
    return "".join(chr(i) for i in arr)


def _to_char_array(s: str) -> List[int]:
    return [ord(c) for c in s]


def _js_shift_right(val: int, n: int) -> int:
    return (val % 0x100000000) >> n


def _generate_random_bytes(length: int = 3) -> str:
    """生成 a_bogus 前置的伪随机混淆字节（模拟 JS Math.random 位运算）。"""
    out: List[str] = []
    for _ in range(length):
        rd = int(random.random() * 10000)
        out.append(chr(((rd & 255) & 170) | 1))
        out.append(chr(((rd & 255) & 85) | 2))
        out.append(chr((_js_shift_right(rd, 8) & 170) | 5))
        out.append(chr((_js_shift_right(rd, 8) & 85) | 40))
    return "".join(out)


def generate_fingerprint(browser_type: str = "Edge") -> str:
    """生成浏览器指纹串（与 f2.BrowserFingerprintGenerator 等价的 16 段格式）。"""
    platform = "MacIntel" if browser_type == "Safari" else "Win32"
    inner_w = random.randint(1024, 1920)
    inner_h = random.randint(768, 1080)
    outer_w = inner_w + random.randint(24, 32)
    outer_h = inner_h + random.randint(75, 90)
    screen_x = 0
    screen_y = random.choice([0, 30])
    avail_w = random.randint(1280, 1920)
    avail_h = random.randint(800, 1080)
    return (
        f"{inner_w}|{inner_h}|{outer_w}|{outer_h}|"
        f"{screen_x}|{screen_y}|0|0|{avail_w}|{avail_h}|"
        f"{avail_w}|{avail_h}|{inner_w}|{inner_h}|24|24|{platform}"
    )


# ---------------------------------------------------------------------------
# a_bogus
# ---------------------------------------------------------------------------
_BIG_ARRAY_CONST = [
    121, 243, 55, 234, 103, 36, 47, 228, 30, 231, 106, 6, 115, 95, 78, 101, 250, 207, 198, 50,
    139, 227, 220, 105, 97, 143, 34, 28, 194, 215, 18, 100, 159, 160, 43, 8, 169, 217, 180, 120,
    247, 45, 90, 11, 27, 197, 46, 3, 84, 72, 5, 68, 62, 56, 221, 75, 144, 79, 73, 161,
    178, 81, 64, 187, 134, 117, 186, 118, 16, 241, 130, 71, 89, 147, 122, 129, 65, 40, 88, 150,
    110, 219, 199, 255, 181, 254, 48, 4, 195, 248, 208, 32, 116, 167, 69, 201, 17, 124, 125, 104,
    96, 83, 80, 127, 236, 108, 154, 126, 204, 15, 20, 135, 112, 158, 13, 1, 188, 164, 210, 237,
    222, 98, 212, 77, 253, 42, 170, 202, 26, 22, 29, 182, 251, 10, 173, 152, 58, 138, 54, 141,
    185, 33, 157, 31, 252, 132, 233, 235, 102, 196, 191, 223, 240, 148, 39, 123, 92, 82, 128, 109,
    57, 24, 38, 113, 209, 245, 2, 119, 153, 229, 189, 214, 230, 174, 232, 63, 52, 205, 86, 140,
    66, 175, 111, 171, 246, 133, 238, 193, 99, 60, 74, 91, 225, 51, 76, 37, 145, 211, 166, 151,
    213, 206, 0, 200, 244, 176, 218, 44, 184, 172, 49, 216, 93, 168, 53, 21, 183, 41, 67, 85,
    224, 155, 226, 242, 87, 177, 146, 70, 190, 12, 162, 19, 137, 114, 25, 165, 163, 192, 23, 59,
    9, 94, 179, 107, 35, 7, 142, 131, 239, 203, 149, 136, 61, 249, 14, 156,
]


class ABogus:
    """a_bogus 生成器（f2 abogus.ABogus 的函数式精简移植）。"""

    SALT = "cus"
    AID = 6383
    PAGE_ID = 0
    UA_KEY = b"\x00\x01\x0E"  # a_bogus 的 UA 加密 key（X-Bogus 是 \x00\x01\x0c）
    CHARACTER = "Dkdpgh2ZmsQB80/MfvV36XI1R45-WUAlEixNLwoqYTOPuzKFjJnry79HbGcaStCe"
    CHARACTER2 = "ckdp1h4ZKsUB80/Mfvw36XIgR25+WQAlEi7NLboqYTOPuzmFjJnryx9HVGDaStCe"
    CHARACTER_LIST = [CHARACTER, CHARACTER2]

    SORT_INDEX = [
        18, 20, 52, 26, 30, 34, 58, 38, 40, 53, 42, 21, 27, 54, 55, 31, 35, 57, 39, 41, 43, 22,
        28, 32, 60, 36, 23, 29, 33, 37, 44, 45, 59, 46, 47, 48, 49, 50, 24, 25, 65, 66, 70, 71,
    ]
    SORT_INDEX_2 = [
        18, 20, 26, 30, 34, 38, 40, 42, 21, 27, 31, 35, 39, 41, 43, 22, 28, 32, 36, 23, 29, 33,
        37, 44, 45, 46, 47, 48, 49, 50, 24, 25, 52, 53, 54, 55, 57, 58, 59, 60, 65, 66, 70, 71,
    ]

    def __init__(
        self,
        fp: str = "",
        user_agent: str = "",
        options: Optional[List[int]] = None,
    ):
        self.user_agent = user_agent or DEFAULT_UA
        self.browser_fp = fp or generate_fingerprint("Edge")
        # GET -> [0, 1, 14]; POST -> [0, 1, 8]
        self.options = list(options) if options else [0, 1, 14]
        self.big_array = list(_BIG_ARRAY_CONST)

    # -- 内部密码学小工具 ---------------------------------------------------
    @staticmethod
    def _sm3_to_array(data: Union[str, bytes, List[int]]) -> List[int]:
        if isinstance(data, str):
            raw = data.encode("utf-8")
        elif isinstance(data, (bytes, bytearray)):
            raw = bytes(data)
        else:
            raw = bytes(data)
        return list(sm3_digest(raw))

    def _params_to_array(self, param: Union[str, List[int]], add_salt: bool = True) -> List[int]:
        if isinstance(param, str) and add_salt:
            param = param + self.SALT
        return self._sm3_to_array(param)

    def _transform_bytes(self, bytes_list: List[int]) -> str:
        """对字节列表做 big_array 异或流加密 + 位置交换（等价 JS transformBytes）。"""
        big = self.big_array
        n = len(big)
        bytes_str = _to_char_str(bytes_list)
        out: List[str] = []
        index_b = big[1]
        initial_value = 0
        value_e = 0
        for index, char in enumerate(bytes_str):
            if index == 0:
                initial_value = big[index_b]
                sum_initial = index_b + initial_value
                big[1] = initial_value
                big[index_b] = index_b
            else:
                sum_initial = initial_value + value_e
            sum_initial %= n
            out.append(chr(ord(char) ^ big[sum_initial]))
            value_e = big[(index + 2) % n]
            sum_initial = (index_b + value_e) % n
            initial_value = big[sum_initial]
            big[sum_initial] = big[(index + 2) % n]
            big[(index + 2) % n] = initial_value
            index_b = sum_initial
        return "".join(out)

    @classmethod
    def _base64_encode(cls, s: str, alphabet_index: int = 0) -> str:
        alphabet = cls.CHARACTER_LIST[alphabet_index]
        bits = "".join("{:08b}".format(ord(c)) for c in s)
        pad = (6 - len(bits) % 6) % 6
        bits += "0" * pad
        out = "".join(alphabet[int(bits[i : i + 6], 2)] for i in range(0, len(bits), 6))
        return out + "=" * (pad // 2)

    @classmethod
    def _abogus_encode(cls, s: str, alphabet_index: int = 0) -> str:
        alphabet = cls.CHARACTER_LIST[alphabet_index]
        out: List[str] = []
        for i in range(0, len(s), 3):
            if i + 2 < len(s):
                n = (ord(s[i]) << 16) | (ord(s[i + 1]) << 8) | ord(s[i + 2])
            elif i + 1 < len(s):
                n = (ord(s[i]) << 16) | (ord(s[i + 1]) << 8)
            else:
                n = ord(s[i]) << 16
            for j, k in zip(range(18, -1, -6), (0xFC0000, 0x03F000, 0x0FC0, 0x3F)):
                if j == 6 and i + 1 >= len(s):
                    break
                if j == 0 and i + 2 >= len(s):
                    break
                out.append(alphabet[(n & k) >> j])
        out.append("=" * ((4 - len(out) % 4) % 4))
        return "".join(out)

    @staticmethod
    def _rc4(key: bytes, plaintext: str) -> bytes:
        S = list(range(256))
        j = 0
        for i in range(256):
            j = (j + S[i] + key[i % len(key)]) % 256
            S[i], S[j] = S[j], S[i]
        i = j = 0
        out = bytearray()
        for ch in plaintext:
            i = (i + 1) % 256
            j = (j + S[i]) % 256
            S[i], S[j] = S[j], S[i]
            out.append(ord(ch) ^ S[(S[i] + S[j]) % 256])
        return bytes(out)

    # -- 主入口 -------------------------------------------------------------
    def generate_abogus(self, params: str, request: str = "GET") -> tuple:
        """返回 (带 a_bogus 的 params, a_bogus, user_agent)。"""
        self.big_array = list(_BIG_ARRAY_CONST)  # 每次调用重置，避免状态污染

        ab_dir = {
            8: 3,
            15: {
                "aid": self.AID,
                "pageId": self.PAGE_ID,
                "boe": False,
                "ddrt": 7,
                "paths": {"include": [{} for _ in range(7)], "exclude": []},
                "track": {"mode": 0, "delay": 300, "paths": []},
                "dump": True,
                "rpU": "",
            },
            18: 44,
            19: [1, 0, 1, 5],
            66: 0,
            69: 0,
            70: 0,
            71: 0,
        }

        start_encryption = int(time.time() * 1000)

        array1 = self._params_to_array(self._params_to_array(params))
        array2 = self._params_to_array(self._params_to_array(request))
        array3 = self._params_to_array(
            self._base64_encode(
                _to_char_str(self._rc4(self.UA_KEY, self.user_agent)),
                1,
            ),
            add_salt=False,
        )

        end_encryption = int(time.time() * 1000)

        ab_dir[20] = (start_encryption >> 24) & 255
        ab_dir[21] = (start_encryption >> 16) & 255
        ab_dir[22] = (start_encryption >> 8) & 255
        ab_dir[23] = start_encryption & 255
        ab_dir[24] = int(start_encryption / 256 / 256 / 256 / 256) >> 0
        ab_dir[25] = int(start_encryption / 256 / 256 / 256 / 256 / 256) >> 0

        ab_dir[26] = (self.options[0] >> 24) & 255
        ab_dir[27] = (self.options[0] >> 16) & 255
        ab_dir[28] = (self.options[0] >> 8) & 255
        ab_dir[29] = self.options[0] & 255

        ab_dir[30] = int(self.options[1] / 256) & 255
        ab_dir[31] = (self.options[1] % 256) & 255
        ab_dir[32] = (self.options[1] >> 24) & 255
        ab_dir[33] = (self.options[1] >> 16) & 255

        ab_dir[34] = (self.options[2] >> 24) & 255
        ab_dir[35] = (self.options[2] >> 16) & 255
        ab_dir[36] = (self.options[2] >> 8) & 255
        ab_dir[37] = self.options[2] & 255

        ab_dir[38] = array1[21]
        ab_dir[39] = array1[22]
        ab_dir[40] = array2[21]
        ab_dir[41] = array2[22]
        ab_dir[42] = array3[23]
        ab_dir[43] = array3[24]

        ab_dir[44] = (end_encryption >> 24) & 255
        ab_dir[45] = (end_encryption >> 16) & 255
        ab_dir[46] = (end_encryption >> 8) & 255
        ab_dir[47] = end_encryption & 255
        ab_dir[48] = ab_dir[8]
        ab_dir[49] = int(end_encryption / 256 / 256 / 256 / 256) >> 0
        ab_dir[50] = int(end_encryption / 256 / 256 / 256 / 256 / 256) >> 0

        ab_dir[51] = (self.PAGE_ID >> 24) & 255
        ab_dir[52] = (self.PAGE_ID >> 16) & 255
        ab_dir[53] = (self.PAGE_ID >> 8) & 255
        ab_dir[54] = self.PAGE_ID & 255
        ab_dir[55] = self.PAGE_ID
        ab_dir[56] = self.AID
        ab_dir[57] = self.AID & 255
        ab_dir[58] = (self.AID >> 8) & 255
        ab_dir[59] = (self.AID >> 16) & 255
        ab_dir[60] = (self.AID >> 24) & 255

        ab_dir[64] = len(self.browser_fp)
        ab_dir[65] = len(self.browser_fp)

        sorted_values = [ab_dir.get(i, 0) for i in self.SORT_INDEX]

        edge_fp_array = _to_char_array(self.browser_fp)

        ab_xor = 0
        for index in range(len(self.SORT_INDEX_2) - 1):
            if index == 0:
                ab_xor = ab_dir.get(self.SORT_INDEX_2[index], 0)
            ab_xor ^= ab_dir.get(self.SORT_INDEX_2[index + 1], 0)

        sorted_values.extend(edge_fp_array)
        sorted_values.append(ab_xor & 0xFF)

        abogus_bytes_str = _generate_random_bytes() + self._transform_bytes(sorted_values)
        abogus = self._abogus_encode(abogus_bytes_str, 0)
        return "%s&a_bogus=%s" % (params, abogus), abogus, self.user_agent


def sign_abogus(
    params: str,
    user_agent: str = "",
    fp: str = "",
    method: str = "GET",
    options: Optional[List[int]] = None,
) -> str:
    """输入已排序好的 query string，输出 a_bogus 值。

    Args:
        params: 形如 "device_platform=webapp&aid=6383&..."（已排序、已 urlencode，不含 a_bogus）
        user_agent: 与请求头 UA 必须完全一致；空则用 DEFAULT_UA
        fp: 浏览器指纹串（16 段 "|" 分隔）；空则随机生成
        method: "GET" 或 "POST"
        options: 默认 GET->[0,1,14]，POST->[0,1,8]
    """
    if options is None:
        options = [0, 1, 14] if method.upper() != "POST" else [0, 1, 8]
    ab = ABogus(fp=fp, user_agent=user_agent or DEFAULT_UA, options=options)
    return ab.generate_abogus(params, request=method.upper())[1]


# ---------------------------------------------------------------------------
# X-Bogus（旧签名）
# ---------------------------------------------------------------------------
class XBogus:
    CHARACTER = "Dkdpgh4ZKsQB80/Mfvw36XI1R25-WUAlEi7NLboqYTOPuzmFjJnryx9HVGcaStCe="

    def __init__(self, user_agent: str = ""):
        self.ua_key = b"\x00\x01\x0c"
        self.user_agent = user_agent or DEFAULT_UA
        # 查表：'0'..'9'(48..57) -> 0..9, 'a'..'f'(97..102) -> 10..15，其余为 None
        self.Array: List[Optional[int]] = [None] * 103
        for i in range(10):
            self.Array[ord("0") + i] = i
        for i in range(6):
            self.Array[ord("a") + i] = 10 + i

    def _md5_str_to_array(self, s: str) -> List[int]:
        if len(s) > 32:
            return [ord(c) for c in s]
        out = []
        i = 0
        while i < len(s):
            out.append((self.Array[ord(s[i])] << 4) | self.Array[ord(s[i + 1])])
            i += 2
        return out

    def _md5(self, data: Union[str, List[int]]) -> str:
        arr = self._md5_str_to_array(data) if isinstance(data, str) else data
        return hashlib.md5(bytes(arr)).hexdigest()

    def _md5_encrypt(self, url_params: str) -> List[int]:
        return self._md5_str_to_array(self._md5(self._md5_str_to_array(self._md5(url_params))))

    @staticmethod
    def _rc4(key: bytes, data: bytes) -> bytes:
        S = list(range(256))
        j = 0
        for i in range(256):
            j = (j + S[i] + key[i % len(key)]) % 256
            S[i], S[j] = S[j], S[i]
        i = j = 0
        out = bytearray()
        for byte in data:
            i = (i + 1) % 256
            j = (j + S[i]) % 256
            S[i], S[j] = S[j], S[i]
            out.append(byte ^ S[(S[i] + S[j]) % 256])
        return bytes(out)

    def _calculation(self, a1: int, a2: int, a3: int) -> str:
        x3 = ((a1 & 255) << 16) | ((a2 & 255) << 8) | a3
        c = self.CHARACTER
        return (
            c[(x3 & 16515072) >> 18]
            + c[(x3 & 258048) >> 12]
            + c[(x3 & 4032) >> 6]
            + c[x3 & 63]
        )

    @staticmethod
    def _encoding_conversion(a, b, c, e, d, t, f, r, n, o, i, _, x, u, s, l, v, h, p) -> str:
        y = [a]
        y.append(int(i))
        y.extend([b, _, c, x, e, u, d, s, t, l, f, v, r, h, n, p, o])
        return bytes(y).decode("ISO-8859-1")

    def get_xbogus(self, url_params: str) -> str:
        array1 = self._md5_str_to_array(
            self._md5(
                base64.b64encode(
                    self._rc4(self.ua_key, self.user_agent.encode("ISO-8859-1"))
                ).decode("ISO-8859-1")
            )
        )
        array2 = self._md5_str_to_array(
            self._md5(self._md5_str_to_array("d41d8cd98f00b204e9800998ecf8427e"))
        )
        url_array = self._md5_encrypt(url_params)

        timer = int(time.time())
        ct = 536919696
        new_array = [
            64, 0.00390625, 1, 12,
            url_array[14], url_array[15], array2[14], array2[15], array1[14], array1[15],
            timer >> 24 & 255, timer >> 16 & 255, timer >> 8 & 255, timer & 255,
            ct >> 24 & 255, ct >> 16 & 255, ct >> 8 & 255, ct & 255,
        ]
        xor_result = new_array[0]
        for i in range(1, len(new_array)):
            b = new_array[i]
            if isinstance(b, float):
                b = int(b)
            xor_result ^= b
        new_array.append(xor_result)

        array3, array4 = [], []
        idx = 0
        while idx < len(new_array):
            array3.append(new_array[idx])
            if idx + 1 < len(new_array):
                array4.append(new_array[idx + 1])
            idx += 2
        merge = array3 + array4

        garbled = chr(2) + chr(255) + self._rc4(
            "ÿ".encode("ISO-8859-1"),
            self._encoding_conversion(*merge).encode("ISO-8859-1"),
        ).decode("ISO-8859-1")

        xb = ""
        idx = 0
        while idx < len(garbled):
            xb += self._calculation(
                ord(garbled[idx]), ord(garbled[idx + 1]), ord(garbled[idx + 2])
            )
            idx += 3
        return xb


def sign_xbogus(params: str, user_agent: str) -> str:
    """输入已排序好的 query string + 请求头 UA，输出 X-Bogus 值。"""
    return XBogus(user_agent=user_agent or DEFAULT_UA).get_xbogus(params)


# ---------------------------------------------------------------------------
# 配套工具：query 构造 / msToken / ttwid
# ---------------------------------------------------------------------------
def build_query(params: Dict[str, str]) -> str:
    """按 key 字典序排序后 urlencode（抖音要求 params 顺序稳定）。"""
    return urllib.parse.urlencode(sorted(params.items()))


def gen_ms_token(n: int = 107) -> str:
    """本地随机生成 msToken（长度 107 与真实值一致即可）。"""
    alphabet = string.ascii_letters + string.digits + "-_"
    return "".join(random.choice(alphabet) for _ in range(n))


def register_ttwid(timeout: float = 10.0) -> str:
    """用 ttwid union register 接口自主签发 ttwid，返回 ttwid 值（失败返回空串）。"""
    import requests  # 延迟导入，纯签名场景不需要

    url = "https://ttwid.bytedance.com/ttwid/union/register/"
    body = {
        "region": "cn",
        "aid": 1768,
        "needFid": False,
        "service": "www.ixigua.com",
        "migrate_info": {"ticket": "", "source": "node"},
        "cbUrlProtocol": "https",
        "union": True,
    }
    try:
        resp = requests.post(url, json=body, timeout=timeout)
    except Exception:
        return ""
    for cookie in resp.cookies:
        if cookie.name == "ttwid":
            return cookie.value
    return ""


if __name__ == "__main__":
    p = (
        "device_platform=webapp&aid=6383&channel=channel_pc_web"
        "&aweme_id=7380308675841297704&pc_client_type=1&version_code=190500"
        "&version_name=19.5.0&cookie_enabled=true&platform=PC"
    )
    a = sign_abogus(p)
    print("a_bogus =", a, "len =", len(a))
    print("X-Bogus =", sign_xbogus(p, DEFAULT_UA))

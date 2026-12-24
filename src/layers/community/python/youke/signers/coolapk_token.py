#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
酷安 (CoolApk) X-App-Token 生成器 —— V2 / V3 双实现
====================================================
V2: 移植自 re/notes/coolapk_client.py（已实测打通 api.coolapk.com/v6/search）
    交叉验证源码：bggRGjQaUbCoE/c001apk -> Utils/TokenDeviceUtils.kt / util/DeviceCode.kt
V3: 逐行移植自 daimiaopeng/coolapk-desktop -> src-tauri/src/coolapk/auth.rs
    (Rust, bcrypt cost=4, auth_blob.b64 密码表)

对外函数
    device_code(...)            -> X-App-Device 设备码
    token_v2(dev_code, ts=None) -> "v2..." token
    token_v3(dev_code, ts=None) -> "v3..." token
    headers(dev_code, ver=2|3)  -> 完整请求头

依赖: bcrypt 只在生成 token 时才需要（pip install "youke[coolapk]"）。
      只在函数内 import，所以不装 bcrypt 也能 import 本库、跑别的平台；
      真要发请求时才抛，并且抛的是能看懂的那句提示。
"""
from __future__ import annotations

import base64
import hashlib
import os
import random
import struct
import time

# ----------------------------------------------------------------- 常量
APP_ID = "com.coolapk.market"
# V2 常量（16.7.0 / 2610291，已实测）
APP_LABEL = "token://com.coolapk.market/dcf01e569c1e3db93a3d0fcf191a622c"
VERSION_NAME_V2 = "16.7.0"
VERSION_CODE_V2 = "2610291"
# V3 常量（coolapk-desktop，auth.rs 内 APP_CODE=2604201 / 客户端头 16.2.0）
VERSION_NAME_V3 = "16.2.0"
VERSION_CODE_V3 = "2604201"
APP_CODE_V3 = 2_604_201
API_VERSION = "16"
MODE = "universal"
CHANNEL = "coolapk"
BASE = "https://api.coolapk.com"

STD_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
BCRYPT_B64 = "./ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

# auth_blob.b64：从 daimiaopeng/coolapk-desktop 原样内联（930 字节密码表）
AUTH_BLOB_B64 = """VFRCVU9GUXNRMEVsTFVNa1dERWpRU0VzVXlFbUxETkFVeTFEUEZZdUl5MGlNVU01SXpCVUpGY3RNeWtoTVVRMUpTMURPU1V4TXpoUUxWTXdWMDBzSXloU01UUXNXVEZEUkZFd1EwUlZNU1FrVVMwaktTTXRKRGhZTFZRa1VqRXpLU1FzTTBCVkxUUXdVaTAwTlNNc00yQlhMVk1sSkMxRE5GbE5MQ1EwV1RFekxTUXhRMEVoTEVNbElqRXpLRmN3TXowbExpTkVWekVqUFNZdU5Ea2tMRk13Vml4VEtGa3RRemhYTEZNc1dDNGpMU1l0VTJCVFRUQTBMRkV1TXpoVExqTWhJakZETUZNc0kwQlZMQ1FrVUN3ekpTSXNJekJTTUVNOFVDeEVMU0l0STJCUUxVUW9VeTBqTEZNc0l5VWtNRlF3VmswdFJDeFlNVE1sSkM0ME5TRXdVMFJRTEZNaElpMGtOU013VTJCUUxqTmdVeXdqT0ZFc05DeFRMRU13V0N4VUxTRXRJeVJUTEROQkl5MDBKRlpOTVVNc1VEQkVKRmd0TkMwa0xEUWtXQzFETUZNeFJDa2pMVk0wVml4VE1GZ3hJeTBtTFZNeEpTMHpKRlF4TTJCUUxTUTRXVEJETUZNdUkwVWhUU3d6UEZndFJEQlJNRE5FVVMwak9GWXVKRGtsTVNRMFV6QXpOU013UkRra01UTWtWU3hVTUZRdFJDeFlNVE5GSXl4RUxGWXNJelVoTGlRMFYwMHhOQ3hWTENNMFZ5NHpKRlV4TkN4VExGUTRWeTRqWUZZeEpEVWpMVU13VXpGRFBGSXNNMEVsTERNc1ZEQTBPU011TkNrbUxFUWtWaXhFTVNKTkxUTW9VaXd6TEZjdFUwUlFMaVF3VlRGREpTVXdVeWtqTVVNaEl5MHpJU1VzSTBFak1UTXdVUzFVTkZjeFJERWxMVVF0SlM0a05GSXNJemhaVFRCVFlGRXdReVJZTFNNbElTNDBMRmdzVkRSWkxVUW9XVEJEUUZZdFJDeFdMak5FVkRCRE1Ga3RORFVsTEZRNFZTMVVKRmd3TXpSV0xEUTRVVTB3UXkwbUxVUTRXUzFUTVNNc1V5VWlNVU5BVVN4VUxGWXVJMFJVTGlNc1dERkVMRk14STJCUUxWTTBXUzRrT0Zjd00wUlhMVk1vV0MwaktGRXhMQ00wVml4VE5GQXRSRFJXTFVRbEpDMVRKRkF3TkN4Z1lB"""

_AUTH_BLOB = base64.b64decode("".join(AUTH_BLOB_B64.split()))

_BCRYPT_HINT = (
    "酷安 X-App-Token 需要 bcrypt，但当前环境没装。\n"
    "装一下就好：pip install bcrypt\n"
    "（或者直接装带依赖的：pip install \"youke[coolapk]\"）\n"
    "这不是签名算法错了，纯属缺包。"
)


def _bcrypt():
    """延迟 import bcrypt，缺包时给一句能照着做的提示，而不是光秃秃的 ModuleNotFoundError。

    bcrypt 是可选依赖（只有酷安用），却写成函数体内的裸 import，
    用户看到的是 `File ".../coolapk_token.py", line 139, in token_v2 / import bcrypt /
    ModuleNotFoundError: No module named 'bcrypt'` —— 完全看不出该装什么。
    """
    try:
        import bcrypt  # noqa: F401
    except ImportError as exc:
        raise RuntimeError(_BCRYPT_HINT) from exc
    return bcrypt


# ----------------------------------------------------------------- 基础工具
def md5(s) -> str:
    if isinstance(s, str):
        s = s.encode()
    return hashlib.md5(s).hexdigest()


def b64_raw(s) -> str:
    """等价 Kotlin String.getBase64(isRaw=true)：标准 Base64 去掉 '='"""
    if isinstance(s, str):
        s = s.encode()
    return base64.b64encode(s).decode().replace("=", "")


def rand_hex(n: int) -> str:
    """等价 randHexString(n)：n 次 nextInt(256).toString(16) 拼接再 toUpperCase"""
    return "".join(format(random.randint(0, 255), "x") for _ in range(n)).upper()


def java_float_str(x: float) -> str:
    """复刻 Java Float.toString(float)：最短可还原十进制；abs>=1e7 或 <1e-3 用 '1.793523E9' 形式。"""
    f32 = struct.unpack("<f", struct.pack("<f", float(x)))[0]
    p = 1
    cand = "%.1g" % f32
    for p in range(1, 10):
        cand = "%.*g" % (p, f32)
        if struct.unpack("<f", struct.pack("<f", float(cand)))[0] == f32:
            break
    if abs(f32) >= 1e7 or (f32 != 0 and abs(f32) < 1e-3):
        m, e = ("%.*e" % (p - 1, f32)).split("e")
        if "." not in m:
            m += ".0"
        else:
            m = m.rstrip("0").rstrip(".")
            if "." not in m:
                m += ".0"
        return "%sE%d" % (m, int(e))
    if "." not in cand:
        cand += ".0"
    return cand


# ------------------------------------------------------- 设备码 X-App-Device
def device_code(szlm_id=None, mac=None, manufacturer="Xiaomi", brand="Xiaomi",
                model="M2012K11AC", build=None, android_ver="13") -> str:
    """'{szlmId}; ; ; {mac}; {manufacturer}; {brand}; {model}; {buildNumber}; null'
    -> Base64 -> 逆序 -> 去 '=' 与换行"""
    szlm_id = szlm_id or rand_hex(16)
    mac = mac or "02:00:00:%02X:%02X:%02X" % tuple(random.randint(0, 255) for _ in range(3))
    build = build or ("ENG" + rand_hex(8).lower())
    raw = "%s; ; ; %s; %s; %s; %s; %s; null" % (szlm_id, mac, manufacturer, brand, model, build)
    return b64_raw(raw)[::-1].replace("=", "").replace("\r", "").replace("\n", "")


def user_agent(ver: int = 2, android_ver="13", model="M2012K11AC", build="ENG", brand="Xiaomi") -> str:
    """必须严格是这个格式，否则 TencentEdgeOne 直接 403"""
    vn, vc = (VERSION_NAME_V2, VERSION_CODE_V2) if ver == 2 else (VERSION_NAME_V3, VERSION_CODE_V3)
    return ("Dalvik/2.1.0 (Linux; U; Android {av}; {model} {build}) (#Build; {brand}; "
            "{model}; {build}; {av}) +CoolMarket/{vn}-{vc}-{mode}").format(
        av=android_ver, model=model, build=build, brand=brand, vn=vn, vc=vc, mode=MODE)


# --------------------------------------------------------- X-App-Token V2
def token_v2(dev_code: str, ts: float = None) -> str:
    """
    1) ts_str   = Java Float.toString(ms/1000f)            -> '1.793523E9'
    2) plain    = APP_LABEL + '?' + md5(ts_str) + '$' + md5(dev_code) + '&' + APP_ID
    3) b64plain = Base64(plain) 去 '='
    4) salt     = ('$2a$10$' + Base64(ts_str) + '/' + md5(plain))[:31]，末位换成 'u' 等价物
    5) bcrypt   = bcrypt(md5(b64plain), salt)              # cost 10
    6) token    = 'v2' + Base64('$2y' + bcrypt[3:]) 去 '='
    """
    if ts is None:
        ts = time.time()
    ts_str = java_float_str(ts)
    b64_ts = b64_raw(ts_str)
    plain = "%s?%s$%s&%s" % (APP_LABEL, md5(ts_str), md5(dev_code), APP_ID)
    b64_plain = b64_raw(plain)
    md5_plain = md5(plain)

    salt_body = (b64_ts + "/" + md5_plain)[:22]
    # mindrot 的 decode_base64 只保留 22 字符里最后一个字符的高 2 bit；
    # 现代 libbcrypt 会校验，先把低 4 bit 清掉（idx & 0x30）得到合法 16 字节 salt。
    last = salt_body[21]
    last = BCRYPT_B64[BCRYPT_B64.index(last) & 0x30] if last in BCRYPT_B64 else last
    salt = "$2a$10$" + salt_body[:21] + last

    bcrypt = _bcrypt()
    hashed = bcrypt.hashpw(md5(b64_plain).encode(), salt.encode()).decode()
    return "v2" + b64_raw("$2y" + hashed[3:])


# --------------------------------------------------------- X-App-Token V3
def _bcrypt_b64_decode(s: str) -> bytes:
    """bcrypt 自有字母表 './A-Za-z0-9' 的 base64 解码（22 字符 -> 16 字节）"""
    out = bytearray()
    bits = 0
    nbits = 0
    for ch in s:
        v = BCRYPT_B64.index(ch)
        bits = (bits << 6) | v
        nbits += 6
        if nbits >= 8:
            nbits -= 8
            out.append((bits >> nbits) & 0xFF)
    return bytes(out)


def _bcrypt_b64_encode(b: bytes) -> str:
    out = []
    bits = 0
    nbits = 0
    for byte in b:
        bits = (bits << 8) | byte
        nbits += 8
        while nbits >= 6:
            nbits -= 6
            out.append(BCRYPT_B64[(bits >> nbits) & 0x3F])
    if nbits:
        out.append(BCRYPT_B64[(bits << (6 - nbits)) & 0x3F])
    return "".join(out)


def _shift_last_b64_char(value: str, shift: int) -> str:
    """auth.rs: shift_last_base64_char —— 用标准 Base64 字母表把末位字符平移 shift"""
    prefix, last = value[:-1], value[-1]
    idx = STD_B64.index(last)
    return prefix + STD_B64[(idx + shift) % 64]


def token_v3(dev_code: str, ts: int = None, app_code: int = APP_CODE_V3,
             max_forward: int = 15) -> str:
    """
    auth.rs 逐行移植：
      index      = ((ts + APP_CODE) % 100) * 4 + 0x80
      chunk      = auth_blob[index : index+0x80]
      segment    = base64decode(chunk)  (utf-8)
      plain      = "{APP_ID}&{segment}&{md5(dev_code)}&{ts}&{APP_CODE}"
      password   = md5( base64(plain) )
      salt_src   = base64("{ts:x}/{md5(plain)}").rstrip('=')     # 注意 ts 用十六进制
      salt22     = salt_src[:22]，末位在标准 Base64 表里 -5 平移
      salt16     = bcrypt_b64_decode(salt22)
      hash       = bcrypt(password, cost=4, salt=salt16).format_for_version(2y)
      token      = "v3" + base64(hash).rstrip('=')

    返回的 token 与该 ts 绑定；请求时 ts 必须贴近服务端时间。
    后续 15 秒内若盐含非法字符则不合法，和原版一样向前探测。
    """
    bcrypt = _bcrypt()

    if ts is None:
        ts = int(time.time())

    last_err = None
    for offset in range(0, max_forward + 1):
        t = ts + offset
        try:
            index = ((t + app_code) % 100) * 4 + 0x80
            chunk = _AUTH_BLOB[index:index + 0x80]
            if len(chunk) != 0x80:
                raise ValueError("auth blob lookup exceeded its bounds")
            segment = base64.b64decode(chunk).decode("utf-8", "replace")

            dev_md5 = md5(dev_code.encode())
            plain = "%s&%s&%s&%d&%d" % (APP_ID, segment, dev_md5, t, app_code)
            # Rust: md5_hex(BASE64.encode(plain.as_bytes())) —— 注意标准 Base64 **带 '=' 填充**
            password = md5(base64.b64encode(plain.encode()))
            salt_src = b64_raw(("%x/%s" % (t, md5(plain.encode()))).encode())
            if len(salt_src) < 22:
                raise ValueError("generated salt is too short")
            salt22 = _shift_last_b64_char(salt_src[:22], -5)

            salt16 = _bcrypt_b64_decode(salt22)
            if len(salt16) != 16:
                raise ValueError("invalid bcrypt salt length: %d" % len(salt16))
            # bcrypt 只取规范化的 22 字符盐；重新编码确保末位 bit 归零
            salt_canon = _bcrypt_b64_encode(salt16)
            salt = "$2y$04$" + salt_canon
            hashed = bcrypt.hashpw(password.encode(), salt.encode()).decode()
            hashed = "$2y" + hashed[3:]
            return "v3" + b64_raw(hashed)
        except Exception as exc:  # 与 Rust 的 0..=15 探测语义一致
            last_err = exc
            continue
    raise RuntimeError("failed to generate Coolapk token: %r" % (last_err,))


# --------------------------------------------------------------- 请求头
def headers(dev_code: str, token: str = None, cookie: str = "", dark_mode="0",
            ua: str = None, ver: int = 2) -> dict:
    """
    ⚠ 必须发全这一套（缺 UA / X-App-Version / X-Api-Version -> EdgeOne 403 空 body；
      缺 X-Requested-With -> 1000；缺 X-App-Id -> 1001；缺 X-App-Device -> 1004）
    ver=2 用 16.7.0/2610291 + token_v2；ver=3 用 16.2.0/2604201 + token_v3
    """
    vn, vc = (VERSION_NAME_V2, VERSION_CODE_V2) if ver == 2 else (VERSION_NAME_V3, VERSION_CODE_V3)
    tok = token or (token_v2(dev_code) if ver == 2 else token_v3(dev_code))
    return {
        "User-Agent":       ua or user_agent(ver),
        "X-Requested-With": "XMLHttpRequest",
        "X-Sdk-Int":        "33" if ver == 2 else "36",
        "X-Sdk-Locale":     "zh-CN",
        "X-App-Id":         APP_ID,
        "X-App-Token":      tok,
        "X-App-Version":    vn,
        "X-App-Code":       vc,
        "X-Api-Version":    API_VERSION,
        "X-App-Device":     dev_code,
        "X-Dark-Mode":      dark_mode,
        "X-App-Channel":    CHANNEL,
        "X-App-Mode":       MODE,
        "X-App-Supported":  vc,
        "Accept":           "application/json",
        "Cookie":           cookie or "SESSID=",
    }


if __name__ == "__main__":
    d = device_code()
    print("device    :", d)
    print("token_v2  :", token_v2(d))
    print("token_v3  :", token_v3(d))

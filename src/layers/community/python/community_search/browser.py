# -*- coding: utf-8 -*-
"""ego lite 浏览器兜底：读正文 + 浏览器搜索（M2）。

做什么：
- 通过 `ego-browser nodejs` 把一段 JS 喂给本机 ego lite（用户日常浏览器，复用登录态）；
- browser_read：打开帖子页，按平台配置的选择器抽正文；识别滑块/验证/APP 提示等拦截页；
- browser_search_platform：按平台配置的 browser_adapter 执行浏览器搜索
  （目前实现小红书、Reddit、ScriptCat 三个）。
输入：平台 dict、URL/关键词、条数。
输出：与 web_fetch 读取结果同构的 dict / 候选条目列表。
为什么不用 Playwright：用户环境固定用 ego lite，登录态就在它里面；
    不导出 Cookie、不开第二套浏览器。每次调用用唯一 task space，结束必须 finish 关闭。
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import subprocess
import urllib.parse
from datetime import datetime
from pathlib import Path

from .adapters import (
    HARD_BLOCK_PATTERNS,
    LOGIN_WALL_PATTERNS,
    host_in_scope,
    matches_query,
    strip_html,
)


class BrowserError(RuntimeError):
    """ego lite 调用失败、被拦截或返回格式不对。"""


def _ego_candidates() -> tuple[str, ...]:
    """生成 ego-browser 候选路径。输入无；输出路径元组（按优先级）。

    为什么不硬编码用户目录路径：换账号/换机器时含用户名的路径必然失效；
    用 Path.home() 与 ProgramFiles 环境变量拼。
    """
    home = Path.home()
    program_files = Path(os.environ.get("ProgramFiles") or "C:/Program Files")
    return (
        str(home / ".local" / "share" / "ego" / "active_version_dir" / "ego-browser.exe"),
        str(
            program_files
            / "Citro Labs"
            / "ego lite"
            / "Application"
            / "Current"
            / "ego-browser.exe"
        ),
    )


# 带版本号的路径升级后会失效，active_version_dir / Current 是稳定入口。
EGO_CANDIDATES = _ego_candidates()

# 浏览器读到的正文最少字数；低于这个值视为没读到正文。
MIN_BROWSER_CHARS = 100


def unique_space(prefix: str) -> str:
    """生成唯一的 ego task space 名。输入：前缀；输出：如 community-xhs-20261217-221500-a1b2c3。

    为什么必须唯一：ego 的 space 名撞了会复用旧 space，脚本里的 page("p1") 可能落在旧页面上；
    为什么另加 6 位随机 hex：Windows 的时钟精度约 15ms，连续两次调用可能拿到同一时间戳。
    """
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    return f"community-{prefix}-{stamp}-{secrets.token_hex(3)}"


def ego_argv() -> list[str]:
    """找到可用的 ego-browser 命令前缀。输入无；输出 argv 列表；找不到抛 BrowserError。

    为什么优先真实 exe：PATH 里可能是 .cmd 垫片，subprocess 直接执行 .cmd 会报
    「'rem' 不是内部或外部命令」；只剩垫片时才显式走 cmd /c。
    """
    for path in EGO_CANDIDATES:
        if Path(path).exists():
            return [path]
    found = shutil.which("ego-browser")
    if found and found.lower().endswith(".exe"):
        return [found]
    if found:
        return ["cmd", "/c", found]
    raise BrowserError("找不到 ego-browser：先确认 ego lite 已安装")


def _kill_process_tree(pid: int) -> None:
    """超时后杀掉子进程及其子孙进程。

    输入：直接子进程 pid；输出：无。
    为什么 Windows 要用 taskkill /T：subprocess 超时只会杀 cmd.exe/ego-browser 本身，
    ego/node 拉起的孙进程还会占着浏览器和 task space；/T 连整棵进程树一起杀。
    """
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=10,
            )
        except Exception:  # noqa: BLE001 - 清理失败不掩盖超时错误
            pass
    else:
        try:
            os.kill(pid, 9)
        except Exception:  # noqa: BLE001
            pass


def run_ego_script(script: str, timeout_s: int = 90) -> str:
    """把 Node 脚本从 stdin 喂给 `ego-browser nodejs` 并返回输出。

    输入：JS 脚本、超时秒数；输出：stdout+stderr 合并文本。
    为什么走 stdin：Windows 下 -e 传多行脚本会被拆坏；stdin 最稳。
    为什么超时要杀进程树：卡死的浏览器调用会把整个查询拖住；
    直接子进程可能是 cmd.exe，必须用 taskkill /T 连子孙一起清掉。
    """
    try:
        proc = subprocess.Popen(
            ego_argv() + ["nodejs"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
    except OSError as exc:
        raise BrowserError(f"ego-browser 启动失败：{exc}") from exc
    try:
        raw_out, _ = proc.communicate(input=script.encode("utf-8"), timeout=timeout_s)
    except subprocess.TimeoutExpired as exc:
        _kill_process_tree(proc.pid)
        try:
            proc.communicate(timeout=5)
        except Exception:  # noqa: BLE001 - 进程已被杀，回收失败可忽略
            pass
        raise BrowserError(f"ego-browser 超时（{timeout_s}s）") from exc
    out = raw_out.decode("utf-8", "replace") if raw_out else ""
    if proc.returncode != 0 and "EGOJSON" not in out:
        raise BrowserError(f"ego-browser 退出码 {proc.returncode}：{out[:300]}")
    return out


def parse_ego_json(stdout: str) -> dict:
    """从 ego 输出里找 EGOJSON 行并解析。输入：stdout 文本；输出：dict；没有则抛 BrowserError。"""
    for line in stdout.splitlines():
        if line.startswith("EGOJSON"):
            try:
                data = json.loads(line[len("EGOJSON"):])
            except ValueError as exc:
                raise BrowserError(f"EGOJSON 不是合法 JSON：{exc}") from exc
            if not isinstance(data, dict):
                raise BrowserError("EGOJSON 不是对象")
            return data
    raise BrowserError("ego 没有返回数据：" + stdout.strip()[:300])



def _ego_available() -> bool:
    """本机是否有可用的 ego-browser。输入无；输出布尔值。

    为什么不直接调 ego_argv()：没有 ego 时不是失败，而是切换到系统浏览器 CDP 驱动。
    """
    for c in EGO_CANDIDATES:
        if Path(c).exists():
            return True
    return bool(shutil.which("ego-browser"))


def _generic_cli_path() -> Path | None:
    """定位通用浏览器驱动 CLI（dist/layers/browser/cli.js）。输入无；输出 Path 或 None。

    为什么不写死 parents[5]：源码目录、打包 dist 或未来扁平布局的层级可能不同；
    从当前文件逐级向上找 dist/layers/browser/cli.js，环境变量优先。
    """
    env_cli = os.environ.get("SUPER_SEARCH_BROWSER_CLI", "").strip()
    if env_cli and Path(env_cli).exists():
        return Path(env_cli)
    try:
        resolved = Path(__file__).resolve()
    except OSError:
        return None
    for parent in resolved.parents:
        candidate = parent / "dist" / "layers" / "browser" / "cli.js"
        if candidate.exists():
            return candidate
    return None


def _generic_eval(url: str, expression: str, timeout_s: int = 90, wait_ms: int = 3500) -> dict:
    """用系统 Chrome/Edge（无头 CDP）打开 URL 并执行表达式，返回表达式结果 dict。

    输入：URL、JS 表达式（返回对象）、超时、等待毫秒；输出：结果 dict；失败抛 BrowserError。
    只在没有 ego-browser 时使用（没有登录态，适合公开页面阅读/搜索）。
    """
    cli = _generic_cli_path()
    if cli is None:
        raise BrowserError("没有 ego-browser，也没找到通用浏览器驱动（先构建 dist/layers/browser/cli.js）")
    node = shutil.which("node") or "node"
    req = json.dumps({"url": url, "expression": expression, "waitMs": wait_ms,
                      "timeoutMs": min(timeout_s * 1000, 60000)})
    kwargs: dict = {}
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        proc = subprocess.run(
            [node, str(cli)], input=req, capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=timeout_s, **kwargs,
        )
    except subprocess.TimeoutExpired as exc:
        raise BrowserError(f"系统浏览器驱动超时（{timeout_s}s）") from exc
    except OSError as exc:
        raise BrowserError(f"系统浏览器驱动启动失败：{exc}") from exc
    raw = (proc.stdout or "").strip()
    if not raw:
        raise BrowserError(f"系统浏览器驱动无输出：{(proc.stderr or '')[:200]}")
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise BrowserError(f"系统浏览器驱动输出不是 JSON：{raw[:200]}") from exc
    if data.get("error"):
        raise BrowserError(str(data["error"])[:300])
    result = data.get("result")
    if isinstance(result, dict):
        return result
    return {"title": data.get("title", ""), "url": data.get("url", url), "text": data.get("text", "")}


def _generic_read_payload(url: str, selectors: list[str], timeout_s: int) -> dict:
    """构造通用阅读表达式并执行，返回与 _READ_JS 同形状的 {ok,title,text,error,...}。"""
    expr = f"""(() => {{
  const selectors = {_js_literal(selectors)};
  const hardPatterns = {_js_literal(list(HARD_BLOCK_PATTERNS))};
  const loginPatterns = {_js_literal(list(LOGIN_WALL_PATTERNS))};
  const minChars = {MIN_BROWSER_CHARS};
  const norm = (s) => (s || "").replace(/[ \\t]+/g, " ").replace(/\\n{{2,}}/g, "\\n").trim();
  const body = (document.body && document.body.innerText) || "";
  let picked = "";
  for (const sel of selectors) {{
    let els = [];
    try {{ els = [...document.querySelectorAll(sel)]; }} catch (e) {{ continue; }}
    if (!els.length) continue;
    const t = norm(els.map((e) => e.innerText || "").join("\\n"));
    if (t.length > picked.length) picked = t;
  }}
  const chosen = picked || norm(body);
  const head = (document.title || "") + "\\n" + body.slice(0, 3000);
  let blocked = null;
  for (const p of hardPatterns) {{ if (head.includes(p)) {{ blocked = p; break; }} }}
  if (!blocked && chosen.length < minChars) {{
    for (const p of loginPatterns) {{ if (head.includes(p)) {{ blocked = p; break; }} }}
  }}
  const error = blocked ? ("blocked: " + blocked) : (chosen.length < minChars ? ("too_short: " + chosen.length) : null);
  return {{ ok: !error, title: document.title || "", url: location.href || "", text: chosen, blocked: blocked, error: error }};
}})()"""
    return _generic_eval(url, expr, timeout_s=timeout_s)

def _js_literal(value: object) -> str:
    """把 Python 值转成纯 ASCII 的 JS 字面量。输入：任意可 JSON 序列化值；输出：字符串。

    为什么 ensure_ascii=True：JS 源码保持纯 ASCII，中文只走数据通道，避免 Windows 编码问题。
    """
    return json.dumps(value, ensure_ascii=True)


# Cloudflare / Turnstile 等待脚本：注入到各 ego 脚本的 __WAIT_CHALLENGE__ 位置。
# 普通页面保持原 settleMs 等待；验证页最多等 25 秒，期间尝试点 Turnstile 复选框或页面确认按钮。
# 纯 ASCII（中文用 \u 转义）：避免 Windows Python/JS 传输编码问题。
_WAIT_CHALLENGE_JS = r"""
async function __waitChallenge(page, settleMs) {
  const maxWaitMs = 25000;
  const started = Date.now();
  const detect = () => page.evaluate(() => {
    const title = document.title || "";
    const body = (document.body && document.body.innerText) || "";
    const head = title + "\n" + body.slice(0, 2000);
    const patterns = [
      "Just a moment",
      "Checking your browser",
      "Verify you are human",
      "Attention Required",
      "Checking if the site connection is secure",
      "\u8bf7\u5b8c\u6210\u5b89\u5168\u9a8c\u8bc1",
      "\u8bf7\u5b8c\u6210\u4ee5\u4e0b\u64cd\u4f5c\uff0c\u9a8c\u8bc1\u60a8\u662f\u771f\u4eba",
      "\u6b63\u5728\u9a8c\u8bc1",
    ];
    let patterned = false;
    for (const p of patterns) {
      if (head.includes(p)) { patterned = true; break; }
    }
    const selector = '#challenge-form, #challenge-running, #challenge-stage, #challenge-error-text, iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], .cf-turnstile';
    const widget = !!document.querySelector(selector);
    const main = !!document.querySelector('main, article, [role="main"], .cooked, td.t_f');
    return patterned || (widget && !main && body.trim().length < 2000);
  }).catch(() => false);
  const clickTarget = () => page.evaluate(() => {
    const frame = document.querySelector('iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], iframe[title*="Cloudflare"], iframe[title*="challenge"]');
    if (frame) {
      const r = frame.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const x = r.left + (r.width > 120 ? Math.min(32, r.width / 2) : r.width / 2);
        return { x, y: r.top + r.height / 2, kind: "iframe" };
      }
    }
    const wanted = ["verify you are human", "\u786e\u8ba4\u60a8\u662f\u4eba\u7c7b", "\u786e\u8ba4\u4f60\u662f\u4eba\u7c7b", "\u786e\u8ba4", "\u7ee7\u7eed", "verify", "confirm", "continue"];
    const nodes = [...document.querySelectorAll('button, input[type="submit"], a, [role="button"]')];
    for (const el of nodes) {
      const t = ((el.innerText || el.value || el.getAttribute("aria-label") || "") + "").trim().toLowerCase();
      if (!t || t.length > 40) continue;
      if (!wanted.some((w) => t.includes(w))) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return { x: r.left + r.width / 2, y: r.top + r.height / 2, kind: "button" };
    }
    return null;
  }).catch(() => null);
  let challenge = await detect();
  if (!challenge) {
    if (settleMs > 0) await page.waitForTimeout(settleMs);
    return { challenge: false, cleared: true, waitedMs: Date.now() - started, clicks: 0 };
  }
  let clicks = 0;
  let lastClick = 0;
  while (Date.now() - started < maxWaitMs) {
    await page.waitForTimeout(800);
    if (clicks < 5 && Date.now() - lastClick >= 1800) {
      const target = await clickTarget();
      if (target) {
        try {
          await page.mouse.click(target.x, target.y);
          clicks += 1;
          lastClick = Date.now();
        } catch (e) {}
      }
    }
    challenge = await detect();
    if (!challenge) {
      await page.waitForTimeout(1200);
      return { challenge: true, cleared: true, waitedMs: Date.now() - started, clicks };
    }
  }
  return { challenge: true, cleared: false, waitedMs: Date.now() - started, clicks };
}
"""


def _inject_wait(script: str) -> str:
    """把 Cloudflare 等待函数注入到 ego 脚本占位符处。输入 JS 模板；输出可执行脚本。"""
    return script.replace("__WAIT_CHALLENGE__", _WAIT_CHALLENGE_JS)

# 读取帖子正文的 JS：task 创建与 page 获取都放 try 内，finish 放在输出之后统一执行，
# 任何一步抛异常都会打印 EGOJSON 并关闭自己创建的 space。
# 注意 page.evaluate 只接受一个参数对象（实测传两个参数时第二个变成 undefined）。
_READ_JS = r"""
__WAIT_CHALLENGE__
let task = null;
let out = { ok: false, error: null, title: "", url: "", text: "", blocked: null };
try {
  task = await taskSpace(__SPACE__);
  const page = task.page("p1");
  const url = __URL__;
  const selectors = __SELECTORS__;
  const hardPatterns = __HARD_PATTERNS__;
  const loginPatterns = __LOGIN_PATTERNS__;
  await page.goto(url, { timeout: 35000 });
  await __waitChallenge(page, 3500);
  const r = await page.evaluate((params) => {
    const selectors = params.selectors || [];
    const hardPatterns = params.hardPatterns || [];
    const loginPatterns = params.loginPatterns || [];
    const minChars = params.minChars || 100;
    const norm = (s) => (s || "").replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n").trim();
    const body = (document.body && document.body.innerText) || "";
    let picked = "";
    for (const sel of selectors) {
      let els = [];
      try { els = [...document.querySelectorAll(sel)]; } catch (e) { continue; }
      if (!els.length) continue;
      const t = norm(els.map((e) => e.innerText || "").join("\n"));
      if (t.length > picked.length) picked = t;
    }
    const chosen = picked || norm(body);
    const head = (document.title || "") + "\n" + body.slice(0, 3000);
    let blocked = null;
    for (const p of hardPatterns) {
      if (head.includes(p)) { blocked = p; break; }
    }
    // Only treat login text as blocked when the extracted body is short (avoid false positives).
    if (!blocked && chosen.length < minChars) {
      for (const p of loginPatterns) {
        if (head.includes(p)) { blocked = p; break; }
      }
    }
    return {
      title: document.title || "",
      url: location.href || "",
      bodyLen: body.length,
      text: chosen,
      blocked: blocked,
    };
  }, {
    selectors: selectors,
    hardPatterns: hardPatterns,
    loginPatterns: loginPatterns,
    minChars: __MIN_CHARS__,
  });
  out.title = r.title || "";
  out.url = r.url || "";
  out.text = r.text || "";
  out.blocked = r.blocked || null;
  if (out.blocked) {
    out.error = "blocked: " + out.blocked;
  } else if (out.text.length < __MIN_CHARS__) {
    out.error = "too_short: " + out.text.length;
  } else {
    out.ok = true;
  }
} catch (e) {
  out.error = String(e).slice(0, 300);
}
console.log("EGOJSON" + JSON.stringify(out));
if (task) {
  try { await task.finish({ keep: [] }); } catch (e) {}
}
"""


def browser_read(platform: dict, url: str, timeout_s: int = 90) -> dict:
    """用 ego lite 打开帖子页并抽取正文。

    输入：平台 dict（取 browser_read 选择器与 domains）、URL、超时。
    输出：{status:"ok", via:"browser:ego", chars, title, excerpt, error}；失败抛 BrowserError。
    为什么选择器取“最长命中”：Discuz 的 td.t_f 会同时匹配楼主和回帖，
    拼起来就是帖子全文；Discourse 的 .cooked 同理。
    """
    domains = list(platform.get("domains") or [])
    # 作用域锁定也覆盖浏览器兜底：web_fetch 的域名守卫失败后才会走到这里，
    # 如果不复查，域外链接会被在已登录的 ego lite 里打开。
    if not host_in_scope(url, domains):
        raise BrowserError(f"URL 不在平台 {platform.get('id')} 的域名范围内：{url}")
    selectors = list(platform.get("browser_read") or [])
    space = unique_space(str(platform.get("id") or "read"))
    script = (
        _READ_JS.replace("__SPACE__", _js_literal(space))
        .replace("__URL__", _js_literal(url))
        .replace("__SELECTORS__", _js_literal(selectors))
        .replace("__HARD_PATTERNS__", _js_literal(list(HARD_BLOCK_PATTERNS)))
        .replace("__LOGIN_PATTERNS__", _js_literal(list(LOGIN_WALL_PATTERNS)))
        .replace("__MIN_CHARS__", str(MIN_BROWSER_CHARS))
    )
    script = _inject_wait(script)
    via = "browser:ego"
    if _ego_available():
        payload = parse_ego_json(run_ego_script(script, timeout_s=timeout_s))
    else:
        # 没有 ego：退回系统 Chrome/Edge 无头驱动；拿不到登录态，但公开帖子正文仍可读
        via = "browser:cdp"
        payload = _generic_read_payload(url, selectors, timeout_s)
    if not payload.get("ok"):
        raw_error = str(payload.get("error") or "浏览器读取失败")
        # JS 源码保持纯 ASCII，错误码在 Python 侧翻译成中文。
        if raw_error.startswith("blocked: "):
            raise BrowserError("浏览器页面被拦截：" + raw_error[len("blocked: "):])
        if raw_error.startswith("too_short: "):
            raise BrowserError("浏览器正文过短（" + raw_error[len("too_short: "):] + " 字）")
        raise BrowserError(raw_error)
    # 浏览器可能被 302/JS 跳到域外或内网：返回前按最终 URL 再做一次作用域校验
    final_url = str(payload.get("url") or url)
    if not host_in_scope(final_url, domains):
        raise BrowserError(f"浏览器最终落点不在平台 {platform.get('id')} 的域名范围内：{final_url[:200]}")
    text = str(payload.get("text") or "").strip()
    return {
        "status": "ok",
        "via": via,
        "chars": len(text),
        "title": str(payload.get("title") or "").strip(),
        "excerpt": text[:800],
        # 与 web_fetch 读取结果同构：固定带 error 键，避免 MCP 输出校验因缺键失败。
        "error": None,
    }


# ── 浏览器搜索脚本 ──────────────────────────────────────────────

# 小红书站内搜索：复用 xhs_ego.py 的卡片选择器，关键词走数据通道。
_XHS_SEARCH_JS = r"""
__WAIT_CHALLENGE__
let task = null;
let out = { loginWall: false, rows: [], error: null };
try {
  task = await taskSpace(__SPACE__);
  const page = task.page("p1");
  const keyword = __KEYWORD__;
  const url = "https://www.xiaohongshu.com/search_result?keyword=" + encodeURIComponent(keyword) + "&source=web_search_result_notes";
  await page.goto(url, { timeout: 40000 });
  await __waitChallenge(page, 3500);
  const r = await page.evaluate(() => {
    const cards = [...document.querySelectorAll("section.note-item")];
    const loginWall = !!document.querySelector(".login-container, .login-modal");
    const rows = cards.map((el) => {
      const a = el.querySelector("a[href*='/explore/'], a[href*='/search_result/']");
      const t = el.querySelector(".title span, .title, a.title");
      const au = el.querySelector(".author .name, .author-wrapper .name");
      const lk = el.querySelector(".like-wrapper .count, .count");
      return {
        title: (t && t.textContent || "").trim(),
        href: a ? a.getAttribute("href") : "",
        author: (au && au.textContent || "").trim(),
        likes: (lk && lk.textContent || "").trim(),
      };
    });
    return { loginWall, rows };
  });
  out.loginWall = r.loginWall;
  out.rows = r.rows;
} catch (e) { out.error = String(e).slice(0, 300); }
console.log("EGOJSON" + JSON.stringify(out));
if (task) {
  try { await task.finish({ keep: [] }); } catch (e) {}
}
"""

# Reddit 网页搜索：取所有指向 /comments/ 的链接并按 href 去重。
_REDDIT_SEARCH_JS = r"""
__WAIT_CHALLENGE__
let task = null;
let out = { rows: [], error: null };
try {
  task = await taskSpace(__SPACE__);
  const page = task.page("p1");
  const keyword = __KEYWORD__;
  const url = "https://www.reddit.com/search/?q=" + encodeURIComponent(keyword);
  await page.goto(url, { timeout: 40000 });
  await __waitChallenge(page, 3500);
  const rows = await page.evaluate(() => {
    const links = [...document.querySelectorAll("a[href*='/comments/']")];
    const seen = new Set();
    const arr = [];
    for (const a of links) {
      const h = a.getAttribute("href") || "";
      const t = (a.innerText || "").trim().replace(/\s+/g, " ");
      if (!t || !h) continue;
      const key = h.split("?")[0];
      if (seen.has(key)) continue;
      seen.add(key);
      arr.push({ title: t.slice(0, 200), href: key });
      if (arr.length >= 40) break;
    }
    return arr;
  });
  out.rows = rows;
} catch (e) { out.error = String(e).slice(0, 300); }
console.log("EGOJSON" + JSON.stringify(out));
if (task) {
  try { await task.finish({ keep: [] }); } catch (e) {}
}
"""

# ScriptCat 搜索页：结果卡片是 /zh-CN/script-show-page/<id> 链接。
# 实测无关关键词会退回热门脚本列表，所以要按关键词过滤。
_SCRIPTCAT_SEARCH_JS = r"""
__WAIT_CHALLENGE__
let task = null;
let out = { rows: [], error: null };
try {
  task = await taskSpace(__SPACE__);
  const page = task.page("p1");
  const keyword = __KEYWORD__;
  const url = "https://scriptcat.org/zh-CN/search?q=" + encodeURIComponent(keyword);
  await page.goto(url, { timeout: 40000 });
  await __waitChallenge(page, 4500);
  const rows = await page.evaluate(() => {
    const links = [...document.querySelectorAll("a[href*='/script-show-page/']")];
    const seen = new Set();
    const arr = [];
    for (const a of links) {
      const h = a.getAttribute("href") || "";
      const t = (a.innerText || "").trim().replace(/\s+/g, " ");
      if (!t || !h) continue;
      const id = (h.match(/script-show-page\/(\d+)/) || [])[1] || h;
      if (seen.has(id)) continue;
      seen.add(id);
      arr.push({ title: t.slice(0, 200), href: h.replace(/^\/(zh-CN|zh-TW|en)\//, "/zh-CN/") });
      if (arr.length >= 40) break;
    }
    return arr;
  });
  out.rows = rows;
} catch (e) { out.error = String(e).slice(0, 300); }
console.log("EGOJSON" + JSON.stringify(out));
if (task) {
  try { await task.finish({ keep: [] }); } catch (e) {}
}
"""



def _generic_search_payload(adapter: str, query: str, timeout_s: int = 90) -> dict:
    """没有 ego 时执行三个浏览器搜索适配器之一，返回与 ego 脚本同形状的 payload。

    输入：adapter（xiaohongshu/reddit/scriptcat）、关键词、超时；输出 {rows, loginWall?}；失败抛 BrowserError。
    """
    if adapter == "xiaohongshu":
        url = "https://www.xiaohongshu.com/search_result?keyword=" + urllib.parse.quote(query) + "&source=web_search_result_notes"
        expr = r"""(() => {
  const cards = [...document.querySelectorAll("section.note-item")];
  const loginWall = !!document.querySelector(".login-container, .login-modal");
  const rows = cards.map((el) => {
    const a = el.querySelector("a[href*='/explore/'], a[href*='/search_result/']");
    const t = el.querySelector(".title span, .title, a.title");
    const au = el.querySelector(".author .name, .author-wrapper .name");
    const lk = el.querySelector(".like-wrapper .count, .count");
    return { title: (t && t.textContent || "").trim(), href: a ? a.getAttribute("href") : "",
             author: (au && au.textContent || "").trim(), likes: (lk && lk.textContent || "").trim() };
  });
  return { loginWall, rows };
})()"""
    elif adapter == "reddit":
        url = "https://www.reddit.com/search/?q=" + urllib.parse.quote(query)
        expr = r"""(() => {
  const links = [...document.querySelectorAll("a[href*='/comments/']")];
  const seen = new Set(); const arr = [];
  for (const a of links) {
    const h = a.getAttribute("href") || ""; const t = (a.innerText || "").trim().replace(/\s+/g, " ");
    if (!t || !h) continue; const key = h.split("?")[0]; if (seen.has(key)) continue;
    seen.add(key); arr.push({ title: t.slice(0, 200), href: key }); if (arr.length >= 40) break;
  }
  return { rows: arr };
})()"""
    elif adapter == "scriptcat":
        url = "https://scriptcat.org/zh-CN/search?q=" + urllib.parse.quote(query)
        expr = r"""(() => {
  const links = [...document.querySelectorAll("a[href*='/script-show-page/']")];
  const seen = new Set(); const arr = [];
  for (const a of links) {
    const h = a.getAttribute("href") || ""; const t = (a.innerText || "").trim().replace(/\s+/g, " ");
    if (!t || !h) continue; const id = (h.match(/script-show-page\/(\d+)/) || [])[1] || h;
    if (seen.has(id)) continue; seen.add(id);
    arr.push({ title: t.slice(0, 200), href: h.replace(/^\/(zh-CN|zh-TW|en)\//, "/zh-CN/") });
    if (arr.length >= 40) break;
  }
  return { rows: arr };
})()"""
    else:
        raise BrowserError(f"没有通用浏览器搜索适配器：{adapter}")
    return _generic_eval(url, expr, timeout_s=timeout_s)

def _search_xiaohongshu(platform: dict, query: str, limit: int) -> list[dict]:
    """小红书浏览器站内搜索。输入：平台、关键词、条数；输出：候选列表。

    未登录时抛出带提示的 BrowserError，不返回空列表冒充“没结果”。
    """
    if _ego_available():
        space = unique_space("xhs")
        script = _inject_wait(
            _XHS_SEARCH_JS.replace("__SPACE__", _js_literal(space)).replace(
                "__KEYWORD__", _js_literal(query)
            )
        )
        payload = parse_ego_json(run_ego_script(script, timeout_s=90))
    else:
        payload = _generic_search_payload("xiaohongshu", query)
    if payload.get("error"):
        raise BrowserError(str(payload["error"]))
    rows = payload.get("rows") or []
    if payload.get("loginWall") and not rows:
        raise BrowserError("小红书未登录：先在 ego lite 里打开 xiaohongshu.com 登录一次")
    out: list[dict] = []
    seen: set[str] = set()
    for row in rows:
        if not isinstance(row, dict):
            continue
        href = str(row.get("href") or "").strip()
        title = str(row.get("title") or "").strip()
        if not href or not title or href in seen:
            continue
        seen.add(href)
        likes = str(row.get("likes") or "").strip()
        url = href if href.startswith("http") else "https://www.xiaohongshu.com" + href
        out.append(
            {
                "title": title,
                "url": url,
                "author": str(row.get("author") or "").strip() or None,
                "snippet": (likes + "赞") if likes else None,
            }
        )
        if len(out) >= limit:
            break
    return out


def _search_reddit(platform: dict, query: str, limit: int) -> list[dict]:
    """Reddit 浏览器网页搜索。输入：平台、关键词、条数；输出：候选列表。

    为什么不过滤关键词：Reddit 搜中文词返回的是英文标题（如 Xiaomi 13），过滤会把有效结果全删。
    """
    if _ego_available():
        space = unique_space("reddit")
        script = _inject_wait(
            _REDDIT_SEARCH_JS.replace("__SPACE__", _js_literal(space)).replace(
                "__KEYWORD__", _js_literal(query)
            )
        )
        payload = parse_ego_json(run_ego_script(script, timeout_s=90))
    else:
        payload = _generic_search_payload("reddit", query)
    if payload.get("error"):
        raise BrowserError(str(payload["error"]))
    out: list[dict] = []
    seen: set[str] = set()
    for row in payload.get("rows") or []:
        if not isinstance(row, dict):
            continue
        href = str(row.get("href") or "").strip()
        title = strip_html(str(row.get("title") or ""))
        if not href or not title or href in seen:
            continue
        seen.add(href)
        url = href if href.startswith("http") else "https://www.reddit.com" + href
        out.append({"title": title, "url": url, "author": None, "snippet": None})
        if len(out) >= limit:
            break
    return out


def _search_scriptcat(platform: dict, query: str, limit: int) -> list[dict]:
    """ScriptCat 浏览器搜索。输入：平台、关键词、条数；输出：候选列表。

    为什么要按关键词过滤：实测搜 hyperos 时页面仍展示“热门脚本”（网课助手等），
    不过滤会把完全无关的脚本当结果；宁可返回 0 条。
    """
    if _ego_available():
        space = unique_space("scriptcat")
        script = _inject_wait(
            _SCRIPTCAT_SEARCH_JS.replace("__SPACE__", _js_literal(space)).replace(
                "__KEYWORD__", _js_literal(query)
            )
        )
        payload = parse_ego_json(run_ego_script(script, timeout_s=90))
    else:
        payload = _generic_search_payload("scriptcat", query)
    if payload.get("error"):
        raise BrowserError(str(payload["error"]))
    out: list[dict] = []
    seen: set[str] = set()
    for row in payload.get("rows") or []:
        if not isinstance(row, dict):
            continue
        href = str(row.get("href") or "").strip()
        title = strip_html(str(row.get("title") or ""))
        if not href or not title or href in seen:
            continue
        if not matches_query(query, title):
            continue
        seen.add(href)
        url = href if href.startswith("http") else "https://scriptcat.org" + href
        out.append({"title": title, "url": url, "author": None, "snippet": None})
        if len(out) >= limit:
            break
    return out


# 平台 browser_adapter 名 → 浏览器搜索实现。
_BROWSER_SEARCH_ADAPTERS = {
    "xiaohongshu": _search_xiaohongshu,
    "reddit": _search_reddit,
    "scriptcat": _search_scriptcat,
}


def browser_search_platform(platform: dict, query: str, limit: int) -> list[dict]:
    """按平台配置执行浏览器搜索。输入：平台 dict、关键词、条数；输出：候选列表。

    没有配置 browser_adapter（或名字不认识）时抛 BrowserError，明确说明而不是静默返回空。
    """
    adapter_name = str(
        (platform.get("search") or {}).get("browser_adapter") or platform.get("id") or ""
    )
    adapter = _BROWSER_SEARCH_ADAPTERS.get(adapter_name)
    if adapter is None:
        raise BrowserError(f"平台 {platform.get('id')} 没有实现浏览器搜索适配器")
    return adapter(platform, query, limit)

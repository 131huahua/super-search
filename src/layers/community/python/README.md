# community-search

本地社区/社交/视频搜索（超聚合版）。按查询在指定平台范围内搜索；每个平台的搜索/读正文按「每动作有序工具链」逐级尝试：site: 搜索或公开 API → 8787 `super_fetch` → 被拦/读不到时用本机 ego lite 浏览器兜底。

## 硬规则（不可违反）

1. **作用域锁定**：用户点名哪个平台，就只搜/只读该平台；查询词强制 `site:域名`，返回结果再按域名过滤，域外结果一律丢弃。不点名时只跑默认池（`tier=first` 的 19 个平台），`optional` / `experimental` 平台必须点名。
2. **必须读正文**：搜索结果只是候选；前 `--read-top` 条会按 read 工具链尝试读正文，全部失败标 `failed` 并写各级原因，不拿摘要冒充正文。
3. **搜索优先、浏览器兜底**：搜索按 search 工具链逐级尝试（site / api / browser，以后可加 vendor 等）；读正文先 `super_fetch`，失败且平台 `browser_fallback=true` 时自动用 ego lite 读原页（临时 task space，用完关闭）。`--live` 对配有 browser 搜索的平台强制先走浏览器实时搜索（小红书等）。仍失败就如实报错，不拿摘要冒充正文。
4. 只读、不落库；本机不设定时任务。

## 目录

```
platforms.json          平台注册表（55 个：19 个 first 默认池 + 36 个 optional/experimental 平台）
search.py               CLI 入口
community_search/
  registry.py           注册表读取、源目录投影、作用域解析、每动作工具链派生
  hub.py                8787 /api/search、/api/fetch 客户端
  adapters.py           平台适配器（site 搜索、API、正文读取与拦截识别）
  browser.py            ego lite 浏览器兜底（读正文 + 小红书/Reddit/ScriptCat 搜索）
  engine.py             编排：作用域→搜索工具链→读正文工具链→汇总
tests/                  pytest 单元测试（不联网）
docs/总体大规划-社区搜索.md   总体规划
```

## 平台清单与超聚合接口

- `tier`：`first` = 默认池（不点名也搜，现有 19 个社区）；`optional` = 较稳但需点名（知乎、B站、掘金、HostLoc、Chiphell、LowEndTalk、ServeTheHome、看雪）；`experimental` = 需点名且可能受登录墙/签名/风控影响（抖音、微博、X/Twitter）。
- 每个平台声明：`kind`（community / social / video / qa…）、`capabilities`（search / read；以后可加 trending / comments / media_transcript）、`auth`、`needs_login_in_browser`、`notes`、`domains`、`browser_read` 选择器。
- **每动作有序工具链**：`actions` 可显式写 `{"search":[{...}], "read":[{...}]}`，也可沿用旧 `search.method / read.method / browser_fallback` 由 registry 自动派生。步骤支持 `method`（site / api / browser，未来 vendor 等）、`adapter`、`role: fallback`、`on_error: true`（异常也继续下一级）。
- 以后加抖音/微博/知乎之类的新平台：只改 `platforms.json`（填 id/name/kind/tier/domains/search/read/actions/auth/notes），必要时在 `adapters.py` 的 `_API_ADAPTERS` 或 `browser.py` 的 `_BROWSER_SEARCH_ADAPTERS` 加一个适配器；`--list-platforms` 与 8787 的 `super_sources` 会自动看到它。
- 查看全部源与工具链（不搜索）：`.venv\Scripts\python.exe search.py --list-platforms`（加 `--json` 给程序读）。
- **全网热榜**：`search.py --trending [主题] [--limit N] [--platforms v2ex,hackernews,bilibili,toutiao,douyin,baidu] [--json]`；抓 V2EX 热门 / HN 首页 / B站热门 / 今日头条热榜 / 抖音热榜 / 百度热搜，并把不同平台的同一事件合并成「跨平台同频热点」（`topics`）。
- **API 适配器**（免登录）：`juejin`（api.juejin.cn）、`github`（仓库+Issue/PR）、`arxiv`（Atom，正则解析避免 XXE）、`polymarket`（Gamma public-search），以及既有 `coolapk_youke` / `hackernews` / `stackexchange` / `level1techs`。
- **Agent Skill**：`D:\searchhub\super-search\skills\super-search\SKILL.md`（已安装到 `~/.claude/skills/super-search/`），薄封装本网关的网页/社区搜索与热榜工作流；平台清单以 `super_sources` 为准，不写死在 skill 里。

## 阶段 3（2026-12-25）：分类、登录态、搜索方式、出口与清洗

- `platforms.json` 每个平台新增 `login_mode`（none / optional / required，默认不登录；optional 平台可用 `--login yes` 选登录态）、`primary_category` + `tags`（主分类 + 可重复方向标签）、`region`（cn / global）、`default_egress`（cn / global，展示用默认出口）；旧 `category/search/read` 字段保留兼容。
- 新 CLI 参数：`--login no|yes`（默认 no）、`--search-method auto|direct|browser`（默认 auto；direct 只用非浏览器步骤，browser 只用 ego 浏览器）、`--disabled-platforms id1,id2`（源开关关闭）、`--no-proxy`（梯子总开关关闭，默认走代理的平台跳过并说明）。
- 输出新增平台级 `primary_category/tags/region/default_egress/login_mode/login_used/login_fallback`；标题/摘要/正文摘录经 `clean_text` 清洗（去 HTML/实体/零宽/控制字符并压空白）。

## 安装

```powershell
cd C:\Services\community-search
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

## 用法

```powershell
# 全部第一版平台（默认每平台 10 条，读前 3 条正文）
$env:PYTHONUTF8=1
.venv\Scripts\python.exe search.py "小米13" --json

# 只查某个社区（作用域锁定）
.venv\Scripts\python.exe search.py "小米13" --platforms enshan --limit 3 --read-top 2

# 多平台
.venv\Scripts\python.exe search.py "小米13" --platforms wuaipojie,v2ex,xiaohongshu

# 小红书实时站内搜索（ego lite 登录态）
.venv\Scripts\python.exe search.py "小米13" --platforms xiaohongshu --live

# 新增平台需点名（optional / experimental）
.venv\Scripts\python.exe search.py "小米13" --platforms zhihu,weibo,douyin,bilibili --read-top 1

# 列出全部源（能力/动作工具链/层级/认证），不联网
.venv\Scripts\python.exe search.py --list-platforms --json
```

参数：`--platforms`（逗号分隔，留空=默认池 first 级）、`--limit`（1–30，默认 10）、`--read-top`（0–10，默认 3）、`--budget-seconds`（整体时间预算，默认 300 秒）、`--live`（强制浏览器实时搜索）、`--list-platforms`（只列源目录，不搜索）、`--trending`（抓热榜并合并跨平台热点，query 可选作主题过滤）、`--json`（输出完整 JSON）。
退出码：`0` 至少一个平台搜索成功；`1` 全部平台失败或平台注册表损坏；`2` 参数错误。

## 实测结论（2026-12-17）

- `super_search` 的 `include_domains` 会被引擎忽略，必须把 `site:` 写进查询词。
- 19 个平台的 `site:` 搜索除 ScriptCat、Reddit 外均可用。
- `super_fetch` 可读正文：吾爱破解、V2EX、Greasy Fork、OpenUserJS、小红书笔记/主页、Hacker News、卡饭（不稳定）。
- `super_fetch` 读不到（需 M2 浏览器兜底）：恩山（ESA 滑块/过短）、Linux.do、NodeSeek、油猴中文网、XDA、Stack Overflow（502）、远景（滑块）、HostLoc、Lobsters（Anubis）、酷安详情页。
- 未测项在 `platforms.json` 的 `measured` 里标了「未实测」。

## 环境变量

- 无。8787 默认 `http://127.0.0.1:8787`（见 `HubClient`）。需要时可在代码里传 `base_url`。

## M3 验收记录（2026-12-17）

- 已挂进本机 8787 WebSearch Hub：MCP 工具 `super_community_search`（`src/community/index.ts` + `src/mcp/server.ts`），参数 `query / platforms? / limit? / read_top? / live?`。
- 端到端实测：`tools/list` 出现 `super_community_search`；点名 enshan 只返回 right.com.cn 结果且读不到正文时如实标失败；Linux.do 自动走浏览器兜底读到 450 字（via browser:ego）。

## M2 验收记录（2026-12-17）

- 浏览器读正文：Linux.do、NodeSeek、XDA、油猴中文网、远景成功；恩山仍被阿里云 ESA 滑块拦，如实报 failed。
- 浏览器搜索：小红书 `--live` 出结果且正文可读；Reddit 可用；ScriptCat 可用（无关词会过滤为 0 条）。
- M2 单测：`pytest tests -q` → 33 passed。

## M1 验收记录

- 单测：见 `tests/`，`pytest tests -q`。
- 作用域锁定实测：`--platforms enshan` 只返回 `right.com.cn` 的结果。
- 全量实测（`--limit 2 --read-top 1`）：19 个平台中 15 个有结果；读正文成功 8 / 失败 7（失败原因逐条记录）；ScriptCat、Reddit 明确报「需要浏览器搜索（M2）」。

/**
 * Super Search 面板双语层（默认中文；左侧底部可一键切换全中文 / 全英文）。
 *
 * 做什么：对面板静态 HTML 与 JS 动态渲染出的文案做整页翻译（文本节点 + placeholder/aria-label/title）。
 * 输入：页面 DOM 与 localStorage 里的 ws-lang（zh/en）；输出：整页中文或整页英文。
 * 为什么用「中文原文 → 英文词表 + 正则模板」而不是给每个元素加 data-i18n：
 *     面板是零框架的 vanilla JS，动态文案很多且带插值；统一走 DOM 翻译可以让静态与动态文案共用
 *     一套词表，切回中文时按保存的原文还原，不需要改每个渲染函数。
 * 注意：代码块、URL、结果标题/摘要/正文与输入值不翻译（避免破坏外部数据与配置值）。
 */
(function () {
  'use strict';

  /** 中文原文 → 英文（整句/整词精确匹配）。 */
  const EN = {
    // ── 顶部/侧栏/通用 ──
    'Super Search — 聚合搜索网关': 'Super Search — Aggregated Search Gateway',
    '聚合搜索 · 超聚合网关': 'Aggregated search · meta gateway',
    '首页': 'Home',
    '总览': 'Overview',
    '设置': 'Settings',
    '引擎': 'Engines',
    '社区搜索': 'Community',
    '生活服务': 'Life',
    '源目录': 'Sources',
    '监控与接入': 'Ops',
    '正在连接网关…': 'Connecting to gateway…',
    '反色': 'Invert',
    '切换明暗主题': 'Toggle light/dark theme',
    '主导航': 'Main navigation',
    '页面': 'Pages',
    '源数量': 'Source count',
    '界面语言': 'Interface language',
    '关闭': 'Close',
    '关闭详情': 'Close details',
    '令牌': 'Token',
    '仅在配置了 authToken 时需要': 'Only needed when authToken is configured',

    // ── 首页 ──
    '把问题扔进': 'Throw your question into',
    '一整张搜索网。': 'a whole search net.',
    '多引擎聚合 · 语言 × 出口两层路由 · 社区 / 社交 / 视频统一入口':
      'Multi-engine aggregation · language × egress routing · one entry for community / social / video',
    '输入关键词回车即可搜索；需要看状态、引擎配置或社区/源目录，请从左侧切换页面。':
      'Type a query and press Enter; switch pages on the left for status, engine settings, community or sources.',
    '自动语言': 'Auto language',
    '中文': 'Chinese',
    '英文': 'English',
    '条数': 'Results',
    '不限时间': 'Any time',
    '一天内': 'Past day',
    '一周内': 'Past week',
    '一月内': 'Past month',
    '一年内': 'Past year',
    '搜索': 'Search',
    '还没有搜索。第一条查询会出现在这里。': 'No search yet. Your first query will appear here.',
    '全网搜索': 'Web search',
    '输入查询，回车开始…': 'Enter a query and press Enter…',
    '返回条数': 'Result count',
    '时间范围': 'Time range',
    '全网搜索结果': 'Web search results',

    // ── 总览 / 设置 ──
    '网关的': "Gateway's",
    '实时体温。': 'live vitals.',
    '网络出口、本月花费、支付策略与配置文件；引擎启用与子引擎管理在左侧「引擎」页。':
      'Network egress, monthly spend, paid policy and config file; engine settings live on the Engines page.',
    '网关状态、在线引擎、接入源与本月花费；网络、预算、权重等设置请到左侧「设置」页。':
      'Gateway status, online engines, sources and monthly spend; network, budget and weights live under Settings.',
    '把网关调成': 'Tune the gateway',
    '你要的样子。': 'the way you want.',
    '网络出口、付费策略、排序权重、引擎偏好与社区开关集中在这里，保存后立即生效。':
      'Network egress, paid policy, ranking weights, engine preferences and community switches — saved and applied immediately.',
    '网关概览': 'Gateway overview',
    '在线引擎': 'Online engines',
    '已启用 / 全部': 'Enabled / total',
    '接入源': 'Sources',
    'Web 引擎 + 社区平台': 'Web engines + community platforms',
    '社区平台': 'Community platforms',
    '默认池 / 全部': 'Default pool / total',
    '本月花费': 'Monthly spend',
    '受月限额与总闸约束': 'Bounded by monthly and lifetime caps',
    '网络与预算': 'Network & budget',
    '搜索偏好': 'Search preferences',
    '网络': 'Network',
    '梯子总开关（关闭=仅直连）': 'Proxy master switch (off = direct only)',
    '出口模式': 'Egress mode',
    '自动（按引擎选择）': 'Auto (per engine)',
    '自动': 'Auto',
    '仅直连': 'Direct only',
    '仅代理': 'Proxy only',
    '每个源默认走直连还是梯子见源目录；关闭梯子总开关后，需要代理的 Web 引擎与社区平台会跳过并说明原因。':
      'See Sources for each source\'s default egress; when the proxy master is off, proxy-needing web engines and community platforms are skipped with a reason.',
    '付费策略': 'Paid policy',
    '免费优先': 'Free first',
    '可转付费': 'Allow paid',
    '月限额 ¥': 'Monthly cap ¥',
    '月限额按自然月统计，每月 1 号归零；填 0 表示不限制。':
      'Monthly cap resets on the 1st; 0 means unlimited.',
    '更多预算设置': 'More budget settings',
    '累计总闸 ¥': 'Lifetime cap ¥',
    '累计总闸量的是历史总花费，只涨不降，越用越紧；默认 0＝不限制。':
      'Lifetime cap tracks all historical spend; 0 = unlimited.',
    '配置': 'Config',
    '保存并生效': 'Save & apply',
    '保存偏好并生效': 'Save preferences',
    '排序权重': 'Ranking weights',
    '预设': 'Preset',
    '选预设自动填四格；手改任意一格切换为 custom。单次搜索可用 weight_preset / weights 覆盖。':
      'Picking a preset fills all four fields; editing any field switches to custom. Per-query overrides: weight_preset / weights.',
    '排序权重预设': 'Ranking weight preset',
    'rank 权重': 'rank weight',
    'consensus 权重': 'consensus weight',
    'trust 权重': 'trust weight',
    'freshness 权重': 'freshness weight',
    'rank': 'rank',
    'consensus': 'consensus',
    'trust': 'trust',
    'freshness': 'freshness',
    '引擎偏好与并发': 'Engine preferences & concurrency',
    '默认优先引擎': 'Preferred engines',
    '如 exa,deepseek（按顺序，逗号分隔）': 'e.g. exa,deepseek (ordered, comma separated)',
    '每次最多并行': 'Max parallel providers',
    '每次最多并行引擎数': 'Max providers per search',
    '优先引擎指定即优先（仍受出口与额度闸门约束）；并发默认 3、上限 8。':
      'Preferred engines are picked first (still subject to egress and quotas); default concurrency 3, max 8.',
    '社区': 'Community',
    '按意图自动带社区（口碑 / 评价 / 避坑…）': 'Attach community by intent (reviews / opinions / pitfalls…)',
    '意图默认平台': 'Intent platforms',
    '意图自动带社区的平台': 'Platforms attached automatically by intent',
    '禁用的社区平台': 'Disabled community platforms',
    '逗号分隔平台 id，留空=全启用': 'Comma-separated platform ids; blank = all enabled',
    '口碑/评价类查询自动附带社区速览；禁用的平台在源目录显示未启用，默认池与点名都会跳过。':
      'Review/opinion queries attach a community preview; disabled platforms show as disabled and are skipped everywhere.',

    // ── 引擎页 ──
    '顶层引擎，': 'Top-level engines,',
    '一层管完。': 'all in one layer.',
    'FreeSearch 这类聚合引擎的子引擎不再平铺在矩阵里：父行只有一个「全部启用」开关，单个子引擎的禁用与启用在其右侧详情页里。':
      'Sub-engines of aggregate engines such as FreeSearch are no longer flat rows: the parent row has one Enable-all switch and per-sub-engine toggles live in its details drawer.',
    '实心点＝语言相关度；额度用完会自动降级到匿名档（支持的话）。':
      'Filled dots = language relevance; exhausted quota falls back to keyless tier when supported.',
    '引擎矩阵': 'Engine matrix',
    '出口': 'Egress',
    '额度': 'Quota',
    '状态': 'Status',
    '启用': 'Enabled',
    '测一下': 'Test',
    '测试中': 'Testing',
    '未启用': 'Disabled',
    '已启用': 'Enabled',
    '正常': 'OK',
    '无 key': 'No key',
    '额度/总闸': 'Quota / cap',
    '鉴权失败': 'Auth failed',
    '限流': 'Rate limited',
    '网络': 'Network',
    '响应格式': 'Bad response',
    '临时故障': 'Transient',
    '请求被拒': 'Rejected',
    '请求失败': 'Request failed',
    '冷却': 'Cooldown',
    '不设': 'No cap',
    '次总量': 'total',
    '次/月': '/mo',
    '次/日': '/day',
    '不限': 'Unlimited',
    '调用次数：今日 / 本月 / 累计': 'Calls: today / month / total',
    '计费周期次数上限。留空＝用引擎默认；0＝一次都不许打':
      'Billing-cycle call cap. Blank = engine default; 0 = never call',
    '这个引擎要 key，先在上面填': 'This engine needs a key; fill it in above',
    '打一条最小查询，验证 key 与出口': 'Run a minimal query to verify the key and egress',
    '调用成功但一条结果都没拿到，可能被反爬拦了':
      'Call succeeded but returned zero results; likely blocked by anti-bot',
    '这次失败不进冷却，改好再点一次即可': 'This failure does not trigger cooldown; fix and retry',
    '全部启用': 'Enable all',
    '已禁用': 'Disabled',
    '启用中': 'Enabling',
    '组成': 'Composition',
    '说明': 'Notes',
    '主开关会同时开关父引擎与全部子引擎；下面的子项可单独禁用或启用，保存后生效。':
      'The master switch toggles the parent and all sub-engines; individual items below can be toggled and saved.',
    '全部启用（主开关）': 'Enable all (master switch)',
    '启用父引擎及全部子引擎': 'Enable parent and all sub-engines',
    '这个引擎没有子引擎。': 'This engine has no sub-engines.',
    '打开二级页面：全部启用 / 单个子引擎禁用': 'Open drawer: enable all / toggle sub-engines',
    '已配置（留空不改）': 'Configured (blank keeps current)',
    '未配置': 'Not configured',
    '已启用 / 全部': 'Enabled / total',

    // ── 社区页 ──
    '社区里的': 'First-hand voices',
    '一手声音。': 'from communities.',
    '酷安 · 小红书 · Linux.do · 抖音 · 微博 · 知乎 · B站 · X … 按平台点名，读正文，标明读法。':
      'Coolapk · Xiaohongshu · Linux.do · Douyin · Weibo · Zhihu · Bilibili · X … name platforms, read posts, label the method.',
    '作用域锁定：点到哪个平台就只查哪个平台，不混入域外结果；读不到正文会明确标失败原因。':
      'Scope-locked: only the named platforms are searched; read failures state their reason.',
    '每平台': 'Per platform',
    '每平台返回条数': 'Results per platform',
    '读前': 'Read top',
    '每平台读取正文条数': 'Posts to read per platform',
    '实时浏览器': 'Live browser',
    '方式': 'Method',
    '只用直搜 / API': 'Direct / API only',
    '只用浏览器': 'Browser only',
    '社区搜索方式': 'Community search method',
    '使用登录态': 'Use login state',
    '搜社区': 'Search community',
    '较慢：site 搜索 / 平台 API → web_fetch → ego lite 浏览器兜底，通常 10–120 秒，浏览器兜底更久；最长等待约 11 分钟。默认不登录（匿名）；勾选「使用登录态」后可选登录平台优先走浏览器登录态，失效自动回退匿名。':
      'Slow: site search / platform API → web_fetch → browser fallback, usually 10–120s (longer with browser). Max wait about 11 minutes. Anonymous by default; with "Use login state", optional-login platforms try browser login first and fall back to anonymous.',
    '平台范围': 'Platform scope',
    '正在读取源目录…': 'Loading source catalog…',
    '默认池': 'Default pool',
    '全选': 'Select all',
    '清空': 'Clear',
    '还没有社区搜索。选好平台，输入关键词开始。': 'No community search yet. Pick platforms and enter a query.',
    '社区搜索结果': 'Community results',
    '社区热榜': 'Community trending',
    '全网热榜': 'Trending everywhere',
    '看热榜': 'Load trending',
    '主题过滤（可选，如 AI）': 'Topic filter (optional, e.g. AI)',
    '热榜主题过滤': 'Trending topic filter',
    'V2EX · Hacker News · B站 · 今日头条 · 抖音 · 百度热搜；自动把不同平台的同一事件合并为「同频热点」。单源失败会单独标出。':
      'V2EX · Hacker News · Bilibili · Toutiao · Douyin · Baidu Hot; the same event across platforms is merged into a cross-platform cluster. Single-source failures are shown.',
    '已选': 'Selected',
    '免登录': 'No login',
    '可选登录': 'Optional login',
    '需登录': 'Login required',
    '必须登录': 'Login required',
    '已用登录态': 'Logged in',
    '匿名·可选登录': 'Anonymous · optional login',
    '搜索失败': 'Search failed',
    '未知错误': 'Unknown error',
    '未知原因': 'Unknown reason',
    '（该平台没有结果）': '(no results on this platform)',
    '展开正文节选': 'Show excerpt',
    '跳过': 'Skipped',
    '作者': 'Author',
    '读法': 'Via',
    '先输入关键词': 'Enter a query first',
    '搜索中…': 'Searching…',
    '抓取失败': 'Fetch failed',
    '抓取中…': 'Fetching…',
    '正在并行抓取各平台热榜…': 'Fetching trending boards in parallel…',
    '（没有匹配条目）': '(no matching items)',
    '还没有调用记录': 'No call logs yet',

    // ── 生活服务页 ──
    '火车、附近、': 'Trains, nearby,',
    '出门就用。': 'ready for the road.',
    '12306 查票/中转/起售/选车 · 滴滴估价 · 高德周边/路线 · 手机定位与地理编码，全部内置。':
      '12306 tickets/transfers/sale time/decide · Didi estimate · AMap nearby/routes · phone location & geocode, all built in.',
    '与 MCP': 'Shares the same',
    '共用同一个': '',
    '入口；选服务后只会提交该服务需要的字段。': 'endpoint as MCP super_life; only fields needed by the selected service are submitted.',
    '生活服务查询': 'Life service query',
    '生活服务类型': 'Life service type',
    '服务': 'Service',
    '12306 查火车票': '12306 train tickets',
    '12306 火车票': '12306 train tickets',
    '12306 中转换乘': '12306 transfers',
    '12306 起售时间': '12306 sale time',
    '12306 选车决策': '12306 decide',
    '滴滴打车估价': 'Didi taxi estimate',
    '附近好玩 / 周边': 'Nearby places',
    '定位 / 地理编码': 'Location / geocode',
    '高德路线规划': 'AMap directions',
    '出发': 'From',
    '到达': 'To',
    '广州南 / 北京 / 地址': 'Guangzhou South / Beijing / address',
    '出发站或起点地址': 'Origin station or address',
    '深圳北 / 上海 / 地址': 'Shenzhen North / Shanghai / address',
    '到达站或终点地址': 'Destination station or address',
    '日期': 'Date',
    '出发日期': 'Departure date',
    '车站': 'Station',
    '广州南 / 武汉': 'Guangzhou South / Wuhan',
    '车站或城市名': 'Station or city',
    '中转站': 'Transfer station',
    '限定中转站': 'Limit transfer station',
    '可选': 'Optional',
    '偏好': 'Preference',
    '平衡': 'Balanced',
    '最快': 'Fastest',
    '最便宜': 'Cheapest',
    '选车偏好': 'Decide preference',
    '席别': 'Seat class',
    '主看席别': 'Preferred seat class',
    '最早发车': 'Earliest depart',
    '最晚发车': 'Latest depart',
    '最晚到达': 'Latest arrive',
    '最早发车时间': 'Earliest departure time',
    '最晚发车时间': 'Latest departure time',
    '最晚到达时间': 'Latest arrival time',
    '起点经度': 'Origin lon',
    '起点纬度': 'Origin lat',
    '终点经度': 'Dest lon',
    '终点纬度': 'Dest lat',
    '起点经度 (GCJ-02)': 'Origin longitude (GCJ-02)',
    '起点纬度 (GCJ-02)': 'Origin latitude (GCJ-02)',
    '终点经度 (GCJ-02)': 'Destination longitude (GCJ-02)',
    '终点纬度 (GCJ-02)': 'Destination latitude (GCJ-02)',
    '城市': 'City',
    '广州（公交/地理编码可选）': 'Guangzhou (optional for transit/geocode)',
    '起点名': 'Origin name',
    '终点名': 'Destination name',
    '起点名称': 'Origin name',
    '终点名称': 'Destination name',
    '半径米': 'Radius (m)',
    '周边半径（米）': 'Nearby radius (m)',
    '品类': 'Category',
    '周边品类': 'Nearby category',
    '全部': 'All',
    '吃': 'Food',
    '买': 'Shopping',
    '生活': 'Daily',
    '玩乐': 'Fun',
    '关键词': 'Keyword',
    '可选，如 火锅': 'Optional, e.g. hotpot',
    '周边关键词': 'Nearby keyword',
    '定位方式': 'Location mode',
    '当前位置': 'Current location',
    '地址转坐标': 'Address to coords',
    '地址': 'Address',
    '广州塔（geocode 用）': 'Canton Tower (for geocode)',
    '要查的地址': 'Address to geocode',
    '出行方式': 'Travel mode',
    '步行': 'Walking',
    '驾车': 'Driving',
    '骑行': 'Cycling',
    '公交': 'Transit',
    '查一下': 'Run',
    '火车票走 12306 公开接口（可能被反爬）；附近/路线走高德（个人配额 5000 次/月）；不填坐标时附近与定位用手机最新定位。最长等待约 20–60 秒。':
      'Train tickets use 12306 public endpoints (may hit anti-bot); nearby/routes use AMap (5,000 calls/month); blank coords use the phone\'s latest location. Max wait about 20–60s.',
    '还没有查询。选好服务，填参数开始。': 'No query yet. Pick a service and fill the fields.',
    '生活服务结果': 'Life service results',
    '查询中…': 'Running…',
    '已发给网关，正在调用内置生活服务…': 'Sent to gateway; calling built-in life service…',
    '（无摘要）': '(no summary)',
    '调用失败': 'Call failed',
    '成功': 'OK',
    '失败': 'Failed',

    // ── 源目录页 ──
    '一张表，': 'One table,',
    '看清所有入口。': 'every entry at a glance.',
    'Web 引擎、社区、社交、视频平台的能力、工具链与登录要求。点任意一行查看详情。':
      'Capabilities, tool chains and login requirements for web engines, communities, social and video platforms. Click a row for details.',
    '以后新增抖音、微博、知乎之类的平台，只改': 'New platforms only need a change to',
    '，这里会自动出现。': ', and they appear here automatically.',
    '全部类型': 'All kinds',
    '全部层级': 'All tiers',
    'first 默认池': 'first (default pool)',
    'optional 点名': 'optional (by name)',
    'experimental 实验': 'experimental',
    '仅启用': 'Enabled only',
    '筛选 id / 名称 / 能力…': 'Filter id / name / capability…',
    '筛选源': 'Filter sources',
    '按类型筛选': 'Filter by kind',
    '按层级筛选': 'Filter by tier',
    '按层筛选': 'Filter by layer',
    '网页搜索': 'Web search',
    '浏览器能力': 'Browser capability',
    '类型': 'Kind',
    '层级': 'Tier',
    '认证': 'Auth',
    '需要登录': 'Needs login',
    '是（浏览器登录态）': 'Yes (browser login)',
    '否': 'No',
    '域名': 'Domains',
    '备注': 'Notes',
    '能力': 'Capabilities',
    '工具链': 'Tool chain',
    '主分类': 'Primary category',
    '标签': 'Tags',
    '地区': 'Region',
    '默认出口': 'Default egress',
    '登录态': 'Login mode',

    // ── 监控与接入页 ──
    '监控、配额，': 'Monitoring, quotas,',
    '以及接入。': 'and access.',
    '指标、调用日志与 MCP 接入片段集中在这里；进程重启后内存指标清零。':
      'Metrics, call logs and MCP connection snippets; in-memory metrics reset on restart.',
    '指标': 'Metrics',
    '调用': 'Calls',
    '最大': 'Max',
    '延迟只统计成功调用；进程重启后清零。': 'Latency only counts successful calls; resets on restart.',
    '接入': 'Connect',
    '连同一个常驻进程即可，额度账本与缓存只有一份。':
      'Connect to the same long-running process; quota ledger and cache stay shared.',
    '调用日志': 'Call logs',
    '时间': 'Time',
    '查询': 'Query',
    '语言': 'Language',
    '使用': 'Used',
    '费用': 'Cost',
    '耗时': 'Latency',
    'FreeSearch 内置引擎': 'FreeSearch built-in engines',
    '进程内': 'in-process',
    'Claude Code 命令行': 'Claude Code CLI',
    '--scope user 让所有项目都能用；只想给当前项目就改成 local。TOKEN 会留在 shell 历史里，用完记得清。':
      '--scope user makes it available to all projects; use local for this project only. TOKEN stays in shell history — clear it when done.',
    '--scope user 让所有项目都能用；只想给当前项目就改成 local。':
      '--scope user makes it available to all projects; use local for this project only.',
    'HTTP 配置': 'HTTP config',
    '支持 HTTP 传输的客户端（Claude Code、Cursor 等）的 mcpServers 段；只认 stdio 的客户端用右边那段。':
      'mcpServers snippet for clients supporting HTTP transport (Claude Code, Cursor, …); stdio-only clients use the snippet on the right.',
    'stdio 配置': 'stdio config',
    '只认子进程的客户端走这条。stdio 不经过 HTTP，所以不需要 TOKEN；command 用的是本机 node 的绝对路径。':
      'For subprocess-only clients. stdio bypasses HTTP, so no TOKEN is needed; command is the absolute path of local node.',
    '配置了 authToken：先在页脚填 TOKEN，下面的片段才会带上认证头。':
      'authToken is configured: enter TOKEN in the footer so the snippets include auth headers.',
    '复制': 'Copy',
    '已复制': 'Copied',
    '复制失败': 'Copy failed',

    // ── 动态短词 ──
    '未选中': 'Not selected',
    '无此引擎': 'Unknown engine',
    '已关闭': 'Disabled',
    '语言不匹配': 'Language mismatch',
    '直连不通': 'Direct unreachable',
    '代理不通': 'Proxy unreachable',
    '额度用尽': 'Quota exhausted',
    '冷却中': 'Cooling down',
    '免费模式下跳过': 'Skipped (free only)',
    '撞闸停用': 'Blocked by cap',
    '出口已按策略关闭': 'Egress disabled by policy',
    '可达': 'Reachable',
    '不可达': 'Unreachable',
    '无': 'None',
    '自定义': 'Custom',
    '通用默认': 'General default',
    '重权威': 'Authority',
    '高质量来源优先': 'Prefer high-trust sources',
    '重新鲜': 'Fresh',
    '新闻 / 时效话题': 'News / timely topics',
    '多源共识': 'Consensus',
    '事实核查 / 交叉验证': 'Fact-checking / cross-validation',
    '自定义：直接修改下面四个权重数字': 'Custom: edit the four weights below',
    '状态还没加载成功，先刷新页面': 'Status not loaded yet; refresh the page',
    '状态还没加载成功，先填好 TOKEN 或刷新页面': 'Status not loaded yet; enter TOKEN or refresh the page',
    '权重必须是非负数且总和大于 0': 'Weights must be non-negative and sum to > 0',
    '权重不能留空（不需要该项请填 0）': 'Weights cannot be blank (enter 0 if not needed)',
    '并发数必须是 1–8 的整数': 'Concurrency must be an integer 1–8',
    '保存中…': 'Saving…',
    '已保存并生效': 'Saved and active',
    '已保存': 'Saved',
    '命中缓存': 'Cache hit',
    '没有结果': 'No results',
    'Web 引擎': 'Web engines',
    '开发者': 'Developer',
    '安全': 'Security',
    '问答/论坛': 'Q&A / Forum',
    '社交': 'Social',
    '视频': 'Video',
    '资讯': 'News',
    '财经': 'Finance',
    '购物': 'Shopping',
    '代码': 'Code',
    '论文': 'Papers',
    '源目录不可用': 'Source catalog unavailable',
    '正在读取…': 'Loading…',
    '没有匹配的源，换个筛选条件试试。': 'No matching sources; try another filter.',
    '出口·梯子': 'Egress · proxy',
    '出口·直连': 'Egress · direct',
    '出口·自定义': 'Egress · custom',
    '源目录刷新失败，以下为上次快照': 'Catalog refresh failed; showing last snapshot',
    '社区搜索返回结构不符合预期': 'Unexpected community search response shape',
    '热榜返回结构不符合预期': 'Unexpected trending response shape',
    '生活服务返回结构不符合预期': 'Unexpected life service response shape',
    '失败：': 'Failed: ',

    // ── 新设置页 ──
    '网络与预算设置': 'Network & budget settings',
    '语言设置': 'Language',
    '显示语言': 'Display language',
    '整页切换：要么全中文，要么全英文；选择会记在本机浏览器里。':
      'Switches the whole page between Chinese and English; saved in this browser.',
    '状态与花费在「总览」页；这里只放可调项，改完记得点对应的保存按钮。':
      'Status and spend live on Overview; this page holds all tunable options — remember to click the matching Save button.',
    '周期 · 次总量': 'cycle · total',
    '周期 · 次/月': 'cycle · /month',
    '每日 · 次/日': 'daily · /day',
    '每月 · 次/月': 'monthly · /month',
    '本月': 'This month',
    '今日': 'Today',
    '累计': 'Total',
    '日限': 'Daily cap',
    '月限': 'Monthly cap',
    'SEARCH GATEWAY / 控制台': 'SEARCH GATEWAY / CONSOLE',
    '酷安 · 小红书 · Linux.do · 抖音 · 微博 · 知乎 · B站 · X … 这里看平台状态、登录态与出口；搜索请走 MCP':
      'Coolapk · Xiaohongshu · Linux.do · Douyin · Weibo · Zhihu · Bilibili · X … platform status, login mode and egress live here; search via MCP',
    '或': 'or',
    '社区 / 社交 / 视频平台统一从源目录读取；登录态、出口与启停都在下方状态表里维护。':
      'Community / social / video platforms all come from the source catalog; sign-in state, egress and enablement are maintained in the table below.',
    '社区平台状态': 'Community platform status',
    '默认池（first）是普通查询按意图自动带社区时默认使用的平台；optional / experimental 需显式点名。启用/禁用与意图平台在「设置 → 社区」里改。':
      'Default pool (first) platforms are attached automatically by intent for ordinary queries; optional / experimental ones must be named explicitly. Enable/disable and intent platforms are configured under Settings → Community.',
    '平台': 'Platform',
    '出门服务，': 'Life services,',
    '看状态就够了。': 'status at a glance.',
    '12306 查票/中转/起售/选车 · 滴滴估价 · 高德周边/路线 · 手机定位与地理编码；这里只放状态、官方配额、调用次数与次数上限，调用走 MCP':
      '12306 tickets/transfers/sale time/decide · Didi estimate · AMap nearby/routes · phone location & geocode; this page shows status, official quotas, call counts and caps; invoke via MCP',
    '配额与单价按官网公开说明：高德个人认证日配额与 30 元/万次、滴滴 MCP 文档、12306 公开接口；次数与消费记入同一本额度账本。':
      'Quotas and unit prices follow official docs: AMap personal daily quotas and ¥30/10k calls, Didi MCP docs, 12306 public endpoints; calls and spend share the same ledger.',
    '生活服务矩阵': 'Life service matrix',
    '次数 = 今日 / 本月 / 累计成功调用；次数上限留空用官网默认（高德个人认证：周边 100/日、地理编码与路径规划 5000/日），填 0 = 停用；超出免费额度后按官网单价记账（路径/地理 ¥0.003/次，搜索 ¥0.003/次）。':
      'Calls = successful today / this month / total; blank caps use official defaults (AMap personal: nearby 100/day, geocode & routes 5,000/day), 0 = disabled; calls beyond the free quota are charged at the official unit price (routes/geocode ¥0.003/call, search ¥0.003/call).',
    '官网配额 / 单价': 'Official quota / price',
    '调用次数': 'Calls',
    '次数上限': 'Call caps',
    '每日': 'daily',
    '每月': 'monthly',
    '官网': 'Official',
    '国内': 'China',
    '海外': 'Global',
    '直连': 'Direct',
    '代理': 'Proxy',
    '已禁用': 'Disabled',
    '默认池': 'Default pool',
    '可选': 'Optional',
    '实验': 'Experimental',
    '上次失败': 'Last failed',
    '网络与浏览器': 'Network & browser',
    '引擎健康': 'Engine health',
    '账本与运行': 'Ledger & runtime',
    '运行状态': 'Runtime status',
    '需点名': 'By name',
    '内置': 'Built-in',
    '一级引擎': 'Tier 1 engine',
    '默认启用': 'Enabled by default',
    '内置 · 默认启用': 'Built-in · enabled by default',
    '所有引擎状态正常': 'All engines healthy',
    '网络': 'Network',
    '浏览器': 'Browser',

    '无需 key': 'No key needed',
    '共用高德 Key（已配置）': 'Shared AMap key (configured)',
    '共用高德 Key（未配置）': 'Shared AMap key (not configured)',
    'location/route 共用': 'shared by location/route',
    'KEY：滴滴 Key 填在 taxi 行；高德 Key 填在 nearby 行（location / route 共用）；留空则继续用环境变量或 HKCU 里的 AMAP_KEY / DIDI_MCP_KEY。次数上限留空用官网默认（高德个人认证：周边 100/日、地理编码与路径规划 5000/日），填 0 = 停用；超出免费额度后按官网单价记账（路径/地理 ¥0.003/次，搜索 ¥0.003/次）。改完点右上角「保存并生效」。':
      'KEY: enter the Didi key on the taxi row; enter the AMap key on the nearby row (shared by location/route); leave blank to keep using AMAP_KEY / DIDI_MCP_KEY from env or HKCU. Blank caps use official defaults; 0 = disabled; overage is charged at official unit price. Click Save & apply.',

    '恢复默认': 'Reset defaults',
    '官网': 'Official site',
    '分类与权威度': 'Categories & authority',

    '兜底平台（判断层没命中时）': 'Fallback platforms (when router misses)',
    '如 zhihu,weibo（逗号分隔平台 id）': 'e.g. zhihu,weibo (comma-separated ids)',
    '意图自动带社区的兜底平台': 'Fallback platforms for intent-based community preview',
    '判断层：口碑/评价/避坑类查询先按「查询主题 × 平台主分类/标签」自动判断去哪些社区和顺序（例：小米14 口碑 → 酷安(数码/硬件·手机) 先，小红书(生活/消费·测评/种草) 次但必须登录会被匿名跳过）；分类/地区/出口可在社区状态表里改。判断不出主题时才用上面的兜底平台。「禁用的社区平台」是全局黑名单：填进去的平台在源目录显示已禁用，默认池和显式点名都会跳过。':
      'Router: review/opinion queries pick and rank communities by query topic × platform primary category/tags (e.g. Xiaomi 14 reviews → Coolapk (Digital/Hardware · phones) first, Xiaohongshu (Life/Consumer · reviews) second but skipped anonymously since login is required). Categories/region/egress can be edited in the community status table. Fallback platforms are used only when no topic matches. "Disabled platforms" is a global blocklist skipped everywhere.',

    '去登录': 'Sign in',
    '正在打开…': 'Opening…',
    '正在打开浏览器登录页…': 'Opening browser sign-in page…',
    '已在 ego lite 打开登录页，请登录后回到面板': 'Sign-in page opened in ego lite; come back after signing in',
    '已在系统浏览器打开登录页，请登录后回到面板': 'Sign-in page opened in your browser; come back after signing in',
    '点击切换启用 / 禁用': 'Click to toggle enabled / disabled',
    '在 ego lite（优先）或系统浏览器打开平台登录页': 'Open the platform sign-in page in ego lite (preferred) or the system browser',
    '主分类': 'Primary category',
    '开发者/开源': 'Developer / Open source',
    '新闻/资讯': 'News',
    '数码/硬件': 'Digital / Hardware',
    '安全/逆向': 'Security / Reversing',
    '社区/问答': 'Community / Q&A',
    '视频/短视频': 'Video / Short video',
    '用户脚本': 'Userscripts',
    '生活/消费': 'Life / Consumer',
    '主机/服务器': 'Hosting / Servers',
    '金融/预测': 'Finance / Prediction',
    '求职/教育': 'Jobs / Education',
    '学术/论文': 'Academic / Papers',
    '搜索引擎': 'Search engine',
    '生活服务': 'Life services',
    '插件扩展': 'Plugins',
  };

  /** 英文/混合原文在中文模式下的显示修正（其余英文技术词保持原样）。 */
  const ZH_FIX = {
    '01 — SEARCH': '01 — 搜索',
    '02 — OVERVIEW': '02 — 概览',
    '03 — SETTINGS': '03 — 设置',
    '04 — ENGINES': '04 — 引擎',
    '05 — COMMUNITY & SOCIAL': '05 — 社区与社交',
    '06 — LIFE SERVICES': '06 — 生活服务',
    '07 — SOURCE CATALOG': '07 — 源目录',
    '08 — OBSERVABILITY & ACCESS': '08 — 监控与接入',
    'ENGINE MATRIX': '引擎清单',
    'TRENDING / DISCOVER': '热榜 / 发现',
    'METRICS': '运行指标',
    'CONNECT': 'MCP 接入',
    'LOG': '调用记录',
    'SOURCE': '源详情',
    'SEARCH GATEWAY / 控制台': '搜索网关 / 控制台',
    'rank': '名次',
    'consensus': '共识',
    'trust': '权威',
    'freshness': '时效',
    'custom': '自定义',
    'first 默认池': '默认池 (first)',
    'optional 点名': '点名 (optional)',
    'experimental 实验': '实验 (experimental)',
    'score': '得分',
    '周期 · 次总量': '周期 · 累计总量',
    '周期 · 次/月': '计费周期 · 次/月',
    '每日 · 次/日': '每日上限 · 次/日',
    '每月 · 次/月': '每月上限 · 次/月',
    'COMMUNITY STATUS': '平台清单',
    'LIFE MATRIX': '服务清单',
  };

  /** 动态插值文案的正则模板（按顺序匹配；输入整段 trimmed 文本，输出英文）。 */
  const EN_PATTERNS = [
    [/^请求超时（(\d+(?:\.\d+)?) 秒）$/, 'Request timed out ($1s)'],
    [/^接口返回的不是有效 JSON（HTTP (\d+)）$/, 'API returned invalid JSON (HTTP $1)'],
    [/^代理 (.+)$/, 'Proxy $1'],
    // 插值可能是界面中文（每日 · 次/日 / 12306 火车票）：先递归翻译再拼入英文模板，
    // 否则整句看着是英文、中间嵌着一段中文
    [/^(.+)次数上限（留空＝不设；0＝一次都不许打）$/, (_m, label) => `${translate(String(label), 'en').trim()} call cap (blank = no limit; 0 = never call)`],
    [/^(.+) 次数上限$/, (_m, label) => `${translate(String(label), 'en').trim()} call cap`],
    [/^¥([\d.]+)\/次$/, '¥$1/call'],
    [/^日(.*) · 月(.*) · 总(.*)$/, 'Day $1 · Month $2 · Total $3'],
    [/^日限 (.+)$/, 'Daily cap $1'],
    [/^月限 (.+)$/, 'Monthly cap $1'],
    [/^冷却 (\d+)s$/, 'Cooldown $1s'],
    [/^(\d+)ms · (\d+) 条$/, '$1ms · $2 results'],
    [/^本次记 ¥([\d.]+)$/, 'Charged ¥$1'],
    [/^启用 (.+)$/, (_m, label) => `Enable ${translate(String(label), 'en').trim()}`],
    [/^全部启用 (.+) 及其 (\d+) 个子引擎$/, (_m, label, n) => `Enable ${translate(String(label), 'en').trim()} and all ${n} sub-engines`],
    [/^全部启用 (.+) 及其子引擎$/, (_m, label) => `Enable ${translate(String(label), 'en').trim()} and all sub-engines`],
    [/^部分启用：(\d+\/\d+)，点一下全部启用$/, 'Partially enabled: $1; click to enable all'],
    [/^已全部启用，点一下全部禁用$/, 'All enabled; click to disable all'],
    [/^全部禁用，点一下全部启用（含子引擎）$/, 'All disabled; click to enable all (including sub-engines)'],
    [/^(.+) 的 key（(.+)）$/, '$1 key ($2)'],
    [/^(.+) 的 key$/, '$1 key'],
    // 社区状态表下拉的 aria-label（如 xiaohongshu 主分类）
    [/^(.+) 主分类$/, '$1 primary category'],
    [/^(.+) 地区$/, '$1 region'],
    [/^(.+) 出口$/, '$1 egress'],
    [/^子引擎 (\d+) · 管理 →$/, 'Sub-engines $1 · Manage →'],
    [/^直连 (.+?)　代理 (.+)$/, 'Direct $1 Proxy $2'],
    [/^出口模式：(.+)$/, 'Egress mode: $1'],
    [/^浏览器能力：—$/, 'Browser capability: —'],
    [/^浏览器能力：ego (.+?) ｜ 系统浏览器 (.+)$/, 'Browser: ego $1 | System $2'],
    [/^社区浏览器步骤可用$/, 'community browser steps ready'],
    [/^仅社区直搜\/API$/, 'community direct/API only'],
    [/^本月 ¥([\d.]+)(.*)$/, 'This month ¥$1$2'],
    [/^（不限额）$/, ' (no cap)'],
    [/^今日 ¥([\d.]+) ｜ 累计 ¥([\d.]+)$/, 'Today ¥$1 | Total ¥$2'],
    [/^本月已花 ¥([\d.]+)，达到月限额 ¥([\d.]+)$/, 'Spent ¥$1 this month; reached monthly cap ¥$2'],
    [/^累计 ¥([\d.]+) 达到总闸 ¥([\d.]+)$/, 'Total ¥$1 reached lifetime cap ¥$2'],
    [/^本月 ¥([\d.]+)（含在途调用）已达到月限额 ¥([\d.]+) 或累计闸门$/, 'This month ¥$1 (incl. in-flight) reached monthly cap ¥$2 or the lifetime cap'],
    [/^付费闸门已断：(.+)，所有付费引擎暂停。调高对应数字并保存即可恢复。$/, 'Paid gate tripped: $1. All paid engines paused; raise the limit and save to resume.'],
    [/^直连(.) 代理(.) ｜ $/, 'Direct $1 Proxy $2 | '],
    [/^(\d+)\/(\d+) 引擎启用 ｜ $/, '$1/$2 engines enabled | '],
    [/^配置文件尚不存在；点保存会新建。$/, 'Config file does not exist yet; saving will create it.'],
    [/^已保存并生效（已清理 (.+) 的粘贴格式）$/, 'Saved and active (cleaned pasted formatting from $1)'],
    [/^保存失败：(.+)$/, 'Save failed: $1'],
    [/^语言 (zh|en)（zh ([\d.]+) \/ en ([\d.]+)）$/, 'Language $1 (zh $2 / en $3)'],
    [/^使用 (.+)$/, 'Used $1'],
    [/^花费 ¥([\d.]+)$/, 'Cost ¥$1'],
    [/^降级 (.+)$/, 'Degraded $1'],
    [/^跳过 (.+)$/, 'Skipped $1'],
    [/^警告 (.+)$/, 'Warnings $1'],
    [/^来源 (.+) ｜ score ([\d.]+)$/, 'Sources $1 | score $2'],
    [/^搜索 (\d+) 次 ｜ 降级 (\d+) ｜ 缓存命中 (\d+) ｜ $/, 'Searches $1 | Degraded $2 | Cache hits $3 | '],
    [/^并发合并 (\d+) ｜ 已运行 (\d+) 分钟$/, 'Coalesced $1 | Uptime $2 min'],
    [/^跳过分布：(.+)$/, 'Skip breakdown: $1'],
    [/^还没有跳过记录$/, 'No skip records yet'],
    [/^ · 源 (.+)$/, ' · Source $1'],
    [/^引擎 (\d+)\/(\d+)(.*) · 直连(.) 代理(.)$/, 'Engines $1/$2$3 · Direct $4 Proxy $5'],
    [/^ · 目录刷新失败，以下为上次快照$/, ' · catalog refresh failed; showing last snapshot'],
    [/^已选 (\d+) \/ (\d+) 个平台（默认池 (\d+) 个）$/, 'Selected $1 / $2 platforms (default pool $3)'],
    [/^未选平台＝按默认池执行（(\d+) 个 first 级平台）$/, 'No platforms selected = default pool ($1 first-tier platforms)'],
    [/^源目录读取失败：(.+)$/, 'Failed to read source catalog: $1'],
    [/^源目录里没有社区\/社交平台$/, 'No community/social platforms in catalog'],
    [/^源目录刷新失败，以下为上次成功快照，可能已过期：(.+)$/, 'Catalog refresh failed; showing last good snapshot (may be stale): $1'],
    [/^显示 (\d+) \/ (\d+) 个源$/, 'Showing $1 / $2 sources'],
    [/^查看 (.+) 详情$/, 'View $1 details'],
    [/^动作 · (.+)$/, 'Action · $1'],
    [/^已启用 (\d+) \/ (\d+)（含父引擎）$/, 'Enabled $1 / $2 (including parent)'],
    [/^启用子引擎 (.+)$/, 'Enable sub-engine $1'],
    [/^1 个父引擎 \+ (\d+) 个子引擎$/, '1 parent engine + $1 sub-engines'],
    [/^子引擎（(\d+)）$/, 'Sub-engines ($1)'],
    [/^范围 (.+) ｜ 平台 (\d+) 个，$/, 'Scope $1 | Platforms: $2,'],
    [/^（无）$/, '(none)'],
    [/^有结果 (\d+) 个 ｜ 正文读到 (\d+) \/ 失败 (\d+) 条$/, 'With results: $1 | Body read $2 / failed $3'],
    [/^完成时间 (.+)$/, 'Finished $1'],
    [/^\[(.+)\] 结果缺失$/, '[$1] result missing'],
    [/^(.+) 条 · 正文 (\d+) 成 \/ (\d+) 败$/, '$1 results · body $2 ok / $3 failed'],
    [/^搜索失败：(.+)$/, 'Search failed: $1'],
    [/^读到正文 (\d+) 字 · (.+)$/, 'Read $1 chars · $2'],
    [/^未读到正文 · (.+)$/, 'No body · $1'],
    [/^未读正文 · (.+)$/, 'Body not read · $1'],
    [/^作者 (.+)$/, 'Author $1'],
    [/^读法 (.+)$/, 'Via $1'],
    [/^已发给 (.+)，正在按平台工具链执行…$/, 'Sent to $1; running platform tool chains…'],
    [/^失败：(.+)$/, 'Failed: $1'],
    [/^源 (\d+) 个 ｜ 有条目 (\d+) 个 ｜ 条目 (\d+) 条$/, '$1 sources | $2 with items | $3 items'],
    [/^ ｜ 跨平台热点 (\d+) 组 ｜ (.+)$/, ' | $1 cross-platform clusters | $2'],
    [/^同频热点 #(\d+) · (\d+) 个平台$/, 'Cross-platform cluster #$1 · $2 platforms'],
    [/^没有与「(.+)」相关的跨平台热点$/, 'No cross-platform clusters for "$1"'],
    [/^暂时没有跨平台热点$/, 'No cross-platform clusters right now'],
    [/^(\d+) 条 · (.+)$/, '$1 items · $2'],
    [/^热度 (.+)$/, 'Heat $1'],
    [/^热榜失败：(.+)$/, 'Trending failed: $1'],
    [/^提示：(.+)$/, 'Note: $1'],
    [/^服务 (.+) ｜ 来源 (.+) ｜ (.+)$/, 'Service $1 | Source $2 | $3'],
    [/^上次失败（(.+)）$/, 'Last failed ($1)'],
    [/^共 (\d+) 个平台 ｜ 默认池\(first\) (\d+) ｜ 可选\/实验 (\d+) ｜ 已启用 (\d+)$/, '$1 platforms | default pool (first) $2 | optional/experimental $3 | enabled $4'],
    [/^搜索 (\d+) 次 ｜ 降级 (\d+) ｜ 缓存命中 (\d+) ｜ 并发合并 (\d+) ｜ 已运行 (\d+) 分钟$/, 'Searches $1 | Degraded $2 | Cache hits $3 | Coalesced $4 | Uptime $5 min'],
    [/^已禁用 (.+)$/, 'Disabled $1'],
    [/^已启用 (.+)$/, 'Enabled $1'],
    [/^打开登录页失败：(.+)$/, 'Failed to open sign-in page: $1'],
    [/^启用 (\d+)\/(\d+) ｜ 冷却 (\d+) ｜ 有失败记录 (\d+)$/, 'Enabled $1/$2 | Cooling $3 | Failing $4'],
    [/^(.+) 冷却中（(\d+)s）$/, '$1 cooling down ($2s)'],
    [/^浏览器：ego (.) ｜ 系统 (.+) ｜ (.+)$/, 'Browser: ego $1 | System $2 | $3'],
    [/^社区禁用 (\d+) 个 ｜ 生活服务启用 (\d+)\/(\d+)$/, 'Community disabled $1 | Life enabled $2/$3'],
    [/^直连 (可达|不可达) ｜ 代理 (可达|不可达)$/, 'Direct $1 | Proxy $2'],
    [/^本月 ¥([\d.]+)(.*?) ｜ 今日 ¥([\d.]+) ｜ 累计 ¥([\d.]+)$/, 'Month ¥$1$2 | Today ¥$3 | Total ¥$4'],
    [/^付费闸门：(已断|正常) ｜ 策略 (.+)$/, 'Paid gate: $1 | Policy $2'],

  ];

  const STORAGE_KEY = 'ws-lang';
  let lang = 'zh';
  try {
    lang = localStorage.getItem(STORAGE_KEY) === 'en' ? 'en' : 'zh';
  } catch {
    lang = 'zh';
  }

  /** 文本节点原值与上次输出（切语言时可还原；应用重写内容时重新记录）。 */
  const textState = new WeakMap();
  const attrState = new WeakMap();
  let observer = null;

  /** 把一段原文翻译成目标语言。输入原文与语言；输出译文（无匹配返回原文）。 */
  function translate(raw, target) {
    const core = String(raw ?? '').trim();
    if (!core) return raw;
    const lead = raw.slice(0, raw.indexOf(core));
    const tail = raw.slice(raw.indexOf(core) + core.length);
    let out = core;
    if (target === 'en') {
      if (Object.prototype.hasOwnProperty.call(EN, core)) {
        out = EN[core];
      } else {
        for (const [re, rep] of EN_PATTERNS) {
          if (re.test(core)) {
            out = core.replace(re, rep);
            break;
          }
        }
      }
    } else if (Object.prototype.hasOwnProperty.call(ZH_FIX, core)) {
      out = ZH_FIX[core];
    }
    return lead + out + tail;
  }

  /** 不翻译的容器：代码、URL、结果正文、用户数据与标记了 data-no-i18n 的子树。 */
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'CODE', 'PRE', 'TEXTAREA', 'SVG']);
  const SKIP_CLASSES = new Set(['tab-en', 't', 's', 'u', 'src', 'life-item', 'mono', 'code']);
  const ATTRS = ['placeholder', 'aria-label', 'title'];

  /** 该元素是否属于不翻译区域。输入元素；输出布尔值。 */
  function skipElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (SKIP_TAGS.has(String(el.tagName || '').toUpperCase())) return true;
    if (el.hasAttribute && el.hasAttribute('data-no-i18n')) return true;
    const cls = typeof el.className === 'string' ? el.className.split(/\s+/) : [];
    if (cls.some((c) => SKIP_CLASSES.has(c))) return true;
    return false;
  }

  /** 翻译单个文本节点（带原文状态，切换语言可还原）。输入文本节点与语言；输出无。 */
  function translateTextNode(node, target) {
    let st = textState.get(node);
    const cur = node.nodeValue ?? '';
    if (!st || cur !== st.last) {
      st = { orig: cur, last: cur };
      textState.set(node, st);
    }
    const out = translate(st.orig, target);
    if (cur !== out) {
      node.nodeValue = out;
      st.last = out;
    }
  }

  /** 翻译元素的 placeholder / aria-label / title。输入元素与语言；输出无。 */
  function translateAttrs(el, target) {
    let map = attrState.get(el);
    if (!map) {
      map = {};
      attrState.set(el, map);
    }
    for (const name of ATTRS) {
      if (!el.hasAttribute || !el.hasAttribute(name)) continue;
      const cur = el.getAttribute(name) ?? '';
      let st = map[name];
      if (!st || cur !== st.last) {
        st = { orig: cur, last: cur };
        map[name] = st;
      }
      const out = translate(st.orig, target);
      if (cur !== out) {
        el.setAttribute(name, out);
        st.last = out;
      }
    }
  }

  /** 递归翻译一棵 DOM 子树。输入根节点与语言；输出无。 */
  function walk(node, target) {
    if (!node) return;
    if (node.nodeType === 3) {
      translateTextNode(node, target);
      return;
    }
    if (node.nodeType !== 1) return;
    if (skipElement(node)) return;
    translateAttrs(node, target);
    const children = node.childNodes;
    for (let i = 0; i < children.length; i += 1) walk(children[i], target);
  }

  /** 对整页应用当前语言（暂停 MutationObserver 避免自触发循环）。输入可选根；输出无。 */
  function apply(root) {
    if (typeof document === 'undefined') return;
    if (observer) observer.disconnect();
    try {
      walk(root || document.body, lang);
    } finally {
      if (observer && document.body) observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
  }

  /** 切换界面语言：保存到 localStorage、设置 html[data-lang] 并翻译整页。输入 'zh'|'en'；输出无。 */
  function setLang(next) {
    lang = next === 'en' ? 'en' : 'zh';
    try {
      localStorage.setItem(STORAGE_KEY, lang);
    } catch {
      // 隐私模式下写不进去不影响本次切换
    }
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.setAttribute('data-lang', lang);
    }
    apply(document.body);
  }

  /** 取当前语言。输入无；输出 'zh'|'en'。 */
  function getLang() {
    return lang;
  }

  // 暴露给 app.js 与测试
  if (typeof window !== 'undefined') {
    window.PanelI18n = { t: (zh) => translate(zh, lang), translate, apply, setLang, getLang, EN, ZH_FIX };
  }
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.setAttribute('data-lang', lang);
    // DOM 已解析完（脚本在 body 末尾）时立即翻译一次
    if (document.body) apply(document.body);
    if (typeof MutationObserver === 'function' && document.body) {
      // 动态渲染后自动跟随当前语言（app.js 的 textContent 更新也能覆盖）
      observer = new MutationObserver(() => apply(document.body));
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
  }
})();

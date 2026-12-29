(() => {
  const $ = (sel) => document.querySelector(sel);

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, value);
    }
    for (const child of children) if (child != null) node.append(child);
    return node;
  }

  // 禁用站点数据（Safari「阻止所有 Cookie」/企业策略）时 localStorage 会抛 SecurityError，
  // 顶层直接调用会让整个面板脚本中断
  const readLocal = (key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  const writeLocal = (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // 隐私模式下写不进去不影响本次会话
    }
  };

  let token = readLocal('ws-token') || '';
  let status = null;
  let pending = { providers: {} };
  /** 表单里有没有尚未保存的改动：有就不让 refresh 覆盖 */
  let dirtyPolicy = false;
  let dirtyNetwork = false;
  /** 搜索偏好（权重/优先引擎/并发）表单是否被改过：有就不让 5 秒轮询打回服务端值 */
  let dirtyPrefs = false;
  /** 统一源目录（/api/sources）：Web 引擎 + 社区/社交/视频平台；加载失败时保存错误文案 */
  let sourcesCatalog = null;
  /** 层目录（/api/layers）：web / community / life / browser + 插件层，用于源目录按类别分层展示 */
  let layersCatalog = null;
  /** 当前选中的源层筛选（空字符串=全部） */
  let activeLayer = '';
  let sourcesError = '';
  let sourcesSeq = 0;
  let communitySeq = 0;
  /** 当前打开的详情抽屉：kind 区分「源详情」与「引擎子引擎管理」，id 用于行高亮 */
  let currentDrawerKind = null;
  let currentDrawerId = null;
  /** 平台选择器是否已经用真实目录渲染过：只有首次才按 default_enabled 预勾选，之后保留用户选择 */
  let platformPickerReady = false;
  /** 社区搜索最长等待：660 秒（与 POST /api/community/search 的 Python 子进程 600s + 余量一致） */
  const COMMUNITY_TIMEOUT_MS = 660_000;

  // 界面统一中文：值是协议常量，展示才翻译
  const MODE_LABEL = { auto: '自动', 'direct-only': '仅直连', 'proxy-only': '仅代理' };
  const POLICY_LABEL = { 'free-only': '免费优先', 'allow-paid': '可转付费' };
  const SKIP_LABEL = {
    not_selected: '未选中',
    unknown_provider: '无此引擎',
    disabled: '已关闭',
    lang_mismatch: '语言不匹配',
    direct_unreachable: '直连不通',
    proxy_unreachable: '代理不通',
    quota_exhausted: '额度用尽',
    cooldown: '冷却中',
    paid_disabled: '免费模式下跳过',
    budget_exhausted: '撞闸停用',
    egress_disabled: '出口已按策略关闭',
  };
  const skipLabel = (reason) => SKIP_LABEL[reason] || reason;

  async function api(path, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (opts.body) headers['Content-Type'] = 'application/json';
    // 半开连接 / 事件循环卡住时 fetch 可能永不 settle：没有超时的话
    // finally 不执行，按钮会永久停在「…」，只能刷新整页
    const controller = new AbortController();
    // 同一个 timeoutMs 同时决定中止时刻与超时文案，避免两处各写一个默认值后漂移。
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(path, { ...opts, headers, signal: controller.signal });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401) throw new Error('需要 TOKEN，请在页脚填写');
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    // 2xx 但正文不是 JSON（代理错误页、被截断的响应）时给可读原因，
    // 而不是把 SyntaxError 的 `Unexpected token <` 原样甩给界面
    try {
      return await res.json();
    } catch {
      throw new Error(`接口返回的不是有效 JSON（HTTP ${res.status}）`);
    }
  }

  function dots(level) {
    const n = { strong: 3, medium: 2, weak: 1 }[level] ?? 0;
    const wrap = el('span', { class: 'dots' });
    for (let i = 0; i < 3; i += 1) {
      wrap.append(el('span', { class: i < n ? '' : 'off', text: i < n ? '●' : '○' }));
    }
    return wrap;
  }

  function egressText(egress) {
    if (egress === 'cn') return '直连';
    if (egress === 'global') return '代理';
    if (egress && typeof egress === 'object' && egress.proxy) return `代理 ${egress.proxy}`;
    return String(egress);
  }

  function meter(pct) {
    const bar = el('i');
    bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    return el('span', { class: 'meter' }, bar);
  }

  function limitEditor(p) {
    const def = p.quotaDef || {};
    const pend = pending.providers[p.id] || {};
    // pending 优先：矩阵会因搜索、保存后整体重建，只读 status 会把用户刚敲、
    // 还没保存的值从界面上抹掉，而 pending 里其实还留着它
    const configured =
      'limit' in pend
        ? pend.limit
        : p.config && typeof p.config.limit === 'number'
          ? p.config.limit
          : null;
    // 周期上限与日/月上限都叫「次/月」会看不出区别，加上周期/每日/每月前缀
    const windowText = def.kind === 'one-time' ? '周期 · 次总量' : '周期 · 次/月';

    const input = el('input', {
      class: 'limit num',
      type: 'number',
      min: '0',
      step: '1',
      placeholder: def.limit !== undefined ? String(def.limit) : '不限',
      title: '计费周期次数上限。留空＝用引擎默认；0＝一次都不许打',
    });
    if (typeof configured === 'number') input.value = String(configured);

    input.addEventListener('input', (e) => {
      const raw = e.target.value.trim();
      const box = pending.providers[p.id] || (pending.providers[p.id] = {});
      // 留空要能真的把上限撤掉，所以发 null 而不是删字段——
      // 删除字段在合并语义里等于"不改"，旧值会留在配置里
      if (raw === '') box.limit = null;
      else box.limit = Number(raw);
    });

    // 日/月通用次数上限（对所有引擎生效，包括付费引擎）：留空 = 不设
    const capInput = (key, label) => {
      const val = key in pend ? pend[key] : p.config && typeof p.config[key] === 'number' ? p.config[key] : null;
      const node = el('input', {
        class: 'limit-cap num',
        type: 'number',
        min: '0',
        step: '1',
        placeholder: '不设',
        title: `${label}次数上限（留空＝不设；0＝一次都不许打）`,
        'aria-label': `${p.id} ${label}次数上限`,
      });
      if (typeof val === 'number') node.value = String(val);
      node.addEventListener('input', (e) => {
        const raw = e.target.value.trim();
        const box = pending.providers[p.id] || (pending.providers[p.id] = {});
        if (raw === '') box[key] = null;
        else box[key] = Number(raw);
      });
      return el('span', { class: 'limit-cap-row' }, node, el('span', { class: 'hint', text: label }));
    };

    return el(
      'div',
      { class: 'limit-wrap' },
      el('span', { class: 'limit-cap-row' }, input, el('span', { class: 'hint', text: windowText })),
      capInput('limitDaily', '每日 · 次/日'),
      capInput('limitMonthly', '每月 · 次/月'),
    );
  }

  function quotaCell(p) {
    const def = p.quotaDef || {};
    const q = p.quota || {};
    const nodes = [];

    if (def.kind === 'paid') {
      nodes.push(el('span', { class: 'num', text: `¥${def.unitPriceCny ?? 0}/次` }));
    }
    if (q.limit !== undefined) {
      const pct = q.limit > 0 ? (q.used / q.limit) * 100 : 100;
      nodes.push(
        el(
          'span',
          { class: 'usage' },
          el('span', { class: 'num', text: `${q.used}/${q.limit}` }),
          meter(pct),
        ),
      );
    }
    // 调用次数：今日 / 本月 / 累计；新字段缺省（旧服务快照）按 0 显示
    nodes.push(
      el('span', {
        class: 'calls num',
        title: '调用次数：今日 / 本月 / 累计',
        text: `日${q.dayCalls ?? 0} · 月${q.monthCalls ?? 0} · 总${q.totalCalls ?? 0}`,
      }),
    );
    if (q.limitDaily !== undefined || q.limitMonthly !== undefined) {
      const bits = [];
      if (q.limitDaily !== undefined) bits.push(`日限 ${q.limitDaily}`);
      if (q.limitMonthly !== undefined) bits.push(`月限 ${q.limitMonthly}`);
      nodes.push(el('span', { class: 'caps num', text: bits.join(' / ') }));
    }
    nodes.push(limitEditor(p));
    return el('div', { class: 'quota-cell' }, ...nodes);
  }

  function statusCell(p) {
    if (!p.enabled) return el('span', { class: 'state-off', text: '未启用' });
    if (p.health && p.health.coolForMs > 0) {
      // coolForMs 是请求那一刻的剩余值，不记绝对时间的话它会永远停在「冷却 600s」；
      // 记住结束时刻，由 5 秒轮询就地倒数，到期改回「正常」
      if (!p._coolUntil) p._coolUntil = Date.now() + p.health.coolForMs;
      const left = p._coolUntil - Date.now();
      if (left > 0) {
        return el('span', {
          class: 'num state-bad',
          text: `冷却 ${Math.ceil(left / 1000)}s`,
          'data-cool-until': String(p._coolUntil),
        });
      }
      p.health.coolForMs = 0;
    }
    if (p.health && p.health.lastError) {
      return el('span', { class: 'state-bad', text: p.health.lastError.kind });
    }
    return el('span', { class: 'num', text: '正常' });
  }

  /**
   * 只允许 http/https 链接进入 href：外部结果或注册链接若为 javascript:/data: 等协议，
   * 点击后会在面板同源执行脚本；返回 null 时调用方应退回纯文本展示。
   * 输入：任意 URL 字符串；输出：规范化后的 http(s) URL 或 null。
   */
  function safeHttpUrl(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
      const url = new URL(raw, location.origin);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
    } catch {
      return null;
    }
  }

  function signupLink(url) {
    let host = url;
    try {
      host = new URL(url).host.replace(/^www\./, '');
    } catch {
      /* 原样显示 */
    }
    const safe = safeHttpUrl(url);
    if (!safe) return el('span', { class: 'signup', text: host });
    return el('a', {
      class: 'signup',
      href: safe,
      target: '_blank',
      rel: 'noreferrer',
      title: safe,
      text: `${host} ↗`,
    });
  }

  // localStorage 里的值可能是旧格式/手工改坏；解析失败不能让整个面板脚本停摆
  const expanded = (() => {
    try {
      const parsed = JSON.parse(readLocal('ws-expanded') || '[]');
      return new Set(Array.isArray(parsed) ? parsed : []);
    } catch {
      return new Set();
    }
  })();

  // 测试结果放在渲染循环之外：矩阵会在保存和搜索后整体重建，
  // 放进去就会连同用户正打了一半的 key 一起被清掉
  const testResults = {};
  const testing = new Set();
  /** 每个 provider 的探活按钮重绘函数：key 输入变化时要立刻解禁按钮 */
  const painters = new Map();

  // 只给超长的和纯英文的类别留中文短名，其余原样显示，宽度才撑得住那一列
  const KIND_LABEL = {
    request_failed: '请求失败',
    not_found: '无此引擎',
    no_key: '无 key',
    quota: '额度/总闸',
    auth: '鉴权失败',
    rate_limit: '限流',
    network: '网络',
    schema: '响应格式',
    transient: '临时故障',
    bad_request: '请求被拒',
  };

  function probeButton(p, statusText) {
    const btn = el('button', { class: 'probe', type: 'button' });

    // keyless 引擎（exa/tavily/firecrawl）没有 key 也能测，不能一起禁掉；
    // 用户在 KEY 格里刚填的 key 还没保存，也要算「已有 key」。
    // 必须在 paint 里实时算：创建时的快照会让刚填 key 的按钮一直 disabled
    const isBlocked = () =>
      p.requiresKey && !p.hasKey && !Boolean(pending.providers[p.id]?.key) && !p.keyless;

    const paint = () => {
      const res = testResults[p.id];
      const busy = testing.has(p.id);
      const blocked = isBlocked();
      btn.className = 'probe';
      btn.disabled = blocked || busy;
      if (busy) {
        btn.textContent = '…';
        btn.title = '测试中';
        return;
      }
      if (blocked) {
        btn.textContent = '测一下';
        btn.title = '这个引擎要 key，先在上面填';
        return;
      }
      if (!res) {
        btn.textContent = '测一下';
        btn.title = '打一条最小查询，验证 key 与出口';
        return;
      }
      btn.classList.add(res.ok ? 'probe-ok' : 'probe-bad');
      btn.textContent = res.ok
        ? `${res.ms}ms · ${res.results} 条`
        : KIND_LABEL[res.kind] || res.kind;
      const notes = [];
      if (res.message) notes.push(res.message);
      if (res.ok && res.results === 0) notes.push('调用成功但一条结果都没拿到，可能被反爬拦了');
      if (res.ok && res.cost_cny > 0) notes.push(`本次记 ¥${res.cost_cny}`);
      if (!res.ok) notes.push('这次失败不进冷却，改好再点一次即可');
      btn.title = notes.join('\n');
    };

    btn.addEventListener('click', async () => {
      if (isBlocked() || testing.has(p.id)) return;
      testing.add(p.id);
      paint();
      try {
        const draftKey = pending.providers[p.id]?.key;
        testResults[p.id] = await api('/api/provider/test', {
          method: 'POST',
          body: JSON.stringify({ id: p.id, ...(draftKey ? { key: draftKey } : {}) }),
        });
      } catch (err) {
        testResults[p.id] = { ok: false, kind: 'request_failed', message: err.message, results: 0 };
      } finally {
        testing.delete(p.id);
        // 测通了服务端会顺手清掉冷却，这里把那格改过来，
        // 否则同一行会同时写着「冷却 3400s」和「ok 314ms」
        const res = testResults[p.id];
        if (res.ok && statusText.textContent.startsWith('冷却')) {
          statusText.className = 'num';
          statusText.textContent = 'ok';
        }
        paint();
        // 矩阵在请求期间可能被 refresh 重建过，旧按钮的 paint 管不到新按钮；
        // 重新拉一次状态，把「…」清掉
        refresh().catch(() => {});
      }
    });

    painters.set(p.id, paint);
    paint();
    return btn;
  }

  function stateCell(p) {
    const text = statusCell(p);
    return el('td', { class: 'state' }, text, probeButton(p, text));
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 127.0.0.1 算安全上下文，正常走不到这条；留给反向代理到 http 域名的部署
      const sink = el('textarea', { class: 'copy-sink' });
      sink.value = text;
      document.body.append(sink);
      let ok = false;
      try {
        sink.select();
        ok = Boolean(document.execCommand?.('copy'));
      } finally {
        // 无论 execCommand 是否抛错都要摘掉隐藏 textarea，否则会留在 body 里泄漏
        sink.remove();
      }
      return ok;
    }
  }

  function accessBlock(label, code, note) {
    const btn = el('button', { type: 'button', text: '复制' });
    btn.addEventListener('click', async () => {
      const ok = await copyText(code);
      btn.textContent = ok ? '已复制' : '复制失败';
      if (ok) btn.classList.add('solid');
      setTimeout(() => {
        btn.textContent = '复制';
        btn.classList.remove('solid');
      }, 1500);
    });
    const nodes = [
      el('div', { class: 'sublabel', text: label }),
      el('pre', { class: 'snippet', text: code }),
      btn,
    ];
    if (note) nodes.push(el('p', { class: 'hint', text: note }));
    return el('div', { class: 'access-block' }, ...nodes);
  }

  function renderAccess() {
    const ep = status.endpoint;
    const bearer = `Bearer ${token}`;

    const cli =
      `claude mcp add --transport http --scope user super-search ${ep.url}` +
      (token ? ` -H "Authorization: ${bearer}"` : '');

    const httpJson = JSON.stringify(
      {
        mcpServers: {
          'super-search': token
            ? { type: 'http', url: ep.url, headers: { Authorization: bearer } }
            : { type: 'http', url: ep.url },
        },
      },
      null,
      2,
    );

    const stdioJson = JSON.stringify(
      // 用服务端给的 node 绝对路径：GUI 客户端不继承 shell 的 PATH，
      // 直接写 "node" 在很多机器上会 spawn 失败
      { mcpServers: { 'super-search': { command: ep.nodePath || 'node', args: ep.stdioArgs } } },
      null,
      2,
    );

    $('#access-hint').textContent =
      ep.authRequired && !token
        ? '配置了 authToken：先在页脚填 TOKEN，下面的片段才会带上认证头。'
        : '连同一个常驻进程即可，额度账本与缓存只有一份。';

    $('#access-blocks').replaceChildren(
      accessBlock(
        'Claude Code 命令行',
        cli,
        token
          ? '--scope user 让所有项目都能用；只想给当前项目就改成 local。TOKEN 会留在 shell 历史里，用完记得清。'
          : '--scope user 让所有项目都能用；只想给当前项目就改成 local。',
      ),
      accessBlock(
        'HTTP 配置',
        httpJson,
        '支持 HTTP 传输的客户端（Claude Code、Cursor 等）的 mcpServers 段；只认 stdio 的客户端用右边那段。',
      ),
      accessBlock(
        'stdio 配置',
        stdioJson,
        '只认子进程的客户端走这条。stdio 不经过 HTTP，所以不需要 TOKEN；command 用的是本机 node 的绝对路径。',
      ),
    );
  }

  function toggleExpanded(id) {
    if (expanded.has(id)) expanded.delete(id);
    else expanded.add(id);
    writeLocal('ws-expanded', JSON.stringify([...expanded]));
  }

  function detailRow(p) {
    const chips = p.details.map((d) =>
      el(
        'span',
        { class: 'chip' },
        el('b', { text: d.name }),
        d.note ? el('i', { text: d.note }) : null,
      ),
    );
    return el(
      'tr',
      { class: 'detail' },
      el('td', { colspan: '8' }, el('div', { class: 'chips' }, ...chips)),
    );
  }

  /** 读取一个引擎的生效启用状态：未保存的 pending 优先于服务端快照。 */
  function effectiveEnabled(p) {
    const pend = pending.providers[p.id];
    return typeof pend?.enabled === 'boolean' ? pend.enabled : p.enabled;
  }

  /** 把某个引擎的启用开关写进待保存补丁（不立刻发请求，统一点保存生效）。 */
  function setPendingEnabled(p, value) {
    pending.providers[p.id] = { ...(pending.providers[p.id] || {}), enabled: value };
  }

  /**
   * 把扁平 providers 列表组织成「顶层引擎 + 子引擎」树。
   * 规则：id 以 `${父id}-` 开头的就是子引擎（如 freesearch-global-duckduckgo 属于 freesearch-global）。
   * 输入：status.providers；输出：{ roots: [{provider, children}], childrenByParent }。
   * 为什么不在矩阵平铺子引擎：子引擎只是父聚合引擎的可选单引擎档，平铺会让人以为重复列出；
   * 子引擎收进父引擎的详情抽屉，父行只保留一个「全部启用」主开关。
   */
  function engineTree() {
    const list = status ? status.providers || [] : [];
    const childrenByParent = new Map();
    for (const p of list) {
      let parentId = null;
      for (const other of list) {
        if (other.id === p.id) continue;
        if (!p.id.startsWith(other.id + '-')) continue;
        if (!parentId || other.id.length > parentId.length) parentId = other.id;
      }
      if (parentId) {
        if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
        childrenByParent.get(parentId).push(p);
      }
    }
    const childIds = new Set();
    for (const arr of childrenByParent.values()) for (const c of arr) childIds.add(c.id);
    const roots = list
      .filter((p) => !childIds.has(p.id))
      .map((p) => ({ provider: p, children: childrenByParent.get(p.id) || [] }));
    return { roots, childrenByParent };
  }

  /** 引擎启用开关：普通引擎单个开关；带子引擎的父引擎是「全部启用」主开关。 */
  function engineToggleCell(p, children) {
    if (children.length === 0) {
      const checkbox = el('input', {
        type: 'checkbox',
        'aria-label': `启用 ${p.id}`,
        onchange: (e) => setPendingEnabled(p, e.target.checked),
      });
      checkbox.checked = effectiveEnabled(p);
      return checkbox;
    }
    const all = [p, ...children];
    const states = all.map(effectiveEnabled);
    const every = states.every(Boolean);
    const some = states.some(Boolean);
    const checkbox = el('input', {
      type: 'checkbox',
      'aria-label': `全部启用 ${p.id} 及其 ${children.length} 个子引擎`,
      title:
        some && !every
          ? `部分启用：${states.filter(Boolean).length}/${states.length}，点一下全部启用`
          : every
            ? '已全部启用，点一下全部禁用'
            : '全部禁用，点一下全部启用（含子引擎）',
    });
    checkbox.checked = every;
    if ('indeterminate' in checkbox) checkbox.indeterminate = some && !every;
    checkbox.addEventListener('change', (e) => {
      const value = e.target.checked;
      for (const item of all) setPendingEnabled(item, value);
      renderMatrix();
    });
    return checkbox;
  }

  function renderMatrix() {
    const tbody = $('#matrix tbody');
    // 重建前清掉旧按钮的重绘闭包：下架/改名的 provider 不会把旧闭包留在 Map 里
    painters.clear();
    const rows = [];
    if (!status) {
      tbody.replaceChildren();
      return;
    }
    const { roots } = engineTree();

    for (const { provider: p, children } of roots) {
      const pend = pending.providers[p.id] || {};

      const keyInput = el('input', {
        type: 'password',
        class: 'key',
        'aria-label': `${p.id} 的 key`,
        placeholder: p.hasKey ? '已配置（留空不改）' : '未配置',
        oninput: (e) => {
          const box = pending.providers[p.id] || (pending.providers[p.id] = {});
          if (e.target.value) box.key = e.target.value;
          else delete box.key;
          // key 换了，上一次的探测结论（「鉴权失败」/「ok 314ms」）就不再适用
          delete testResults[p.id];
          // 填了 key 之后「测一下」应当立刻可点
          painters.get(p.id)?.();
        },
      });
      if (pend.key) keyInput.value = pend.key;

      const nameLine = el('div', { class: 'name' }, el('span', { text: p.id }));
      const labelLine = el(
        'small',
        {},
        p.label,
        p.signup ? ' ' : null,
        p.signup ? signupLink(p.signup) : null,
      );
      const idCell = el('td', { class: 'id' }, nameLine, labelLine);
      if (children.length > 0) {
        const manageBtn = el('button', {
          type: 'button',
          class: 'text-btn engine-manage',
          text: `子引擎 ${children.length} · 管理 →`,
          title: '打开二级页面：全部启用 / 单个子引擎禁用',
        });
        manageBtn.addEventListener('click', () => openEngineDrawer(p.id));
        idCell.append(manageBtn);
      }

      rows.push(
        el(
          'tr',
          {},
          idCell,
          el('td', {}, dots(p.lang.zh)),
          el('td', {}, dots(p.lang.en)),
          el('td', { text: egressText(p.egress) }),
          el('td', {}, quotaCell(p)),
          stateCell(p),
          el('td', {}, engineToggleCell(p, children)),
          el('td', {}, keyInput),
        ),
      );
    }

    tbody.replaceChildren(...rows);
  }

  function renderTop() {
    // 面板文件是每次从磁盘读的，可能比正在跑的服务新：旧快照缺 network/policy/
    // providers 时不能让整个 renderTop 抛 TypeError，否则后续矩阵与接入都不渲染
    const net = status.network || {};
    const netMode = status.networkMode || 'auto';
    const policy = status.policy || {};
    const budget = policy.budget || {};
    const providers = status.providers || [];
    $('#network').replaceChildren(
      el('div', { text: `直连 ${net.direct ? '可达' : '不可达'}　代理 ${net.proxy ? '可达' : '不可达'}` }),
      el('div', { text: `出口模式：${MODE_LABEL[netMode] || netMode}` }),
    );

    const browserCap = status.browser;
    const browserEl = $('#browser-capability');
    if (browserEl) {
      if (!browserCap) {
        browserEl.textContent = '浏览器能力：—';
      } else {
        const sys = (browserCap.system || []).map((s) => s.name).join('/') || '无';
        browserEl.textContent =
          `浏览器能力：ego ${browserCap.ego?.available ? '✓' : '✗'} ｜ 系统浏览器 ${sys}` +
          ` ｜ ${browserCap.ready ? '社区浏览器步骤可用' : '仅社区直搜/API'}`;
        browserEl.title = browserCap.note || '';
      }
    }

    // 总览页的运行状态块（网络/浏览器、引擎健康、账本与运行）
    const ovNet = $('#overview-net');
    if (ovNet) {
      const sys = (browserCap?.system || []).map((s) => s.name).join('/') || '无';
      ovNet.replaceChildren(
        el('div', { text: `直连 ${net.direct ? '可达' : '不可达'} ｜ 代理 ${net.proxy ? '可达' : '不可达'}` }),
        el('div', { text: `出口模式：${MODE_LABEL[netMode] || netMode}` }),
        el('div', { text: `浏览器：ego ${browserCap?.ego?.available ? '✓' : '✗'} ｜ 系统 ${sys} ｜ ${browserCap?.ready ? '可用' : '不可用'}` }),
      );
    }
    const ovHealth = $('#overview-health');
    if (ovHealth) {
      const ps = status.providers || [];
      const enabledCount = ps.filter((p) => p.enabled).length;
      const cooling = ps.filter((p) => (p.health?.coolForMs || 0) > 0);
      const failing = ps.filter((p) => p.health?.lastError);
      const lines = [
        el('div', { text: `启用 ${enabledCount}/${ps.length} ｜ 冷却 ${cooling.length} ｜ 有失败记录 ${failing.length}` }),
        ...cooling.slice(0, 3).map((p) => el('div', { class: 'state-bad', text: `${p.id} 冷却中（${Math.ceil(p.health.coolForMs / 1000)}s）` })),
        ...failing.slice(0, 3).map((p) => el('div', { class: 'hint', text: `${p.id}：${p.health.lastError.kind} — ${String(p.health.lastError.message || '').slice(0, 50)}` })),
      ];
      if (cooling.length === 0 && failing.length === 0) lines.push(el('div', { class: 'hint', text: '所有引擎状态正常' }));
      ovHealth.replaceChildren(...lines);
    }
    const ovLedger = $('#overview-ledger');
    if (ovLedger) {
      const budgetCfg = status.policy?.budget || {};
      const m = Number(status.spentMonth) || 0;
      const lim = Number(budgetCfg.monthlyCny) || 0;
      const communityDisabled = status.community?.disabled?.length || 0;
      const lifeEnabled = (status.life || []).filter((r) => r.enabled !== false).length;
      ovLedger.replaceChildren(
        el('div', { text: `本月 ¥${m.toFixed(3)}${lim > 0 ? ` / ¥${lim}` : '（不限额）'} ｜ 今日 ¥${(Number(status.spentToday) || 0).toFixed(3)} ｜ 累计 ¥${(Number(status.spentTotal) || 0).toFixed(3)}` }),
        el('div', { text: `付费闸门：${status.budgetExhausted ? '已断' : '正常'} ｜ 策略 ${POLICY_LABEL[policy.mode] || policy.mode || '—'}` }),
        el('div', { text: `社区禁用 ${communityDisabled} 个 ｜ 生活服务启用 ${lifeEnabled}/${(status.life || []).length}` }),
      );
    }

    const spentMonth = Number(status.spentMonth) || 0;
    const spentTotal = Number(status.spentTotal) || 0;
    const spentToday = Number(status.spentToday) || 0;
    const monthly = Number(budget.monthlyCny) || 0;

    // 本月是闸门口径，今日/累计只做参考：一眼能看出「这个月还能花多少」
    $('#spent').replaceChildren(
      el('div', {
        text: `本月 ¥${spentMonth.toFixed(3)}${monthly > 0 ? ` / ¥${monthly}` : '（不限额）'}`,
      }),
      el('div', { class: 'hint', text: `今日 ¥${spentToday.toFixed(3)} ｜ 累计 ¥${spentTotal.toFixed(3)}` }),
    );

    const banner = $('#budget-banner');
    if (status.budgetExhausted) {
      const total = Number(budget.totalCny) || 0;
      // budgetExhausted 把「在途预占」也算进去，所以 spentMonth 可能还没到线就断了；
      // 这时不能说成「累计达到总闸」，给一个涵盖在途调用的说法
      let why;
      if (monthly > 0 && spentMonth >= monthly) {
        why = `本月已花 ¥${spentMonth.toFixed(3)}，达到月限额 ¥${monthly}`;
      } else if (total > 0 && spentTotal >= total) {
        why = `累计 ¥${spentTotal.toFixed(3)} 达到总闸 ¥${total}`;
      } else {
        why = `本月 ¥${spentMonth.toFixed(3)}（含在途调用）已达到月限额 ¥${monthly} 或累计闸门`;
      }
      banner.hidden = false;
      banner.textContent = `付费闸门已断：${why}，所有付费引擎暂停。调高对应数字并保存即可恢复。`;
    } else {
      banner.hidden = true;
      banner.textContent = '';
    }

    $('#meta').textContent =
      `直连${net.direct ? '✓' : '✗'} 代理${net.proxy ? '✓' : '✗'} ｜ ` +
      `${providers.filter((p) => p.enabled).length}/${providers.length} 引擎启用 ｜ ` +
      `${POLICY_LABEL[policy.mode] || policy.mode || '—'}`;
    const heroMcp = $('#hero-mcp');
    if (heroMcp && status.endpoint) heroMcp.textContent = status.endpoint.url || '—';

    const cfgPath = status.config || {};
    const cfgNodes = [el('div', { text: cfgPath.path || '—' })];
    if (!cfgPath.exists) {
      cfgNodes.push(el('div', { class: 'warn', text: '配置文件尚不存在；点保存会新建。' }));
    }
    $('#config-path').replaceChildren(...cfgNodes);

    $('#instances').textContent = status.instances?.length
      ? status.instances.map((i) => `${i.name}${i.healthy ? '✓' : '✗'}`).join('  ')
      : '进程内';

    // 用户改了还没保存时，refresh（搜索完成/切换 TOKEN 都会触发）不能把表单打回服务端值。
    // policy 与 network 分开判断：只改了其中一段时，另一段仍应跟随服务端更新
    if (!dirtyPolicy) {
      document.querySelectorAll('input[name="policy"]').forEach((r) => {
        r.checked = r.value === policy.mode;
      });
    }
    // 光标还在框里时不要覆盖：搜一次就会整页刷新状态，
    // 用户刚敲的数字会被打回服务端那份旧值。
    // 缺字段时写空串而不是 0：否则下一次保存会把 0 当成用户设置限额提交
    const monthlyInput = $('#monthly-cny');
    if (!dirtyPolicy && document.activeElement !== monthlyInput) {
      monthlyInput.value = budget.monthlyCny ?? '';
    }
    const totalInput = $('#total-cny');
    if (!dirtyPolicy && document.activeElement !== totalInput) {
      totalInput.value = budget.totalCny ?? '';
    }
    if (!dirtyNetwork) $('#net-mode').value = netMode;
    const proxyMaster = $('#proxy-master');
    if (proxyMaster && !dirtyNetwork) proxyMaster.checked = netMode !== 'direct-only';
    renderPrefs();
    renderOverviewStats();
  }

  /** 兜底预设清单：服务端 /api/status 没带 routing.weightPresets 时仍能渲染下拉。 */
  const FALLBACK_WEIGHT_PRESETS = [
    { name: 'balanced', label: '平衡', note: '通用默认', weights: { rank: 0.55, consensus: 0.25, trust: 0.15, freshness: 0.05 } },
    { name: 'authority', label: '重权威', note: '高质量来源优先', weights: { rank: 0.45, consensus: 0.2, trust: 0.3, freshness: 0.05 } },
    { name: 'fresh', label: '重新鲜', note: '新闻 / 时效话题', weights: { rank: 0.45, consensus: 0.15, trust: 0.15, freshness: 0.25 } },
    { name: 'consensus', label: '多源共识', note: '事实核查 / 交叉验证', weights: { rank: 0.45, consensus: 0.4, trust: 0.1, freshness: 0.05 } },
  ];

  /** 当前选中的预设对象；找不到返回 null。 */
  function currentPresets() {
    const list = status?.routing?.weightPresets?.length
      ? status.routing.weightPresets
      : FALLBACK_WEIGHT_PRESETS;
    return list;
  }

  /**
   * 读取/设置 <select> 的当前值。
   * 为什么不用裸 sel.value：无头测试环境（linkedom）里 select.value 可能未实现，
   * 真实浏览器读写 attribute 与 property 都能工作；统一用 option[selected] + value 双写。
   */
  function readSelectValue(sel) {
    if (!sel) return '';
    // 空字符串也是合法选项值（全部类型 / 自动语言）；不能用真假判断，
    // 否则选了空值选项会回退去读可能过期的 option[selected]。
    // linkedom 未选中时返回 undefined，才需要走下面的属性回退。
    if (typeof sel.value === 'string') return sel.value;
    const chosen = sel.querySelector('option[selected]') || sel.querySelector('option');
    return chosen?.getAttribute('value') || '';
  }

  function setSelectValue(sel, value) {
    if (!sel) return;
    for (const opt of sel.querySelectorAll('option')) {
      if (opt.getAttribute('value') === value) opt.setAttribute('selected', 'selected');
      else opt.removeAttribute('selected');
    }
    // 浏览器里 property 赋值会刷新显示；linkedom 忽略也不影响 option[selected] 的读取
    try {
      sel.value = value;
    } catch {
      // ignore
    }
  }

  /** 把权重预设/自定义输入同步到界面（用户改过但未保存时不覆盖）。 */
  function renderPrefs() {
    const sel = $('#weight-preset');
    if (!sel || !status) return;
    const routing = status.routing || {};
    const presets = currentPresets();
    // 下拉选项只在清单变化时重建：轮询刷新时重建会打断已展开的下拉
    const sig = JSON.stringify(presets.map((p) => p.name));
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.replaceChildren(
        ...presets.map((p) => el('option', { value: p.name, text: `${p.label}（${p.note}）` })),
        el('option', { value: 'custom', text: '自定义' }),
      );
    }
    if (dirtyPrefs) return;
    const presetName = routing.weightPreset || 'balanced';
    setSelectValue(
      sel,
      [...presets.map((p) => p.name), 'custom'].includes(presetName) ? presetName : 'balanced',
    );
    const w = routing.mergeWeights || {};
    const fields = [
      ['#w-rank', w.rank ?? 0.55],
      ['#w-consensus', w.consensus ?? 0.25],
      ['#w-trust', w.trust ?? 0.15],
      ['#w-freshness', w.freshness ?? 0.05],
    ];
    for (const [id, value] of fields) {
      const node = $(id);
      if (node && document.activeElement !== node) node.value = String(value);
    }
    const pref = $('#prefer-engines');
    if (pref && document.activeElement !== pref) pref.value = (routing.prefer || []).join(', ');
    const maxNode = $('#max-providers');
    const maxVal = status.policy?.budget?.perSearchMaxProviders ?? 3;
    if (maxNode && document.activeElement !== maxNode) maxNode.value = String(maxVal);
    const communityCfg = status.community || {};
    const intentAuto = $('#intent-auto');
    if (intentAuto) intentAuto.checked = communityCfg.intentAuto !== false;
    const intentPlatforms = $('#intent-platforms');
    if (intentPlatforms && document.activeElement !== intentPlatforms) {
      intentPlatforms.value = (communityCfg.intentPlatforms || []).join(', ');
    }
    const disabledPlatforms = $('#disabled-platforms');
    if (disabledPlatforms && document.activeElement !== disabledPlatforms) {
      disabledPlatforms.value = (communityCfg.disabled || []).join(', ');
    }
    const note = $('#weight-preset-note');
    if (note) {
      const hit = presets.find((p) => p.name === readSelectValue(sel));
      note.textContent = hit
        ? `${hit.label}：${hit.note}`
        : '自定义：直接修改下面四个权重数字';
    }
  }

  /** 选预设 → 回填四个权重输入框；手改任一权重 → 下拉切到 custom。 */
  function wirePrefs() {
    const sel = $('#weight-preset');
    if (!sel) return;
    sel.addEventListener('change', () => {
      dirtyPrefs = true;
      const hit = currentPresets().find((p) => p.name === readSelectValue(sel));
      if (hit) {
        $('#w-rank').value = String(hit.weights.rank);
        $('#w-consensus').value = String(hit.weights.consensus);
        $('#w-trust').value = String(hit.weights.trust);
        $('#w-freshness').value = String(hit.weights.freshness);
      }
      const note = $('#weight-preset-note');
      if (note) note.textContent = hit ? `${hit.label}：${hit.note}` : '自定义：直接修改下面四个权重数字';
    });
    for (const id of ['#w-rank', '#w-consensus', '#w-trust', '#w-freshness']) {
      const node = $(id);
      if (!node) continue;
      node.addEventListener('input', () => {
        dirtyPrefs = true;
        setSelectValue(sel, 'custom');
        const note = $('#weight-preset-note');
        if (note) note.textContent = '自定义：直接修改下面四个权重数字';
      });
    }
    for (const id of ['#prefer-engines', '#max-providers', '#intent-platforms', '#disabled-platforms']) {
      const node = $(id);
      if (!node) continue;
      node.addEventListener('input', () => {
        dirtyPrefs = true;
      });
    }
    const intentAutoNode = $('#intent-auto');
    if (intentAutoNode) {
      intentAutoNode.addEventListener('change', () => {
        dirtyPrefs = true;
      });
    }
    $('#prefs-save')?.addEventListener('click', savePrefs);
  }

  /** 保存搜索偏好（权重预设/自定义权重、默认优先引擎、并发）到 /api/config。 */
  async function savePrefs() {
    const stateNode = $('#prefs-save-state');
    if (!status) {
      if (stateNode) stateNode.textContent = '状态还没加载成功，先刷新页面';
      return false;
    }
    const weightFields = ['#w-rank', '#w-consensus', '#w-trust', '#w-freshness'];
    // 留空时 Number('') 会变成 0：必须显式拒绝，否则用户清空一格再保存
    // 会静默把该权重归零，而不是报错
    if (weightFields.some((sel) => $(sel).value.trim() === '')) {
      if (stateNode) stateNode.textContent = '权重不能留空（不需要该项请填 0）';
      return false;
    }
    const weights = {
      rank: Number($('#w-rank').value),
      consensus: Number($('#w-consensus').value),
      trust: Number($('#w-trust').value),
      freshness: Number($('#w-freshness').value),
    };
    const wVals = Object.values(weights);
    if (wVals.some((v) => !Number.isFinite(v) || v < 0) || wVals.reduce((a, b) => a + b, 0) <= 0) {
      if (stateNode) stateNode.textContent = '权重必须是非负数且总和大于 0';
      return false;
    }
    const maxP = Number($('#max-providers').value);
    if (!Number.isInteger(maxP) || maxP < 1 || maxP > 8) {
      if (stateNode) stateNode.textContent = '并发数必须是 1–8 的整数';
      return false;
    }
    let preset = readSelectValue($('#weight-preset')) || 'custom';
    // 选的是预设时，把预设的四个数也写进 mergeWeights，保证切回 custom 不丢值
    const hit = currentPresets().find((p) => p.name === preset);
    const mergeWeights = hit ? { ...hit.weights } : weights;
    const prefer = $('#prefer-engines').value
      .split(/[,\s，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const splitList = (sel) =>
      ($(sel)?.value || '')
        .split(/[,\s，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    const communityPatch = {
      intentAuto: Boolean($('#intent-auto')?.checked),
      intentPlatforms: splitList('#intent-platforms'),
      disabled: splitList('#disabled-platforms'),
    };
    if (stateNode) stateNode.textContent = '保存中…';
    try {
      const patch = {
        routing: { weightPreset: preset, mergeWeights, prefer },
        policy: { budget: { perSearchMaxProviders: maxP } },
        community: communityPatch,
      };
      const res = await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
      dirtyPrefs = false;
      await refresh().catch(() => {});
      if (stateNode) {
        stateNode.textContent = res.normalized?.length
          ? `已保存并生效（已清理 ${res.normalized.join('、')} 的粘贴格式）`
          : '已保存并生效';
        setTimeout(() => {
          if (stateNode.textContent.startsWith('已保存')) stateNode.textContent = '';
        }, 4000);
      }
      return true;
    } catch (err) {
      if (stateNode) stateNode.textContent = `保存失败：${err.message}`;
      return false;
    }
  }

  function prettyUrl(raw) {
    try {
      const url = new URL(raw);
      const path = url.pathname === '/' ? '' : url.pathname;
      const shown = `${url.host}${path}`;
      const suffix = url.search ? '?…' : '';
      return shown.length > 72 ? `${shown.slice(0, 72)}…${suffix}` : `${shown}${suffix}`;
    } catch {
      return raw.length > 72 ? `${raw.slice(0, 72)}…` : raw;
    }
  }

  function renderSearch(d) {
    const meta = [
      `语言 ${d.lang.primary}（zh ${d.lang.weights.zh.toFixed(2)} / en ${d.lang.weights.en.toFixed(2)}）`,
      `使用 ${d.providers_used.join(', ') || '无'}`,
      `花费 ¥${d.cost_cny}`,
      d.cached ? '命中缓存' : '',
      d.degraded ? `降级 ${d.degraded_reasons.join(', ')}` : '',
    ].filter(Boolean);

    const metaNodes = meta.map((t) => el('div', { text: t }));
    if (d.providers_skipped.length) {
      metaNodes.push(
        el('div', {
          class: 'hint',
          text: `跳过 ${d.providers_skipped.map((s) => `${s.id}（${skipLabel(s.reason)}）`).join(', ')}`,
        }),
      );
    }
    // 引擎自报的问题（不支持某个过滤条件、子引擎不可用）都在这里，
    // 以前只有 MCP 文本块看得见，面板把它整段丢了
    if (d.warnings && d.warnings.length) {
      metaNodes.push(el('div', { class: 'hint warn', text: `警告 ${d.warnings.join(' | ')}` }));
    }
    $('#search-meta').replaceChildren(...metaNodes);

    const list = $('#results');
    list.replaceChildren();

    for (const r of d.results) {
      const safe = safeHttpUrl(r.url);
      const link = safe
        ? el('a', {
            href: safe,
            target: '_blank',
            rel: 'noreferrer',
            title: safe,
            text: prettyUrl(r.url),
          })
        : el('span', { title: r.url, text: prettyUrl(r.url) });
      list.append(
        el(
          'li',
          {},
          el('div', { class: 't', text: r.title }),
          el('div', { class: 'u' }, link),
          r.snippet ? el('div', { class: 's', text: r.snippet }) : null,
          el('div', {
            class: 'src',
            text: `来源 ${r.sources.map((s) => `${s.provider}#${s.rank}`).join(', ')} ｜ score ${r.score}`,
          }),
        ),
      );
    }

    if (d.results.length === 0) list.append(el('li', {}, el('div', { class: 's', text: '没有结果' })));
  }

  function renderLogs(logs) {
    const tbody = $('#logs tbody');
    tbody.replaceChildren();
    for (const item of logs) {
      const time = new Date(item.at).toLocaleTimeString();
      tbody.append(
        el(
          'tr',
          {},
          el('td', { class: 'num', text: time }),
          // 查询词是外部/用户数据，标 no-i18n 避免恰好叫 rank/score 时被 ZH_FIX 改名
          el('td', { 'data-no-i18n': '', text: item.query }),
          el('td', { class: 'num', text: item.lang }),
          el('td', { class: 'num', text: item.used.join(',') || '—' }),
          el('td', { class: 'num', text: item.skipped.map((s) => s.id).join(',') || '—' }),
          el('td', { class: 'num', text: `¥${item.cost}` }),
          el('td', { class: 'num', text: `${item.ms}ms` }),
        ),
      );
    }
  }

  function renderMetrics(m) {
    const s = m.searches || {};
    const minutes = Math.round((m.uptimeSec || 0) / 60);
    $('#metrics-summary').replaceChildren(
      el('div', {
        text:
          `搜索 ${s.total ?? 0} 次 ｜ 降级 ${s.degraded ?? 0} ｜ 缓存命中 ${s.cached ?? 0} ｜ ` +
          `并发合并 ${s.coalesced ?? 0} ｜ 已运行 ${minutes} 分钟`,
      }),
    );

    const entries = Object.entries(m.providers || {}).sort(
      (a, b) => b[1].attempts - a[1].attempts,
    );
    const tbody = $('#metrics tbody');
    if (entries.length === 0) {
      tbody.replaceChildren(
        el('tr', {}, el('td', { colspan: '8', class: 'hint', text: '还没有调用记录' })),
      );
    } else {
      tbody.replaceChildren(
        ...entries.map(([id, v]) => {
          const lat = v.latency || {};
          // 服务端只把成功调用计进样本，样本为 0 就是「没有一次成功」，显示 — 而不是 0ms
          const show = lat.samples ? (value) => `${value}ms` : () => '—';
          return el(
            'tr',
            {},
            el('td', { class: 'id', text: id }),
            el('td', { class: 'num', text: String(v.attempts) }),
            el('td', { class: 'num', text: String(v.ok) }),
            el('td', { class: 'num', text: String(v.failed) }),
            el('td', { class: 'num', text: show(lat.p50 ?? 0) }),
            el('td', { class: 'num', text: show(lat.p90 ?? 0) }),
            el('td', { class: 'num', text: show(lat.p99 ?? 0) }),
            el('td', { class: 'num', text: show(lat.max ?? 0) }),
          );
        }),
      );
    }

    const skips = Object.entries(m.skips || {}).sort((a, b) => b[1] - a[1]);
    $('#metrics-skips').textContent = skips.length
      ? `跳过分布：${skips.map(([reason, count]) => `${reason}×${count}`).join('  ')}`
      : '还没有跳过记录';
  }

  // ── 统一源目录与社区搜索（超聚合扩展） ─────────────────────────────

  const SOURCE_KIND_NAMES = {
    web: 'Web 引擎',
    community: '社区',
    dev: '开发者',
    security: '安全',
    qa: '问答/论坛',
    social: '社交',
    video: '视频',
    news: '资讯',
    finance: '财经',
    shopping: '购物',
    code: '代码',
    papers: '论文',
  };
  const COMMUNITY_KIND_NAMES = {
    community: '社区',
    dev: '开发者',
    security: '安全',
    qa: '问答/论坛',
    social: '社交',
    video: '视频',
    news: '资讯',
    finance: '财经',
    shopping: '购物',
    code: '代码',
    papers: '论文',
  };
  const COMMUNITY_KIND_ORDER = [
    'community',
    'dev',
    'security',
    'qa',
    'social',
    'video',
    'news',
    'finance',
    'shopping',
    'code',
    'papers',
  ];
  const TIER_NAMES = { first: 'first 默认池', optional: 'optional 点名', experimental: 'experimental 实验' };

  /** 把动作工具链对象渲染成紧凑文本，如 `search=site→browser:x；read=web_fetch→browser`。 */
  function formatActionChain(actions) {
    if (!actions || typeof actions !== 'object') return '—';
    return Object.entries(actions)
      .map(([action, steps]) => {
        const chain = (steps || [])
          .map((step) => (step.adapter ? `${step.method}:${step.adapter}` : String(step.method || '')))
          .join('→');
        return `${action}=${chain}`;
      })
      .join('；');
  }

  /** 社区平台列表（从统一源目录里筛 source === 'community'）。 */
  function communitySources() {
    return (sourcesCatalog?.sources || []).filter((s) => s.source === 'community');
  }

  /** 刷新总览页的统计数字：引擎/源/社区/本月花费与左侧栏状态。 */
  function renderOverviewStats() {
    const providers = status ? status.providers || [] : [];
    const enabled = providers.filter((p) => p.enabled).length;
    const enginesEl = $('#hero-engines');
    if (enginesEl) enginesEl.textContent = status ? `${enabled}/${providers.length}` : '—';

    const spendEl = $('#hero-spend');
    if (spendEl) {
      if (!status) {
        spendEl.textContent = '—';
      } else {
        const budget = status.policy?.budget || {};
        const spent = Number(status.spentMonth) || 0;
        const monthly = Number(budget.monthlyCny) || 0;
        spendEl.textContent = monthly > 0 ? `¥${spent.toFixed(2)}/¥${monthly}` : `¥${spent.toFixed(2)}`;
      }
    }

    if (sourcesCatalog) {
      const all = sourcesCatalog.sources || [];
      const community = all.filter((s) => s.source === 'community');
      const defaultCount = community.filter((s) => s.default_enabled).length;
      const sourcesEl = $('#hero-sources');
      if (sourcesEl) sourcesEl.textContent = String(all.length);
      const platformsEl = $('#hero-platforms');
      if (platformsEl) platformsEl.textContent = `${defaultCount}/${community.length}`;
      const railCount = $('#rail-source-count');
      if (railCount) railCount.textContent = String(all.length);
    }

    const railStatus = $('#rail-status');
    if (railStatus && status) {
      const net = status.network || {};
      const sourcesText = sourcesCatalog ? ` · 源 ${sourcesCatalog.sources.length}` : '';
      railStatus.textContent =
        `引擎 ${enabled}/${providers.length}${sourcesText} · 直连${net.direct ? '可达' : '不可达'} 代理${net.proxy ? '可达' : '不可达'}`;
    }
  }

  /** 更新平台选择提示：已选个数 / 默认池提示。 */
  function updatePickSummary() {
    const summary = $('#community-pick-summary');
    if (!summary) return;
    if (!sourcesCatalog) {
      // 目录不可用时不能写「按默认池执行（0 个）」：那看起来像默认池真是空的，
      // 而且会误导用户去点「搜社区」。错误状态由平台选择器自己的提示表达。
      summary.textContent = sourcesError ? '源目录不可用' : '正在读取源目录…';
      return;
    }
    const all = communitySources();
    const selected = selectedCommunityPlatforms();
    const def = all.filter((s) => s.default_enabled).length;
    const stale = sourcesError ? ' · 目录刷新失败，以下为上次快照' : '';
    summary.textContent =
      (selected.length
        ? `已选 ${selected.length} / ${all.length} 个平台（默认池 ${def} 个）`
        : `未选平台＝按默认池执行（${def} 个 first 级平台）`) + stale;
  }

  /** 读取当前勾选的社区平台 id；空数组表示让后端走默认池。 */
  function selectedCommunityPlatforms() {
    // 不用 :checked 伪类：linkedom 等非浏览器 DOM 实现里它不一定跟随 JS 属性 checked，
    // 直接筛 .checked 在浏览器和测试 DOM 下行为一致。
    return [...document.querySelectorAll('#community-platforms input[type="checkbox"]')]
      .filter((input) => input.checked)
      .map((input) => input.value);
  }

  /** 按 kind 分组渲染社区平台选择器；首次加载默认勾选 first 池，后续重绘保留用户勾选。 */
  function renderPlatformPicker() {
    const wrap = $('#community-platforms');
    if (!wrap) return;
    if (!sourcesCatalog) {
      wrap.replaceChildren(
        el('p', {
          class: 'hint',
          text: sourcesError ? `源目录读取失败：${sourcesError}` : '正在读取源目录…',
        }),
      );
      updatePickSummary();
      return;
    }
    const hadInputs = platformPickerReady;
    const previous = new Set(selectedCommunityPlatforms());
    const list = communitySources();
    if (list.length === 0) {
      wrap.replaceChildren(el('p', { class: 'hint', text: '源目录里没有社区/社交平台' }));
      updatePickSummary();
      return;
    }
    const groups = new Map();
    for (const item of list) {
      if (!groups.has(item.kind)) groups.set(item.kind, []);
      groups.get(item.kind).push(item);
    }
    const kinds = [...groups.keys()].sort((a, b) => {
      const ia = COMMUNITY_KIND_ORDER.indexOf(a) < 0 ? 99 : COMMUNITY_KIND_ORDER.indexOf(a);
      const ib = COMMUNITY_KIND_ORDER.indexOf(b) < 0 ? 99 : COMMUNITY_KIND_ORDER.indexOf(b);
      return ia - ib;
    });
    const nodes = [];
    for (const kind of kinds) {
      const group = el('div', { class: 'platform-group' });
      group.append(
        el('div', {
          class: 'group-label',
          text: `${COMMUNITY_KIND_NAMES[kind] || kind} · ${groups.get(kind).length}`,
        }),
      );
      const chips = el('div', { class: 'chips-grid' });
      for (const item of groups.get(kind)) {
        const label = el('label', { class: 'platform-chip', title: item.notes || item.name });
        const input = el('input', { type: 'checkbox', value: item.id });
        input.checked = hadInputs ? previous.has(item.id) : Boolean(item.default_enabled);
        input.addEventListener('change', updatePickSummary);
        const body = el('span', { class: 'chip-body' });
        body.append(
          el('span', { class: `chip-tier ${item.tier}`, 'aria-hidden': 'true' }),
          el('span', { text: item.name }),
          el('span', { class: 'chip-id', text: item.id }),
        );
        label.append(input, body);
        chips.append(label);
      }
      group.append(chips);
      nodes.push(group);
    }
    wrap.replaceChildren(...nodes);
    platformPickerReady = true;
    updatePickSummary();
  }

  /** 拉取 /api/sources；失败时保留旧目录并写入 sourcesError，让源目录/选择器显示原因。 */
  async function refreshSources() {
    const seq = ++sourcesSeq;
    try {
      const data = await api('/api/sources');
      if (seq !== sourcesSeq) return;
      sourcesCatalog = data;
      // /api/layers 可选：老服务或测试替身没有该端点时退回从 sources 里推导
      try {
        const layerData = await api('/api/layers');
        if (seq === sourcesSeq && layerData && Array.isArray(layerData.layers)) {
          layersCatalog = layerData;
        }
      } catch {
        // 忽略：renderSourceLayers 会根据 sources 推导层
      }
      sourcesError = '';
      renderSourceKindOptions();
    } catch (err) {
      if (seq !== sourcesSeq) return;
      sourcesError = err.message || String(err);
    }
    renderOverviewStats();
    renderPlatformPicker();
    renderSources();
    renderCommunityStatus();
    applyI18n();
  }

  const SOURCE_LAYER_LABELS = {
    web: '网页搜索',
    community: '社区搜索',
    life: '生活服务',
    browser: '浏览器能力',
  };

  /** 当前可见的层列表（来自 /api/layers，缺省从源目录推导），按固定顺序排列。 */
  function availableLayers() {
    const layers = Array.isArray(layersCatalog?.layers) ? layersCatalog.layers : [];
    if (layers.length > 0) {
      return layers.map((l) => ({
        id: l.id,
        label: l.label || SOURCE_LAYER_LABELS[l.id] || l.id,
        description: l.description || '',
      }));
    }
    const ids = [...new Set((sourcesCatalog?.sources || []).map((s) => s.source || 'web'))];
    const order = ['web', 'community', 'life', 'browser'];
    ids.sort((a, b) => {
      const ia = order.indexOf(a) < 0 ? 99 : order.indexOf(a);
      const ib = order.indexOf(b) < 0 ? 99 : order.indexOf(b);
      return ia - ib || a.localeCompare(b);
    });
    return ids.map((id) => ({ id, label: SOURCE_LAYER_LABELS[id] || id, description: '' }));
  }

  /** 渲染源目录顶部的「按层筛选」chips（左边类别层，右边源详情抽屉）。 */
  function renderSourceLayers() {
    const wrap = $('#source-layers');
    if (!wrap) return;
    if (!sourcesCatalog) {
      wrap.replaceChildren();
      return;
    }
    const layers = availableLayers();
    const counts = {};
    for (const s of sourcesCatalog.sources || []) {
      const key = s.source || 'web';
      counts[key] = (counts[key] || 0) + 1;
    }
    const total = (sourcesCatalog.sources || []).length;
    const makeChip = (id, label, count) =>
      el('button', {
        type: 'button',
        class: 'layer-chip',
        'aria-pressed': activeLayer === id ? 'true' : 'false',
        text: `${label} ${count}`,
        onclick: () => {
          activeLayer = id;
          renderSources();
        },
      });
    wrap.replaceChildren(
      makeChip('', '全部', total),
      ...layers.filter((l) => l.id !== 'browser' || counts[l.id] > 0).map((l) => makeChip(l.id, l.label, counts[l.id] || 0)),
    );
  }

  /**
   * 按当前源目录动态生成「按类型筛选」下拉选项。
   * 为什么动态：平台会越来越多（社区/开发者/安全/资讯/财经/视频/论文…），写死在 HTML 里
   * 每次加新 kind 都要改页面；从 /api/sources 的 kind 集合生成就不会漏。
   */
  function renderSourceKindOptions() {
    const select = $('#source-kind');
    if (!select || !sourcesCatalog) return;
    const previous = select.value;
    const kinds = [...new Set((sourcesCatalog.sources || []).map((s) => String(s.kind || '')))].filter(Boolean);
    kinds.sort((a, b) => {
      const ia = COMMUNITY_KIND_ORDER.indexOf(a) < 0 ? 99 : COMMUNITY_KIND_ORDER.indexOf(a);
      const ib = COMMUNITY_KIND_ORDER.indexOf(b) < 0 ? 99 : COMMUNITY_KIND_ORDER.indexOf(b);
      return ia - ib || a.localeCompare(b);
    });
    const options = [el('option', { value: '', text: '全部类型' })];
    for (const kind of kinds) {
      options.push(el('option', { value: kind, text: `${SOURCE_KIND_NAMES[kind] || kind} (${kind})` }));
    }
    select.replaceChildren(...options);
    if (previous && kinds.includes(previous)) {
      // 真实浏览器里恢复原选中值；linkedom 的 select.value 只有 getter，失败时保持默认首项即可。
      try {
        select.value = previous;
      } catch {
        /* 非浏览器 DOM 忽略 */
      }
    }
  }

  /** 按当前筛选条件过滤源目录：搜索框匹配 id/名称/能力/域名/备注，kind/tier/仅启用精确筛选。 */
  function filteredSources() {
    if (!sourcesCatalog) return [];
    const search = ($('#source-search')?.value || '').trim().toLowerCase();
    const kind = $('#source-kind')?.value || '';
    const tier = $('#source-tier')?.value || '';
    const onlyEnabled = Boolean($('#source-only-enabled')?.checked);
    return (sourcesCatalog.sources || []).filter((item) => {
      if (activeLayer && (item.source || 'web') !== activeLayer) return false;
      if (kind && item.kind !== kind) return false;
      if (tier && item.tier !== tier) return false;
      if (onlyEnabled && !item.enabled) return false;
      if (!search) return true;
      const haystack = [
        item.id,
        item.name,
        item.category,
        item.kind,
        item.tier,
        ...(item.capabilities || []),
        ...(item.domains || []),
        item.notes || '',
        formatActionChain(item.actions),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(search);
    });
  }

  /** 渲染统一源目录列表（web 引擎 + 社区/社交/视频平台），点一行打开右侧详情抽屉。 */
  function renderSources() {
    const listEl = $('#sources-list');
    if (!listEl) return;
    const warningsEl = $('#sources-warnings');
    if (warningsEl) {
      const warnings = [...(sourcesCatalog?.warnings || [])];
      if (sourcesError) {
        warnings.unshift(
          sourcesCatalog
            ? `源目录刷新失败，以下为上次成功快照，可能已过期：${sourcesError}`
            : `源目录读取失败：${sourcesError}`,
        );
      }
      warningsEl.hidden = warnings.length === 0;
      warningsEl.textContent = warnings.join(' ｜ ');
    }
    const countEl = $('#sources-count');
    if (sourcesError && !sourcesCatalog) {
      if (countEl) countEl.textContent = '源目录不可用';
      listEl.replaceChildren(el('p', { class: 'hint', text: `源目录读取失败：${sourcesError}` }));
      return;
    }
    if (!sourcesCatalog) {
      if (countEl) countEl.textContent = '正在读取…';
      listEl.replaceChildren(el('p', { class: 'hint', text: '正在读取源目录…' }));
      return;
    }
    renderSourceLayers();
    const total = (sourcesCatalog.sources || []).length;
    const rows = filteredSources();
    if (countEl) countEl.textContent = `显示 ${rows.length} / ${total} 个源`;
    if (rows.length === 0) {
      listEl.replaceChildren(el('p', { class: 'hint', text: '没有匹配的源，换个筛选条件试试。' }));
      return;
    }
    const rowsByLayer = new Map();
    const nodes = rows.map((item) => {
      const tierClass = item.tier === 'experimental' ? 'fail' : item.tier === 'optional' ? 'warn' : 'ok';
      // 层级徽章只对社区/生活有意义：web 引擎没有「默认池」概念，避免误标
      const tierText =
        item.source === 'community'
          ? item.tier === 'first' ? '默认池' : item.tier === 'optional' ? '需点名' : '实验'
          : item.source === 'life'
            ? '内置'
            : item.tier === 'core' || item.tier === 'first' ? '一级引擎' : item.tier;
      const badges = el(
        'div',
        { class: 'badge-row' },
        el('span', {
          class: `badge${item.source === 'web' ? '' : ' accent'}`,
          text: item.source === 'web' ? 'WEB' : item.source === 'life' ? '生活' : '社区',
        }),
        // kind 与 source 同名（web/web、life/life、community/community）时只留一个徽章
        item.kind && item.kind !== item.source ? el('span', { class: 'badge', text: item.kind }) : null,
        tierText ? el('span', { class: `badge ${tierClass}`, text: tierText }) : null,
        item.default_egress
          ? el('span', {
              class: 'badge',
              text: item.default_egress === 'global' ? '出口·梯子' : item.default_egress === 'cn' ? '出口·直连' : '出口·自定义',
            })
          : null,
        item.login_mode === 'optional'
          ? el('span', { class: 'badge', text: '可选登录' })
          : item.login_mode === 'required'
            ? el('span', { class: 'badge warn', text: '必须登录' })
            : null,
        item.enabled ? null : el('span', { class: 'badge warn', text: '未启用' }),
      );
      const row = el(
        'button',
        {
          type: 'button',
          class: 'source-row',
          title: `查看 ${item.name} 详情`,
          ...(currentDrawerKind === 'source' && currentDrawerId === item.id
            ? { 'aria-current': 'true' }
            : {}),
        },
        el(
          'span',
          { class: 'source-name-wrap' },
          el('span', { class: 'source-name', text: item.name }),
          el('span', { class: 'source-id', text: item.id }),
        ),
        badges,
        el(
          'span',
          { class: 'source-col capabilities' },
          el('span', { class: 'col-label', text: '能力' }),
          el('span', { text: (item.capabilities || []).join(' · ') || '—' }),
        ),
        el(
          'span',
          { class: 'source-col' },
          el('span', { class: 'col-label', text: '工具链' }),
          el('span', { class: 'source-chain', text: formatActionChain(item.actions) }),
        ),
        el('span', { class: 'arrow', 'aria-hidden': 'true', text: '→' }),
      );
      row.addEventListener('click', () => openSourceDrawer(item.id));
      const layerId = item.source || 'web';
      if (!rowsByLayer.has(layerId)) rowsByLayer.set(layerId, []);
      rowsByLayer.get(layerId).push(row);
      return row;
    });
    // 一个类别分一层：按 layers 顺序把源行分组（插件新层会自动出现在最前/最后）
    const layerMeta = new Map(availableLayers().map((l) => [l.id, l]));
    for (const id of rowsByLayer.keys()) {
      if (!layerMeta.has(id)) layerMeta.set(id, { id, label: SOURCE_LAYER_LABELS[id] || id, description: '' });
    }
    const order = availableLayers().map((l) => l.id).filter((id) => rowsByLayer.has(id));
    for (const id of rowsByLayer.keys()) if (!order.includes(id)) order.push(id);
    const sections = order.map((id) => {
      const meta = layerMeta.get(id);
      const layerRows = rowsByLayer.get(id) || [];
      return el(
        'section',
        { class: 'source-layer-group', 'data-layer': id },
        el(
          'div',
          { class: 'layer-head' },
          el('h3', { text: meta.label }),
          el('span', { class: 'num', text: `${layerRows.length}` }),
          meta.description ? el('span', { class: 'hint', text: meta.description }) : null,
        ),
        ...layerRows,
      );
    });
    listEl.replaceChildren(...sections);
  }

  /** 关闭源详情抽屉并刷新行高亮。 */
  function closeDrawer() {
    const drawer = $('#drawer');
    const scrim = $('#drawer-scrim');
    if (drawer) drawer.hidden = true;
    if (scrim) scrim.hidden = true;
    currentDrawerId = null;
    currentDrawerKind = null;
    renderSources();
  }

  /** 把动作工具链渲染成抽屉里的阶梯列表：步骤之间用 → 连接，带 role 徽章。 */
  function renderLadder(actions) {
    const blocks = [];
    for (const [action, steps] of Object.entries(actions || {})) {
      blocks.push(el('div', { class: 'drawer-section' }, el('h3', { text: `动作 · ${action}` })));
      const list = el('ol', { class: 'ladder' });
      (steps || []).forEach((step, index) => {
        if (index > 0) list.append(el('li', { class: 'ladder-arrow', 'aria-hidden': 'true', text: '↓' }));
        const stepEl = el('span', {
          class: 'step',
          text: step.adapter ? `${step.method}:${step.adapter}` : String(step.method),
        });
        const li = el('li', {}, stepEl);
        if (step.role) li.append(el('span', { class: 'badge', text: step.role }));
        list.append(li);
      });
      blocks.push(list);
    }
    return blocks;
  }

  /** 打开某个源的详情抽屉（二级界面）：展示元数据、能力、动作工具链与备注。 */
  function openSourceDrawer(id) {
    if (!sourcesCatalog) return;
    const item = (sourcesCatalog.sources || []).find((s) => s.id === id);
    if (!item) return;
    const kicker = $('#drawer-kicker');
    const title = $('#drawer-title');
    const body = $('#drawer-body');
    const drawer = $('#drawer');
    const scrim = $('#drawer-scrim');
    // 节点判空之后再记 currentDrawerId：提前赋值会在抽屉没打开时留下 aria-current 残留
    if (!kicker || !title || !body || !drawer || !scrim) return;
    currentDrawerKind = 'source';
    currentDrawerId = id;

    kicker.textContent = `${String(item.source).toUpperCase()} / ${String(item.kind).toUpperCase()} / ${item.tier}`;
    title.textContent = item.name;

    const pairs = [
      ['ID', item.id],
      ['类型', `${SOURCE_KIND_NAMES[item.kind] || item.kind} / ${item.category || '—'}`],
      ['层级', item.source === 'community' ? `${item.tier === 'first' ? '默认池' : item.tier === 'optional' ? '需点名' : '实验'}${item.default_enabled ? ' · 默认启用' : ''}` : item.source === 'life' ? '内置 · 默认启用' : item.tier],
      ['状态', item.enabled ? '已启用' : '未启用'],
      ['认证', item.auth || 'none'],
      ['需要登录', item.needs_login ? '是（浏览器登录态）' : '否'],
      ['域名', (item.domains || []).join('，') || '—'],
    ];
    const dl = el('dl', { class: 'drawer-kv' });
    for (const [label, value] of pairs) {
      dl.append(el('dt', { text: label }), el('dd', { text: String(value) }));
    }

    const capBadges = el(
      'div',
      { class: 'badge-row' },
      ...(item.capabilities || []).map((cap) => el('span', { class: 'badge accent', text: cap })),
    );

    const nodes = [
      el('div', { class: 'drawer-section' }, dl),
      el('div', { class: 'drawer-section' }, el('h3', { text: '能力' }), capBadges),
      ...renderLadder(item.actions),
      el(
        'div',
        { class: 'drawer-section' },
        el('h3', { text: '备注' }),
        el('p', { text: item.notes || '—' }),
      ),
    ];
    body.replaceChildren(...nodes);
    drawer.hidden = false;
    scrim.hidden = false;
    renderSources();
    const closeBtn = $('#drawer-close');
    if (closeBtn && typeof closeBtn.focus === 'function') closeBtn.focus();
  }

  /**
   * 打开聚合引擎的子引擎管理抽屉（二级页面）。
   *
   * 输入：父引擎 id（如 freesearch-global）。
   * 输出：无（渲染详情抽屉；改动先写入 pending，点「保存并生效」才提交）。
   * 为什么做成抽屉：矩阵页只保留顶层引擎与「全部启用」主开关，子引擎清单、单个禁用与
   * 保存动作都收进这里，避免首页/引擎页被一长串 freesearch-xxx-yyy 行淹没。
   */
  function openEngineDrawer(parentId) {
    if (!status) return;
    const all = status.providers || [];
    const parent = all.find((p) => p.id === parentId);
    if (!parent) return;
    const children = all.filter((p) => p.id.startsWith(parentId + '-'));
    const members = [parent, ...children];

    const kicker = $('#drawer-kicker');
    const title = $('#drawer-title');
    const body = $('#drawer-body');
    const drawer = $('#drawer');
    const scrim = $('#drawer-scrim');
    if (!kicker || !title || !body || !drawer || !scrim) return;
    currentDrawerKind = 'engine';
    currentDrawerId = parentId;

    kicker.textContent = `ENGINE / SUB-ENGINES / ${parent.id.toUpperCase()}`;
    title.textContent = parent.label || parent.id;

    const summaryLine = el('span', { class: 'hint', role: 'status' });
    const master = el('input', {
      type: 'checkbox',
      id: 'engine-master-toggle',
      'aria-label': `全部启用 ${parent.label || parent.id} 及其子引擎`,
    });
    const childControls = [];

    /** 把主开关与「已启用 X / Y」摘要同步成当前 pending 状态。 */
    const syncState = () => {
      const states = members.map(effectiveEnabled);
      const every = states.every(Boolean);
      const some = states.some(Boolean);
      master.checked = every;
      if ('indeterminate' in master) master.indeterminate = some && !every;
      summaryLine.textContent = `已启用 ${states.filter(Boolean).length} / ${members.length}（含父引擎）`;
    };

    master.addEventListener('change', () => {
      const value = master.checked;
      for (const item of members) setPendingEnabled(item, value);
      for (const ctrl of childControls) {
        ctrl.checkbox.checked = value;
        ctrl.paint();
      }
      syncState();
      renderMatrix();
    });

    const childrenWrap = el('div', { class: 'engine-children' });
    if (children.length === 0) {
      childrenWrap.append(el('p', { class: 'hint', text: '这个引擎没有子引擎。' }));
    }
    for (const child of children) {
      const checkbox = el('input', {
        type: 'checkbox',
        'aria-label': `启用子引擎 ${child.id}`,
      });
      checkbox.checked = effectiveEnabled(child);
      const badge = el('span', { class: 'badge' });
      const paint = () => {
        const on = effectiveEnabled(child);
        checkbox.checked = on;
        badge.textContent = on ? '启用中' : '已禁用';
        badge.className = `badge${on ? ' ok' : ''}`;
      };
      paint();
      checkbox.addEventListener('change', () => {
        setPendingEnabled(child, checkbox.checked);
        paint();
        syncState();
        renderMatrix();
      });
      childControls.push({ checkbox, paint });
      childrenWrap.append(
        el(
          'label',
          { class: 'engine-child-row' },
          checkbox,
          el(
            'span',
            { class: 'engine-child-main' },
            el('span', { class: 'engine-child-name', text: child.label || child.id }),
            el('span', { class: 'source-id', text: child.id }),
          ),
          badge,
        ),
      );
    }
    syncState();

    const meta = el('dl', { class: 'drawer-kv' });
    for (const [label, value] of [
      ['ID', parent.id],
      ['组成', `1 个父引擎 + ${children.length} 个子引擎`],
      ['出口', egressText(parent.egress)],
      ['说明', '主开关会同时开关父引擎与全部子引擎；下面的子项可单独禁用或启用，保存后生效。'],
    ]) {
      meta.append(el('dt', { text: label }), el('dd', { text: String(value) }));
    }

    const saveButton = el('button', {
      type: 'button',
      class: 'solid',
      id: 'engine-drawer-save',
      text: '保存并生效',
    });
    const saveState = el('span', {
      class: 'hint',
      id: 'engine-drawer-save-state',
      role: 'status',
    });
    saveButton.addEventListener('click', async () => {
      const ok = await save();
      if (ok) {
        // save() 已刷新 status；重绘抽屉拿到最新状态，再补一句成功提示
        openEngineDrawer(parentId);
        const state = $('#engine-drawer-save-state');
        if (state) state.textContent = '已保存并生效';
      }
    });

    body.replaceChildren(
      el('div', { class: 'drawer-section' }, meta),
      el(
        'div',
        { class: 'drawer-section' },
        el('h3', { text: '全部启用（主开关）' }),
        el('label', { class: 'engine-master-row' }, master, el('span', { text: '启用父引擎及全部子引擎' })),
        summaryLine,
      ),
      el(
        'div',
        { class: 'drawer-section' },
        el('h3', { text: `子引擎（${children.length}）` }),
        childrenWrap,
      ),
      el('div', { class: 'drawer-section drawer-actions' }, saveButton, saveState),
    );
    drawer.hidden = false;
    scrim.hidden = false;
    const closeBtn = $('#drawer-close');
    if (closeBtn && typeof closeBtn.focus === 'function') closeBtn.focus();
  }

  /** 渲染社区搜索结果：按平台分组，每条带读法徽章（web_search:site / web_fetch / browser:ego）与失败原因。 */
  function renderCommunityResults(result) {
    const metaEl = $('#community-meta');
    const listEl = $('#community-results');
    if (!metaEl || !listEl) return;
    // 先做形状校验：后端结构变化时给出可读中文原因，而不是按 pid 逐个显示「结果缺失」
    // 或抛 TypeError 让用户看到 Cannot read properties of undefined。
    if (
      !result ||
      typeof result !== 'object' ||
      !Array.isArray(result.scope) ||
      !result.platforms ||
      typeof result.platforms !== 'object'
    ) {
      throw new Error('社区搜索返回结构不符合预期');
    }
    const s = result.summary || {};
    metaEl.replaceChildren(
      el('div', {
        text:
          `范围 ${(result.scope || []).join(' / ') || '（无）'} ｜ 平台 ${s.platforms_total ?? 0} 个，` +
          `有结果 ${s.platforms_with_results ?? 0} 个 ｜ 正文读到 ${s.read_ok ?? 0} / 失败 ${s.read_failed ?? 0} 条`,
      }),
      el('div', { class: 'hint', text: `完成时间 ${result.fetched_at || '—'}` }),
    );

    const blocks = [];
    for (const pid of result.scope || []) {
      const block = (result.platforms || {})[pid];
      if (!block) {
        blocks.push(el('article', { class: 'platform-result' }, el('div', { class: 'platform-fail', text: `[${pid}] 结果缺失` })));
        continue;
      }
      const readOk = (block.results || []).filter((r) => r.read?.status === 'ok').length;
      const readFail = (block.results || []).filter((r) => r.read?.status === 'failed').length;
      const head = el(
        'div',
        { class: 'platform-head' },
        el(
          'div',
          { class: 'platform-title' },
          el('span', { class: 'p-name', text: block.name || pid }),
          el('span', { class: 'p-id', text: block.id || pid }),
          el('span', { class: 'badge', text: block.kind || 'community' }),
          el('span', { class: `badge ${block.tier === 'experimental' ? 'fail' : block.tier === 'optional' ? 'warn' : ''}`, text: block.tier || 'first' }),
          block.ok
            ? el('span', { class: 'badge accent', text: block.search_via || '—' })
            : el('span', { class: 'badge fail', text: '搜索失败' }),
          block.login_mode === 'optional'
            ? el('span', {
                class: `badge ${block.login_used ? 'ok' : ''}`,
                text: block.login_used ? '已用登录态' : '匿名·可选登录',
              })
            : block.login_mode === 'required'
              ? el('span', { class: 'badge warn', text: '必须登录' })
              : block.login_mode
                ? el('span', { class: 'badge', text: '免登录' })
                : null,
        ),
        el('span', {
          class: 'platform-stats',
          text: block.ok ? `${block.count ?? 0} 条 · 正文 ${readOk} 成 / ${readFail} 败` : '',
        }),
      );

      const article = el('article', { class: 'platform-result' }, head);
      if (block.login_fallback) {
        article.append(el('div', { class: 'hint', text: block.login_fallback }));
      }
      if (!block.ok) {
        article.append(el('div', { class: 'platform-fail', text: `搜索失败：${block.error || '未知错误'}` }));
      } else if ((block.results || []).length === 0) {
        article.append(el('p', { class: 'hint', text: '（该平台没有结果）' }));
      } else {
        for (const item of block.results || []) {
          const read = item.read || {};
          let readBadge;
          if (read.status === 'ok') {
            readBadge = el('span', { class: 'badge ok', text: `读到正文 ${read.chars || 0} 字 · ${read.via || '—'}` });
          } else if (read.status === 'failed') {
            readBadge = el('span', { class: 'badge fail', text: `未读到正文 · ${read.error || '未知原因'}` });
          } else {
            readBadge = el('span', { class: 'badge', text: `未读正文 · ${read.error || '跳过'}` });
          }
          const meta = el('div', { class: 'c-meta' }, readBadge);
          if (item.author) meta.append(el('span', { text: `作者 ${item.author}` }));
          if (read.via) meta.append(el('span', { text: `读法 ${read.via}` }));

          // 社区结果 URL 来自外部平台：只允许 http/https 进 href，否则退回纯文本。
          const safeItemUrl = safeHttpUrl(item.url);
          const titleNode = safeItemUrl
            ? el('a', {
                href: safeItemUrl,
                target: '_blank',
                rel: 'noreferrer',
                text: item.title || item.url,
              })
            : el('span', { text: item.title || item.url });
          const urlNode = safeItemUrl
            ? el('a', { href: safeItemUrl, target: '_blank', rel: 'noreferrer', text: item.url })
            : el('span', { text: item.url });
          const itemEl = el(
            'div',
            // 社区帖标题/摘要/作者来自外部平台，整棵子树不参与界面翻译
            { class: 'community-item', 'data-no-i18n': '' },
            el('div', { class: 'c-title' }, titleNode),
            el('div', { class: 'c-url' }, urlNode),
            item.snippet ? el('div', { class: 'c-snippet', text: item.snippet }) : null,
            meta,
          );
          if (read.excerpt) {
            itemEl.append(
              el(
                'details',
                {},
                el('summary', { text: '展开正文节选' }),
                el('div', { class: 'c-excerpt', text: read.excerpt }),
              ),
            );
          }
          article.append(itemEl);
        }
      }
      blocks.push(article);
    }
    listEl.replaceChildren(...blocks);
  }

  /** 提交社区搜索：请求 /api/community/search（最长等 11 分钟，浏览器兜底可能很慢）。 */
  async function communitySearch(event) {
    event.preventDefault();
    const query = ($('#community-q')?.value || '').trim();
    if (!query) {
      $('#community-state').textContent = '先输入关键词';
      return;
    }
    const limit = Math.min(30, Math.max(1, Number($('#community-limit')?.value) || 10));
    const readTop = Math.min(10, Math.max(0, Number($('#community-read-top')?.value) || 0));
    const platforms = selectedCommunityPlatforms();
    const live = Boolean($('#community-live')?.checked);
    const seq = ++communitySeq;
    const button = $('#community-submit');
    const state = $('#community-state');
    if (button) {
      button.disabled = true;
      button.textContent = '搜索中…';
    }
    state.textContent = `已发给 ${location.host || '网关'}，正在按平台工具链执行…`;
    $('#community-meta').replaceChildren();
    $('#community-results').replaceChildren();
    try {
      const result = await api('/api/community/search', {
        method: 'POST',
        timeoutMs: COMMUNITY_TIMEOUT_MS,
        body: JSON.stringify({
          query,
          ...(platforms.length ? { platforms } : {}),
          limit,
          read_top: readTop,
          live,
          login: $('#community-login')?.checked ? 'yes' : 'no',
          search_method: $('#community-method')?.value || 'auto',
        }),
      });
      if (seq !== communitySeq) return;
      renderCommunityResults(result);
      state.textContent = '';
    } catch (err) {
      if (seq === communitySeq) state.textContent = `失败：${err.message}`;
    } finally {
      if (seq === communitySeq && button) {
        button.disabled = false;
        button.textContent = '搜社区';
      }
    }
  }

  // ── 全网热榜（跨平台同频热点） ───────────────────────────────────

  let trendingSeq = 0;

  /** 渲染热榜结果：跨平台热点卡片 + 分榜列表；外部标题/链接统一走 safeHttpUrl。 */
  function renderTrending(result) {
    const state = $('#trending-state');
    const topicsEl = $('#trending-topics');
    const sourcesEl = $('#trending-sources');
    if (!state || !topicsEl || !sourcesEl) return;
    if (!result || typeof result !== 'object' || !result.sources || !Array.isArray(result.scope)) {
      throw new Error('热榜返回结构不符合预期');
    }
    const s = result.summary || {};
    state.textContent =
      `源 ${s.sources_total ?? 0} 个 ｜ 有条目 ${s.sources_with_items ?? 0} 个 ｜ 条目 ${s.items_total ?? 0} 条` +
      ` ｜ 跨平台热点 ${s.topics_total ?? 0} 组 ｜ ${result.fetched_at || ''}`;

    const topicNodes = (result.topics || []).map((topic, index) => {
      const safe = safeHttpUrl(topic.url);
      const titleNode = safe
        ? el('a', { href: safe, target: '_blank', rel: 'noreferrer', text: topic.title || topic.url })
        : el('span', { text: topic.title || topic.url || '' });
      const mentions = el(
        'div',
        { class: 't-mentions' },
        ...(topic.mentions || []).map((m) =>
          el('span', {
            class: 'badge accent',
            title: m.title || '',
            text: `${m.label}#${m.rank ?? '?'}`,
          }),
        ),
      );
      return el(
        'article',
        { class: 'trending-topic' },
        el('div', { class: 't-rank', text: `同频热点 #${index + 1} · ${topic.platform_count} 个平台` }),
        el('div', { class: 't-title' }, titleNode),
        mentions,
      );
    });
    topicsEl.replaceChildren(...topicNodes);
    if (topicNodes.length === 0) {
      topicsEl.append(
        el('p', { class: 'hint', text: result.query ? `没有与「${result.query}」相关的跨平台热点` : '暂时没有跨平台热点' }),
      );
    }

    const boardNodes = (result.scope || []).map((sid) => {
      const block = (result.sources || {})[sid] || {};
      const head = el(
        'h3',
        {},
        el('span', { text: block.name || sid }),
        block.ok
          ? el('span', { class: 'badge', text: `${block.count ?? 0} 条 · ${block.via || ''}` })
          : el('span', { class: 'badge fail', text: '抓取失败' }),
      );
      const board = el('section', { class: 'trending-board' }, head);
      if (!block.ok) {
        board.append(el('div', { class: 'board-fail', text: block.error || '未知错误' }));
        return board;
      }
      const list = el('ol');
      for (const item of block.items || []) {
        const safe = safeHttpUrl(item.url);
        const titleNode = safe
          ? el('a', { href: safe, target: '_blank', rel: 'noreferrer', text: item.title || item.url })
          : el('span', { text: item.title || item.url || '' });
        const meta = [
          item.hot_value !== null && item.hot_value !== undefined ? `热度 ${item.hot_value}` : '',
          item.label || '',
        ]
          .filter(Boolean)
          .join(' ｜ ');
        list.append(
          el('li', {}, el('div', {}, titleNode, meta ? el('span', { class: 'th-meta', text: meta }) : null)),
        );
      }
      if ((block.items || []).length === 0) {
        board.append(el('p', { class: 'hint', text: '（没有匹配条目）' }));
      } else {
        board.append(list);
      }
      return board;
    });
    sourcesEl.replaceChildren(...boardNodes);
  }

  /** 拉取 /api/community/trending；可选主题过滤。 */
  async function loadTrending() {
    const topic = ($('#trending-topic')?.value || '').trim();
    const seq = ++trendingSeq;
    const button = $('#trending-load');
    const state = $('#trending-state');
    if (button) {
      button.disabled = true;
      button.textContent = '抓取中…';
    }
    if (state) state.textContent = '正在并行抓取各平台热榜…';
    try {
      const qs = `limit=10${topic ? `&topic=${encodeURIComponent(topic)}` : ''}`;
      const result = await api(`/api/community/trending?${qs}`, { timeoutMs: 90_000 });
      if (seq !== trendingSeq) return;
      renderTrending(result);
    } catch (err) {
      if (seq === trendingSeq && state) state.textContent = `热榜失败：${err.message}`;
    } finally {
      if (seq === trendingSeq && button) {
        button.disabled = false;
        button.textContent = '看热榜';
      }
    }
  }

  let metricsSeq = 0;
  async function refreshMetrics() {
    const seq = ++metricsSeq;
    const data = await api('/api/metrics');
    if (seq !== metricsSeq) return;
    renderMetrics(data);
    applyI18n();
  }

  // 并发 refresh 的序号：探活/保存/搜索各自会刷一次，先发后到的旧响应必须丢掉，
  // 否则会把保存后写入的新状态覆盖成旧快照
  let refreshSeq = 0;
  async function refresh() {
    const seq = ++refreshSeq;
    const next = await api('/api/status');
    if (seq !== refreshSeq) return;
    status = next;
    renderTop();
    renderMatrix();
    renderLifeMatrix();
    renderAccess();
    applyI18n();
  }

  let logsSeq = 0;
  async function refreshLogs() {
    const seq = ++logsSeq;
    const data = await api('/api/logs');
    // 轮询与搜索后的刷新会并发：先发后到的旧快照不能覆盖新结果
    if (seq !== logsSeq) return;
    renderLogs(data.logs || []);
    applyI18n();
  }

  /** 把保存状态同步到总览页、引擎页与引擎抽屉里的状态位（存在哪个写哪个）。 */
  function setSaveState(text) {
    for (const sel of ['#save-state', '#engines-save-state', '#engine-drawer-save-state']) {
      const node = $(sel);
      if (node) node.textContent = text;
    }
  }

  async function save() {
    if (!status) {
      setSaveState('状态还没加载成功，先填好 TOKEN 或刷新页面');
      return false;
    }
    // 清空闸门再点保存，Number('') 会变成 0，等于当场把全部付费引擎闸死。
    // 空值按"保持原值"处理，想停用某个闸就明确填 0。
    const readCny = (sel, fallback) => {
      const raw = $(sel).value.trim();
      return raw === '' ? fallback : Number(raw);
    };
    const monthlyCny = readCny('#monthly-cny', status.policy?.budget?.monthlyCny);
    const totalCny = readCny('#total-cny', status.policy?.budget?.totalCny);

    // 只有用户真的改过这些控件才提交：status 是快照，长时间不刷新时
    // 整份回写会用旧值覆盖别人（另一个标签页 / 手工编辑）刚改的内容
    // policy 与 network 分开记脏：共用一个开关时，只改了出口模式也会把
    // 另一标签页刚改的月限额用本页旧值覆盖回去
    const policyPatch = () => {
      const checked = document.querySelector('input[name="policy"]:checked');
      return {
        // status 未就绪时 radio 可能全未选中，回落到服务端当前值（缺失则交给服务端保留）
        mode: checked ? checked.value : status.policy?.mode,
        budget: { monthlyCny, totalCny },
      };
    };
    const networkPatch = () => ({ mode: $('#net-mode').value });

    const patch = { providers: pending.providers };
    if (dirtyPolicy) patch.policy = policyPatch();
    if (dirtyNetwork) patch.network = networkPatch();

    setSaveState('保存中…');
    try {
      // 请求在途时用户可能又改了表单：只清掉与提交时完全相同的那份
      const submitted = JSON.stringify(pending.providers);
      const submittedPolicy = dirtyPolicy ? JSON.stringify(patch.policy) : null;
      const submittedNetwork = dirtyNetwork ? JSON.stringify(patch.network) : null;
      const res = await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
      if (JSON.stringify(pending.providers) === submitted) pending = { providers: {} };
      // 请求在途时用户可能又改了同一段：值没变才清脏标记
      if (submittedPolicy !== null && JSON.stringify(policyPatch()) === submittedPolicy) {
        dirtyPolicy = false;
      }
      if (submittedNetwork !== null && JSON.stringify(networkPatch()) === submittedNetwork) {
        dirtyNetwork = false;
      }
      // 保存已经成功；refresh 只是刷新展示。它抛错不能把结果改写成「保存失败」
      await refresh().catch(() => {});
      // 引擎启用状态可能变了，顺带刷新统一源目录里的 enabled 标记
      refreshSources().catch(() => {});
      // 面板文件是每次从磁盘读的，可能比正在跑的服务新，这里容一下缺字段
      setSaveState(
        res.normalized?.length
          ? `已保存并生效（已清理 ${res.normalized.join('、')} 的粘贴格式）`
          : '已保存并生效',
      );
      setTimeout(() => setSaveState(''), 4000);
      return true;
    } catch (err) {
      setSaveState(`保存失败：${err.message}`);
      return false;
    }
  }

  let searchSeq = 0;
  async function search(event) {
    event.preventDefault();
    const query = $('#q').value.trim();
    if (!query) return;

    // 连续回车时先发后到的旧响应会覆盖新查询的结果
    const seq = ++searchSeq;
    $('#search-state').textContent = '搜索中…';
    $('#search-meta').replaceChildren();
    $('#results').replaceChildren();

    try {
      const lang = $('#lang').value;
      const fresh = $('#fresh').value;
      // 服务端现在会校验 1–30，这里先夹一下，免得手输 99 直接吃 400
      const max = Math.min(30, Math.max(1, Number($('#max').value) || 10));
      const result = await api('/api/search', {
        method: 'POST',
        body: JSON.stringify({
          query,
          max_results: max,
          ...(lang ? { lang } : {}),
          ...(fresh ? { freshness: fresh } : {}),
        }),
      });
      if (seq !== searchSeq) return;
      renderSearch(result);
      $('#search-state').textContent = '';
      // 结果已经渲染出来了；刷新失败只影响状态区，不能把这次搜索说成失败
      await refresh().catch(() => {});
      await refreshLogs().catch(() => {});
    } catch (err) {
      if (seq === searchSeq) $('#search-state').textContent = `失败：${err.message}`;
    }
  }

  /** 页面切换：首页 / 总览 / 引擎 / 社区搜索 / 源目录 / 监控与接入；选择记在 localStorage */
  function initTabs() {
    const tabs = [...document.querySelectorAll('.tab')];
    const panels = [...document.querySelectorAll('[data-panel]')];
    const names = ['home', 'overview', 'settings', 'engines', 'community', 'life', 'sources', 'advanced'];
    const show = (name) => {
      for (const tab of tabs) {
        const on = tab.dataset.tab === name;
        tab.classList.toggle('active', on);
        tab.setAttribute('aria-selected', String(on));
      }
      for (const panel of panels) panel.hidden = panel.dataset.panel !== name;
      writeLocal('ws-tab', name);
    };
    for (const tab of tabs) tab.addEventListener('click', () => show(tab.dataset.tab));
    const saved = readLocal('ws-tab');
    show(saved && names.includes(saved) ? saved : 'home');
  }

  /** 生活服务页：字段映射（input id -> 提交 payload 的 key、类型）与当前服务需要的字段 */
  const LIFE_FIELD_MAP = [
    ['life-from', 'from', 'str', 'train train_transfers train_decide route'],
    ['life-to', 'to', 'str', 'train train_transfers train_decide route'],
    ['life-date', 'date', 'str', 'train train_transfers train_decide'],
    ['life-station', 'station', 'str', 'train_sale_time'],
    ['life-middle', 'middle_station', 'str', 'train_transfers'],
    ['life-prefer', 'prefer', 'str', 'train_decide'],
    ['life-seat', 'seat', 'str', 'train_decide'],
    ['life-depart-after', 'depart_after', 'str', 'train_decide'],
    ['life-depart-before', 'depart_before', 'str', 'train_decide'],
    ['life-arrive-before', 'arrive_before', 'str', 'train_decide'],
    ['life-limit', 'limit', 'num', 'train train_transfers nearby'],
    ['life-from-lng', 'from_lng', 'num', 'taxi route'],
    ['life-from-lat', 'from_lat', 'num', 'taxi route'],
    ['life-to-lng', 'to_lng', 'num', 'taxi route'],
    ['life-to-lat', 'to_lat', 'num', 'taxi route'],
    ['life-city', 'city', 'str', 'taxi route location'],
    ['life-from-name', 'from_name', 'str', 'taxi'],
    ['life-to-name', 'to_name', 'str', 'taxi'],
    ['life-radius', 'radius', 'num', 'nearby'],
    ['life-category', 'category', 'str', 'nearby'],
    ['life-keyword', 'keyword', 'str', 'nearby'],
    ['life-loc-mode', 'mode', 'str', 'location'],
    ['life-address', 'address', 'str', 'location'],
    ['life-route-mode', 'mode', 'str', 'route'],
  ];

  /** 切换服务后只显示该服务用到的字段。输入无；输出无。 */
  function syncLifeFields() {
    const service = $('#life-service')?.value || 'train';
    for (const field of document.querySelectorAll('.life-field')) {
      const allowed = (field.getAttribute('data-life-for') || '').split(/\s+/);
      field.hidden = !allowed.includes(service);
    }
  }

  /** 按当前服务组装 /api/life 请求体（空字段不传，数字字段转 number）。输入无；输出对象。 */
  function buildLifePayload() {
    const service = $('#life-service')?.value || 'train';
    const payload = { service };
    for (const [id, key, type, services] of LIFE_FIELD_MAP) {
      if (!services.split(/\s+/).includes(service)) continue;
      const input = document.getElementById(id);
      if (!input) continue;
      const raw = String(input.value ?? '').trim();
      if (raw === '') continue;
      payload[key] = type === 'num' ? Number(raw) : raw;
    }
    return payload;
  }

  /** 渲染生活服务结果：摘要 + 来源/提示 + 每条结果的字段列表。输入 LifeResult；输出无。 */
  function renderLifeResult(result) {
    const metaEl = $('#life-meta');
    const listEl = $('#life-results');
    if (!metaEl || !listEl) return;
    if (!result || typeof result !== 'object' || !Array.isArray(result.items)) {
      throw new Error('生活服务返回结构不符合预期');
    }
    const nodes = [el('div', { text: result.summary || (result.ok ? '（无摘要）' : '调用失败') })];
    if (result.note) nodes.push(el('div', { class: 'hint', text: `提示：${result.note}` }));
    nodes.push(el('div', { class: 'hint', text: `服务 ${result.service} ｜ 来源 ${result.source || '—'} ｜ ${result.ok ? '成功' : '失败'}` }));
    metaEl.replaceChildren(...nodes);
    listEl.replaceChildren();
    for (const item of result.items) {
      const lines = Object.entries(item || {}).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
      listEl.append(
        el(
          'article',
          { class: 'platform-result' },
          el('pre', { class: 'life-item', text: lines.join('\n') }),
        ),
      );
    }
  }

  /** 提交生活服务查询：调用 /api/life 并渲染；失败把原因写进状态区。输入表单 submit 事件；输出无。 */
  async function lifeSearch(event) {
    event.preventDefault();
    const payload = buildLifePayload();
    const button = $('#life-submit');
    const state = $('#life-state');
    if (button) {
      button.disabled = true;
      button.textContent = '查询中…';
    }
    state.textContent = '已发给网关，正在调用内置生活服务…';
    $('#life-meta')?.replaceChildren();
    $('#life-results')?.replaceChildren();
    try {
      const result = await api('/api/life', {
        method: 'POST',
        timeoutMs: 85_000,
        body: JSON.stringify(payload),
      });
      renderLifeResult(result);
      state.textContent = result.ok ? '' : (result.note || '调用失败');
    } catch (err) {
      state.textContent = `失败：${err.message}`;
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = '查一下';
      }
    }
  }

  /** 动态渲染后立刻再走一次翻译（测试环境没有 MutationObserver；浏览器里也避免下一帧才翻）。 */
  function applyI18n() {
    try {
      window.PanelI18n?.apply?.(document.body);
    } catch {
      // i18n 未加载不影响主流程
    }
  }

  /** 生活服务矩阵的限额输入（日/月）：占位显示官网默认，输入写入 pending.providers[id]。 */
  function lifeCapInput(row, key) {
    const id = row.id;
    const pend = pending.providers[id] || {};
    const def = row.quotaDef || {};
    const val = key in pend ? pend[key] : row.config && typeof row.config[key] === 'number' ? row.config[key] : null;
    const official = row.pricing && typeof row.pricing.freeDaily === 'number' && key === 'limitDaily'
      ? `官网免费 ${row.pricing.freeDaily} 次/日`
      : key === 'limitDaily' ? '不设' : '不设';
    const node = el('input', {
      class: 'limit-cap num',
      type: 'number',
      min: '0',
      step: '1',
      placeholder: def[key] !== undefined ? String(def[key]) : '不设',
      title: key === 'limitDaily' ? `每日次数上限（${official}；留空=默认，0=停用）` : '每月次数上限（留空=不设，0=停用）',
      'aria-label': `${id} ${key}`,
    });
    if (typeof val === 'number') node.value = String(val);
    node.addEventListener('input', (e) => {
      const raw = e.target.value.trim();
      const box = pending.providers[id] || (pending.providers[id] = {});
      if (raw === '') box[key] = null;
      else box[key] = Number(raw);
    });
    return node;
  }

  /** 渲染生活服务状态矩阵（服务/出口/官网配额与单价/调用次数/次数上限/状态/启用/说明）。 */
  function renderLifeMatrix() {
    const tbody = $('#life-matrix tbody');
    if (!tbody) return;
    const rowsData = status?.life || [];
    if (!status) {
      tbody.replaceChildren();
      return;
    }
    if (rowsData.length === 0) {
      tbody.replaceChildren(el('tr', {}, el('td', { colspan: '9', class: 'hint', text: '当前服务未返回生活服务状态' })));
      return;
    }
    const rows = rowsData.map((row) => {
      const pend = pending.providers[row.id] || {};
      const q = row.quota || {};
      const pricing = row.pricing || {};
      const enabled = 'enabled' in pend ? Boolean(pend.enabled) : row.enabled !== false;
      const priceBits = [];
      if (typeof pricing.freeDaily === 'number') priceBits.push(`免费 ${pricing.freeDaily}/日`);
      if (typeof pricing.unitPriceCny === 'number') priceBits.push(`超出 ¥${pricing.unitPriceCny}/次`);
      if (priceBits.length === 0) priceBits.push('免费');
      const sourceLink = Array.isArray(pricing.officialSource) && pricing.officialSource[0]
        ? el('a', { href: pricing.officialSource[0], target: '_blank', rel: 'noreferrer', text: '官网' })
        : null;
      const quotaCell = el(
        'td',
        {},
        el('div', { class: 'num', text: priceBits.join(' ｜ ') }),
        pricing.pricingNote ? el('small', { class: 'hint', text: pricing.pricingNote }) : null,
        sourceLink ? el('div', {}, sourceLink) : null,
      );
      const calls = el('td', {
        class: 'num',
        title: '调用次数：今日 / 本月 / 累计',
        text: `日${q.dayCalls ?? 0} · 月${q.monthCalls ?? 0} · 总${q.totalCalls ?? 0}`,
      });
      const spentBits = [];
      if (Number(q.monthSpentCny) > 0) spentBits.push(`本月 ¥${Number(q.monthSpentCny).toFixed(3)}`);
      if (Number(q.spentCny) > 0) spentBits.push(`累计 ¥${Number(q.spentCny).toFixed(3)}`);
      const capCell = el(
        'td',
        { class: 'life-cap-cell' },
        el('div', { class: 'life-cap-row' }, el('span', { class: 'hint cap-label', text: '每日' }), lifeCapInput(row, 'limitDaily')),
        el('div', { class: 'life-cap-row' }, el('span', { class: 'hint cap-label', text: '每月' }), lifeCapInput(row, 'limitMonthly')),
      );
      let stateNode;
      if (!enabled) stateNode = el('span', { class: 'state-off', text: '未启用' });
      else if (row.health && row.health.lastError) {
        stateNode = el('span', { class: 'state-bad', text: `上次失败（${row.health.lastError.kind}）`, title: row.health.lastError.message || '' });
      } else stateNode = el('span', { class: 'num', text: '正常' });
      // 只设 property：传 checked: null 到 setAttribute 会写成字符串 "null"，
      // 布尔属性照样算「有 checked」；渲染时还可能留下错误的 outerHTML
      const toggle = el('input', { type: 'checkbox', 'aria-label': `启用 ${row.label}` });
      toggle.checked = enabled;
      toggle.addEventListener('change', (e) => {
        const box = pending.providers[row.id] || (pending.providers[row.id] = {});
        box.enabled = Boolean(e.target.checked);
      });
      // KEY 列：taxi 填滴滴 key（providers.life-taxi.key）；高德 key 在 nearby 行填并供 location/route 共用（providers.life-amap.key）
      const keyCell = el('td', {});
      const kp = row.key_provider;
      if (!kp) {
        keyCell.append(el('span', { class: 'hint', text: '无需 key' }));
      } else if (kp === 'life-amap' && row.service !== 'nearby') {
        keyCell.append(el('span', { class: 'hint', text: row.hasKey ? '共用高德 Key（已配置）' : '共用高德 Key（未配置）' }));
      } else {
        const kpend = pending.providers[kp] || {};
        const keyInput = el('input', {
          type: 'password',
          class: 'key',
          'aria-label': `${row.id} 的 key（${kp}）`,
          placeholder: row.hasKey ? '已配置（留空不改）' : '未配置',
        });
        if (kpend.key) keyInput.value = kpend.key;
        keyInput.addEventListener('input', (e) => {
          const box = pending.providers[kp] || (pending.providers[kp] = {});
          if (e.target.value) box.key = e.target.value;
          else delete box.key;
        });
        keyCell.append(keyInput);
        if (kp === 'life-amap') keyCell.append(el('small', { class: 'hint key-share', text: 'location/route 共用' }));
      }
      return el(
        'tr',
        {},
        el('td', { class: 'id' }, el('div', { class: 'name' }, el('span', { text: row.id })), el('small', {}, row.label || row.service)),
        el('td', { class: 'nowrap', text: '直连' }),
        quotaCell,
        el('td', { class: 'nowrap' }, calls, spentBits.length ? el('div', { class: 'hint num', text: spentBits.join(' ｜ ') }) : null),
        capCell,
        el('td', { class: 'nowrap' }, stateNode),
        el('td', {}, toggle),
        keyCell,
        el('td', {}, el('small', { class: 'hint', text: row.notes || '' })),
      );
    });
    tbody.replaceChildren(...rows);
  }

  /** 保存生活服务的启停与次数上限：只提交生活 id 的 providers.* 补丁，保存后刷新矩阵。 */
  async function saveLife() {
    const state = $('#life-save-state');
    if (!status) {
      if (state) state.textContent = '状态还没加载成功，先刷新页面';
      return;
    }
    const lifeIds = new Set((status.life || []).map((r) => r.id));
    // KEY 存在 providers.life-amap / providers.life-taxi 下，同样要纳入保存范围
    for (const r of status.life || []) if (r.key_provider) lifeIds.add(r.key_provider);
    const providers = {};
    for (const [id, value] of Object.entries(pending.providers)) {
      if (lifeIds.has(id)) providers[id] = value;
    }
    if (Object.keys(providers).length === 0) {
      if (state) state.textContent = '没有改动';
      return;
    }
    if (state) state.textContent = '保存中…';
    try {
      await api('/api/config', { method: 'POST', body: JSON.stringify({ providers }) });
      for (const id of Object.keys(providers)) delete pending.providers[id];
      await refresh().catch(() => {});
      if (state) state.textContent = '已保存并生效';
      setTimeout(() => {
        if (state && state.textContent === '已保存并生效') state.textContent = '';
      }, 4000);
    } catch (err) {
      if (state) state.textContent = `保存失败：${err.message}`;
    }
  }

  /** 社区主分类候选（与阶段 3 调研的 12 个主分类一致）。 */
  const COMMUNITY_CATEGORIES = [
    '开发者/开源', '新闻/资讯', '数码/硬件', '安全/逆向', '社区/问答', '视频/短视频',
    '用户脚本', '生活/消费', '主机/服务器', '金融/预测', '求职/教育', '学术/论文',
  ];

  /** 社区页状态提示：显示保存/登录结果，几秒后清空。 */
  function communityState(text, sticky = false) {
    const node = $('#community-state');
    if (!node) return;
    node.textContent = text;
    if (!sticky) {
      setTimeout(() => {
        if (node.textContent === text) node.textContent = '';
      }, 5000);
    }
  }

  /** 社区表格里的下拉框：options 为 [value, label]，change 时回调新值（兼容无头测试环境）。 */
  function communitySelect(options, current, ariaLabel, onChange) {
    const sel = el('select', { class: 'inline-select', 'aria-label': ariaLabel });
    for (const [value, label] of options) sel.append(el('option', { value, text: label }));
    setSelectValue(sel, current);
    sel.addEventListener('change', (e) => onChange(readSelectValue(e.target)));
    return sel;
  }

  /** 保存社区平台覆盖（主分类/地区/默认出口）到 community.overrides 并刷新源目录。 */
  async function saveCommunityOverride(id, field, value) {
    communityState('保存中…', true);
    try {
      await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({ community: { overrides: { [id]: { [field]: value } } } }),
      });
      // 本地先改一份，避免等 /api/sources 回来前界面跳回旧值
      const src = (sourcesCatalog?.sources || []).find((s) => s.id === id);
      if (src) src[field] = value;
      renderCommunityStatus();
      await refreshSources().catch(() => {});
      communityState('已保存并生效');
    } catch (err) {
      communityState(`保存失败：${err.message}`);
    }
  }

  /** 切换社区平台启用/禁用：改 config.community.disabled，然后刷新状态与源目录。 */
  async function toggleCommunityEnabled(id, enabled) {
    const disabled = new Set(status?.community?.disabled ?? []);
    if (enabled) disabled.add(id);
    else disabled.delete(id);
    communityState('保存中…', true);
    try {
      await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({ community: { disabled: [...disabled] } }),
      });
      await refresh().catch(() => {});
      await refreshSources().catch(() => {});
      communityState(enabled ? `已禁用 ${id}` : `已启用 ${id}`);
    } catch (err) {
      communityState(`保存失败：${err.message}`);
    }
  }

  /** 恢复某平台的默认分类/地区/出口：把 community.overrides[id] 置 null，重新读取内置 platforms.json 的值。 */
  async function resetCommunityDefaults(id) {
    communityState('保存中…', true);
    try {
      await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({ community: { overrides: { [id]: null } } }),
      });
      await refresh().catch(() => {});
      await refreshSources().catch(() => {});
      communityState(`已恢复 ${id} 的默认分类/地区/出口`);
    } catch (err) {
      communityState(`保存失败：${err.message}`);
    }
  }

  /** 点「去登录」：让后端在 ego lite（优先）或系统浏览器弹出平台登录页。 */
  async function openCommunityLogin(id, button) {
    const label = button.textContent;
    button.disabled = true;
    button.textContent = '正在打开…';
    communityState('正在打开浏览器登录页…', true);
    try {
      const res = await api('/api/community/login', {
        method: 'POST',
        timeoutMs: 30_000,
        body: JSON.stringify({ platform: id }),
      });
      communityState(
        res.via === 'ego'
          ? '已在 ego lite 打开登录页，请登录后回到面板'
          : '已在系统浏览器打开登录页，请登录后回到面板',
        true,
      );
    } catch (err) {
      communityState(`打开登录页失败：${err.message}`);
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  }

  /** 社区平台状态表：主分类/地区/出口可在表格里改；登录按钮弹浏览器；状态可点击启停。 */
  function renderCommunityStatus() {
    const tbody = $('#community-matrix tbody');
    if (!tbody) return;
    const summary = $('#community-summary');
    const list = (sourcesCatalog?.sources || []).filter((s) => s.source === 'community');
    if (!sourcesCatalog) {
      if (summary) summary.textContent = sourcesError ? '源目录不可用' : '正在读取源目录…';
      tbody.replaceChildren(el('tr', {}, el('td', { colspan: '8', class: 'hint', text: sourcesError ? `源目录读取失败：${sourcesError}` : '正在读取源目录…' })));
      return;
    }
    if (list.length === 0) {
      if (summary) summary.textContent = '0 个平台';
      tbody.replaceChildren(el('tr', {}, el('td', { colspan: '8', class: 'hint', text: '源目录里没有社区/社交平台' })));
      return;
    }
    const first = list.filter((s) => s.tier === 'first').length;
    const enabled = list.filter((s) => s.enabled !== false).length;
    if (summary) summary.textContent = `共 ${list.length} 个平台 ｜ 默认池(first) ${first} ｜ 可选/实验 ${list.length - first} ｜ 已启用 ${enabled}`;
    // 三态：必须登录 / 可选登录（不登录也能搜，登录后可看更多）/ 免登录
    const loginLabel = (m) => (m === 'optional' ? '可选登录' : m === 'required' ? '必须登录' : '免登录');
    const categories = [...new Set([...list.map((s) => s.primary_category).filter(Boolean), ...COMMUNITY_CATEGORIES])];
    const rows = list.map((s) => {
      const region = s.region === 'global' ? 'global' : 'cn';
      const egress = s.default_egress === 'global' ? 'global' : 'cn';
      const isEnabled = s.enabled !== false;
      const loginCell = el('td', {}, el('span', { text: loginLabel(s.login_mode) }));
      if (s.login_mode !== 'none') {
        const loginBtn = el('button', {
          type: 'button',
          class: 'text-btn community-login',
          text: '去登录',
          title: '在 ego lite（优先）或系统浏览器打开平台登录页',
        });
        loginBtn.addEventListener('click', () => openCommunityLogin(s.id, loginBtn));
        loginCell.append(' ', loginBtn);
      }
      const toggleBtn = el('button', {
        type: 'button',
        class: `text-btn community-toggle ${isEnabled ? '' : 'state-off'}`.trim(),
        text: isEnabled ? '已启用' : '已禁用',
        title: '点击切换启用 / 禁用',
      });
      toggleBtn.addEventListener('click', () => toggleCommunityEnabled(s.id, isEnabled));
      const resetBtn = el('button', {
        type: 'button',
        class: 'text-btn community-reset',
        text: '恢复默认',
        title: '清除该平台的主分类/地区/出口覆盖，恢复内置默认',
      });
      resetBtn.addEventListener('click', () => resetCommunityDefaults(s.id));
      const site = Array.isArray(s.domains) && s.domains[0] ? `https://${s.domains[0]}/` : '';
      // 多类别 + 权威度：主分类下拉可改，下面列出全部类别与权威分（0–1）
      const catAuth = Array.isArray(s.categories) && s.categories.length > 0
        ? s.categories.map((c) => `${c.name} ${c.authority}`).join(' · ')
        : '';
      return el(
        'tr',
        {},
        el(
          'td',
          { class: 'id' },
          el('div', { class: 'name' }, el('span', { text: s.id })),
          el('small', {}, s.name || ''),
          site ? el('a', { class: 'official-link', href: site, target: '_blank', rel: 'noreferrer', text: '官网', title: site }) : null,
        ),
        el(
          'td',
          {},
          communitySelect(
            categories.map((c) => [c, c]),
            s.primary_category || s.category || '',
            `${s.id} 主分类`,
            (v) => saveCommunityOverride(s.id, 'primary_category', v),
          ),
          catAuth ? el('small', { class: 'hint cat-auth', text: catAuth, title: `分类与权威度：${catAuth}` }) : null,
        ),
        el('td', {}, el('small', { class: 'hint', text: Array.isArray(s.tags) ? s.tags.join(' / ') : '' })),
        el(
          'td',
          {},
          communitySelect(
            [['cn', '国内'], ['global', '海外']],
            region,
            `${s.id} 地区`,
            (v) => saveCommunityOverride(s.id, 'region', v),
          ),
        ),
        el(
          'td',
          {},
          communitySelect(
            [['cn', '直连'], ['global', '代理']],
            egress,
            `${s.id} 出口`,
            (v) => saveCommunityOverride(s.id, 'default_egress', v),
          ),
        ),
        loginCell,
        el('td', { text: s.tier === 'first' ? '默认池' : s.tier === 'optional' ? '可选' : '实验' }),
        el('td', { class: 'community-actions' }, toggleBtn, resetBtn),
      );
    });
    tbody.replaceChildren(...rows);
    applyI18n();
  }

  function init() {
    initTabs();

    // 界面语言：右下角与设置页两个下拉同步；整页中文 ↔ 整页英文
    const i18n = window.PanelI18n;
    const langSelects = ['#lang-select', '#lang-select-settings']
      .map((sel) => document.querySelector(sel))
      .filter(Boolean);
    const syncLangControls = () => {
      const cur = i18n?.getLang?.() || 'zh';
      for (const sel of langSelects) setSelectValue(sel, cur);
    };
    for (const sel of langSelects) {
      sel.addEventListener('change', (e) => {
        const next = readSelectValue(e.target) === 'en' ? 'en' : 'zh';
        i18n?.setLang?.(next);
        syncLangControls();
      });
    }
    syncLangControls();
    document.documentElement.classList.toggle('invert', readLocal('ws-invert') === '1');
    $('#invert').addEventListener('click', () => {
      const on = document.documentElement.classList.toggle('invert');
      writeLocal('ws-invert', on ? '1' : '0');
    });

    $('#mcp-url').textContent = `${location.origin}/mcp`;
    const heroMcp = $('#hero-mcp');
    if (heroMcp) heroMcp.textContent = `${location.origin}/mcp`;
    $('#token').value = token;
    $('#token').addEventListener('change', (e) => {
      token = e.target.value.trim();
      writeLocal('ws-token', token);
      refresh().catch((err) => ($('#meta').textContent = err.message));
      refreshSources().catch(() => {});
    });

    $('#save').addEventListener('click', save);
    $('#engines-save')?.addEventListener('click', save);
    wirePrefs();
    $('#search-form').addEventListener('submit', search);

    // 生活服务矩阵：保存次数上限/启停（与引擎同一套 providers.* 配置），搜索调用走 MCP/API
    $('#life-save')?.addEventListener('click', saveLife);

    // 源目录筛选：输入/选择即时重绘列表
    for (const sel of ['#source-search', '#source-kind', '#source-tier', '#source-only-enabled']) {
      const node = $(sel);
      if (!node) continue;
      node.addEventListener('input', renderSources);
      node.addEventListener('change', renderSources);
    }

    // 详情抽屉：关闭按钮、遮罩点击、Esc 键都能关
    $('#drawer-close')?.addEventListener('click', closeDrawer);
    $('#drawer-scrim')?.addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && currentDrawerKind) closeDrawer();
    });
    // 这些控件改了就算脏，直到保存成功
    document.querySelectorAll('input[name="policy"]').forEach((r) =>
      r.addEventListener('change', () => {
        dirtyPolicy = true;
      }),
    );
    for (const sel of ['#monthly-cny', '#total-cny']) {
      $(sel).addEventListener('input', () => {
        dirtyPolicy = true;
      });
      $(sel).addEventListener('change', () => {
        dirtyPolicy = true;
      });
    }
    $('#net-mode').addEventListener('input', () => {
      dirtyNetwork = true;
    });
    $('#net-mode').addEventListener('change', () => {
      dirtyNetwork = true;
    });
    // 梯子总开关：关掉 = network.mode 切 direct-only；打开 = 回到 auto（仅代理模式保留在下拉里）
    $('#proxy-master')?.addEventListener('change', (e) => {
      const on = e.target.checked;
      const sel = $('#net-mode');
      if (!on) sel.value = 'direct-only';
      else if (sel.value === 'direct-only') sel.value = 'auto';
      dirtyNetwork = true;
    });

    // 几个请求彼此独立：任何一个失败都不该挡住其余几个，也不该覆盖已渲染的状态行
    refresh().catch((err) => {
      $('#meta').textContent = err.message;
    });
    refreshLogs().catch(() => {});
    refreshMetrics().catch(() => {});
    refreshSources().catch(() => {});

    setInterval(() => {
      refreshLogs().catch(() => {});
      refreshMetrics().catch(() => {});
      // 冷却就地倒数：不重建矩阵（会打断正在输入的 key），只改状态格的文字
      document.querySelectorAll('[data-cool-until]').forEach((node) => {
        const until = Number(node.getAttribute('data-cool-until'));
        const left = until - Date.now();
        if (!Number.isFinite(until)) return;
        if (left <= 0) {
          node.textContent = '正常';
          node.className = 'num';
          node.removeAttribute('data-cool-until');
          return;
        }
        node.textContent = `冷却 ${Math.ceil(left / 1000)}s`;
      });
    }, 5000);
  }

  init();
})();

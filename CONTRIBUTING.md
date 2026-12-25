# 添加一个引擎

一个引擎就是一个文件。主程序不需要改。

## 1. 写适配器

新建 `src/layers/web/providers/<id>.ts`：

```ts
import { classifyHttp } from '../../../core/errors.js';
import { parseJson, toRanked } from './helpers.js';
import { requireKey, type Provider } from './types.js';

interface MyResponse {
  items?: Array<{ title?: string; url?: string; text?: string; date?: string }>;
}

export const myEngine: Provider = {
  id: 'myengine',
  label: 'My Engine',
  kind: 'rest',
  requiresKey: true,
  // 第一层：这家在中文/英文上的检索能力，三档
  lang: { zh: 'medium', en: 'strong' },
  // 第二层：接口归属。国内可直连写 'cn'，必须过梯子写 'global'
  egress: 'global',
  priority: 5,      // 只用于同分时的 tie-break，不参与主排序
  trust: 0.7,       // 结果质量先验，0–1
  quota: { kind: 'monthly', limit: 1000 },

  async search(q, ctx) {
    const key = requireKey('myengine', ctx);
    const res = await ctx.http('https://api.example.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ query: q.query, count: q.maxResults }),
    });

    const body = await res.text();
    if (!res.ok) throw classifyHttp('myengine', res.status, body, res.headers.get('retry-after'));

    const json = parseJson<MyResponse>('myengine', body);
    return toRanked(
      (json.items ?? []).map((r) => ({
        title: r.title,
        url: r.url,
        snippet: r.text,
        publishedAt: r.date,
      })),
      q.maxResults,
    );
  },
};
```

要点：

- `ctx.http` 已经按这个引擎的 `egress` 绑好代理，不要自己再建连接。
- 非 2xx 一律 `throw classifyHttp(...)`，降级链靠它区分 `auth` / `rate_limit` / `quota` / `transient`。
- 响应结构不符预期时用 `parseJson`，它会抛 `schema` 错误并进入 10 分钟冷却。
- `toRanked` 会按返回顺序填 `rank`（0 开始），融合层用它算名次分。

## 2. 注册

在 `src/layers/web/providers/registry.ts` 里加进 `REST_PROVIDERS` 数组。

## 3. 配置模板

在 `config/config.example.json` 的 `providers` 里加一行：

```json
"myengine": { "enabled": true, "key": "${MYENGINE_API_KEY}" }
```

## 4. 测试

如果响应结构需要特殊解析（比如返回纯文本而不是 JSON），补一个 `tests/<id>.test.ts` 只测解析函数，不要测网络。

## 怎么定 lang 档位

- `strong`：这个语言是它的主场，结果直接可用
- `medium`：能检到，但排序或覆盖一般
- `weak`：几乎不相关，只在另一语言组为空时才可能被补位选中

拿不准就写 `medium`，然后跑 `npm run eval` 看它在真实查询里的进前 5 比例，再调。

## 怎么定 egress

看接口从哪里能稳定访问：

- 中国大陆可直连 → `'cn'`
- 需要梯子 → `'global'`
- 有独立出口（国内中转、第二个代理端口）→ `{ proxy: 'http://127.0.0.1:7891' }`

不要把它当成用户偏好，这是接口的客观属性。用户可以在配置里覆盖。

## quota 四种语义

| kind | 语义 | 例子 |
|---|---|---|
| `monthly` | 自然月重置的免费额度 | Tavily 1000 credits/月 |
| `one-time` | 一次性额度，永不重置 | Serper 2500 次、Jina 10M tokens |
| `paid` | 按次计价，累计花费受总闸 `budget.totalCny` 约束 | 博查 ¥0.036/次 |
| `free` | 不计额度 | 自建 SearXNG、FreeSearch 内置引擎 |

`paid` 类型再填 `unitPriceCny`；若单价随配置变化（例如智谱按子引擎定价），实现 `estimateCostCny(config)`。

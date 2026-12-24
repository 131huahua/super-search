# Super Search 插件目录

把 `.mjs` / `.js` 文件放进本目录，Super Search 启动时会自动加载（失败只记 warning，不影响主服务）。
插件目录可用环境变量 `SUPER_SEARCH_PLUGINS_DIR` 覆盖。

## 插件写法

```js
// plugins/my-source.mjs
export default function register(api) {
  // 1) 加一个新层（一个类别一层）
  api.registerLayer({ id: 'my-layer', label: '我的源层', description: '公司内部知识源' });

  // 2) 往任意层（web / community / life / 自定义层）左右追加源描述符
  api.registerSource({
    layer: 'my-layer',
    id: 'my-wiki',
    name: '内部 Wiki',
    kind: 'community',
    category: '内部',
    tags: ['wiki'],
    capabilities: ['search'],
    default_egress: 'cn',
  });

  // 3) 给 web 层加一个自定义 Provider（实现 Provider 接口，参考 src/layers/web/providers/）
  // api.registerProvider(myProvider);
}
```

- 插件源会出现在 `super_sources`、`/api/sources`、`/api/layers` 与面板「源目录」的对应层分组里。
- 插件不能覆盖内置层或重复 id（会抛错并被记录到加载告警）。

/**
 * 请求级调用凭证上下文（AsyncLocalStorage）。
 *
 * 做什么：让 HTTP / MCP 路由把「本次请求用的是哪把访问密钥（或主令牌）」传到
 * 深处的 SearchEngine 日志里，写进 CallLog.keyName，而不必把 actor 参数贯穿每一层函数签名。
 * 输入：名称（API key 的 name / 'master' / undefined）；输出：currentActorName() 读当前上下文。
 * 为什么不用模块级变量：并发请求会互相覆盖，日志里的 keyName 就串了。
 */

import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage<string | undefined>();

/** 在指定 actor 名称上下文中执行 fn（名称 undefined 等价于匿名）。 */
export function withActor<T>(name: string | undefined, fn: () => T): T {
  return storage.run(name, fn);
}

/** 读取当前请求的 actor 名称；不在上下文中返回 undefined。 */
export function currentActorName(): string | undefined {
  return storage.getStore();
}

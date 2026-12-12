/**
 * iterators 特性：同步迭代协议与 AsyncFromSyncIterator。
 *
 * for-of / 展开 / 解构使用同步协议；for-await 遇到只有 Symbol.iterator 的
 * 对象时，由 ASYNC_FROM_SYNC 包装成异步迭代器。两者都自包含在本目录。
 */

import type { RuntimeFeature } from "../../types.js";
import { iteratorFeatureHandlers } from "./handlers.js";

export { iteratorFeatureHandlers };
export { makeAsyncFromSyncIterator } from "./async-from-sync.js";

export const iteratorsFeature: RuntimeFeature = {
  key: "iterators",
  handlers: iteratorFeatureHandlers,
};

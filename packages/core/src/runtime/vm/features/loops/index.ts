/**
 * loops 特性：循环 / 解构超级指令处理器。
 */

import type { RuntimeFeature } from "../../types.js";
import { loopsFeatureHandlers } from "./handlers.js";

export { loopsFeatureHandlers };

export const loopsFeature: RuntimeFeature = {
  key: "loops",
  handlers: loopsFeatureHandlers,
};

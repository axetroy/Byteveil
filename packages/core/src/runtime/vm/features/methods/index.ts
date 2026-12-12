/**
 * methods 特性：类方法 / 访问器 / 字段与 super 属性写入。
 */

import type { RuntimeFeature } from "../../types.js";
import { methodsFeatureHandlers } from "./handlers.js";

export { methodsFeatureHandlers };

export const methodsFeature: RuntimeFeature = {
  key: "methods",
  handlers: methodsFeatureHandlers,
};

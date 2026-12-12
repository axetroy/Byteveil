/**
 * classes 特性：类定义、继承、私有成员与品牌校验。
 *
 * 一个特性 = opcode 处理器 + 可选恢复钩子 + 私有状态，全部自包含在本目录。
 * 核心解释器不认识本目录的任何语义，只按 RuntimeFeature 契约分派。
 */

import type { RuntimeFeature } from "../../types.js";
import { classFeatureHandlers } from "./handlers.js";

export { classFeatureHandlers };
export { buildClass } from "./class.js";
export {
  checkPrivateBrand,
  hasPrivateField,
  initPrivateField,
  readPrivateField,
  writePrivateField,
} from "./private.js";

export const classesFeature: RuntimeFeature = {
  key: "classes",
  handlers: classFeatureHandlers,
};

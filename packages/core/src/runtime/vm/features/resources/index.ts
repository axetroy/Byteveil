/**
 * resources 特性：using / await using（op 70/71/102）。
 *
 * dispose 的调用与异常折叠全部在本目录，核心解释器不再内联 DISPOSE 分支。
 * 核心异常分发路径仍会读取 frame.disposeErrors —— 那是帧的固有字段，
 * 不属于任何单一特性，保持原样。
 */

import type { RuntimeFeature } from "../../types.js";
import { RESUME_DISPOSE, resumeDispose, resourceHandlers } from "./handlers.js";

export { resourceHandlers, RESUME_DISPOSE };

export const resourcesFeature: RuntimeFeature = {
  key: "resources",
  handlers: resourceHandlers,
  resumeSites: {
    [RESUME_DISPOSE]: resumeDispose,
  },
};

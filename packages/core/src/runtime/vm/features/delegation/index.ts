/**
 * delegation 特性：yield* 委托状态机（op 74）。
 *
 * 状态机本体在 state.ts，与执行循环解耦：它只通过 DelegHost 的三个槽位
 * （续点 / 交付值 / 委托状态）与核心交互。本文件负责把 OpcodeContext
 * 适配成 DelegHost，并把挂起时的状态写回核心的挂起协议。
 */

import { isAsync, stPop } from "../../helpers.js";
import type { OpcodeContext, RuntimeFeature, Value } from "../../types.js";
import {
  type DelegHost,
  type DelegState,
  RESUME_DELEG,
  resumeDeleg,
  startDeleg,
} from "./state.js";

/** yield* 跨挂起保存的状态：唯一的委托槽位。 */
interface DelegSlot {
  deleg: DelegState | undefined;
}

/** 把特性上下文适配成状态机需要的窄接口。 */
function makeDelegHost(ctx: OpcodeContext): DelegHost {
  const slot = (ctx.resumeState ??= { deleg: undefined }) as DelegSlot;
  const host: DelegHost = {
    site: RESUME_NONE,
    suspValue: undefined,
    get deleg() {
      return slot.deleg;
    },
    set deleg(d) {
      slot.deleg = d;
    },
  };
  return host;
}

const RESUME_NONE = 0;

/** 把适配器中记录的挂起写回核心协议。 */
function commitSuspend(ctx: OpcodeContext, host: DelegHost): void {
  ctx.suspend(host.site, host.suspValue);
}

/** 恢复钩子：由核心按 site 查表调用。 */
function resume(ctx: OpcodeContext, isThrow: boolean, value: Value): boolean {
  const host = makeDelegHost(ctx);
  const again = resumeDeleg(host, ctx.frame, isThrow, value);
  if (again) commitSuspend(ctx, host);
  return again;
}

export const delegationFeature: RuntimeFeature = {
  key: "delegation",
  handlers: {
    // YIELD_DELEGATE：解析迭代器后要么直接压栈，要么发起挂起。
    129: (ctx) => {
      const host = makeDelegHost(ctx);
      const iterable = stPop(ctx.frame);
      const asyncGen = isAsync(ctx.module, ctx.frame.functionId);
      if (startDeleg(host, ctx.frame, iterable, asyncGen)) {
        commitSuspend(ctx, host);
        return "suspend";
      }
    },
  },
  resumeSites: {
    [RESUME_DELEG]: resume,
  },
};

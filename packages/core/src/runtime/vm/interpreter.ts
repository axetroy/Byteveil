/* eslint-disable @typescript-eslint/no-unsafe-function-type, eqeqeq */
/**
 * 字节码运行时解释器：Opcode 分发表、帧管理、run / runSync 主循环。
 */

import { BytecodeReader } from "../../backend/bytecode/reader.js";
import type { BytecodeModule } from "../../backend/bytecode/container.js";
import type { Cell, EnvironmentRecord } from "../frame.js";
import type { Value, VMFrame } from "./types.js";
import { CLASS_META } from "./types.js";
import {
  ReturnSignal,
  isDerivedReturn,
  makeDerivedReturn,
} from "./completion.js";
import {
  NO_NAME,
  addBrand,
  callHost,
  findHandler,
  isAsync,
  isClassHandle,
  isGenerator,
  isHandle,
  forInKeys,
  getPrivateMember,
  makeArgumentsObject,
  createOperandStack,
  resolveCell,
  stPeek,
  stPop,
  stPush,
  stPush2,
  stTakeTop,
  toNumeric,
  toPropertyKey,
} from "./helpers.js";

// Runtime 类型仅用于类型标注，运行时通过参数传入，避免循环依赖问题。
import type { Runtime } from "./runtime.js";

/** 宿主全局词法绑定不存在时的哨兵值。 */
const LEXICAL_NOT_FOUND: unique symbol = Symbol("byteveil.lexicalNotFound");

/**
 * super() / super.x 的「home 所属对象」。
 *
 * 规范里 super 的基对象是 GetSuperBase() = GetPrototypeOf(HomeObject)，而 super()
 * 的构造器是 GetSuperConstructor() = GetPrototypeOf(activeFunction)。两者都必须
 * 现算：`Object.setPrototypeOf(C, X)` 之后要立刻可见。
 *
 * - 派生构造器帧：activeFunction 是类句柄本身（frame.callee）。
 * - 箭头函数帧：用创建时捕获的所属函数句柄（__bvSuperOwner），因为箭头自己
 *   没有 [[Prototype]] 语义、也没有 home。
 * - 其它（方法帧）调用 super() 属语法错误，不提供。
 */
function superOwnerOf(frame: VMFrame): Value {
  const callee = frame.callee as
    { __bvSuperOwner?: Value; __byteveilVM?: boolean } | undefined;
  if (frame.isArrow) return callee?.__bvSuperOwner;
  if (frame.isConstruct === true) return callee;
  return undefined;
}

/**
 * 当前帧的 this 是否已经绑定（[[thisBindingStatus]] === "initialized"）。
 * 构造器帧看自己的 constructResult；箭头函数看词法外层的派生构造器帧，
 * 若该构造器已经返回（箭头逃逸后调用），this 必然已绑定。
 */
function superThisInitialized(frame: VMFrame, frames: VMFrame[]): boolean {
  if (!frame.isArrow) {
    const box = frame.superThisBox;
    if (box !== undefined) return box.initialized;
    return frame.derived === true && frame.constructResult !== undefined;
  }
  // 箭头函数没有自己的 this 绑定状态：读创建时捕获的构造器盒子。
  const captured = (
    frame.callee as { __bvSuperThisBox?: { initialized: boolean } } | undefined
  )?.__bvSuperThisBox;
  if (captured !== undefined) return captured.initialized;
  for (let ai = frames.length - 2; ai >= 0; ai--) {
    const ancestor = frames[ai]!;
    if (ancestor.derived) {
      const box = ancestor.superThisBox;
      return box !== undefined
        ? box.initialized
        : ancestor.constructResult !== undefined;
    }
    if (!ancestor.isArrow) break;
  }
  return true;
}

/** 记录 this 已绑定（BindThisValue 成功）：派生构造器与捕获其环境的箭头共享。 */
function markThisInitialized(frame: VMFrame): void {
  const box = frame.superThisBox;
  if (box !== undefined) {
    box.initialized = true;
  }
}

/**
 * 本次 super() 绑定的是哪个帧的 this。
 *
 * 派生构造器帧就是它自己；箭头函数没有自己的 this，绑定的是创建时所属的
 * 派生构造器帧 —— 该帧可能被任意调用帧隔开（例如箭头逃逸后由迭代器的
 * return() 调用），因此只能从共享盒子的回指取，不能沿栈帧上溯。
 */
function superBindTarget(frame: VMFrame): VMFrame | undefined {
  if (frame.derived) return frame;
  return frame.superThisBox?.frame;
}

/**
 * super() 压入的父构造器帧返回：BindThisValue 成功。
 *
 * 把实例回写到派生构造器帧的 constructResult（父帧无显式返回值时据此判定
 * "已调用 super()"，super 属性访问也据此判定 this 已可用），并标记 this 已绑定。
 * 只有 fromSuperCall 为真的帧才会触发：派生构造器体内任意函数（例如 for-of
 * 的 next()）返回时也回到同一帧，若一并标记就会把 this 误判为已绑定，导致
 * 之后的 super() 被当成二次调用抛 ReferenceError。
 */
function applySuperCallBind(
  finished: VMFrame,
  resuming: VMFrame,
  rv: Value,
): void {
  if (finished.fromSuperCall !== true) return;
  const bind = superBindTarget(resuming);
  if (bind !== undefined && bind.constructResult === undefined) {
    bind.constructResult = rv;
    markThisInitialized(bind);
  }
}

/** 记录「父构造器返回后再抛 ReferenceError」：二次 super() 的 BindThisValue 失败。 */
function markPendingSuperError(frame: VMFrame): void {
  frame.pendingSuperError = true;
}

function throwPendingSuperErrorIfAny(frame: VMFrame): void {
  if (frame.pendingSuperError !== true) return;
  frame.pendingSuperError = false;
  throw new ReferenceError(
    "Byteveil VM: super() called after this was initialized",
  );
}

/**
 * 表驱动 Opcode 分发上下文。每次 while 循环迭代开始时刷新 frame / reader，
 * 使所有 Opcode 处理器共享同一套状态，避免在 switch 分支中重复读取。
 */
interface OpDispatchContext {
  rt: Runtime;
  frame: VMFrame;
  r: BytecodeReader;
  module: BytecodeModule;
  frames: VMFrame[];
  /** 由 RETURN（op 21/23）处理器设置，表示要从 run() 返回的值。 */
  returnValue: Value | undefined;
}

/** Opcode 处理器：返回 undefined 表示正常完成（继续下一次 while 迭代），
 * 返回 'return' 表示从 run() 返回 ctx.returnValue。 */
type OpDispatchHandler = (ctx: OpDispatchContext) => void | "return";

/** 按 opcode 索引的处理器表。未定义的索引留空，由原来的 switch 兜底
 *（涉及 yield 的 opcode 42/61/71 以及 default feature handler）。 */
const OP_HANDLERS: (OpDispatchHandler | undefined)[] = [];

// ── 表驱动 Opcode 处理器 ──
// 按 opcode 索引，由 run() 的 while 循环优先调用。
// 涉及 yield 的 opcode（42, 61, 71, 74）和 default 保留在 switch 中。

OP_HANDLERS[0] = (_ctx) => {};

OP_HANDLERS[1] = (ctx) => {
  {
    const idx = ctx.r.readOperand();
    if (idx >= ctx.module.constants.length) {
      throw new Error("constant index out of range");
    }
    stPush(ctx.frame, ctx.module.constants[idx]);
  }
};

OP_HANDLERS[2] = (ctx) => {
  stPush(ctx.frame, undefined);
};

OP_HANDLERS[3] = (ctx) => {
  {
    const s3 = ctx.r.readOperand();
    const c3 = resolveCell(ctx.frame, 0, s3);
    if (!c3.initialized) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    stPush(ctx.frame, c3.value);
  }
};

OP_HANDLERS[4] = (ctx) => {
  {
    const s4 = ctx.r.readOperand();
    const c4 = resolveCell(ctx.frame, 0, s4);
    if (c4.constant === true) {
      throw new TypeError("Assignment to constant variable");
    }
    // 命名函数表达式名称绑定：严格模式抛 TypeError，非严格静默忽略。
    if (c4.fnNameBinding === true) {
      const v4 = stPop(ctx.frame);
      if (ctx.frame.strict) {
        throw new TypeError("Assignment to constant variable");
      }
      void v4;
      return;
    }
    // TDZ：对 let/const/class 绑定赋值时，若尚未初始化则抛 ReferenceError。
    if (c4.tdz === true && !c4.initialized) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    c4.value = stPop(ctx.frame);
    c4.initialized = true;
  }
};

OP_HANDLERS[5] = (ctx) => {
  {
    const ni = ctx.r.readOperand();
    const gname = ctx.module.constants[ni];
    if (typeof gname !== "string") {
      throw new Error("invalid global name index");
    }
    if (ctx.rt.nameToFunc && Object.hasOwn(ctx.rt.nameToFunc, gname)) {
      const fid5 = ctx.rt.nameToFunc[gname]!;
      stPush(
        ctx.frame,
        ctx.rt.getGlobalFunction(
          fid5,
          // 入口函数（fid 0）没有外层函数，定义环境应为空。若回退到当前帧环境，
          // 每次递归都会得到不同的 env，句柄缓存永不命中（采样里是主要热点）。
          // 其它 fid 仍回退当前帧环境，保持既有闭包语义。
          fid5 === 0
            ? undefined
            : (ctx.rt.funcEnvByFid[fid5] ?? ctx.frame.environment),
        ),
      );
    } else if (gname in ctx.rt.globals) {
      // 全局词法绑定与同名全局属性可以共存，且标识符解析优先取词法绑定。
      // 该词法绑定只存在于宿主侧的全局词法环境里，因此只对「可能被宿主脚本
      // 写入」的名字（sloppy eval 引入的全局 var / 函数）先回查一次。
      if (ctx.rt.evalGlobalVarNames.has(gname)) {
        const lx = readHostLexical(gname);
        if (lx !== LEXICAL_NOT_FOUND) {
          stPush(ctx.frame, lx as Value);
          return;
        }
      }
      stPush(ctx.frame, Reflect.get(ctx.rt.globals, gname));
    } else {
      // 宿主脚本（如 Test262 harness）的顶层 let / const 不在全局对象上，
      // 只在 realm 的全局词法环境里，用间接 eval 读取。
      const lx5 = readHostLexical(gname);
      if (lx5 === LEXICAL_NOT_FOUND) {
        throw new ReferenceError(gname + " is not defined");
      }
      stPush(ctx.frame, lx5 as Value);
    }
  }
};

OP_HANDLERS[118] = (ctx) => {
  {
    // SET_GLOBAL_VAR：全局代码的顶层 var / 函数绑定写入同步到全局属性。
    const n118 = ctx.module.constants[ctx.r.readOperand()];
    if (typeof n118 !== "string") {
      throw new Error("invalid global name index");
    }
    Reflect.set(ctx.rt.globals, n118, stPop(ctx.frame));
  }
};

/**
 * CreateGlobalVarBinding：在全局对象上创建 / 收紧 var 绑定对应的属性。
 *
 * - 属性不存在：创建 { writable, enumerable, configurable } 的数据属性，值按
 *   属性链现值播种（宿主的 realm 内建在宿主侧可能不可见，直接定义 undefined
 *   会让 `var eval` 把 eval 抹掉）。
 * - 属性已存在且可配置：configurableBindings 为 false 时收紧为不可配置。
 *   只传 configurable 的部分 defineProperty 会抹掉属性值，必须完整重建描述符。
 */
function declareGlobalVar(
  rt: Runtime,
  name: string,
  configurableBindings: boolean,
): void {
  const globals = rt.globals as Record<string, unknown>;
  if (!(name in globals)) {
    if (!Object.isExtensible(globals)) {
      throw new TypeError(
        "Cannot declare global property on a non-extensible object",
      );
    }
    let seeded: Value = undefined;
    const lx = readHostLexical(name);
    if (lx !== LEXICAL_NOT_FOUND) seeded = lx as Value;
    Object.defineProperty(globals, name, {
      value: seeded,
      writable: true,
      enumerable: true,
      configurable: configurableBindings,
    });
    return;
  }
  if (configurableBindings) return;
  const desc = Object.getOwnPropertyDescriptor(globals, name);
  if (desc?.configurable !== true) return;
  Object.defineProperty(
    globals,
    name,
    "value" in desc
      ? {
          value: desc.value,
          writable: desc.writable,
          enumerable: desc.enumerable,
          configurable: false,
        }
      : {
          get: desc.get,
          set: desc.set,
          enumerable: desc.enumerable,
          configurable: false,
        },
  );
}

// DECLARE_GLOBAL_VAR：全局代码的顶层 var / 函数声明（不可配置绑定）。
OP_HANDLERS[117] = (ctx) => {
  {
    const n117 = ctx.module.constants[ctx.r.readOperand()];
    if (typeof n117 !== "string") {
      throw new Error("invalid global name index");
    }
    declareGlobalVar(ctx.rt, n117, false);
  }
};

// DECLARE_EVAL_GLOBAL_VAR：sloppy 直接 eval 引入的全局 var。
// 绑定在 eval 执行时才创建（不能像脚本顶层 var 那样在入口提升），且属性可配置
// （后续脚本 / 后续 eval 声明同名 let 不算冲突）。
OP_HANDLERS[129] = (ctx) => {
  {
    const n129 = ctx.module.constants[ctx.r.readOperand()];
    if (typeof n129 !== "string") {
      throw new Error("invalid global name index");
    }
    declareGlobalVar(ctx.rt, n129, true);
    ctx.rt.evalGlobalVarNames.add(n129);
  }
};

OP_HANDLERS[77] = (ctx) => {
  {
    const tn = stPop(ctx.frame);
    if (ctx.rt.nameToFunc && Object.hasOwn(ctx.rt.nameToFunc, tn)) {
      stPush(ctx.frame, "function");
    } else if (tn in ctx.rt.globals) {
      stPush(ctx.frame, typeof Reflect.get(ctx.rt.globals, tn));
    } else {
      const lx77 = readHostLexical(String(tn));
      stPush(ctx.frame, lx77 === LEXICAL_NOT_FOUND ? "undefined" : typeof lx77);
    }
  }
};

OP_HANDLERS[80] = (ctx) => {
  {
    stPush(ctx.frame, ctx.rt.__byteveilDynamicHome);
  }
};

OP_HANDLERS[88] = (ctx) => {
  stPush(ctx.frame, toPropertyKey(stPop(ctx.frame)));
};

OP_HANDLERS[93] = (ctx) => {
  {
    // COPY_LOCAL：target = source（由优化器折叠 load-local + store-local 而来）。
    // 必须保留 store-local 的写保护语义：const / using 等不可变绑定被赋值时
    // 抛 TypeError，否则优化会绕过运行时的常量检查。
    const src = ctx.r.readOperand();
    const dst = ctx.r.readOperand();
    const srcCell = resolveCell(ctx.frame, 0, src);
    if (!srcCell.initialized) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    const dstCell = resolveCell(ctx.frame, 0, dst);
    if (dstCell.constant === true) {
      throw new TypeError("Assignment to constant variable");
    }
    if (dstCell.fnNameBinding === true) {
      if (ctx.frame.strict) {
        throw new TypeError("Assignment to constant variable");
      }
      return;
    }
    if (dstCell.tdz === true && !dstCell.initialized) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    dstCell.value = srcCell.value;
    dstCell.initialized = true;
  }
};

OP_HANDLERS[94] = (ctx) => {
  {
    // GET_PROP_CONST：以常量键取属性。
    const idx94 = ctx.r.readOperand();
    const key94 = ctx.module.constants[idx94] as PropertyKey;
    const obj94 = stPop(ctx.frame);
    if (obj94 === null || obj94 === undefined) {
      throw new TypeError("cannot read property of " + obj94);
    }
    // 私有 mangled 成员（__bvP*）：品牌校验。
    if (typeof key94 === "string" && key94.startsWith("__bvP")) {
      const o94 = Object(obj94);
      let owns94 = Object.prototype.hasOwnProperty.call(o94, key94);
      let p94 = Object.getPrototypeOf(o94);
      while (!owns94 && p94 !== null) {
        owns94 = Object.prototype.hasOwnProperty.call(p94, key94);
        p94 = Object.getPrototypeOf(p94);
      }
      if (!owns94) {
        throw new TypeError(
          "Byteveil VM: cannot access private member on non-instance",
        );
      }
      stPush(ctx.frame, getPrivateMember(obj94, key94));
      return;
    }
    // receiver 保留原始值：原始值属性访问的 getter 中 this 仍是原始值。
    stPush(ctx.frame, Reflect.get(Object(obj94), key94, obj94));
  }
};

OP_HANDLERS[95] = (ctx) => {
  {
    // LOAD_LOCAL2：一次读取两个槽位压栈。
    const a95 = ctx.r.readOperand();
    const b95 = ctx.r.readOperand();
    const ca95 = resolveCell(ctx.frame, 0, a95);
    const cb95 = resolveCell(ctx.frame, 0, b95);
    if (!ca95.initialized || !cb95.initialized) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    stPush2(ctx.frame, ca95.value, cb95.value);
  }
};

OP_HANDLERS[115] = (ctx) => {
  {
    // ADD_LOCALS：读取两个局部槽并相加压栈。
    const a115 = ctx.r.readOperand();
    const b115 = ctx.r.readOperand();
    const ca115 = resolveCell(ctx.frame, 0, a115);
    const cb115 = resolveCell(ctx.frame, 0, b115);
    if (!ca115.initialized || !cb115.initialized) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    const la115 = ca115.value as Value;
    const lb115 = cb115.value as Value;
    stPush(ctx.frame, la115 + lb115);
  }
};

OP_HANDLERS[120] = (ctx) => {
  {
    // SUB_LOCALS：读取两个局部槽并相减压栈。
    const a120 = ctx.r.readOperand();
    const b120 = ctx.r.readOperand();
    const ca120 = resolveCell(ctx.frame, 0, a120);
    const cb120 = resolveCell(ctx.frame, 0, b120);
    if (!ca120.initialized || !cb120.initialized) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    const la120 = ca120.value as Value;
    const lb120 = cb120.value as Value;
    stPush(ctx.frame, la120 - lb120);
  }
};

OP_HANDLERS[121] = (ctx) => {
  {
    // MUL_LOCALS：读取两个局部槽并相乘压栈。
    const a121 = ctx.r.readOperand();
    const b121 = ctx.r.readOperand();
    const ca121 = resolveCell(ctx.frame, 0, a121);
    const cb121 = resolveCell(ctx.frame, 0, b121);
    if (!ca121.initialized || !cb121.initialized) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    const la121 = ca121.value as Value;
    const lb121 = cb121.value as Value;
    stPush(ctx.frame, la121 * lb121);
  }
};

OP_HANDLERS[84] = (ctx) => {
  {
    const cr84 = stPop(ctx.frame);
    ctx.frame.constructResult = cr84;
    if (ctx.frame.derived && ctx.frame.brand !== undefined) {
      addBrand(cr84, ctx.frame.brand);
    }
  }
};

OP_HANDLERS[85] = (ctx) => {
  {
    const csargs = stPop(ctx.frame);
    const csfn = stPop(ctx.frame);
    stPush(
      ctx.frame,
      Reflect.construct(csfn, csargs, ctx.frame.newTarget || csfn),
    );
  }
};

OP_HANDLERS[6] = (ctx) => {
  {
    const k6 = stPop(ctx.frame);
    const o6 = stPop(ctx.frame);
    if (o6 === null || o6 === undefined) {
      throw new TypeError("cannot read property of " + o6);
    }
    // 私有 mangled 成员（__bvP*）：只有声明类的实例/类本身才能读取，
    // 否则抛 TypeError（品牌校验），避免内层类访问外层静态私有成员时静默返回 undefined。
    if (typeof k6 === "string" && k6.startsWith("__bvP")) {
      const obj6 = Object(o6);
      let owns6 = Object.prototype.hasOwnProperty.call(obj6, k6);
      let proto6 = Object.getPrototypeOf(obj6);
      while (!owns6 && proto6 !== null) {
        owns6 = Object.prototype.hasOwnProperty.call(proto6, k6);
        proto6 = Object.getPrototypeOf(proto6);
      }
      if (!owns6) {
        throw new TypeError(
          "Byteveil VM: cannot access private member on non-instance",
        );
      }
      stPush(ctx.frame, getPrivateMember(o6, k6));
      return;
    }
    stPush(ctx.frame, Reflect.get(Object(o6), k6, o6));
  }
};

OP_HANDLERS[7] = (ctx) => {
  {
    const v7 = stPop(ctx.frame);
    const k7 = stPop(ctx.frame);
    const o7 = stPop(ctx.frame);
    if (o7 === null || o7 === undefined) {
      throw new TypeError("cannot set property of " + o7);
    }
    // 私有 mangled 成员（__bvP*）：品牌校验，非声明类实例抛 TypeError。
    if (typeof k7 === "string" && k7.startsWith("__bvP")) {
      const obj7 = Object(o7);
      let owns7 = Object.prototype.hasOwnProperty.call(obj7, k7);
      let proto7 = Object.getPrototypeOf(obj7);
      while (!owns7 && proto7 !== null) {
        owns7 = Object.prototype.hasOwnProperty.call(proto7, k7);
        proto7 = Object.getPrototypeOf(proto7);
      }
      if (!owns7) {
        throw new TypeError(
          "Byteveil VM: cannot access private member on non-instance",
        );
      }
    }
    if (!Reflect.set(Object(o7), k7, v7) && ctx.frame.strict) {
      throw new TypeError(
        "Cannot assign to read only property " +
          String(k7) +
          " of " +
          typeof o7,
      );
    }
  }
};

OP_HANDLERS[8] = (ctx) => {
  stPush(ctx.frame, stPeek(ctx.frame));
};

OP_HANDLERS[9] = (ctx) => {
  stPop(ctx.frame);
};

OP_HANDLERS[10] = (ctx) => {
  {
    const r10 = stPop(ctx.frame);
    const l10 = stPop(ctx.frame);
    stPush(ctx.frame, l10 + r10);
  }
};

OP_HANDLERS[11] = (ctx) => {
  {
    const r11 = stPop(ctx.frame);
    const l11 = stPop(ctx.frame);
    stPush(ctx.frame, l11 - r11);
  }
};

OP_HANDLERS[12] = (ctx) => {
  {
    const r12 = stPop(ctx.frame);
    const l12 = stPop(ctx.frame);
    stPush(ctx.frame, l12 * r12);
  }
};

OP_HANDLERS[13] = (ctx) => {
  {
    const r13 = stPop(ctx.frame);
    const l13 = stPop(ctx.frame);
    stPush(ctx.frame, l13 / r13);
  }
};

OP_HANDLERS[14] = (ctx) => {
  {
    const r14 = stPop(ctx.frame);
    const l14 = stPop(ctx.frame);
    stPush(ctx.frame, l14 === r14);
  }
};

OP_HANDLERS[15] = (ctx) => {
  {
    const r15 = stPop(ctx.frame);
    const l15 = stPop(ctx.frame);
    stPush(ctx.frame, l15 < r15);
  }
};

OP_HANDLERS[16] = (ctx) => {
  stPush(ctx.frame, !stPop(ctx.frame));
};

OP_HANDLERS[17] = (ctx) => {
  stPush(ctx.frame, -stPop(ctx.frame));
};

OP_HANDLERS[18] = (ctx) => {
  {
    const t18 =
      ctx.module.targetWidth === 2 ? ctx.r.readU16() : ctx.r.readU32();
    ctx.r.pos = t18;
  }
};

OP_HANDLERS[19] = (ctx) => {
  {
    const t19 =
      ctx.module.targetWidth === 2 ? ctx.r.readU16() : ctx.r.readU32();
    if (!stPop(ctx.frame)) {
      ctx.r.pos = t19;
    }
  }
};

OP_HANDLERS[96] = (ctx) => {
  {
    // JUMP_SHORT：i8 相对操作数结束位置。
    const rel96 = (ctx.r.readU8() << 24) >> 24;
    ctx.r.pos = ctx.r.pos + rel96;
  }
};

OP_HANDLERS[97] = (ctx) => {
  {
    const rel97 = (ctx.r.readU8() << 24) >> 24;
    if (!stPop(ctx.frame)) {
      ctx.r.pos = ctx.r.pos + rel97;
    }
  }
};

OP_HANDLERS[99] = (ctx) => {
  {
    // MAKE_CONST：把局部槽标记为不可变绑定。
    resolveCell(ctx.frame, 0, ctx.r.readOperand()).constant = true;
  }
};

OP_HANDLERS[103] = (ctx) => {
  {
    // REFRESH_BINDING：为 let/const 循环变量换一个新 Cell，并让当前帧
    // 指向一张新的环境记录；此前创建的闭包仍持有旧记录，从而各自捕获
    // 本轮迭代的绑定值（for-of / for-in 的 per-iteration binding）。
    const idx = ctx.r.readOperand();
    const oldEnv = ctx.frame.environment;
    const oldCells = oldEnv.cells;
    const oldCell = oldCells[idx];
    // cells 是零原型数组（见 pushFrame），没有 slice 可用，手动复制并保持零原型。
    const newCells: Cell[] = new Array(oldCells.length);
    Object.setPrototypeOf(newCells, null);
    for (let i = 0; i < oldCells.length; i++) newCells[i] = oldCells[i]!;
    // 同 pushFrame：零原型下不存在原型链，直接赋值不会被用户 setter 拦截。
    newCells[idx] = {
      value: oldCell ? oldCell.value : undefined,
      initialized: oldCell ? oldCell.initialized : false,
      constant: oldCell?.constant,
      tdz: oldCell?.tdz,
      fnNameBinding: oldCell?.fnNameBinding,
    };
    ctx.frame.environment = { parent: oldEnv.parent, cells: newCells };
  }
};

OP_HANDLERS[104] = (ctx) => {
  {
    // MARK_TDZ：把绑定标记为 let/const/class，初始化前读写抛 ReferenceError。
    resolveCell(ctx.frame, 0, ctx.r.readOperand()).tdz = true;
  }
};

OP_HANDLERS[105] = (ctx) => {
  {
    // INIT_BINDING：声明初始化，写入并清除 TDZ。
    const c105 = resolveCell(ctx.frame, 0, ctx.r.readOperand());
    c105.value = stPop(ctx.frame);
    c105.initialized = true;
  }
};

OP_HANDLERS[20] = (ctx) => {
  {
    const argc = ctx.r.readOperand();
    const argv = stTakeTop(ctx.frame, argc);
    const callee = stPop(ctx.frame);
    const thisArg = stPop(ctx.frame);
    if (isHandle(callee)) {
      if (isGenerator(ctx.module, callee.functionId)) {
        stPush(
          ctx.frame,
          makeGeneratorObject(
            ctx.rt,
            callee.functionId,
            callee.environment,
            thisArg,
            argv,
            callee.brand,
            callee,
            callee.home,
          ),
        );
      } else if (isAsync(ctx.module, callee.functionId)) {
        stPush(
          ctx.frame,
          ctx.rt.spawn(
            callee.functionId,
            argv,
            thisArg,
            callee.environment,
            callee.home,
            undefined,
            callee.brand,
            callee,
          ),
        );
      } else {
        const fnMeta = ctx.module.functions[callee.functionId];
        const isStrict = fnMeta ? (fnMeta.flags & 2) !== 0 : false;
        const t20 =
          isStrict && (thisArg === globalThis || thisArg === ctx.rt.globals)
            ? undefined
            : !isStrict && thisArg === undefined
              ? ctx.rt.globals
              : thisArg;
        pushFrame(
          ctx.frames,
          ctx.module,
          callee.functionId,
          t20,
          argv,
          callee.environment,
          callee.home,
          undefined,
          undefined,
          undefined,
          callee.brand,
          callee,
        );
      }
    } else {
      // 严格性不在这里按「被调值是否等于全局 eval」推断：间接 eval
      // （`var s = eval; s(code)`）不继承调用方的严格模式，而直接 eval 的
      // 字面量体已在编译期内联并按调用方严格性解析，无需运行期启发式判断。
      stPush(ctx.frame, callHost(callee, thisArg, argv));
    }
  }
};

OP_HANDLERS[21] = (ctx) => {
  {
    let rv;
    if (ctx.frame.derived) {
      const exp = ctx.frame.sp > 0 ? stPop(ctx.frame) : undefined;
      if (exp === undefined) {
        if (ctx.frame.constructResult === undefined) {
          throw new ReferenceError(
            "Byteveil VM: must call super() before returning from a derived constructor",
          );
        }
        rv = ctx.frame.constructResult;
      } else if (
        exp === null ||
        (typeof exp !== "object" && typeof exp !== "function")
      ) {
        // 不在此处抛错（会被构造器体内的 try/catch 误捕获），交由构造边界处理。
        rv = makeDerivedReturn();
      } else {
        rv = exp;
      }
    } else {
      const exp = ctx.frame.sp > 0 ? stPop(ctx.frame) : undefined;
      // 基构造器显式返回对象时用它覆盖新实例；返回原始值则仍用实例。
      rv =
        exp !== null && (typeof exp === "object" || typeof exp === "function")
          ? exp
          : ctx.frame.constructResult !== undefined
            ? ctx.frame.constructResult
            : exp;
    }
    const finishedFrame = ctx.frame;
    ctx.frames.length--;
    const resuming =
      ctx.frames.length > 0 ? ctx.frames[ctx.frames.length - 1]! : undefined;
    // 二次 super()：父构造器已经执行完，现在回到（或退出）调用方再抛
    // ReferenceError —— BindThisValue 在构造之后才失败，且必须能被派生
    // 构造器体内的 try/catch 捕获。这里不把返回值压回调用方：抛错路径上
    // 调用方栈必须是干净的，异常处理只会压入错误对象本身。
    if (resuming !== undefined) throwPendingSuperErrorIfAny(resuming);
    throwPendingSuperErrorIfAny(finishedFrame);
    if (resuming !== undefined) stPush(resuming, rv);
    // 派生构造器以非 undefined 原始值完成：在构造边界抛 TypeError。
    // 此处已退出构造器帧，故不会被构造器体内的 try/catch 捕获。
    if (finishedFrame.isConstruct === true && isDerivedReturn(rv)) {
      throw new TypeError(
        "Byteveil VM: derived constructor may only return an object or undefined",
      );
    }
    if (resuming !== undefined) {
      // 超类构造器帧返回时把实例回写到派生构造器帧：这才是 BindThisValue。
      applySuperCallBind(finishedFrame, resuming, rv);
    } else {
      ctx.returnValue = rv;
      return "return";
    }
  }
};

OP_HANDLERS[22] = (ctx) => {
  throw stPop(ctx.frame);
};

OP_HANDLERS[23] = (_ctx) => {
  return "return";
};

OP_HANDLERS[24] = (ctx) => {
  {
    const r24 = stPop(ctx.frame);
    const l24 = stPop(ctx.frame);
    stPush(ctx.frame, l24 % r24);
  }
};

OP_HANDLERS[59] = (ctx) => {
  {
    const r59 = stPop(ctx.frame);
    const l59 = stPop(ctx.frame);
    stPush(ctx.frame, l59 ** r59);
  }
};

OP_HANDLERS[25] = (ctx) => {
  {
    const r25 = stPop(ctx.frame);
    const l25 = stPop(ctx.frame);
    stPush(ctx.frame, l25 !== r25);
  }
};

OP_HANDLERS[26] = (ctx) => {
  {
    const r26 = stPop(ctx.frame);
    const l26 = stPop(ctx.frame);
    stPush(ctx.frame, l26 == r26);
  }
};

OP_HANDLERS[27] = (ctx) => {
  {
    const r27 = stPop(ctx.frame);
    const l27 = stPop(ctx.frame);
    stPush(ctx.frame, l27 != r27);
  }
};

OP_HANDLERS[28] = (ctx) => {
  {
    const r28 = stPop(ctx.frame);
    const l28 = stPop(ctx.frame);
    stPush(ctx.frame, l28 > r28);
  }
};

OP_HANDLERS[29] = (ctx) => {
  {
    const r29 = stPop(ctx.frame);
    const l29 = stPop(ctx.frame);
    stPush(ctx.frame, l29 <= r29);
  }
};

OP_HANDLERS[30] = (ctx) => {
  {
    const r30 = stPop(ctx.frame);
    const l30 = stPop(ctx.frame);
    stPush(ctx.frame, l30 >= r30);
  }
};

OP_HANDLERS[31] = (ctx) => {
  stPush(ctx.frame, ctx.frame.thisValue);
};

OP_HANDLERS[32] = (ctx) => {
  stPush(ctx.frame, {});
};

OP_HANDLERS[33] = (ctx) => {
  {
    const alen = ctx.r.readOperand();
    stPush(ctx.frame, new Array(alen));
  }
};

// MAKE_ARRAY：把栈顶 count 个值（已按求值顺序排列）收成稠密数组。
// stTakeTop 先按零原型写入再恢复原型，因此元素都是自有属性，不会被
// Array.prototype 上的只读数字属性 / setter 拦截，符合 CreateDataProperty 语义。
OP_HANDLERS[122] = (ctx) => {
  const count = ctx.r.readOperand();
  stPush(ctx.frame, stTakeTop(ctx.frame, count));
};

// MAKE_OBJECT：栈顶是成对的 key/value。逐对 defineProperty 创建自有属性，
// 与对象字面量数据属性的 CreateDataProperty 语义一致，也不会触发原型 setter。
OP_HANDLERS[123] = (ctx) => {
  const pairs = ctx.r.readOperand();
  const items = stTakeTop(ctx.frame, pairs * 2);
  const obj: Record<PropertyKey, Value> = {};
  for (let i = 0; i < items.length; i += 2) {
    Object.defineProperty(obj, items[i], {
      value: items[i + 1],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  stPush(ctx.frame, obj);
};

// DEFINE_DATA_PROPERTY：计算键 / 同键访问器覆盖等场景的数据属性写入。
// 直接走内部 defineProperty，避免逐字段拼装描述符对象与被改写的全局 Object。
OP_HANDLERS[124] = (ctx) => {
  const value = stPop(ctx.frame);
  const key = stPop(ctx.frame);
  const obj = stPop(ctx.frame);
  Object.defineProperty(Object(obj), key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
};

// ARRAY_PUSH：以 arr.length 为键将栈顶值追加到数组：[arr, value] → []。
// [[Set]] 会调用 length 的 setter，保证与原生 push / 索引赋值一致。
OP_HANDLERS[125] = (ctx) => {
  const value = stPop(ctx.frame);
  const arr = stPop(ctx.frame);
  Object.defineProperty(Object(arr), arr.length, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
};

// SET_FUNCTION_NAME：栈顶函数句柄的 name 按固定描述符设置：[fn] → [fn]。
// 与 emitApplyFunctionName 语义一致：仅当 fn 没有自有 name，或 name 的
// writable 为 false（自动生成的匿名名）时才会覆盖；用户显式定义的
// writable 为 true 的 name 保留不变。不设置 writable，使其默认为 false。
OP_HANDLERS[126] = (ctx) => {
  const name = ctx.module.constants[ctx.r.readOperand()] as string;
  const fn = stPop(ctx.frame);
  if (typeof fn === "function") {
    const desc = Object.getOwnPropertyDescriptor(fn, "name");
    if (desc === undefined || desc.writable === false) {
      Object.defineProperty(fn, "name", {
        value: name,
        enumerable: false,
        configurable: true,
      });
    }
  }
  stPush(ctx.frame, fn);
};

OP_HANDLERS[34] = (ctx) => {
  stPush(ctx.frame, typeof stPop(ctx.frame));
};

OP_HANDLERS[35] = (ctx) => {
  stPop(ctx.frame);
  stPush(ctx.frame, undefined);
};

OP_HANDLERS[36] = (ctx) => {
  {
    const d36 = ctx.r.readOperand();
    const s36 = ctx.r.readOperand();
    const c36 = resolveCell(ctx.frame, d36, s36);
    if (!c36.initialized) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    stPush(ctx.frame, c36.value);
  }
};

OP_HANDLERS[37] = (ctx) => {
  {
    const d37 = ctx.r.readOperand();
    const s37 = ctx.r.readOperand();
    const c37 = resolveCell(ctx.frame, d37, s37);
    if (c37.constant === true) {
      throw new TypeError("Assignment to constant variable");
    }
    // 命名函数表达式名称绑定：严格模式抛 TypeError，非严格静默忽略。
    if (c37.fnNameBinding === true) {
      const v37 = stPop(ctx.frame);
      if (ctx.frame.strict) {
        throw new TypeError("Assignment to constant variable");
      }
      void v37;
      return;
    }
    if (c37.tdz === true && !c37.initialized) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    c37.value = stPop(ctx.frame);
    c37.initialized = true;
  }
};

OP_HANDLERS[38] = (ctx) => {
  {
    const f38 = ctx.r.readOperand();
    const isArrow38 = (ctx.module.functions[f38]!.flags & 8) !== 0;
    ctx.rt.funcEnvByFid[f38] = ctx.frame.environment;
    const handle38 = ctx.rt.makeFunction(
      f38,
      ctx.frame.environment,
      isArrow38 ? ctx.frame.homeObject : undefined,
      ctx.frame.brand,
    );
    // 箭头函数的 super() 属于创建它的方法/构造器：把所属函数句柄随闭包带走，
    // 否则逃逸后调用时拿不到 GetSuperConstructor() 需要的那条原型链。
    if (isArrow38) {
      const owner38 =
        ctx.frame.isConstruct === true
          ? ctx.frame.callee
          : ((ctx.frame.callee as { __bvSuperOwner?: Value } | undefined)
              ?.__bvSuperOwner ?? ctx.frame.callee);
      if (owner38 !== undefined) {
        (handle38 as { __bvSuperOwner?: Value }).__bvSuperOwner = owner38;
      }
      const box38 =
        ctx.frame.superThisBox ??
        (
          ctx.frame.callee as
            { __bvSuperThisBox?: { initialized: boolean } } | undefined
        )?.__bvSuperThisBox;
      if (box38 !== undefined) {
        (
          handle38 as { __bvSuperThisBox?: { initialized: boolean } }
        ).__bvSuperThisBox = box38;
      }
    }
    // eval 体里创建的闭包带上本次 eval 的执行编号：在 eval 内联后
    // 它们与模块里其它函数共用字节码偏移，模板对象缓存需按执行实例区分。
    if (ctx.frame.evalScope !== undefined) {
      (handle38 as { __bvEvalScope?: number }).__bvEvalScope =
        ctx.frame.evalScope;
    }
    stPush(ctx.frame, handle38);
  }
};

// EVAL_ENTER：进入一次内联 eval 的执行，分配独立作用域编号。
OP_HANDLERS[127] = (ctx) => {
  ctx.frame.evalScope = ++ctx.rt.evalScopeSeq;
};

// COPY_DATA_EXCLUDED：CopyDataProperties(target = {}, source, excludedNames)。
// 规范顺序是「先 [[OwnPropertyKeys]]，再按列表顺序只对未被排除的键取
// [[GetOwnProperty]]」。被排除的键不触发 gopd / Get，所以不能用
// Object.assign 再 delete 的方式实现（Proxy 上陷阱次数与顺序都会错）。
OP_HANDLERS[128] = (ctx) => {
  {
    const count128 = ctx.r.readOperand();
    const excluded128 = stTakeTop(ctx.frame, count128);
    const source128 = stPop(ctx.frame);
    const target128: Record<PropertyKey, Value> = {};
    if (source128 !== null && source128 !== undefined) {
      const from128 = Object(source128);
      const keys128 = Reflect.ownKeys(from128);
      for (let i = 0; i < keys128.length; i++) {
        const key128 = keys128[i]!;
        let excluded128Flag = false;
        for (let j = 0; j < excluded128.length; j++) {
          if (excluded128[j] === key128) {
            excluded128Flag = true;
            break;
          }
        }
        if (excluded128Flag) continue;
        const desc128 = Reflect.getOwnPropertyDescriptor(from128, key128);
        if (desc128 === undefined || desc128.enumerable !== true) continue;
        // Get + CreateDataProperty：绕过 target 原型上的 setter，按数据属性写入。
        Object.defineProperty(target128, key128, {
          value: Reflect.get(from128, key128),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }
    stPush(ctx.frame, target128);
  }
};

OP_HANDLERS[39] = (ctx) => {
  {
    const rs = ctx.r.readOperand();
    stPush(ctx.frame, ctx.frame.args.slice(rs));
  }
};

OP_HANDLERS[41] = (ctx) => {
  {
    const cc = ctx.r.readOperand();
    const cargs = stTakeTop(ctx.frame, cc);
    const ccallee = stPop(ctx.frame);
    if (isClassHandle(ccallee)) {
      const cmeta = CLASS_META.get(ccallee)!;
      const inst = Object.create(ccallee.prototype);
      const home = Object.getPrototypeOf(ccallee.prototype);
      if (cmeta.ctor !== NO_NAME) {
        if (isAsync(ctx.module, cmeta.ctor)) {
          stPush(
            ctx.frame,
            ctx.rt.spawn(
              cmeta.ctor,
              cargs,
              inst,
              cmeta.ctorEnv,
              home,
              ccallee,
              ccallee.prototype,
            ),
          );
        } else {
          pushFrame(
            ctx.frames,
            ctx.module,
            cmeta.ctor,
            inst,
            cargs,
            cmeta.ctorEnv,
            home,
            ccallee,
            undefined,
            undefined,
            ccallee.prototype,
            ccallee,
          );
          const ctorFrame = ctx.frames[ctx.frames.length - 1]!;
          ctorFrame.isConstruct = true;
          ctorFrame.constructResult =
            (ctx.module.functions[cmeta.ctor]!.flags & 16) !== 0
              ? undefined
              : inst;
        }
      } else if (cmeta.superCtor !== undefined) {
        const sp = cmeta.superCtor;
        if (isClassHandle(sp) && CLASS_META.get(sp)!.ctor !== NO_NAME) {
          const spmeta = CLASS_META.get(sp)!;
          const sphome = Object.getPrototypeOf(sp.prototype);
          const sres = ctx.rt.callSync(
            spmeta.ctor,
            spmeta.ctorEnv,
            inst,
            cargs,
            sphome,
            ccallee,
            sp.prototype,
          );
          const sresObj =
            (typeof sres === "object" && sres !== null) ||
            typeof sres === "function"
              ? sres
              : inst;
          addBrand(sresObj, ccallee.prototype);
          stPush(ctx.frame, sresObj);
        } else {
          const nativeRes = Reflect.construct(
            sp as Function,
            cargs,
            ccallee as unknown as Function,
          );
          addBrand(nativeRes, ccallee.prototype);
          stPush(ctx.frame, nativeRes);
        }
      } else {
        addBrand(inst, ccallee.prototype);
        stPush(ctx.frame, inst);
      }
    } else if (typeof ccallee === "function") {
      // 生成器 / 异步函数不可作为构造器：new g() 抛 TypeError。
      if (
        isHandle(ccallee) &&
        (isGenerator(ctx.module, ccallee.functionId) ||
          isAsync(ctx.module, ccallee.functionId))
      ) {
        throw new TypeError("Byteveil VM: function is not a constructor");
      }
      stPush(ctx.frame, Reflect.construct(ccallee, cargs));
    } else {
      throw new TypeError("Byteveil VM: construct target is not constructible");
    }
  }
};

OP_HANDLERS[72] = (ctx) => {
  stPush(ctx.frame, ctx.frame.newTarget);
};

OP_HANDLERS[75] = (ctx) => {
  stPush(ctx.frame, ctx.rt.importMeta);
};

OP_HANDLERS[76] = (ctx) => {
  {
    const a76 = ctx.r.readOperand();
    const v76 = stTakeTop(ctx.frame, a76);
    stPush(ctx.frame, ctx.rt.importFn(v76[0], v76[1]));
  }
};

OP_HANDLERS[73] = (ctx) => {
  {
    const scargc = ctx.r.readOperand();
    const scargv = stTakeTop(ctx.frame, scargc);
    const stackedCallee = stPop(ctx.frame);
    let scthis = stPop(ctx.frame);
    // 箭头函数没有自己的 this：编译期把它当作 undefined 传入，super() 需要
    // 取词法外层派生构造器的 this，否则超类构造器拿不到新建的实例。
    const bindTarget = superBindTarget(ctx.frame);
    if ((scthis === undefined || scthis === null) && bindTarget !== undefined) {
      scthis = bindTarget.thisValue;
    }
    // super() 的构造器是 GetSuperConstructor()：构造函数的 [[Prototype]] 的当前值，
    // 而不是编译期/类定义时缓存的父类。Object.setPrototypeOf(C, X) 必须被观察到。
    const scowner = superOwnerOf(ctx.frame);
    const sccallee =
      scowner !== undefined
        ? Reflect.getPrototypeOf(Object(scowner))
        : stackedCallee;
    // SuperCall 在构造父类之后才检查 this 是否已初始化（重复 super()
    // 或经箭头函数晚调用）：父构造仍会被调用，随后抛 ReferenceError。
    const thisWasInitialized = superThisInitialized(ctx.frame, ctx.frames);

    if (
      isClassHandle(sccallee) &&
      CLASS_META.get(sccallee as object)!.ctor !== NO_NAME
    ) {
      const smeta = CLASS_META.get(sccallee as object)!;
      // 二次 super() 仍要构造：用一个全新的接收者，避免把父类私有品牌
      // 重复装到已初始化的 this 上（原生这里是 Construct 出来的新对象）。
      const receiver = thisWasInitialized
        ? Object.create(
            (ctx.frame.newTarget as { prototype?: object } | undefined)
              ?.prototype ?? (sccallee as { prototype: object }).prototype,
          )
        : scthis;
      const schome = Object.getPrototypeOf(
        (sccallee as { prototype: object }).prototype,
      );
      const scmeta = ctx.module.functions[smeta.ctor];
      pushFrame(
        ctx.frames,
        ctx.module,
        smeta.ctor,
        receiver,
        scargv,
        smeta.ctorEnv,
        schome,
        ctx.frame.newTarget,
        undefined,
        undefined,
        (sccallee as { prototype: object }).prototype,
        sccallee,
      );
      ctx.frames[ctx.frames.length - 1]!.constructResult =
        (scmeta!.flags & 16) !== 0 ? undefined : receiver;
      ctx.frames[ctx.frames.length - 1]!.fromSuperCall = true;
      if (thisWasInitialized) {
        // 父构造器在独立帧里执行，这里先埋下错误，等它返回、控制权回到
        // 当前帧时再抛（BindThisValue 失败），这样派生构造器体内的 try/catch
        // 才能捕获，且父构造器的副作用已经发生。
        markPendingSuperError(ctx.frame);
      }
      return;
    }
    if (typeof sccallee === "function") {
      const scres = Reflect.construct(
        sccallee,
        scargv,
        ctx.frame.newTarget || sccallee,
      );
      if (!thisWasInitialized) {
        const bind = bindTarget ?? ctx.frame;
        bind.thisValue = scres;
        bind.constructResult = scres;
        markThisInitialized(bind);
      }
      stPush(ctx.frame, scres);
    } else {
      stPush(ctx.frame, callHost(sccallee, scthis, scargv));
    }
    if (thisWasInitialized) {
      throw new ReferenceError(
        "Byteveil VM: super() called after this was initialized",
      );
    }
  }
};

OP_HANDLERS[60] = (ctx) => {
  stPush(ctx.frame, +stPop(ctx.frame));
};

OP_HANDLERS[109] = (ctx) => {
  stPush(ctx.frame, toNumeric(stPop(ctx.frame)));
};

OP_HANDLERS[110] = (ctx) => {
  {
    const v110 = stPop(ctx.frame);
    stPush(
      ctx.frame,
      typeof v110 === "bigint" ? v110 + 1n : (v110 as number) + 1,
    );
  }
};

OP_HANDLERS[111] = (ctx) => {
  {
    const v111 = stPop(ctx.frame);
    stPush(
      ctx.frame,
      typeof v111 === "bigint" ? v111 - 1n : (v111 as number) - 1,
    );
  }
};

/** 模板对象缓存表：eval 代码按执行实例隔离，其余代码共用模块级站点表。 */
function templateStore(rt: Runtime, frame: VMFrame): Map<number, Value> {
  if (frame.evalScope === undefined) return rt.templateCache;
  let store = rt.evalTemplateCache.get(frame.evalScope);
  if (store === undefined) {
    store = new Map<number, Value>();
    rt.evalTemplateCache.set(frame.evalScope, store);
  }
  return store;
}

OP_HANDLERS[112] = (ctx) => {
  {
    const site112 = ctx.r.readOperand();
    stPush(ctx.frame, templateStore(ctx.rt, ctx.frame).get(site112));
  }
};

OP_HANDLERS[113] = (ctx) => {
  {
    const site113 = ctx.r.readOperand();
    const tmpl113 = stPop(ctx.frame);
    templateStore(ctx.rt, ctx.frame).set(site113, tmpl113);
    stPush(ctx.frame, tmpl113);
  }
};

OP_HANDLERS[116] = (ctx) => {
  {
    const slot116 = ctx.r.readOperand();
    const cell116 = ctx.frame.environment.cells[slot116];
    stPush(
      ctx.frame,
      cell116 !== undefined && cell116.initialized ? cell116.value : undefined,
    );
  }
};

OP_HANDLERS[114] = (ctx) => {
  {
    const raw114 = stPop(ctx.frame) as unknown[];
    const cooked114 = stPop(ctx.frame) as unknown[];
    Object.freeze(raw114);
    Object.defineProperty(cooked114, "raw", {
      value: raw114,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    Object.freeze(cooked114);
    stPush(ctx.frame, cooked114);
  }
};

OP_HANDLERS[43] = (ctx) => {
  {
    const i43 = ctx.r.readOperand();
    const l43 = stPop(ctx.frame);
    stPush(ctx.frame, l43 + (ctx.module.constants[i43] as number));
  }
};

OP_HANDLERS[44] = (ctx) => {
  {
    const i44 = ctx.r.readOperand();
    const l44 = stPop(ctx.frame);
    stPush(ctx.frame, l44 - (ctx.module.constants[i44] as number));
  }
};

OP_HANDLERS[45] = (ctx) => {
  {
    const i45 = ctx.r.readOperand();
    const l45 = stPop(ctx.frame);
    stPush(ctx.frame, l45 * (ctx.module.constants[i45] as number));
  }
};

OP_HANDLERS[46] = (ctx) => {
  {
    const i46 = ctx.r.readOperand();
    const l46 = stPop(ctx.frame);
    stPush(ctx.frame, l46 / (ctx.module.constants[i46] as number));
  }
};

OP_HANDLERS[47] = (ctx) => {
  {
    const i47 = ctx.r.readOperand();
    const l47 = stPop(ctx.frame);
    stPush(ctx.frame, l47 % (ctx.module.constants[i47] as number));
  }
};

OP_HANDLERS[48] = (ctx) => {
  {
    const r48 = stPop(ctx.frame);
    const l48 = stPop(ctx.frame);
    stPush(ctx.frame, l48 & r48);
  }
};

OP_HANDLERS[49] = (ctx) => {
  {
    const r49 = stPop(ctx.frame);
    const l49 = stPop(ctx.frame);
    stPush(ctx.frame, l49 | r49);
  }
};

OP_HANDLERS[50] = (ctx) => {
  {
    const r50 = stPop(ctx.frame);
    const l50 = stPop(ctx.frame);
    stPush(ctx.frame, l50 ^ r50);
  }
};

OP_HANDLERS[51] = (ctx) => {
  {
    const r51 = stPop(ctx.frame);
    const l51 = stPop(ctx.frame);
    stPush(ctx.frame, l51 << r51);
  }
};

OP_HANDLERS[52] = (ctx) => {
  {
    const r52 = stPop(ctx.frame);
    const l52 = stPop(ctx.frame);
    stPush(ctx.frame, l52 >> r52);
  }
};

OP_HANDLERS[53] = (ctx) => {
  {
    const r53 = stPop(ctx.frame);
    const l53 = stPop(ctx.frame);
    stPush(ctx.frame, l53 >>> r53);
  }
};

OP_HANDLERS[54] = (ctx) => {
  stPush(ctx.frame, ~stPop(ctx.frame));
};

OP_HANDLERS[55] = (ctx) => {
  {
    const r55 = stPop(ctx.frame);
    const l55 = stPop(ctx.frame);
    stPush(ctx.frame, l55 instanceof r55);
  }
};

OP_HANDLERS[56] = (ctx) => {
  {
    const r56 = stPop(ctx.frame);
    const l56 = stPop(ctx.frame);
    stPush(ctx.frame, l56 in r56);
  }
};

OP_HANDLERS[57] = (ctx) => {
  {
    const k57 = stPop(ctx.frame);
    const o57 = stPop(ctx.frame);
    // 原始值作为基对象时先装箱；null/undefined 在属性访问阶段就抛 TypeError。
    if (o57 === null || o57 === undefined) {
      throw new TypeError("Cannot convert undefined or null to object");
    }
    const target57 = Object(o57);
    const deleted57 = Reflect.deleteProperty(target57, k57);
    if (ctx.frame.strict && !deleted57) {
      throw new TypeError(
        `Cannot delete property '${String(k57)}' of ${String(o57)}`,
      );
    }
    stPush(ctx.frame, deleted57);
  }
};

OP_HANDLERS[70] = (ctx) => {
  {
    const isAsync70 = ctx.r.readOperand() === 1;
    const res70 = stPop(ctx.frame);
    if (res70 === null || res70 === undefined) {
      // null/undefined 的 sync-dispose 资源不登记（规范 AddDisposableResource 早退）。
      stPush(ctx.frame, null);
      return;
    }
    // 非对象原始值不能作为 using 资源：CreateDisposableResource 会抛 TypeError。
    // 函数也是对象，允许通过。
    if (typeof res70 !== "object" && typeof res70 !== "function") {
      throw new TypeError(
        "Byteveil VM: resource must be an object or null/undefined",
      );
    }
    const dispKey70 = isAsync70 ? Symbol.asyncDispose : Symbol.dispose;
    let disp70 = res70[dispKey70];
    // await using 在缺少 Symbol.asyncDispose 时回退到 Symbol.dispose，
    // 同步释放方法也满足异步释放协议。
    if (isAsync70 && (disp70 === undefined || disp70 === null)) {
      disp70 = res70[Symbol.dispose];
    }
    if (!isHandle(disp70) && typeof disp70 !== "function") {
      throw new TypeError(
        "Byteveil VM: resource has no " +
          (isAsync70 ? "Symbol.asyncDispose" : "Symbol.dispose") +
          " method",
      );
    }
    stPush(ctx.frame, disp70);
  }
};

OP_HANDLERS[58] = (ctx) => {
  {
    let ai = ctx.frames.length - 1;
    while (ai > 0 && ctx.frames[ai]!.isArrow) {
      ai--;
    }
    const af = ctx.frames[ai]!;
    if (!af.argumentsObject) {
      const fn58 = ctx.module.functions[af.functionId];
      const mapped58 = !!fn58 && (fn58.flags & 64) !== 0;
      let cells58: Cell[] | undefined;
      if (mapped58) {
        // cells 是零原型数组（见 pushFrame），没有 slice 可用，手动复制前 n 个
        // Cell 引用；这里只是把映射关系交给 makeArgumentsObject，不需要原型。
        const count58 = Math.min(fn58.paramCount, af.args.length);
        cells58 = new Array(count58);
        Object.setPrototypeOf(cells58, null);
        for (let i58 = 0; i58 < count58; i58++) {
          cells58[i58] = af.environment.cells[i58]!;
        }
      }
      af.argumentsObject = makeArgumentsObject(
        af.args,
        af.strict,
        cells58,
        af.callee,
      );
    }
    stPush(ctx.frame, af.argumentsObject);
  }
};

OP_HANDLERS[102] = (ctx) => {
  {
    // CHECK_DISPOSE_ERROR：正常完成路径释放阶段若捕获到异常，按规范
    // 折叠成 SuppressedError 链后抛出；body 正常完成（completion=undefined）
    // 时首个异常直接成为最终异常，不会自抑制。
    const pending = ctx.frame.disposeErrors;
    if (pending !== undefined && pending.length > 0) {
      ctx.frame.disposeErrors = undefined;
      throw foldDisposeErrors(ctx.rt, undefined, pending);
    }
  }
};

OP_HANDLERS[107] = (ctx) => {
  {
    // for-in 键快照：自身 + 原型链的可枚举字符串键，null/undefined 为空。
    stPush(ctx.frame, forInKeys(stPop(ctx.frame)));
  }
};

OP_HANDLERS[108] = (ctx) => {
  {
    // INIT_FN_NAME：将当前函数句柄写入名称绑定槽并标记 fnNameBinding。
    const slot108 = ctx.r.readOperand();
    const c108 = resolveCell(ctx.frame, 0, slot108);
    c108.value = ctx.frame.callee;
    c108.initialized = true;
    c108.fnNameBinding = true;
  }
};

/**
 * 读取宿主 realm 的全局词法绑定。
 *
 * VM 编译的脚本看不到在同一 realm 里用原生脚本声明的顶层 `let` / `const`
 * （它们不在全局对象上）。运行时包本身在该 realm 内执行，因此间接 `eval`
 * 能读到这些绑定；名字不存在时返回哨兵值，交由调用方决定报错还是当作 undefined。
 */
function readHostLexical(name: string): unknown {
  try {
    return (0, eval)(name);
  } catch (err) {
    if (err instanceof ReferenceError) return LEXICAL_NOT_FOUND;
    throw err;
  }
}

export function makeGeneratorObject(
  rt: Runtime,
  fid: number,
  env: EnvironmentRecord | undefined,
  thisArg: Value,
  args: Value[],
  brand?: Value,
  callee?: Value,
  home?: object,
) {
  const fnEntry = rt.module.functions[fid];
  const bodyOffset = fnEntry ? fnEntry.bodyOffset : 0;
  // 非严格函数的 this 语义：null / undefined 绑定全局对象，原始值装箱。
  // 直接 CALL 生成器函数会绕过 callSync，因此在这里补齐。
  if (fnEntry && (fnEntry.flags & 2) === 0) {
    if (thisArg === undefined || thisArg === null) thisArg = rt.globals;
    else if (typeof thisArg !== "object" && typeof thisArg !== "function")
      thisArg = Object(thisArg);
  }
  let gen: Generator<unknown, unknown, unknown>;
  if (bodyOffset > 0) {
    const frames = [] as VMFrame[];
    Object.setPrototypeOf(frames, null);
    frames.length = 0;
    const actualCallee = callee ?? rt.makeFunction(fid, env, undefined, brand);
    pushFrame(
      frames,
      rt.module,
      fid,
      thisArg,
      args,
      env,
      home,
      undefined,
      undefined,
      undefined,
      brand,
      actualCallee,
    );
    frames[0]!.pauseAt = fnEntry!.codeOffset + bodyOffset;
    const prologueGen = run(
      rt,
      fid,
      args,
      thisArg,
      env,
      home,
      undefined,
      undefined,
      undefined,
      frames,
      brand,
      actualCallee,
    );
    prologueGen.next();
    frames[0]!.pauseAt = undefined;
    gen = run(
      rt,
      fid,
      args,
      thisArg,
      env,
      home,
      undefined,
      undefined,
      undefined,
      frames,
      brand,
    );
  } else {
    gen = run(
      rt,
      fid,
      args,
      thisArg,
      env,
      home,
      undefined,
      undefined,
      undefined,
      undefined,
      brand,
    );
  }
  // OrdinaryCreateFromConstructor：在参数初始化（prologue）之后才读取函数的
  // prototype 属性，默认参数可以在此时改写它；值不是对象时回退到内建原型。
  const fallbackProto = isAsync(rt.module, fid)
    ? rt.asyncGeneratorObjectProto
    : rt.generatorObjectProto;
  let proto: object = fallbackProto;
  if (callee !== undefined && callee !== null) {
    const candidate = (callee as { prototype?: Value }).prototype;
    if (
      (typeof candidate === "object" && candidate !== null) ||
      typeof candidate === "function"
    ) {
      proto = candidate as object;
    }
  }
  let done = false;
  let started = false;
  function step(type: "next" | "return" | "throw", value: Value) {
    if (done) {
      return { value: undefined, done: true };
    }
    // 首次 next 之前生成器停在 prologue，此时 return 不应执行函数体。
    if (!started && type === "return") {
      done = true;
      return { value, done: true };
    }
    started = true;
    let res;
    try {
      if (type === "throw") {
        res = gen.throw(value);
      } else if (type === "return") {
        // 用普通 resume 送入完成信号，让 VM 的挂起点自己发起 finally 展开。
        res = gen.next(new ReturnSignal(value));
      } else {
        res = gen.next(value);
      }
    } catch (err) {
      if (err instanceof ReturnSignal) {
        done = true;
        return { value: err.value, done: true };
      }
      throw err;
    }
    if (res.done) {
      done = true;
      return { value: res.value, done: true };
    }
    const marker = res.value as { type?: string; value?: Value } | undefined;
    if (marker && marker.type === "yield") {
      return { value: marker.value, done: false };
    }
    if (marker && marker.type === "yield-star") {
      // yield* 的返回值就是内层迭代器的结果对象，原样交还调用方。
      return marker.value;
    }
    return { value: res.value, done: false };
  }
  if (isAsync(rt.module, fid)) {
    type Request = {
      type: "next" | "return" | "throw";
      value: Value;
      resolve(result: { value: Value; done: boolean }): void;
      reject(error: Value): void;
    };
    const queue: Request[] = [];
    let pumping = false;
    const isSuspend = (v: Value): boolean => {
      const t = v && (v as { type?: string }).type;
      return t === "yield" || t === "yield-raw" || t === "yield-star";
    };
    /**
     * 驱动一次请求，并在挂起 / 完成的那一刻直接 settle 请求。
     * settle 不放回调度层是为了少一次 microtask：tick 顺序与规范中
     * AsyncGeneratorResolve 同步完成 PromiseCapability 的行为一致。
     */
    async function drive(req: Request): Promise<void> {
      const type = req.type;
      let value = req.value;
      /**
       * 结束当前请求，并在同一个微任务里立刻推进下一个排队请求
       * （AsyncGeneratorResumeNext 在完成请求后继续处理队列）。
       * 若延后到 `.finally` 或 `.then` 再泵，挂起期间到达的请求会晚一个 tick。
       */
      const settle = (action: () => void): void => {
        action();
        if (queue.length > 0) pump();
        else pumping = false;
      };
      if (done) {
        if (type === "throw") {
          settle(() => req.reject(value));
          return;
        }
        settle(() =>
          req.resolve({
            value: type === "return" ? value : undefined,
            done: true,
          }),
        );
        return;
      }
      // 首次 next 之前生成器停在 prologue：return 直接完成，throw 直接拒绝，
      // 两者都不执行函数体。
      if (!started && type !== "next") {
        done = true;
        if (type === "throw") {
          settle(() => req.reject(value));
          return;
        }
        try {
          value = await value;
        } catch (err) {
          settle(() => req.reject(err));
          return;
        }
        settle(() => req.resolve({ value: value, done: true }));
        return;
      }
      started = true;
      // .return(v) 的 v 先 await 再作为 return 完成送入生成器
      // （AsyncGeneratorAwaitReturn）；await 被拒绝时生成器直接完成并拒绝。
      if (type === "return") {
        try {
          value = await value;
        } catch (err) {
          done = true;
          settle(() => req.reject(err));
          return;
        }
      }
      let res: IteratorResult<unknown, unknown>;
      try {
        if (type === "throw") {
          res = gen.throw(value);
        } else if (type === "return") {
          // 用普通 resume 送入完成信号，让 VM 的挂起点自己发起 finally 展开。
          res = gen.next(new ReturnSignal(value));
        } else {
          res = gen.next(value);
        }
      } catch (err) {
        done = true;
        if (err instanceof ReturnSignal) {
          settle(() => req.resolve({ value: err.value, done: true }));
        } else {
          settle(() => req.reject(err));
        }
        return;
      }
      const settleThrow = (err: Value): void => {
        done = true;
        if (err instanceof ReturnSignal) {
          settle(() => req.resolve({ value: err.value, done: true }));
        } else {
          settle(() => req.reject(err));
        }
      };
      // 统一驱动循环：
      //  - 非标记产出 = 内层 await，settle 后恢复生成器；
      //  - yield 标记 = 交付给调用方，值本身要先 await（AsyncGeneratorYield
      //    第 8 步）；await 被拒绝时按 throw 完成送回生成器内部再继续驱动；
      //  - yield-raw / yield-star = 值已按规范处理完毕，原样交付。
      for (;;) {
        if (res.done) {
          done = true;
          settle(() => req.resolve({ value: res.value, done: true }));
          return;
        }
        const marker = res.value as { type?: string; value?: Value };
        if (isSuspend(marker)) {
          if (marker.type === "yield-star") {
            settle(() => req.resolve(marker.value));
            return;
          }
          if (marker.type === "yield-raw") {
            settle(() => req.resolve({ value: marker.value, done: false }));
            return;
          }
          let yielded: Value;
          try {
            yielded = await marker.value;
          } catch (err) {
            try {
              res = gen.throw(err);
            } catch (thrown) {
              settleThrow(thrown);
              return;
            }
            continue;
          }
          settle(() => req.resolve({ value: yielded, done: false }));
          return;
        }
        let settled: Value;
        let rejected = false;
        try {
          settled = await res.value;
        } catch (err) {
          rejected = true;
          settled = err;
        }
        try {
          res = rejected ? gen.throw(settled) : gen.next(settled);
        } catch (err) {
          settleThrow(err);
          return;
        }
      }
    }
    // 串行驱动队列：当前请求 settle 后才开始下一个，避免并发 next() 在生成器
    // 仍挂起于内层 await 时交错恢复。
    function pump(): void {
      const req = queue.shift();
      if (req === undefined) {
        pumping = false;
        return;
      }
      pumping = true;
      // 正常路径由 drive 内部的 settle 续泵；这里的 catch 只是兜底，
      // 防止内部异常让队列永远停在 pumping 状态。
      void drive(req).catch((err: unknown) => {
        req.reject(err);
        if (queue.length > 0) pump();
        else pumping = false;
      });
    }
    const request = (
      type: "next" | "return" | "throw",
      value: Value,
    ): Promise<{ value: Value; done: boolean }> =>
      new Promise((resolve, reject) => {
        queue.push({ type, value, resolve, reject });
        if (!pumping) {
          pumping = true;
          pump();
        }
      });
    const ait = {
      next: function (v: Value) {
        return request("next", v);
      },
      return: function (v: Value) {
        return request("return", v);
      },
      throw: function (v: Value) {
        return request("throw", v);
      },
    };
    const aitIter = ait as unknown as Record<PropertyKey, Value>;
    aitIter[Symbol.asyncIterator] = function () {
      return ait;
    };
    aitIter[Symbol.iterator] = function () {
      return ait;
    };
    Object.setPrototypeOf(ait, proto);
    return ait;
  }
  const it = {
    next: function (v: Value) {
      return step("next", v);
    },
    return: function (v: Value) {
      return step("return", v);
    },
    throw: function (v: Value) {
      return step("throw", v);
    },
  };
  (it as unknown as Record<PropertyKey, Value>)[Symbol.iterator] = function () {
    return it;
  };
  Object.setPrototypeOf(it, proto);
  return it;
}

export function pushFrame(
  frames: VMFrame[],
  module: BytecodeModule,
  fid: number,
  thisArg: Value,
  argv: Value[],
  captured: EnvironmentRecord | undefined,
  home: object | undefined,
  newTarget: Value,
  startOverride: number | undefined,
  endOverride: number | undefined,
  brand: Value,
  callee?: Value,
) {
  const fn = module.functions[fid];
  if (!fn) {
    throw new Error("Byteveil VM: invalid function index " + fid);
  }
  // 槽位数组用「零原型 + 直接下标赋值」构造。
  // 1) 不能用 defineProperty 逐槽建：3e5 帧 × 10 槽的微基准是 539ms vs 25ms。
  // 2) 也不能用 fill() 或普通原型下的下标赋值：两者在 HOLEY 数组上都走
  //    [[Set]] 并沿原型链查找，会被 Test262 在 Array.prototype/ Object.prototype
  //    上安装的只读数字属性或 setter 拦截（实测抛 TypeError / 栈溢出）。
  //    零原型下没有原型链可查，下标写入直接创建自有属性，语义安全。
  // 3) 代价是 cells 上不再有数组方法，因此内部唯一两处数组操作
  //    （arguments 映射的 slice、REFRESH_BINDING 的复制）改为手动复制。
  const localCount = fn.localCount;
  const paramCount = fn.paramCount;
  const cells: Cell[] = new Array(localCount);
  Object.setPrototypeOf(cells, null);
  for (let i = 0; i < paramCount; i++) {
    // 参数槽直接以初值建 Cell，省掉「先建空 Cell 再回填」的一次写。
    cells[i] = { value: argv[i], initialized: true };
  }
  for (let i = paramCount; i < localCount; i++) {
    cells[i] = { value: undefined, initialized: false };
  }
  const dynamicHome = home as { __byteveilDynamicHome?: unknown } | undefined;
  const actualHome =
    typeof home === "function" &&
    Object.hasOwn(home, "__byteveilDynamicHome") &&
    dynamicHome?.__byteveilDynamicHome === true
      ? (home as unknown as (thisArg: Value) => Value)(thisArg)
      : home;
  const reader = new BytecodeReader(
    module.code,
    fn.codeOffset + (startOverride || 0),
    fn.codeOffset + (endOverride || fn.codeLength),
  );
  reader.operandWidth = module.operandWidth;
  // frames 是零原型数组，下标写入同样安全，且省掉一次自带 push 的字典属性查找。
  const newFrame: VMFrame = {
    reader,
    environment: { parent: captured, cells: cells },
    stack: createOperandStack(),
    sp: 0,
    thisValue: thisArg,
    args: argv,
    constructResult: undefined,
    functionId: fid,
    homeObject: actualHome,
    newTarget: newTarget,
    isArrow: (fn.flags & 8) !== 0,
    derived: (fn.flags & 16) !== 0,
    // 派生构造器的 [[thisBindingStatus]]：箭头闭包带走同一个盒子，逃逸后
    // 调用 super() 也能看到「this 已经绑定」。
    superThisBox:
      (fn.flags & 16) !== 0
        ? { initialized: false }
        : (
            callee as
              | { __bvSuperThisBox?: { initialized: boolean; frame?: VMFrame } }
              | undefined
          )?.__bvSuperThisBox,
    strict: (fn.flags & 2) !== 0,
    brand: brand !== undefined ? brand : captured,
    callee: callee,
    // eval 体里创建的闭包带着创建时的 eval 执行编号，调用时一路继承下去。
    evalScope: (callee as { __bvEvalScope?: number } | undefined)
      ?.__bvEvalScope,
    disposeErrors: undefined,
  };
  // 盒子里回指所属构造器帧：箭头经栈帧无法定位词法外层的构造器（中间可能
  // 夹着任意调用帧，例如迭代器的 return()），只能靠盒子自己记住。
  if (newFrame.superThisBox !== undefined && newFrame.derived) {
    newFrame.superThisBox.frame = newFrame;
  }
  frames[frames.length] = newFrame;
}

/**
 * 按 DisposeResources 规范折叠 using 释放异常。
 * completion 为 undefined 表示 body 正常完成：首个释放异常直接成为 completion，
 * 后续异常逐个包成 SuppressedError（completion 永远是最内层 suppressed）。
 */
function foldDisposeErrors(
  rt: Runtime,
  completion: Value | undefined,
  errors: Value[],
): Value | undefined {
  const SuppressedError = (rt.globals as Record<string, unknown>)
    .SuppressedError;
  let result = completion;
  for (const disposeErr of errors) {
    if (result === undefined) {
      result = disposeErr;
    } else if (typeof SuppressedError === "function") {
      result = Reflect.construct(SuppressedError, [disposeErr, result]);
    }
  }
  return result;
}

export function* run(
  rt: Runtime,
  functionId: number,
  args: Value[],
  thisValue: Value,
  captured?: EnvironmentRecord | undefined,
  home?: object | undefined,
  newTarget?: Value,
  startOverride?: number | undefined,
  endOverride?: number | undefined,
  existingFrames?: VMFrame[] | undefined,
  brand?: Value,
  callee?: Value,
): Generator<unknown, unknown, unknown> {
  const module = rt.module;
  const frames = (existingFrames || []) as VMFrame[];
  if (!existingFrames) {
    Object.setPrototypeOf(frames, null);
    frames.length = 0;
    pushFrame(
      frames,
      module,
      functionId,
      thisValue,
      args,
      captured,
      home,
      newTarget,
      startOverride,
      endOverride,
      brand,
      callee,
    );
  }
  const ctx: OpDispatchContext = {
    rt,
    frame: undefined as unknown as VMFrame,
    r: undefined as unknown as BytecodeReader,
    module,
    frames,
    returnValue: undefined,
  };
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    const r = frame.reader;
    // 生成器 prologue 暂停：reader 恰好到达 pauseAt（body 起点）时暂停。
    // 必须用精确相等而非 >=：解构参数会在 body 起点之后追加异常清理/
    // 续接块，用 >= 会在尚未执行完 prologue 时就提前暂停。
    if (frame.pauseAt !== undefined && r.pos === frame.pauseAt) {
      return;
    }
    if (r.pos >= r.end) {
      frames.length--;
      const ev =
        frame.constructResult !== undefined ? frame.constructResult : undefined;
      if (frames.length > 0) {
        const parent = frames[frames.length - 1]!;
        stPush(parent, ev);
        applySuperCallBind(frame, parent, ev);
      } else {
        return ev;
      }
      continue;
    }
    const op = r.readU8();
    try {
      // 热 Opcode 内联在主循环里：省掉一次跨函数间接调用与 ctx 六个字段的
      // 写回，让 V8 能在相邻 case 之间复用寄存器。冷门与可选特性 Opcode
      // 仍走 OP_HANDLERS / featureHandlers（default 分支），保持实现单一来源。
      switch (op) {
        case 1: {
          const idx = r.readOperand();
          if (idx >= module.constants.length) {
            throw new Error("constant index out of range");
          }
          stPush(frame, module.constants[idx]);
          break;
        }
        case 2: {
          stPush(frame, undefined);
          break;
        }
        case 3: {
          const c3 = resolveCell(frame, 0, r.readOperand());
          if (!c3.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, c3.value);
          break;
        }
        case 4: {
          const c4 = resolveCell(frame, 0, r.readOperand());
          if (c4.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          // 命名函数表达式名称绑定：严格模式抛 TypeError，非严格静默忽略。
          if (c4.fnNameBinding === true) {
            const v4 = stPop(frame);
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            void v4;
            break;
          }
          if (c4.tdz === true && !c4.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          c4.value = stPop(frame);
          c4.initialized = true;
          break;
        }
        case 8: {
          stPush(frame, stPeek(frame));
          break;
        }
        case 9: {
          stPop(frame);
          break;
        }
        case 10: {
          const rhs = stPop(frame);
          stPush(frame, stPop(frame) + rhs);
          break;
        }
        case 11: {
          const rhs = stPop(frame);
          stPush(frame, (stPop(frame) as number) - (rhs as number));
          break;
        }
        case 12: {
          const rhs = stPop(frame);
          stPush(frame, (stPop(frame) as number) * (rhs as number));
          break;
        }
        case 13: {
          const rhs = stPop(frame);
          stPush(frame, (stPop(frame) as number) / (rhs as number));
          break;
        }
        case 14: {
          const rhs = stPop(frame);
          stPush(frame, stPop(frame) === rhs);
          break;
        }
        case 15: {
          const rhs = stPop(frame);
          stPush(frame, (stPop(frame) as number) < (rhs as number));
          break;
        }
        case 16: {
          stPush(frame, !stPop(frame));
          break;
        }
        case 17: {
          stPush(frame, -(stPop(frame) as number));
          break;
        }
        case 18: {
          const target = module.targetWidth === 2 ? r.readU16() : r.readU32();
          r.pos = target;
          break;
        }
        case 19: {
          const target = module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!stPop(frame)) r.pos = target;
          break;
        }
        case 96: {
          // 注意求值顺序：偏移是相对「操作数结束位置」的，必须先读操作数
          // （readU8 内部已推进 pos）再取 r.pos；写成 r.pos + readU8() 会让
          // 左操作数在推进前求值，导致目标少 1 字节。
          const rel96 = (r.readU8() << 24) >> 24;
          r.pos = r.pos + rel96;
          break;
        }
        case 97: {
          const rel97 = (r.readU8() << 24) >> 24;
          if (!stPop(frame)) r.pos = r.pos + rel97;
          break;
        }
        case 115: {
          const ca115 = resolveCell(frame, 0, r.readOperand());
          const cb115 = resolveCell(frame, 0, r.readOperand());
          if (!ca115.initialized || !cb115.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, (ca115.value as number) + (cb115.value as number));
          break;
        }
        case 120: {
          const ca120 = resolveCell(frame, 0, r.readOperand());
          const cb120 = resolveCell(frame, 0, r.readOperand());
          if (!ca120.initialized || !cb120.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, (ca120.value as number) - (cb120.value as number));
          break;
        }
        case 121: {
          const ca121 = resolveCell(frame, 0, r.readOperand());
          const cb121 = resolveCell(frame, 0, r.readOperand());
          if (!ca121.initialized || !cb121.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, (ca121.value as number) * (cb121.value as number));
          break;
        }
        default: {
          ctx.rt = rt;
          ctx.frame = frame;
          ctx.r = r;
          ctx.module = module;
          ctx.frames = frames;
          ctx.returnValue = undefined;
          const handler = OP_HANDLERS[op];
          if (handler) {
            const result = handler(ctx);
            if (result === "return") return ctx.returnValue!;
          } else {
            switch (op) {
              case 42: {
                const av = stPop(frame);
                const ar = yield av;
                if (ar instanceof ReturnSignal) throw ar;
                stPush(frame, ar);
                break;
              }
              case 61: {
                const yv = stPop(frame);
                const ys = yield { type: "yield", value: yv };
                if (ys instanceof ReturnSignal) throw ys;
                stPush(frame, ys);
                break;
              }
              case 74: {
                const ydi = stPop(frame);
                const asyncGen = isAsync(module, frame.functionId);
                const isObjValue = (v: Value): boolean =>
                  v !== null &&
                  (typeof v === "object" || typeof v === "function");
                // GetMethod：undefined / null 视作不存在；其余非函数值抛 TypeError。
                const getMethod = (obj: Value, key: symbol): Value => {
                  const fn = Reflect.get(Object(obj), key);
                  if (fn === undefined || fn === null) return undefined;
                  if (typeof fn !== "function") {
                    throw new TypeError(
                      "Byteveil VM: iterator method is not callable",
                    );
                  }
                  return fn;
                };

                // ── 取迭代器记录 ──
                // 同步生成器：只认 Symbol.iterator。
                // 异步生成器：hint 为 async —— 优先 Symbol.asyncIterator，缺失时回退
                // Symbol.iterator 并包进 AsyncFromSyncIterator。后者的可观察语义是
                // 「同步 next/throw/return + await 结果中的 value」，因此这里直接持有
                // 内层同步迭代器，按 fromSync 模式逐次补 await。
                let delegateMode: "sync" | "async" | "fromSync" = "sync";
                let ydit: Value;
                let ydn: Value;
                // 异步委托时，throw/return 的结果值也要 await 后才能读取 done/value，
                // 这里把「调用同步方法 + await 值 + 组装结果对象」收敛成一个函数，
                // 供 throw / return 委托复用。
                if (asyncGen) {
                  const asyncMethod = getMethod(ydi, Symbol.asyncIterator);
                  if (asyncMethod === undefined) {
                    const syncMethod = getMethod(ydi, Symbol.iterator);
                    if (syncMethod === undefined) {
                      throw new TypeError(
                        "Byteveil VM: value is not async iterable",
                      );
                    }
                    ydit = Reflect.apply(syncMethod, ydi, []);
                    if (!isObjValue(ydit)) {
                      throw new TypeError(
                        "Byteveil VM: iterator is not an object",
                      );
                    }
                    delegateMode = "fromSync";
                  } else {
                    ydit = Reflect.apply(asyncMethod, ydi, []);
                    if (!isObjValue(ydit)) {
                      throw new TypeError(
                        "Byteveil VM: iterator is not an object",
                      );
                    }
                    delegateMode = "async";
                  }
                  ydn = Reflect.get(Object(ydit), "next");
                  if (typeof ydn !== "function") {
                    throw new TypeError(
                      "Byteveil VM: iterator has no next method",
                    );
                  }
                } else {
                  const ydm = getMethod(ydi, Symbol.iterator);
                  if (ydm === undefined) {
                    throw new TypeError("Byteveil VM: value is not iterable");
                  }
                  ydit = Reflect.apply(ydm, ydi, []);
                  if (!isObjValue(ydit)) {
                    throw new TypeError(
                      "Byteveil VM: iterator is not an object",
                    );
                  }
                  ydn = Reflect.get(Object(ydit), "next");
                  if (typeof ydn !== "function") {
                    throw new TypeError(
                      "Byteveil VM: iterator has no next method",
                    );
                  }
                }

                if (!asyncGen) {
                  // ── 同步委托（GeneratorYield）──
                  const ydr0: Value = Reflect.apply(ydn, ydit, [undefined]);
                  if (!isObjValue(ydr0)) {
                    throw new TypeError(
                      "Byteveil VM: iterator next() did not return an object",
                    );
                  }
                  // IteratorComplete 先于 IteratorValue。
                  if (Reflect.get(Object(ydr0), "done")) {
                    stPush(frame, Reflect.get(Object(ydr0), "value"));
                    break;
                  }
                  // 同步 GeneratorYield 直接透传内层结果对象（身份与 getter 可观察）。
                  let nextYield: Value = ydr0;
                  let yds: Value = undefined;
                  for (;;) {
                    let resumed: Value;
                    try {
                      resumed = yield { type: "yield-star", value: nextYield };
                    } catch (err) {
                      // throw 完成：优先委托内层 throw()。
                      const tm = Reflect.get(Object(ydit), "throw");
                      if (tm === undefined || tm === null) {
                        // 没有 throw：IteratorClose 后抛 TypeError（关闭错误优先）。
                        let closeError: Value | undefined;
                        try {
                          const rm = Reflect.get(Object(ydit), "return");
                          if (rm !== undefined && rm !== null) {
                            if (typeof rm !== "function") {
                              throw new TypeError(
                                "Byteveil VM: iterator return method is not callable",
                              );
                            }
                            const rr = Reflect.apply(rm, ydit, []);
                            if (!isObjValue(rr)) {
                              throw new TypeError(
                                "Byteveil VM: iterator return did not return an object",
                              );
                            }
                          }
                        } catch (closeErr) {
                          closeError = closeErr;
                        }
                        if (closeError !== undefined) throw closeError;
                        throw new TypeError(
                          "Byteveil VM: iterator does not provide a throw method",
                        );
                      }
                      if (typeof tm !== "function") {
                        throw new TypeError(
                          "Byteveil VM: iterator throw method is not callable",
                        );
                      }
                      const inner: Value = Reflect.apply(tm, ydit, [err]);
                      if (!isObjValue(inner)) {
                        throw new TypeError(
                          "Byteveil VM: iterator throw did not return an object",
                        );
                      }
                      if (Reflect.get(Object(inner), "done")) {
                        // 内层 throw 以 done 结束：yield* 正常完成。
                        stPush(frame, Reflect.get(Object(inner), "value"));
                        break;
                      }
                      nextYield = inner;
                      continue;
                    }
                    if (resumed instanceof ReturnSignal) {
                      // return 完成：用内层 return() 的结果决定后续；内层未完成时
                      // 继续把结果 yield 出去，完成后以原始 received 值结束。
                      const rm = Reflect.get(Object(ydit), "return");
                      if (rm === undefined || rm === null) throw resumed;
                      if (typeof rm !== "function") {
                        throw new TypeError(
                          "Byteveil VM: iterator return method is not callable",
                        );
                      }
                      const inner: Value = Reflect.apply(rm, ydit, [
                        resumed.value,
                      ]);
                      if (!isObjValue(inner)) {
                        throw new TypeError(
                          "Byteveil VM: iterator return did not return an object",
                        );
                      }
                      if (Reflect.get(Object(inner), "done")) {
                        // 规范：内层 return 完成时用内层结果的 value 结束 yield*。
                        throw new ReturnSignal(
                          Reflect.get(Object(inner), "value"),
                        );
                      }
                      nextYield = inner;
                      continue;
                    }
                    yds = resumed;
                    const ydr: Value = Reflect.apply(ydn, ydit, [yds]);
                    if (!isObjValue(ydr)) {
                      throw new TypeError(
                        "Byteveil VM: iterator next() did not return an object",
                      );
                    }
                    if (Reflect.get(Object(ydr), "done")) {
                      stPush(frame, Reflect.get(Object(ydr), "value"));
                      break;
                    }
                    nextYield = ydr;
                  }
                  break;
                }

                // ── 异步委托（AsyncGeneratorYield / AsyncFromSyncIterator）──
                // 两阶段循环：phase="next" 时驱动内层 next(received)，phase="yield"
                // 时把值 yield 给调用方；throw / return 委托可能直接产出新的待
                // yield 值，此时保持在 yield 阶段继续。
                let phase: "next" | "yield" = "next";
                let received: Value = undefined;
                let yieldValue: Value = undefined;
                for (;;) {
                  if (phase === "next") {
                    if (delegateMode === "async") {
                      // 异步迭代器：next() 返回 promise，await 后再看结果对象。
                      let r: Value = Reflect.apply(ydn, ydit, [received]);
                      r = yield r;
                      if (r instanceof ReturnSignal) throw r;
                      if (!isObjValue(r)) {
                        throw new TypeError(
                          "Byteveil VM: iterator next() did not return an object",
                        );
                      }
                      if (Reflect.get(Object(r), "done")) {
                        stPush(frame, Reflect.get(Object(r), "value"));
                        break;
                      }
                      yieldValue = Reflect.get(Object(r), "value");
                    } else {
                      // AsyncFromSyncIterator.next：同步调用，done 先于 value，
                      // 值要 await 一次（PromiseResolve + unwrap）。
                      const r: Value = Reflect.apply(ydn, ydit, [received]);
                      if (!isObjValue(r)) {
                        throw new TypeError(
                          "Byteveil VM: iterator next() did not return an object",
                        );
                      }
                      const done = Reflect.get(Object(r), "done");
                      let v: Value = Reflect.get(Object(r), "value");
                      v = yield v;
                      if (v instanceof ReturnSignal) throw v;
                      if (done) {
                        stPush(frame, v);
                        break;
                      }
                      yieldValue = v;
                    }
                    phase = "yield";
                  }
                  let resumed: Value;
                  try {
                    // yield* 传送给调用方的值不再 await（AsyncGeneratorYield 的
                    // await 只存在于普通 yield 表达式）；AsyncFromSync 的值已经
                    // 在上面 await 过一次。
                    resumed = yield { type: "yield-raw", value: yieldValue };
                  } catch (err) {
                    // throw 委托
                    const tm = Reflect.get(Object(ydit), "throw");
                    if (tm === undefined || tm === null) {
                      // 无 throw 方法：AsyncIteratorClose（return 结果需 await），
                      // 关闭错误优先，否则抛 TypeError。
                      let closeError: Value | undefined;
                      try {
                        const rm = Reflect.get(Object(ydit), "return");
                        if (rm !== undefined && rm !== null) {
                          if (typeof rm !== "function") {
                            throw new TypeError(
                              "Byteveil VM: iterator return method is not callable",
                            );
                          }
                          const rr: Value = yield Reflect.apply(rm, ydit, []);
                          if (rr instanceof ReturnSignal) throw rr;
                          if (!isObjValue(rr)) {
                            throw new TypeError(
                              "Byteveil VM: iterator return did not return an object",
                            );
                          }
                        }
                      } catch (closeErr) {
                        closeError = closeErr;
                      }
                      if (closeError !== undefined) throw closeError;
                      throw new TypeError(
                        "Byteveil VM: iterator does not provide a throw method",
                      );
                    }
                    if (typeof tm !== "function") {
                      throw new TypeError(
                        "Byteveil VM: iterator throw method is not callable",
                      );
                    }
                    let inner: Value = Reflect.apply(tm, ydit, [err]);
                    if (delegateMode === "async") {
                      inner = yield inner;
                      if (inner instanceof ReturnSignal) throw inner;
                      if (!isObjValue(inner)) {
                        throw new TypeError(
                          "Byteveil VM: iterator throw did not return an object",
                        );
                      }
                    } else {
                      if (!isObjValue(inner)) {
                        throw new TypeError(
                          "Byteveil VM: iterator throw did not return an object",
                        );
                      }
                      const done = Reflect.get(Object(inner), "done");
                      let v: Value = Reflect.get(Object(inner), "value");
                      v = yield v;
                      if (v instanceof ReturnSignal) throw v;
                      inner = { done, value: v };
                    }
                    if (Reflect.get(Object(inner), "done")) {
                      stPush(frame, Reflect.get(Object(inner), "value"));
                      break;
                    }
                    yieldValue = Reflect.get(Object(inner), "value");
                    continue; // phase 仍为 "yield"
                  }
                  if (resumed instanceof ReturnSignal) {
                    // return 委托
                    const rm = Reflect.get(Object(ydit), "return");
                    if (rm === undefined || rm === null) {
                      // 内层没有 return 方法：async 生成器要把收到的 return 值再
                      // Await 一次才作为完成值结束 yield*（yield* 求值里
                      // "If generatorKind is async, set received to ? Await(...)"）。
                      let rv: Value = resumed.value;
                      if (asyncGen) {
                        rv = yield rv;
                        if (rv instanceof ReturnSignal) throw rv;
                      }
                      throw new ReturnSignal(rv);
                    }
                    if (typeof rm !== "function") {
                      throw new TypeError(
                        "Byteveil VM: iterator return method is not callable",
                      );
                    }
                    let inner: Value = Reflect.apply(rm, ydit, [resumed.value]);
                    if (delegateMode === "async") {
                      inner = yield inner;
                      if (inner instanceof ReturnSignal) throw inner;
                      if (!isObjValue(inner)) {
                        throw new TypeError(
                          "Byteveil VM: iterator return did not return an object",
                        );
                      }
                    } else {
                      if (!isObjValue(inner)) {
                        throw new TypeError(
                          "Byteveil VM: iterator return did not return an object",
                        );
                      }
                      const done = Reflect.get(Object(inner), "done");
                      let v: Value = Reflect.get(Object(inner), "value");
                      v = yield v;
                      if (v instanceof ReturnSignal) throw v;
                      inner = { done, value: v };
                    }
                    if (Reflect.get(Object(inner), "done")) {
                      throw new ReturnSignal(
                        Reflect.get(Object(inner), "value"),
                      );
                    }
                    yieldValue = Reflect.get(Object(inner), "value");
                    continue; // phase 仍为 "yield"
                  }
                  received = resumed;
                  phase = "next";
                }
                break;
              }
              case 71: {
                const isAsync71 = r.readOperand() === 1;
                const disp71 = stPop(frame);
                const rec71 = stPop(frame);
                // using 初始化失败时资源未登记，清理阶段直接跳过。
                if (disp71 === undefined || disp71 === null) break;
                let dres71;
                try {
                  if (isHandle(disp71)) {
                    dres71 = rt.callSync(
                      disp71.functionId,
                      disp71.environment,
                      rec71,
                      [],
                    );
                  } else if (typeof disp71 === "function") {
                    dres71 = disp71.call(rec71);
                  } else {
                    break;
                  }
                  if (isAsync71) {
                    yield dres71;
                  }
                } catch (disposeErr) {
                  // 释放阶段抛出的异常：按发生顺序追加，继续释放其余资源。
                  // 逆序释放保证列表顺序即规范从内到外的包裹顺序。
                  if (frame.disposeErrors === undefined)
                    frame.disposeErrors = [];
                  frame.disposeErrors.push(disposeErr);
                }
                break;
              }
              default: {
                // 未内联在核心 switch 的特性 Opcode 交给可选处理器（按需组合运行时）。
                const fh = rt.featureHandlers?.[op];
                if (fh !== undefined) {
                  fh({ rt, frame, reader: r, module, frames });
                  break;
                }
                throw new Error("invalid opcode: " + op);
              }
            }
          }
        }
      }
    } catch (err) {
      let handled = false;
      const isCompletion = err instanceof ReturnSignal;
      while (frames.length > 0) {
        const fr = frames[frames.length - 1]!;
        const entry = findHandler(
          module,
          fr.functionId,
          fr.reader.pos - 1,
          isCompletion,
        );
        if (entry) {
          // using 释放阶段的多个异常按规范逐个包裹当前 completion：
          // 最初 completion 是 body 抛出的 err（最内层 suppressed），
          // 逆序释放的异常依次成为外层 error，形成嵌套 SuppressedError 链。
          const pending = fr.disposeErrors;
          let completedErr = err;
          if (pending !== undefined && pending.length > 0) {
            fr.disposeErrors = undefined;
            completedErr = foldDisposeErrors(rt, err, pending) ?? err;
          }
          // 异常可能从表达式求值中途抛出，此时帧的操作数栈上还留着
          // 已求值的部分操作数（例如 `f(a, boom())` 的接收者与已算好的实参）。
          // 处理器入口只认栈顶的异常值，故先把栈清空再压入，否则残留值会被
          // 后续 RETURN 当成返回值读走（严格模式下 `h()` 曾因此返回 `1`）。
          fr.sp = 0;
          stPush(fr, completedErr);
          fr.reader.pos = entry.handler;
          handled = true;
          break;
        }
        frames.length--;
      }
      if (!handled) {
        throw err;
      }
      continue;
    }
  }
  return undefined;
}

export function runSync(
  rt: Runtime,
  functionId: number,
  args: Value[],
  thisValue: Value,
  captured?: EnvironmentRecord | undefined,
  home?: object | undefined,
  newTarget?: Value,
  startOverride?: number | undefined,
  endOverride?: number | undefined,
  existingFrames?: VMFrame[] | undefined,
  brand?: Value,
  callee?: Value,
): Value {
  const module = rt.module;
  const frames = (existingFrames || []) as VMFrame[];
  if (!existingFrames) {
    Object.setPrototypeOf(frames, null);
    frames.length = 0;
    pushFrame(
      frames,
      module,
      functionId,
      thisValue,
      args,
      captured,
      home,
      newTarget,
      startOverride,
      endOverride,
      brand,
      callee,
    );
  }
  const ctx: OpDispatchContext = {
    rt,
    frame: undefined as unknown as VMFrame,
    r: undefined as unknown as BytecodeReader,
    module,
    frames,
    returnValue: undefined,
  };
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    const r = frame.reader;
    // 生成器 prologue 暂停：reader 恰好到达 pauseAt（body 起点）时暂停。
    // 必须用精确相等而非 >=：解构参数会在 body 起点之后追加异常清理/
    // 续接块，用 >= 会在尚未执行完 prologue 时就提前暂停。
    if (frame.pauseAt !== undefined && r.pos === frame.pauseAt) {
      throw new Error(
        "Byteveil VM: synchronous function suspended unexpectedly",
      );
    }
    if (r.pos >= r.end) {
      frames.length--;
      const ev =
        frame.constructResult !== undefined ? frame.constructResult : undefined;
      if (frames.length > 0) {
        const parent = frames[frames.length - 1]!;
        stPush(parent, ev);
        applySuperCallBind(frame, parent, ev);
      } else {
        return ev;
      }
      continue;
    }
    const op = r.readU8();
    try {
      // 热 Opcode 内联在主循环里：省掉一次跨函数间接调用与 ctx 六个字段的
      // 写回，让 V8 能在相邻 case 之间复用寄存器。冷门与可选特性 Opcode
      // 仍走 OP_HANDLERS / featureHandlers（default 分支），保持实现单一来源。
      switch (op) {
        case 1: {
          const idx = r.readOperand();
          if (idx >= module.constants.length) {
            throw new Error("constant index out of range");
          }
          stPush(frame, module.constants[idx]);
          break;
        }
        case 2: {
          stPush(frame, undefined);
          break;
        }
        case 3: {
          const c3 = resolveCell(frame, 0, r.readOperand());
          if (!c3.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, c3.value);
          break;
        }
        case 4: {
          const c4 = resolveCell(frame, 0, r.readOperand());
          if (c4.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          // 命名函数表达式名称绑定：严格模式抛 TypeError，非严格静默忽略。
          if (c4.fnNameBinding === true) {
            const v4 = stPop(frame);
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            void v4;
            break;
          }
          if (c4.tdz === true && !c4.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          c4.value = stPop(frame);
          c4.initialized = true;
          break;
        }
        case 8: {
          stPush(frame, stPeek(frame));
          break;
        }
        case 9: {
          stPop(frame);
          break;
        }
        case 10: {
          const rhs = stPop(frame);
          stPush(frame, stPop(frame) + rhs);
          break;
        }
        case 11: {
          const rhs = stPop(frame);
          stPush(frame, (stPop(frame) as number) - (rhs as number));
          break;
        }
        case 12: {
          const rhs = stPop(frame);
          stPush(frame, (stPop(frame) as number) * (rhs as number));
          break;
        }
        case 13: {
          const rhs = stPop(frame);
          stPush(frame, (stPop(frame) as number) / (rhs as number));
          break;
        }
        case 14: {
          const rhs = stPop(frame);
          stPush(frame, stPop(frame) === rhs);
          break;
        }
        case 15: {
          const rhs = stPop(frame);
          stPush(frame, (stPop(frame) as number) < (rhs as number));
          break;
        }
        case 16: {
          stPush(frame, !stPop(frame));
          break;
        }
        case 17: {
          stPush(frame, -(stPop(frame) as number));
          break;
        }
        case 18: {
          const target = module.targetWidth === 2 ? r.readU16() : r.readU32();
          r.pos = target;
          break;
        }
        case 19: {
          const target = module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!stPop(frame)) r.pos = target;
          break;
        }
        case 96: {
          // 注意求值顺序：偏移是相对「操作数结束位置」的，必须先读操作数
          // （readU8 内部已推进 pos）再取 r.pos；写成 r.pos + readU8() 会让
          // 左操作数在推进前求值，导致目标少 1 字节。
          const rel96 = (r.readU8() << 24) >> 24;
          r.pos = r.pos + rel96;
          break;
        }
        case 97: {
          const rel97 = (r.readU8() << 24) >> 24;
          if (!stPop(frame)) r.pos = r.pos + rel97;
          break;
        }
        case 115: {
          const ca115 = resolveCell(frame, 0, r.readOperand());
          const cb115 = resolveCell(frame, 0, r.readOperand());
          if (!ca115.initialized || !cb115.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, (ca115.value as number) + (cb115.value as number));
          break;
        }
        case 120: {
          const ca120 = resolveCell(frame, 0, r.readOperand());
          const cb120 = resolveCell(frame, 0, r.readOperand());
          if (!ca120.initialized || !cb120.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, (ca120.value as number) - (cb120.value as number));
          break;
        }
        case 121: {
          const ca121 = resolveCell(frame, 0, r.readOperand());
          const cb121 = resolveCell(frame, 0, r.readOperand());
          if (!ca121.initialized || !cb121.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, (ca121.value as number) * (cb121.value as number));
          break;
        }
        default: {
          ctx.rt = rt;
          ctx.frame = frame;
          ctx.r = r;
          ctx.module = module;
          ctx.frames = frames;
          ctx.returnValue = undefined;
          const handler = OP_HANDLERS[op];
          if (handler) {
            const result = handler(ctx);
            if (result === "return") return ctx.returnValue!;
          } else {
            switch (op) {
              case 42: {
                throw new Error(
                  "Byteveil VM: synchronous function suspended unexpectedly",
                );
              }
              case 61: {
                throw new Error(
                  "Byteveil VM: synchronous function suspended unexpectedly",
                );
              }
              case 74: {
                throw new Error(
                  "Byteveil VM: synchronous function suspended unexpectedly",
                );
              }
              case 71: {
                const isAsync71 = r.readOperand() === 1;
                const disp71 = stPop(frame);
                const rec71 = stPop(frame);
                // using 初始化失败时资源未登记，清理阶段直接跳过。
                if (disp71 === undefined || disp71 === null) break;
                let dres71;
                try {
                  if (isHandle(disp71)) {
                    dres71 = rt.callSync(
                      disp71.functionId,
                      disp71.environment,
                      rec71,
                      [],
                    );
                  } else if (typeof disp71 === "function") {
                    dres71 = disp71.call(rec71);
                  } else {
                    break;
                  }
                  if (isAsync71) {
                    throw new Error(
                      "Byteveil VM: synchronous function suspended unexpectedly",
                    );
                  }
                  void dres71;
                } catch (disposeErr) {
                  // 释放阶段抛出的异常：按发生顺序追加，继续释放其余资源。
                  // 逆序释放保证列表顺序即规范从内到外的包裹顺序。
                  if (frame.disposeErrors === undefined)
                    frame.disposeErrors = [];
                  frame.disposeErrors.push(disposeErr);
                }
                break;
              }
              default: {
                // 未内联在核心 switch 的特性 Opcode 交给可选处理器（按需组合运行时）。
                const fh = rt.featureHandlers?.[op];
                if (fh !== undefined) {
                  fh({ rt, frame, reader: r, module, frames });
                  break;
                }
                throw new Error("invalid opcode: " + op);
              }
            }
          }
        }
      }
    } catch (err) {
      let handled = false;
      const isCompletion = err instanceof ReturnSignal;
      while (frames.length > 0) {
        const fr = frames[frames.length - 1]!;
        const entry = findHandler(
          module,
          fr.functionId,
          fr.reader.pos - 1,
          isCompletion,
        );
        if (entry) {
          // using 释放阶段的多个异常按规范逐个包裹当前 completion：
          // 最初 completion 是 body 抛出的 err（最内层 suppressed），
          // 逆序释放的异常依次成为外层 error，形成嵌套 SuppressedError 链。
          const pending = fr.disposeErrors;
          let completedErr = err;
          if (pending !== undefined && pending.length > 0) {
            fr.disposeErrors = undefined;
            completedErr = foldDisposeErrors(rt, err, pending) ?? err;
          }
          // 异常可能从表达式求值中途抛出，此时帧的操作数栈上还留着
          // 已求值的部分操作数（例如 `f(a, boom())` 的接收者与已算好的实参）。
          // 处理器入口只认栈顶的异常值，故先把栈清空再压入，否则残留值会被
          // 后续 RETURN 当成返回值读走（严格模式下 `h()` 曾因此返回 `1`）。
          fr.sp = 0;
          stPush(fr, completedErr);
          fr.reader.pos = entry.handler;
          handled = true;
          break;
        }
        frames.length--;
      }
      if (!handled) {
        throw err;
      }
      continue;
    }
  }
  return undefined;
}

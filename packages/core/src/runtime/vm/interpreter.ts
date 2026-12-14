/* eslint-disable @typescript-eslint/no-unsafe-function-type, eqeqeq */
/**
 * 字节码运行时解释器：Opcode 分发表、帧管理、run / runSync 主循环。
 */

import { BytecodeReader } from "../../backend/bytecode/reader.js";
import type { BytecodeModule } from "../../backend/bytecode/container.js";
import type { Cell, EnvironmentRecord } from "../frame.js";
import type { OpcodeContext, Value, VMFrame } from "./types.js";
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
  foldDisposeErrors,
  isAsync,
  isClassHandle,
  isGenerator,
  isHandle,
  forInKeys,
  getPrivateMember,
  readPrivateElementFromBrand,
  makeArgumentsObject,
  createBareArray,
  createOperandStack,
  resolveCell,
  stPeek,
  stPop,
  stPush,
  stPush2,
  stTakeTop,
  stTakeTopArray,
  toIterableArgs,
  toNumeric,
  toPropertyKey,
} from "./helpers.js";

// Runtime 类型仅用于类型标注，运行时通过参数传入，避免循环依赖问题。
import type { Runtime } from "./runtime.js";

/** 宿主全局词法绑定不存在时的哨兵值。 */
const LEXICAL_NOT_FOUND: unique symbol = Symbol("byteveil.lexicalNotFound");

/**
 * 动态代码守卫。
 *
 * 编译期已拒绝引用 `eval` / `Function` 的函数；这里兜住运行期动态取得的入口
 * （如 `globalThis["ev" + "al"]`）。只按内建函数身份判断，`Reflect.apply`
 * 之类的反射路径拦不住；这是已知边界，静态可见的引用由编译期保证。
 */
// 宿主禁止代码生成时 eval 仍存在（调用才失败），因此用 null 而非 undefined 兜底：
// 否则 callee 恰好为 undefined 的正常 TypeError 会被误报成动态代码。
const HOST_EVAL: Value = typeof eval === "function" ? eval : null;
const HOST_FUNCTION: Value = Function;

function assertNoDynamicCode(callee: Value): void {
  if (HOST_EVAL !== null && callee === HOST_EVAL) {
    throw new EvalError("Byteveil VM: eval is not supported");
  }
  if (callee === HOST_FUNCTION) {
    throw new EvalError(
      "Byteveil VM: the Function constructor is not supported",
    );
  }
}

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
 * `GET_PROP` 的属性读取语义，供索引累加融合指令复用。
 * 顺序与 OP_HANDLERS[6] 一致：null/undefined 检查 → 私有 mangled 成员校验 →
 * [[Get]]（receiver 保留原始值）。
 */
function readIndexValue(frame: VMFrame, base: Value, key: Value): Value {
  if (base === null || base === undefined) {
    throw new TypeError("cannot read property of " + base);
  }
  if (typeof key === "string" && key.startsWith("__bvP")) {
    const obj = Object(base);
    let owns = Object.prototype.hasOwnProperty.call(obj, key);
    let proto = Object.getPrototypeOf(obj);
    while (!owns && proto !== null) {
      owns = Object.prototype.hasOwnProperty.call(proto, key);
      proto = Object.getPrototypeOf(proto);
    }
    if (!owns) {
      const viaBrand = readPrivateElementFromBrand(frame.brand, base, key);
      if (!viaBrand.found) {
        throw new TypeError(
          "Byteveil VM: cannot access private member on non-instance",
        );
      }
      return viaBrand.value;
    }
    return getPrivateMember(base, key);
  }
  // 直接用键控读取：规范里非对象基对象先 ToObject，再以**原始值**为 receiver
  // 取属性 —— 这正是 `base[key]` 的语义，与 `Reflect.get(Object(base), key, base)`
  // 逐位等价。但 `Reflect.get` 是通用内建调用，V8 优化不到单态键控读取；
  // `s += arr[i]` 这种每轮一次的访问实测 array-sum 241 → 141 ms（−40%）。
  return base[key];
}

/**
 * 属性比较 + 条件跳转的公共实现：读两个槽（TDZ）→ 读常量键属性（含 getter /
 * 私有校验）→ 用 JS 原生运算符比较。返回 true 表示比较为真（不跳转）。
 */
function compareLocalProp(
  frame: VMFrame,
  first: Cell,
  second: Cell,
  key: PropertyKey,
  operator: string,
): boolean {
  if (!first.initialized || !second.initialized) {
    throw new ReferenceError(
      "Byteveil VM: cannot access binding before initialization",
    );
  }
  const prop = readIndexValue(frame, second.value, key);
  const l = first.value;
  switch (operator) {
    case "<":
      return (l as number) < (prop as number);
    case ">":
      return (l as number) > (prop as number);
    case "<=":
      return (l as number) <= (prop as number);
    case ">=":
      return (l as number) >= (prop as number);
    case "===":
      return l === prop;
    case "!==":
      return l !== prop;
    case "==":
      return l == prop;
    default:
      return l != prop;
  }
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
// 按 opcode 索引，由 run()/runSync() 的 default 分支调用。
//
// 不变量：本表只登记「未内联进主循环 switch」的 opcode。内联 switch 先于
// default 分支生效，若此处重复登记同一个 opcode，那份处理器永远不会执行
// （曾存在 21 个这样的死条目）。由 interpreter-dispatch.test.ts 守护此不变量。
//
// 涉及 yield 的 opcode（42, 61, 71, 74）无法用处理器表达（需要函数本身是
// 生成器），因此留在 switch 的嵌套分支中，也不在本表登记。

OP_HANDLERS[0] = (_ctx) => {};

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

// RESOLVE_GLOBAL：判断名字是否可解析为全局绑定。
// 除全局属性外，还要看 realm 的全局词法环境（宿主脚本声明的顶层 let / const
// 不在全局对象上），否则严格模式赋值会把这类绑定误判为未声明。
OP_HANDLERS[134] = (ctx) => {
  const name134 = ctx.module.constants[ctx.r.readOperand()];
  if (typeof name134 !== "string") {
    throw new Error("invalid global name index");
  }
  const found134 =
    name134 in ctx.rt.globals ||
    (ctx.rt.nameToFunc !== undefined &&
      Object.hasOwn(ctx.rt.nameToFunc, name134)) ||
    isHostLexical(name134);
  stPush(ctx.frame, found134);
};

// SET_GLOBAL_REF：写入全局名并压回值。
// 名字在全局对象上时走属性写入（保留 setter / 只读语义）；否则若 realm 的全局
// 词法环境里有同名绑定，就写入那个绑定。宿主脚本（如 Test262 harness）的顶层
// let / const 只存在于全局词法环境，按规范赋值必须更新它而不是新建全局属性。
OP_HANDLERS[135] = (ctx) => {
  const name135 = ctx.module.constants[ctx.r.readOperand()];
  if (typeof name135 !== "string") {
    throw new Error("invalid global name index");
  }
  const value135 = stPop(ctx.frame);
  const globals135 = ctx.rt.globals;
  // 全局对象上有同名属性时按属性写入（保留 setter / 只读语义）。
  if (name135 in globals135) {
    if (!Reflect.set(globals135, name135, value135) && ctx.frame.strict) {
      throw new TypeError(
        "Cannot assign to read only property " + name135 + " of global object",
      );
    }
  } else if (isHostLexical(name135)) {
    writeHostLexical(name135, value135);
  } else if (!Reflect.set(globals135, name135, value135) && ctx.frame.strict) {
    throw new TypeError(
      "Cannot assign to read only property " + name135 + " of global object",
    );
  }
  stPush(ctx.frame, value135);
};

/**
 * realm 全局词法环境的存储键。
 *
 * 用 `Symbol.for` 而不是模块级 WeakMap：同一 realm 里可能跑多个运行时实例
 * （测试运行器把每段脚本编译成独立产物，各自内联一份运行时），但按规范全局
 * 词法环境属于 realm，必须跨实例共享。
 */
const GLOBAL_LEX_KEY: symbol = Symbol.for("byteveil.realm.globalLex");

/** 读取 realm 的全局词法环境；该 realm 尚未创建时返回 undefined（不建属性）。 */
function lookupGlobalLex(rt: Runtime): Map<string, Cell> | undefined {
  // 每次都回查全局对象：同一 realm 里另一个运行时实例可能刚创建词法环境，
  // 缓存「不存在」会让本实例永远看不到它。
  const existing = (rt.globals as Record<symbol, unknown>)[GLOBAL_LEX_KEY];
  const lex =
    existing instanceof Map ? (existing as Map<string, Cell>) : undefined;
  rt.globalLexCache = lex ?? null;
  return lex;
}

/** 取（必要时创建）realm 的全局词法环境。 */
function ensureGlobalLex(rt: Runtime): Map<string, Cell> {
  const existing = lookupGlobalLex(rt);
  if (existing !== undefined) return existing;
  const created = new Map<string, Cell>();
  try {
    // 不可枚举、不可写、不可配置：对用户代码不可见，也不会被 for-in 枚举到。
    // 全局对象已被 preventExtensions 时无法挂载，退回本实例私有（跨脚本共享
    // 失效，但不会因为宿主限制而让脚本无法运行）。
    Object.defineProperty(rt.globals, GLOBAL_LEX_KEY, {
      value: created,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  } catch {
    // 忽略：退化成本实例独占。
  }
  rt.globalLexCache = created;
  return created;
}

/**
 * CreateGlobalVarBinding：在全局对象上创建 / 收紧 var 绑定对应的属性。
 *
 * - 属性不存在（按自有属性判断，原型链上的同名属性不算）：创建不可配置的数据
 *   属性，值按宿主词法绑定播种（宿主的 realm 内建在宿主侧可能不可见，直接定义
 *   undefined 会让 `var eval` 把 eval 抹掉）。
 *   必须是自有属性判断：像 `var __proto__ = 2` 这样的声明不能被 Object.prototype
 *   上继承来的 `__proto__` 访问器拦下，否则会漏建自有属性。
 * - 属性已存在且可配置：收紧为不可配置。只传 configurable 的部分 defineProperty
 *   会抹掉属性值，必须完整重建描述符。
 * - 同名全局词法绑定（let / const / class）已存在时抛 SyntaxError：规范里
 *   HasVarDeclaration / HasLexicalDeclaration 都会拦下这种冲突。
 */
function declareGlobalVar(rt: Runtime, name: string): void {
  if (lookupGlobalLex(rt)?.has(name) === true) {
    throw new SyntaxError(`Identifier '${name}' has already been declared`);
  }
  const globals = rt.globals as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(globals, name)) {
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
      configurable: false,
    });
    return;
  }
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
    declareGlobalVar(ctx.rt, n117);
  }
};

OP_HANDLERS[77] = (ctx) => {
  {
    const tn = stPop(ctx.frame);
    // 全局词法绑定优先；未初始化（TDZ）时 `typeof` 同样抛 ReferenceError。
    const lex77 = lookupGlobalLex(ctx.rt);
    if (lex77 !== undefined) {
      const cell77 = lex77.get(String(tn));
      if (cell77 !== undefined) {
        if (!cell77.initialized) {
          throw new ReferenceError(
            "Byteveil VM: cannot access binding before initialization",
          );
        }
        stPush(ctx.frame, typeof cell77.value);
        return;
      }
    }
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

/**
 * DECLARE_GLOBAL_LEX：把脚本顶层的 let / const / class 绑定登记到 realm 的
 * 全局词法环境。
 *
 * 操作数：名字常量索引 + 槽位。槽位单元此刻仍处于未初始化状态（TDZ），值由
 * 声明语句的初始化写入；同名重声明、或与不可配置的全局属性（var / 内建）冲突
 * 时在入口抛 SyntaxError —— 规范要求在任何语句执行之前完成这些检查。
 */
OP_HANDLERS[130] = (ctx) => {
  {
    const n130 = ctx.module.constants[ctx.r.readOperand()];
    const slot130 = ctx.r.readOperand();
    if (typeof n130 !== "string") {
      throw new Error("invalid global name index");
    }
    const lex130 = ensureGlobalLex(ctx.rt);
    if (lex130.has(n130)) {
      throw new SyntaxError(`Identifier '${n130}' has already been declared`);
    }
    const desc130 = Object.getOwnPropertyDescriptor(ctx.rt.globals, n130);
    if (desc130 !== undefined && desc130.configurable === false) {
      throw new SyntaxError(`Identifier '${n130}' has already been declared`);
    }
    const cell130 = resolveCell(ctx.frame, 0, slot130);
    cell130.tdz = true;
    cell130.initialized = false;
    lex130.set(n130, cell130);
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

OP_HANDLERS[132] = (ctx) => {
  // 先按 GetValue 顺序检查 base，再转换键：base 为 null/undefined 时抛
  // TypeError 的优先级高于 key 的 ToPropertyKey 副作用。
  const key = stPop(ctx.frame);
  const base = stPop(ctx.frame);
  if (base === null || base === undefined) {
    throw new TypeError("cannot read property of " + base);
  }
  stPush(ctx.frame, toPropertyKey(key));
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
        // return override 等情况下实例不在原型链上：按帧品牌定位声明位置。
        const viaBrand94 = readPrivateElementFromBrand(
          ctx.frame.brand,
          obj94,
          key94,
        );
        if (!viaBrand94.found) {
          throw new TypeError(
            "Byteveil VM: cannot access private member on non-instance",
          );
        }
        stPush(ctx.frame, viaBrand94.value);
        return;
      }
      stPush(ctx.frame, getPrivateMember(obj94, key94));
      return;
    }
    // receiver 保留原始值：原始值属性访问的 getter 中 this 仍是原始值。
    // `base[key]` 与 Reflect.get(Object(base), key, base) 等价，但可被优化成
    // 单态键控读取（见 readIndexValue 的说明）。
    stPush(ctx.frame, obj94[key94]);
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
        const viaBrand6 = readPrivateElementFromBrand(ctx.frame.brand, o6, k6);
        if (!viaBrand6.found) {
          throw new TypeError(
            "Byteveil VM: cannot access private member on non-instance",
          );
        }
        stPush(ctx.frame, viaBrand6.value);
        return;
      }
      stPush(ctx.frame, getPrivateMember(o6, k6));
      return;
    }
    stPush(ctx.frame, o6[k6]);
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
    // cells 是裸数组（见 createBareArray），没有 slice 可用，手动复制。
    const newCells: Cell[] = createBareArray<Cell>(oldCells.length);
    for (let i = 0; i < oldCells.length; i++) newCells[i] = oldCells[i]!;
    // 同 pushFrame：原型链上没有数字属性，直接赋值不会被用户 setter 拦截。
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
// stTakeTopArray 用裸数组（或字面量）逐槽写入再恢复 Array.prototype：元素都是
// 自有属性，不会被 Array.prototype 上的只读数字属性 / setter 拦截，且用户拿到
// 的是真数组（带数组方法）。
OP_HANDLERS[122] = (ctx) => {
  const count = ctx.r.readOperand();
  stPush(ctx.frame, stTakeTopArray(ctx.frame, count));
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
    stPush(ctx.frame, handle38);
  }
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
    // args 可能不是真数组（≤4 个是字面量数组，更多是裸数组，见 stTakeTop），
    // 先转成真数组再切。
    const args = toIterableArgs(ctx.frame.args);
    stPush(ctx.frame, args.slice(rs));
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
      assertNoDynamicCode(ccallee);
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

/** 模板对象缓存表：按字节码站点缓存，每次运行共享同一个模板对象。 */
function templateStore(rt: Runtime): Map<number, Value> {
  return rt.templateCache;
}

OP_HANDLERS[112] = (ctx) => {
  {
    const site112 = ctx.r.readOperand();
    stPush(ctx.frame, templateStore(ctx.rt).get(site112));
  }
};

OP_HANDLERS[113] = (ctx) => {
  {
    const site113 = ctx.r.readOperand();
    const tmpl113 = stPop(ctx.frame);
    templateStore(ctx.rt).set(site113, tmpl113);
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
        // cells 是裸数组（见 createBareArray），没有 slice 可用，手动复制前 n 个
        // Cell 引用；这里只是把映射关系交给 makeArgumentsObject，不需要原型。
        const count58 = Math.min(fn58.paramCount, af.args.length);
        cells58 = createBareArray<Cell>(count58);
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
/**
 * 代码生成被禁用（CSP 的 no-unsafe-eval）后不再尝试 eval。
 *
 * 运行时本身已依赖 `new Function`，这里只保证：即使 eval 不可用，全局读取 /
 * 写入也退化为普通属性语义，而不是每次操作都抛 EvalError。
 */
let hostEvalDisabled = false;

/** 已确认过存在的宿主全局词法名：避免每次写入都 eval 一次。 */
const knownHostLexicals = new Set<string>();

/** 判断错误是否为「宿主禁止动态代码」。跨 realm 时 instanceof 不可靠，带 name 判定。 */
function isEvalDisabledError(err: unknown): boolean {
  if (err instanceof EvalError) return true;
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "EvalError"
  );
}

function readHostLexical(name: string): unknown {
  if (hostEvalDisabled) return LEXICAL_NOT_FOUND;
  try {
    return (0, eval)(name);
  } catch (err) {
    if (err instanceof ReferenceError) return LEXICAL_NOT_FOUND;
    if (isEvalDisabledError(err)) {
      hostEvalDisabled = true;
      return LEXICAL_NOT_FOUND;
    }
    throw err;
  }
}

/** 宿主全局词法绑定是否存在。命中的名字会缓存，后续写入不再 eval。 */
function isHostLexical(name: string): boolean {
  if (knownHostLexicals.has(name)) return true;
  if (readHostLexical(name) === LEXICAL_NOT_FOUND) return false;
  knownHostLexicals.add(name);
  return true;
}

/**
 * 写入宿主 realm 的全局词法绑定（readHostLexical 的写入对应物）。
 *
 * 每个名字生成一个固定赋值函数：函数在全局作用域求值，内部对标识符的赋值
 * 会解析到宿主的顶层 let / const / class 绑定；对 const 赋值按规范抛 TypeError。
 * 按名字缓存，避免每次写入都重新构造或 eval。
 * 构造失败（如 CSP 禁止动态代码）时静默降级，保持原有行为。
 */
const hostLexicalWriters = new Map<string, (value: unknown) => unknown>();

/** 合法标识符才能直接拼进函数体；其它名字退回不缓存。 */
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function writeHostLexical(name: string, value: unknown): void {
  if (hostEvalDisabled) return;
  let writer = hostLexicalWriters.get(name);
  if (writer === undefined) {
    if (!IDENTIFIER_RE.test(name)) return;
    try {
      writer = new Function("value", `return ${name} = value;`) as (
        value: unknown,
      ) => unknown;
    } catch (err) {
      if (isEvalDisabledError(err)) hostEvalDisabled = true;
      return;
    }
    hostLexicalWriters.set(name, writer);
  }
  try {
    writer(value);
  } catch (err) {
    if (isEvalDisabledError(err)) {
      hostEvalDisabled = true;
      return;
    }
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
    const frames = createBareArray<VMFrame>();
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
    // 只执行 prologue：编译器在 body 起点发射 PAUSE，这一轮驱动会停在那里。
    // 之后丢弃它，用共享 frames 的新驱动继续——帧与 reader 位置都已就绪。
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
  // 槽位数组用「裸数组 + 直接下标赋值」构造。
  // 1) 不能用 defineProperty 逐槽建：3e5 帧 × 10 槽的微基准是 539ms vs 25ms。
  // 2) 也不能用 fill() 或普通数组的下标赋值：两者在 HOLEY 数组上都走
  //    [[Set]] 并沿原型链查找，会被 Test262 在 Array.prototype/ Object.prototype
  //    上安装的只读数字属性或 setter 拦截（实测抛 TypeError / 栈溢出）。
  //    裸数组的原型链上没有数字属性（见 createBareArray），语义安全。
  // 3) 也不能用 setPrototypeOf(null)：那会让 V8 把元素规范化成字典模式，
  //    每次下标读写都走哈希表（fib 985 → 322 ms 的差距就来自这里）。
  // 4) 代价是 cells 上不再有数组方法，因此内部唯一两处数组操作
  //    （arguments 映射的 slice、REFRESH_BINDING 的复制）改为手动复制。
  const localCount = fn.localCount;
  const paramCount = fn.paramCount;
  const cells: Cell[] = createBareArray<Cell>(localCount);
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
  // frames 是裸数组（见 createBareArray）：下标写入不会被原型链拦截，且元素
  // 保持快速模式，省掉 push 带来的方法查找与字典元素退化。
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
 * 同步入口遇到挂起指令时的收口。
 *
 * runSync 只服务非生成器函数，正常字节码里不会出现 AWAIT / YIELD /
 * YIELD_DELEGATE，也不会命中断点暂停。命中说明编译器生成了错误的指令序列，
 * 或调用方用错了入口，属于内部一致性错误，直接抛错而不是静默继续。
 */
function syncSuspend(): never {
  throw new Error("Byteveil VM: synchronous function suspended unexpectedly");
}

// ── 执行循环 ──
// 单一循环 + 显式续点。step() 是普通函数：遇到挂起点就把「续点 + 交付值」写进
// 执行状态后返回；run() 只是把交付值 yield 出去、把恢复值送回来的驱动层；
// runSync() 是不允许挂起的薄包装。
//
// 为什么不再各写一份：yield 只能出现在生成器函数体内，历史上同步变体是把
// 生成器变体的源码用正则改写出来的（曾用 scripts/check-runsync.mjs），改一处
// 缩进就会静默失效。现在挂起语义只表达一次（step 的 return），run 与 runSync
// 共用同一份循环体，不存在「两份实现保持同步」的问题。

/** 挂起续点：恢复时必须先补完挂起点的语义，再继续分发。 */
const RESUME_NONE = 0;
/** AWAIT / YIELD（op 42 / 61）：恢复值压回操作数栈。 */
const RESUME_VALUE = 1;
// 续点 2（yield*）与 3（异步释放）的含义分别由 delegation / resources 特性
// 自己解释，核心不定义这些常量。

/** 解释器执行状态：一次 run / runSync 调用一份，跨挂起存活。 */
interface ExecState extends OpDispatchContext {
  /** 上一轮挂起后是否已被恢复；恢复指令在下一条 Opcode 分发之前消费。 */
  hasResume: boolean;
  resumeIsThrow: boolean;
  resumeValue: Value;
  /** 挂起续点，见 RESUME_*。 */
  site: number;
  /** 挂起时原样交给生成器对象协议的值（裸值为 await，标记对象为 yield 变体）。 */
  suspValue: Value;
  /** 挂起续点的特性私有状态，由各特性的 resumeSite 自己解释。 */
  resumeState?: unknown;
  /** 特性处理器复用的上下文对象，避免每条特性 Opcode 分配。惰性创建。 */
  featureCtx?: OpcodeContext;
}

/**
 * 建特性处理器上下文：只有真正分发到特性 Opcode / 恢复钩子时才需要，
 * 因此不在 {@link createExecState} 里无条件创建（它带一个闭包与一对访问器，
 * 而绝大多数同步执行根本不触碰特性）。
 *
 * 调用点写成 `vm.featureCtx ?? createFeatureCtx(vm)`，让热路径只付一次分支：
 * 特性 Opcode 可能每步都执行（如 ITERATOR_NEXT），把「是否已创建」的判断塞进
 * 函数里调用反而更慢（实测 for-of 场景 +15%）。
 */
function createFeatureCtx(vm: ExecState): OpcodeContext {
  const ctx: OpcodeContext = {
    rt: vm.rt,
    frame: vm.frame,
    reader: vm.r,
    module: vm.module,
    frames: vm.frames,
    suspend: (site, value) => {
      vm.site = site;
      vm.suspValue = value;
    },
    get resumeState() {
      return vm.resumeState;
    },
    set resumeState(state: unknown) {
      vm.resumeState = state;
    },
  };
  vm.featureCtx = ctx;
  return ctx;
}

/** 按 run / runSync 的参数建一份执行状态（含首个帧的压栈）。 */
function createExecState(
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
): ExecState {
  const module = rt.module;
  const frames = existingFrames ?? createBareArray<VMFrame>();
  if (!existingFrames) {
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
  const vm: ExecState = {
    rt,
    module,
    frames,
    frame: undefined as unknown as VMFrame,
    r: undefined as unknown as BytecodeReader,
    returnValue: undefined,
    hasResume: false,
    resumeIsThrow: false,
    resumeValue: undefined,
    site: RESUME_NONE,
    suspValue: undefined,
  };
  return vm;
}

/**
 * 执行一段字节码，直到结束或挂起。
 *
 * 返回 true 表示整个 VM 已结束（结果在 vm.returnValue）；false 表示挂起，
 * 交付给调用方的值在 vm.suspValue，续点语义由 vm.site 记录 —— 恢复时把
 * 恢复值写进 vm.hasResume / resumeIsThrow / resumeValue 再调用本函数即可。
 */
function step(vm: ExecState): boolean {
  const module = vm.module;
  const frames = vm.frames;
  let frame = frames[frames.length - 1]!;
  let r = frame.reader;
  while (frames.length > 0) {
    if (frames[frames.length - 1] !== frame) {
      frame = frames[frames.length - 1]!;
      r = frame.reader;
    }
    // 生成器在 body 起点挂起由 PAUSE 指令表达（见 case 190）：主循环不再
    // 每轮比较帧上的暂停偏移。
    if (r.pos >= r.end) {
      frames.length--;
      const ev =
        frame.constructResult !== undefined ? frame.constructResult : undefined;
      if (frames.length > 0) {
        const parent = frames[frames.length - 1]!;
        stPush(parent, ev);
        applySuperCallBind(frame, parent, ev);
      } else {
        vm.returnValue = ev;
        return true;
      }
      continue;
    }
    try {
      if (vm.hasResume) {
        // 恢复挂起点：不读取新 Opcode（pos 已停在挂起指令之后），先补完
        // 该挂起点的语义，成功后再回到循环头分发下一条指令。
        const isThrow = vm.resumeIsThrow;
        const value = vm.resumeValue;
        const site = vm.site;
        vm.hasResume = false;
        vm.site = RESUME_NONE;
        // 特性自带恢复钩子时优先交由它补完语义，核心只保留通用续点。
        const resume = vm.rt.resumeSites[site];
        if (resume !== undefined) {
          const ctx = vm.featureCtx ?? createFeatureCtx(vm);
          ctx.frame = frame;
          ctx.reader = frame.reader;
          if (resume(ctx, isThrow, value)) return false;
        } else {
          // RESUME_VALUE：await / yield 的恢复值回到操作数栈，异常与完成
          // 信号照常抛给下面的异常分发。
          if (isThrow) throw value;
          if (value instanceof ReturnSignal) throw value;
          stPush(frame, value);
        }
        continue;
      }
      const op = r.readU8();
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
          const c3 = frame.environment.cells[r.readOperand()]!;
          if (!c3.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, c3.value);
          break;
        }
        case 4: {
          const c4 = frame.environment.cells[r.readOperand()]!;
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
          const ca115 = frame.environment.cells[r.readOperand()]!;
          const cb115 = frame.environment.cells[r.readOperand()]!;
          if (!ca115.initialized || !cb115.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, (ca115.value as number) + (cb115.value as number));
          break;
        }
        case 120: {
          const ca120 = frame.environment.cells[r.readOperand()]!;
          const cb120 = frame.environment.cells[r.readOperand()]!;
          if (!ca120.initialized || !cb120.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, (ca120.value as number) - (cb120.value as number));
          break;
        }
        case 121: {
          const ca121 = frame.environment.cells[r.readOperand()]!;
          const cb121 = frame.environment.cells[r.readOperand()]!;
          if (!ca121.initialized || !cb121.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, (ca121.value as number) * (cb121.value as number));
          break;
        }
        case 136: {
          const slot136 = r.readOperand();
          const cell136 = frame.environment.cells[slot136]!;
          if (!cell136.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const value136 = toNumeric(cell136.value);
          const next136: Value =
            typeof value136 === "bigint" ? value136 + 1n : value136 + 1;
          if (cell136.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell136.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (cell136.tdz === true && !cell136.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          cell136.value = next136;
          cell136.initialized = true;
          break;
        }
        case 137: {
          const slot137 = r.readOperand();
          const cell137 = frame.environment.cells[slot137]!;
          if (!cell137.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const value137 = toNumeric(cell137.value);
          const next137: Value =
            typeof value137 === "bigint" ? value137 - 1n : value137 - 1;
          if (cell137.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell137.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (cell137.tdz === true && !cell137.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          cell137.value = next137;
          cell137.initialized = true;
          break;
        }
        case 195: {
          // INC_CMP_LT_LOCALS_SHORT：slot += 1 后与另一个槽位比较，为假则跳转。自增部分与
          // INC_LOCAL 逐字一致，比较部分与 CMP_LOCALS 一致。
          const slot195 = r.readOperand();
          const cell195 = frame.environment.cells[slot195]!;
          if (!cell195.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const numeric195 = toNumeric(cell195.value);
          if (cell195.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell195.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
          } else if (cell195.tdz === true && !cell195.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          } else {
            cell195.value =
              typeof numeric195 === "bigint" ? numeric195 + 1n : numeric195 + 1;
            cell195.initialized = true;
          }
          const second195 = frame.environment.cells[r.readOperand()]!;
          if (!second195.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const rel195 = (r.readU8() << 24) >> 24;
          if (!((cell195.value as number) < (second195.value as number))) {
            r.pos = r.pos + rel195;
          }
          break;
        }
        case 196: {
          // INC_CMP_LT_LOCALS：slot += 1 后与另一个槽位比较，为假则跳转。自增部分与
          // INC_LOCAL 逐字一致，比较部分与 CMP_LOCALS 一致。
          const slot196 = r.readOperand();
          const cell196 = frame.environment.cells[slot196]!;
          if (!cell196.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const numeric196 = toNumeric(cell196.value);
          if (cell196.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell196.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
          } else if (cell196.tdz === true && !cell196.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          } else {
            cell196.value =
              typeof numeric196 === "bigint" ? numeric196 + 1n : numeric196 + 1;
            cell196.initialized = true;
          }
          const second196 = frame.environment.cells[r.readOperand()]!;
          if (!second196.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const target196 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((cell196.value as number) < (second196.value as number))) {
            r.pos = target196;
          }
          break;
        }
        case 197: {
          // INC_CMP_LE_LOCALS_SHORT：slot += 1 后与另一个槽位比较，为假则跳转。自增部分与
          // INC_LOCAL 逐字一致，比较部分与 CMP_LOCALS 一致。
          const slot197 = r.readOperand();
          const cell197 = frame.environment.cells[slot197]!;
          if (!cell197.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const numeric197 = toNumeric(cell197.value);
          if (cell197.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell197.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
          } else if (cell197.tdz === true && !cell197.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          } else {
            cell197.value =
              typeof numeric197 === "bigint" ? numeric197 + 1n : numeric197 + 1;
            cell197.initialized = true;
          }
          const second197 = frame.environment.cells[r.readOperand()]!;
          if (!second197.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const rel197 = (r.readU8() << 24) >> 24;
          if (!((cell197.value as number) <= (second197.value as number))) {
            r.pos = r.pos + rel197;
          }
          break;
        }
        case 198: {
          // INC_CMP_LE_LOCALS：slot += 1 后与另一个槽位比较，为假则跳转。自增部分与
          // INC_LOCAL 逐字一致，比较部分与 CMP_LOCALS 一致。
          const slot198 = r.readOperand();
          const cell198 = frame.environment.cells[slot198]!;
          if (!cell198.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const numeric198 = toNumeric(cell198.value);
          if (cell198.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell198.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
          } else if (cell198.tdz === true && !cell198.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          } else {
            cell198.value =
              typeof numeric198 === "bigint" ? numeric198 + 1n : numeric198 + 1;
            cell198.initialized = true;
          }
          const second198 = frame.environment.cells[r.readOperand()]!;
          if (!second198.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const target198 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((cell198.value as number) <= (second198.value as number))) {
            r.pos = target198;
          }
          break;
        }
        case 191: {
          // INC_CMP_LT_LOCAL_PROP_SHORT：slot += 1 后与 second[key] 比较，为假则跳转。
          // 自增部分与
          // INC_LOCAL 逐字一致（TDZ / 常量 / NFE 名称绑定检查），比较部分与
          // CMP_LT_LOCAL_PROP 一致；两者之间没有可观察点。
          const slot191 = r.readOperand();
          const cell191 = frame.environment.cells[slot191]!;
          if (!cell191.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const numeric191 = toNumeric(cell191.value);
          if (cell191.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell191.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
          } else if (cell191.tdz === true && !cell191.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          } else {
            cell191.value =
              typeof numeric191 === "bigint" ? numeric191 + 1n : numeric191 + 1;
            cell191.initialized = true;
          }
          const second191 = frame.environment.cells[r.readOperand()]!;
          const key191 = module.constants[r.readOperand()] as PropertyKey;
          const rel191 = (r.readU8() << 24) >> 24;
          if (!compareLocalProp(frame, cell191, second191, key191, "<")) {
            r.pos = r.pos + rel191;
          }
          break;
        }
        case 192: {
          // INC_CMP_LT_LOCAL_PROP：slot += 1 后与 second[key] 比较，为假则跳转。自增部分与
          // INC_LOCAL 逐字一致（TDZ / 常量 / NFE 名称绑定检查），比较部分与
          // CMP_LT_LOCAL_PROP 一致；两者之间没有可观察点。
          const slot192 = r.readOperand();
          const cell192 = frame.environment.cells[slot192]!;
          if (!cell192.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const numeric192 = toNumeric(cell192.value);
          if (cell192.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell192.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
          } else if (cell192.tdz === true && !cell192.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          } else {
            cell192.value =
              typeof numeric192 === "bigint" ? numeric192 + 1n : numeric192 + 1;
            cell192.initialized = true;
          }
          const second192 = frame.environment.cells[r.readOperand()]!;
          const key192 = module.constants[r.readOperand()] as PropertyKey;
          const target192 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!compareLocalProp(frame, cell192, second192, key192, "<")) {
            r.pos = target192;
          }
          break;
        }
        case 193: {
          // INC_CMP_LE_LOCAL_PROP_SHORT：slot += 1 后与 second[key] 比较，为假则跳转。自增部分与
          // INC_LOCAL 逐字一致（TDZ / 常量 / NFE 名称绑定检查），比较部分与
          // CMP_LE_LOCAL_PROP 一致；两者之间没有可观察点。
          const slot193 = r.readOperand();
          const cell193 = frame.environment.cells[slot193]!;
          if (!cell193.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const numeric193 = toNumeric(cell193.value);
          if (cell193.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell193.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
          } else if (cell193.tdz === true && !cell193.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          } else {
            cell193.value =
              typeof numeric193 === "bigint" ? numeric193 + 1n : numeric193 + 1;
            cell193.initialized = true;
          }
          const second193 = frame.environment.cells[r.readOperand()]!;
          const key193 = module.constants[r.readOperand()] as PropertyKey;
          const rel193 = (r.readU8() << 24) >> 24;
          if (!compareLocalProp(frame, cell193, second193, key193, "<=")) {
            r.pos = r.pos + rel193;
          }
          break;
        }
        case 194: {
          // INC_CMP_LE_LOCAL_PROP：slot += 1 后与 second[key] 比较，为假则跳转。自增部分与
          // INC_LOCAL 逐字一致（TDZ / 常量 / NFE 名称绑定检查），比较部分与
          // CMP_LE_LOCAL_PROP 一致；两者之间没有可观察点。
          const slot194 = r.readOperand();
          const cell194 = frame.environment.cells[slot194]!;
          if (!cell194.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const numeric194 = toNumeric(cell194.value);
          if (cell194.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell194.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
          } else if (cell194.tdz === true && !cell194.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          } else {
            cell194.value =
              typeof numeric194 === "bigint" ? numeric194 + 1n : numeric194 + 1;
            cell194.initialized = true;
          }
          const second194 = frame.environment.cells[r.readOperand()]!;
          const key194 = module.constants[r.readOperand()] as PropertyKey;
          const target194 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!compareLocalProp(frame, cell194, second194, key194, "<=")) {
            r.pos = target194;
          }
          break;
        }
        case 138: {
          const first138 = frame.environment.cells[r.readOperand()]!;
          const second138 = frame.environment.cells[r.readOperand()]!;
          if (!first138.initialized || !second138.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const rel138 = (r.readU8() << 24) >> 24;
          if (!((first138.value as number) < (second138.value as number)))
            r.pos = r.pos + rel138;
          break;
        }
        case 139: {
          const first139 = frame.environment.cells[r.readOperand()]!;
          const second139 = frame.environment.cells[r.readOperand()]!;
          if (!first139.initialized || !second139.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const target139 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first139.value as number) < (second139.value as number)))
            r.pos = target139;
          break;
        }
        case 140: {
          const first140 = frame.environment.cells[r.readOperand()]!;
          const second140 = frame.environment.cells[r.readOperand()]!;
          if (!first140.initialized || !second140.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const rel140 = (r.readU8() << 24) >> 24;
          if (!((first140.value as number) > (second140.value as number)))
            r.pos = r.pos + rel140;
          break;
        }
        case 141: {
          const first141 = frame.environment.cells[r.readOperand()]!;
          const second141 = frame.environment.cells[r.readOperand()]!;
          if (!first141.initialized || !second141.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const target141 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first141.value as number) > (second141.value as number)))
            r.pos = target141;
          break;
        }
        case 142: {
          const first142 = frame.environment.cells[r.readOperand()]!;
          const second142 = frame.environment.cells[r.readOperand()]!;
          if (!first142.initialized || !second142.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const rel142 = (r.readU8() << 24) >> 24;
          if (!((first142.value as number) <= (second142.value as number)))
            r.pos = r.pos + rel142;
          break;
        }
        case 143: {
          const first143 = frame.environment.cells[r.readOperand()]!;
          const second143 = frame.environment.cells[r.readOperand()]!;
          if (!first143.initialized || !second143.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const target143 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first143.value as number) <= (second143.value as number)))
            r.pos = target143;
          break;
        }
        case 144: {
          const first144 = frame.environment.cells[r.readOperand()]!;
          const second144 = frame.environment.cells[r.readOperand()]!;
          if (!first144.initialized || !second144.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const rel144 = (r.readU8() << 24) >> 24;
          if (!((first144.value as number) >= (second144.value as number)))
            r.pos = r.pos + rel144;
          break;
        }
        case 145: {
          const first145 = frame.environment.cells[r.readOperand()]!;
          const second145 = frame.environment.cells[r.readOperand()]!;
          if (!first145.initialized || !second145.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const target145 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first145.value as number) >= (second145.value as number)))
            r.pos = target145;
          break;
        }
        case 146: {
          const first146 = frame.environment.cells[r.readOperand()]!;
          const second146 = frame.environment.cells[r.readOperand()]!;
          if (!first146.initialized || !second146.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const rel146 = (r.readU8() << 24) >> 24;
          if (!((first146.value as Value) === (second146.value as Value)))
            r.pos = r.pos + rel146;
          break;
        }
        case 147: {
          const first147 = frame.environment.cells[r.readOperand()]!;
          const second147 = frame.environment.cells[r.readOperand()]!;
          if (!first147.initialized || !second147.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const target147 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first147.value as Value) === (second147.value as Value)))
            r.pos = target147;
          break;
        }
        case 148: {
          const first148 = frame.environment.cells[r.readOperand()]!;
          const second148 = frame.environment.cells[r.readOperand()]!;
          if (!first148.initialized || !second148.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const rel148 = (r.readU8() << 24) >> 24;
          if (!((first148.value as Value) !== (second148.value as Value)))
            r.pos = r.pos + rel148;
          break;
        }
        case 149: {
          const first149 = frame.environment.cells[r.readOperand()]!;
          const second149 = frame.environment.cells[r.readOperand()]!;
          if (!first149.initialized || !second149.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const target149 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first149.value as Value) !== (second149.value as Value)))
            r.pos = target149;
          break;
        }
        case 150: {
          const first150 = frame.environment.cells[r.readOperand()]!;
          const second150 = frame.environment.cells[r.readOperand()]!;
          if (!first150.initialized || !second150.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const rel150 = (r.readU8() << 24) >> 24;
          if (!((first150.value as Value) == (second150.value as Value)))
            r.pos = r.pos + rel150;
          break;
        }
        case 151: {
          const first151 = frame.environment.cells[r.readOperand()]!;
          const second151 = frame.environment.cells[r.readOperand()]!;
          if (!first151.initialized || !second151.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const target151 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first151.value as Value) == (second151.value as Value)))
            r.pos = target151;
          break;
        }
        case 152: {
          const first152 = frame.environment.cells[r.readOperand()]!;
          const second152 = frame.environment.cells[r.readOperand()]!;
          if (!first152.initialized || !second152.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const rel152 = (r.readU8() << 24) >> 24;
          if (!((first152.value as Value) != (second152.value as Value)))
            r.pos = r.pos + rel152;
          break;
        }
        case 153: {
          const first153 = frame.environment.cells[r.readOperand()]!;
          const second153 = frame.environment.cells[r.readOperand()]!;
          if (!first153.initialized || !second153.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const target153 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first153.value as Value) != (second153.value as Value)))
            r.pos = target153;
          break;
        }
        case 154: {
          const ca154 = frame.environment.cells[r.readOperand()]!;
          const cb154 = frame.environment.cells[r.readOperand()]!;
          if (!ca154.initialized || !cb154.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, (ca154.value as number) / (cb154.value as number));
          break;
        }
        case 155: {
          const ca155 = frame.environment.cells[r.readOperand()]!;
          const cb155 = frame.environment.cells[r.readOperand()]!;
          if (!ca155.initialized || !cb155.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush(frame, (ca155.value as number) % (cb155.value as number));
          break;
        }
        case 156: {
          // ADD_ACCUM_LOCAL：`first = first + second`，由 `*-locals; store-local` 融合而来。
          // 顺序必须与展开形态逐项一致：读两个槽（TDZ 检查）→ 计算（可能触发
          // 用户 valueOf）→ 检查 first 的 constant / fnNameBinding / tdz → 写回。
          const ca156 = frame.environment.cells[r.readOperand()]!;
          const cb156 = frame.environment.cells[r.readOperand()]!;
          if (!ca156.initialized || !cb156.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next156 = (ca156.value as number) + (cb156.value as number);
          if (ca156.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (ca156.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (ca156.tdz === true && !ca156.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          ca156.value = next156;
          ca156.initialized = true;
          break;
        }

        case 157: {
          // SUB_ACCUM_LOCAL：`first = first - second`，由 `*-locals; store-local` 融合而来。
          // 顺序必须与展开形态逐项一致：读两个槽（TDZ 检查）→ 计算（可能触发
          // 用户 valueOf）→ 检查 first 的 constant / fnNameBinding / tdz → 写回。
          const ca157 = frame.environment.cells[r.readOperand()]!;
          const cb157 = frame.environment.cells[r.readOperand()]!;
          if (!ca157.initialized || !cb157.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next157 = (ca157.value as number) - (cb157.value as number);
          if (ca157.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (ca157.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (ca157.tdz === true && !ca157.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          ca157.value = next157;
          ca157.initialized = true;
          break;
        }

        case 158: {
          // MUL_ACCUM_LOCAL：`first = first * second`，由 `*-locals; store-local` 融合而来。
          // 顺序必须与展开形态逐项一致：读两个槽（TDZ 检查）→ 计算（可能触发
          // 用户 valueOf）→ 检查 first 的 constant / fnNameBinding / tdz → 写回。
          const ca158 = frame.environment.cells[r.readOperand()]!;
          const cb158 = frame.environment.cells[r.readOperand()]!;
          if (!ca158.initialized || !cb158.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next158 = (ca158.value as number) * (cb158.value as number);
          if (ca158.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (ca158.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (ca158.tdz === true && !ca158.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          ca158.value = next158;
          ca158.initialized = true;
          break;
        }

        case 159: {
          // DIV_ACCUM_LOCAL：`first = first / second`，由 `*-locals; store-local` 融合而来。
          // 顺序必须与展开形态逐项一致：读两个槽（TDZ 检查）→ 计算（可能触发
          // 用户 valueOf）→ 检查 first 的 constant / fnNameBinding / tdz → 写回。
          const ca159 = frame.environment.cells[r.readOperand()]!;
          const cb159 = frame.environment.cells[r.readOperand()]!;
          if (!ca159.initialized || !cb159.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next159 = (ca159.value as number) / (cb159.value as number);
          if (ca159.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (ca159.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (ca159.tdz === true && !ca159.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          ca159.value = next159;
          ca159.initialized = true;
          break;
        }

        case 160: {
          // MOD_ACCUM_LOCAL：`first = first % second`，由 `*-locals; store-local` 融合而来。
          // 顺序必须与展开形态逐项一致：读两个槽（TDZ 检查）→ 计算（可能触发
          // 用户 valueOf）→ 检查 first 的 constant / fnNameBinding / tdz → 写回。
          const ca160 = frame.environment.cells[r.readOperand()]!;
          const cb160 = frame.environment.cells[r.readOperand()]!;
          if (!ca160.initialized || !cb160.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next160 = (ca160.value as number) % (cb160.value as number);
          if (ca160.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (ca160.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (ca160.tdz === true && !ca160.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          ca160.value = next160;
          ca160.initialized = true;
          break;
        }
        case 161: {
          // ADD_CONST_ACCUM_LOCAL：`slot = slot + constant`。顺序照搬
          // `load-local; ADD_CONST; store-local`：读槽（TDZ）→ 计算（可能触发
          // valueOf）→ constant / fnNameBinding / tdz → 写回。
          const ci161 = r.readOperand();
          const cell161 = frame.environment.cells[ci161]!;
          if (!cell161.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next161 =
            (cell161.value as number) +
            (module.constants[r.readOperand()] as number);
          if (cell161.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell161.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (cell161.tdz === true && !cell161.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          cell161.value = next161;
          cell161.initialized = true;
          break;
        }
        case 162: {
          const ci162 = r.readOperand();
          const cell162 = frame.environment.cells[ci162]!;
          if (!cell162.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next162 =
            (cell162.value as number) -
            (module.constants[r.readOperand()] as number);
          if (cell162.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell162.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (cell162.tdz === true && !cell162.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          cell162.value = next162;
          cell162.initialized = true;
          break;
        }
        case 163: {
          const ci163 = r.readOperand();
          const cell163 = frame.environment.cells[ci163]!;
          if (!cell163.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next163 =
            (cell163.value as number) *
            (module.constants[r.readOperand()] as number);
          if (cell163.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell163.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (cell163.tdz === true && !cell163.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          cell163.value = next163;
          cell163.initialized = true;
          break;
        }
        case 164: {
          const ci164 = r.readOperand();
          const cell164 = frame.environment.cells[ci164]!;
          if (!cell164.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next164 =
            (cell164.value as number) /
            (module.constants[r.readOperand()] as number);
          if (cell164.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell164.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (cell164.tdz === true && !cell164.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          cell164.value = next164;
          cell164.initialized = true;
          break;
        }
        case 165: {
          const ci165 = r.readOperand();
          const cell165 = frame.environment.cells[ci165]!;
          if (!cell165.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next165 =
            (cell165.value as number) %
            (module.constants[r.readOperand()] as number);
          if (cell165.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (cell165.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (cell165.tdz === true && !cell165.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          cell165.value = next165;
          cell165.initialized = true;
          break;
        }
        case 166: {
          // GET_PROP_LOCAL_CONST：从槽位读常量键属性。顺序照搬
          // `load-local; get-property-const`：读槽（TDZ）→ null/undefined →
          // 私有 mangled 成员校验 → Reflect.get（receiver 保留原始值）。
          const gpSlot166 = r.readOperand();
          const gpCell166 = frame.environment.cells[gpSlot166]!;
          if (!gpCell166.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          // 显式标注为 Value：否则 null/undefined 检查会把类型收窄成 `{}`，
          // 后面的键控读取过不了类型检查。
          const gpObj166: Value = gpCell166.value;
          const gpKey166 = module.constants[r.readOperand()] as PropertyKey;
          if (gpObj166 === null || gpObj166 === undefined) {
            throw new TypeError("cannot read property of " + gpObj166);
          }
          if (typeof gpKey166 === "string" && gpKey166.startsWith("__bvP")) {
            const o166 = Object(gpObj166);
            let owns166 = Object.prototype.hasOwnProperty.call(o166, gpKey166);
            let p166 = Object.getPrototypeOf(o166);
            while (!owns166 && p166 !== null) {
              owns166 = Object.prototype.hasOwnProperty.call(p166, gpKey166);
              p166 = Object.getPrototypeOf(p166);
            }
            if (!owns166) {
              const via166 = readPrivateElementFromBrand(
                frame.brand,
                gpObj166,
                gpKey166,
              );
              if (!via166.found) {
                throw new TypeError(
                  "Byteveil VM: cannot access private member on non-instance",
                );
              }
              stPush(frame, via166.value);
              break;
            }
            stPush(frame, getPrivateMember(gpObj166, gpKey166));
            break;
          }
          stPush(frame, gpObj166[gpKey166]);
          break;
        }
        case 167: {
          // ADD_ACCUM_LOCAL_INDEX：`target += base[index]`。顺序照搬展开：
          // 读三槽（TDZ）→ 属性读取（含 getter）→ 算术 → target 检查 → 写回。
          const t167 = frame.environment.cells[r.readOperand()]!;
          const b167 = frame.environment.cells[r.readOperand()]!;
          const i167 = frame.environment.cells[r.readOperand()]!;
          if (!t167.initialized || !b167.initialized || !i167.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next167 =
            (t167.value as number) +
            (readIndexValue(frame, b167.value, i167.value) as number);
          if (t167.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (t167.fnNameBinding === true) {
            if (frame.strict)
              throw new TypeError("Assignment to constant variable");
            break;
          }
          if (t167.tdz === true && !t167.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          t167.value = next167;
          t167.initialized = true;
          break;
        }
        case 168: {
          const t168 = frame.environment.cells[r.readOperand()]!;
          const b168 = frame.environment.cells[r.readOperand()]!;
          const i168 = frame.environment.cells[r.readOperand()]!;
          if (!t168.initialized || !b168.initialized || !i168.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next168 =
            (t168.value as number) -
            (readIndexValue(frame, b168.value, i168.value) as number);
          if (t168.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (t168.fnNameBinding === true) {
            if (frame.strict)
              throw new TypeError("Assignment to constant variable");
            break;
          }
          if (t168.tdz === true && !t168.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          t168.value = next168;
          t168.initialized = true;
          break;
        }
        case 169: {
          const t169 = frame.environment.cells[r.readOperand()]!;
          const b169 = frame.environment.cells[r.readOperand()]!;
          const i169 = frame.environment.cells[r.readOperand()]!;
          if (!t169.initialized || !b169.initialized || !i169.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next169 =
            (t169.value as number) *
            (readIndexValue(frame, b169.value, i169.value) as number);
          if (t169.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (t169.fnNameBinding === true) {
            if (frame.strict)
              throw new TypeError("Assignment to constant variable");
            break;
          }
          if (t169.tdz === true && !t169.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          t169.value = next169;
          t169.initialized = true;
          break;
        }
        case 170: {
          const t170 = frame.environment.cells[r.readOperand()]!;
          const b170 = frame.environment.cells[r.readOperand()]!;
          const i170 = frame.environment.cells[r.readOperand()]!;
          if (!t170.initialized || !b170.initialized || !i170.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next170 =
            (t170.value as number) /
            (readIndexValue(frame, b170.value, i170.value) as number);
          if (t170.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (t170.fnNameBinding === true) {
            if (frame.strict)
              throw new TypeError("Assignment to constant variable");
            break;
          }
          if (t170.tdz === true && !t170.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          t170.value = next170;
          t170.initialized = true;
          break;
        }
        case 171: {
          const t171 = frame.environment.cells[r.readOperand()]!;
          const b171 = frame.environment.cells[r.readOperand()]!;
          const i171 = frame.environment.cells[r.readOperand()]!;
          if (!t171.initialized || !b171.initialized || !i171.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const next171 =
            (t171.value as number) %
            (readIndexValue(frame, b171.value, i171.value) as number);
          if (t171.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (t171.fnNameBinding === true) {
            if (frame.strict)
              throw new TypeError("Assignment to constant variable");
            break;
          }
          if (t171.tdz === true && !t171.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          t171.value = next171;
          t171.initialized = true;
          break;
        }
        case 172: {
          // CMP_LT_LOCAL_PROP_SHORT：first < second[key] 为假时短跳转。
          const f172 = frame.environment.cells[r.readOperand()]!;
          const s172 = frame.environment.cells[r.readOperand()]!;
          const k172 = module.constants[r.readOperand()] as PropertyKey;
          const rel172 = (r.readU8() << 24) >> 24;
          if (!compareLocalProp(frame, f172, s172, k172, "<"))
            r.pos = r.pos + rel172;
          break;
        }
        case 173: {
          const f173 = frame.environment.cells[r.readOperand()]!;
          const s173 = frame.environment.cells[r.readOperand()]!;
          const k173 = module.constants[r.readOperand()] as PropertyKey;
          const target173 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!compareLocalProp(frame, f173, s173, k173, "<"))
            r.pos = target173;
          break;
        }
        case 174: {
          // CMP_GT_LOCAL_PROP_SHORT：first > second[key] 为假时短跳转。
          const f174 = frame.environment.cells[r.readOperand()]!;
          const s174 = frame.environment.cells[r.readOperand()]!;
          const k174 = module.constants[r.readOperand()] as PropertyKey;
          const rel174 = (r.readU8() << 24) >> 24;
          if (!compareLocalProp(frame, f174, s174, k174, ">"))
            r.pos = r.pos + rel174;
          break;
        }
        case 175: {
          const f175 = frame.environment.cells[r.readOperand()]!;
          const s175 = frame.environment.cells[r.readOperand()]!;
          const k175 = module.constants[r.readOperand()] as PropertyKey;
          const target175 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!compareLocalProp(frame, f175, s175, k175, ">"))
            r.pos = target175;
          break;
        }
        case 176: {
          // CMP_LE_LOCAL_PROP_SHORT：first <= second[key] 为假时短跳转。
          const f176 = frame.environment.cells[r.readOperand()]!;
          const s176 = frame.environment.cells[r.readOperand()]!;
          const k176 = module.constants[r.readOperand()] as PropertyKey;
          const rel176 = (r.readU8() << 24) >> 24;
          if (!compareLocalProp(frame, f176, s176, k176, "<="))
            r.pos = r.pos + rel176;
          break;
        }
        case 177: {
          const f177 = frame.environment.cells[r.readOperand()]!;
          const s177 = frame.environment.cells[r.readOperand()]!;
          const k177 = module.constants[r.readOperand()] as PropertyKey;
          const target177 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!compareLocalProp(frame, f177, s177, k177, "<="))
            r.pos = target177;
          break;
        }
        case 178: {
          // CMP_GE_LOCAL_PROP_SHORT：first >= second[key] 为假时短跳转。
          const f178 = frame.environment.cells[r.readOperand()]!;
          const s178 = frame.environment.cells[r.readOperand()]!;
          const k178 = module.constants[r.readOperand()] as PropertyKey;
          const rel178 = (r.readU8() << 24) >> 24;
          if (!compareLocalProp(frame, f178, s178, k178, ">="))
            r.pos = r.pos + rel178;
          break;
        }
        case 179: {
          const f179 = frame.environment.cells[r.readOperand()]!;
          const s179 = frame.environment.cells[r.readOperand()]!;
          const k179 = module.constants[r.readOperand()] as PropertyKey;
          const target179 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!compareLocalProp(frame, f179, s179, k179, ">="))
            r.pos = target179;
          break;
        }
        case 180: {
          // CMP_SEQ_LOCAL_PROP_SHORT：first === second[key] 为假时短跳转。
          const f180 = frame.environment.cells[r.readOperand()]!;
          const s180 = frame.environment.cells[r.readOperand()]!;
          const k180 = module.constants[r.readOperand()] as PropertyKey;
          const rel180 = (r.readU8() << 24) >> 24;
          if (!compareLocalProp(frame, f180, s180, k180, "==="))
            r.pos = r.pos + rel180;
          break;
        }
        case 181: {
          const f181 = frame.environment.cells[r.readOperand()]!;
          const s181 = frame.environment.cells[r.readOperand()]!;
          const k181 = module.constants[r.readOperand()] as PropertyKey;
          const target181 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!compareLocalProp(frame, f181, s181, k181, "==="))
            r.pos = target181;
          break;
        }
        case 182: {
          // CMP_SNE_LOCAL_PROP_SHORT：first !== second[key] 为假时短跳转。
          const f182 = frame.environment.cells[r.readOperand()]!;
          const s182 = frame.environment.cells[r.readOperand()]!;
          const k182 = module.constants[r.readOperand()] as PropertyKey;
          const rel182 = (r.readU8() << 24) >> 24;
          if (!compareLocalProp(frame, f182, s182, k182, "!=="))
            r.pos = r.pos + rel182;
          break;
        }
        case 183: {
          const f183 = frame.environment.cells[r.readOperand()]!;
          const s183 = frame.environment.cells[r.readOperand()]!;
          const k183 = module.constants[r.readOperand()] as PropertyKey;
          const target183 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!compareLocalProp(frame, f183, s183, k183, "!=="))
            r.pos = target183;
          break;
        }
        case 184: {
          // CMP_EQ_LOCAL_PROP_SHORT：first == second[key] 为假时短跳转。
          const f184 = frame.environment.cells[r.readOperand()]!;
          const s184 = frame.environment.cells[r.readOperand()]!;
          const k184 = module.constants[r.readOperand()] as PropertyKey;
          const rel184 = (r.readU8() << 24) >> 24;
          if (!compareLocalProp(frame, f184, s184, k184, "=="))
            r.pos = r.pos + rel184;
          break;
        }
        case 185: {
          const f185 = frame.environment.cells[r.readOperand()]!;
          const s185 = frame.environment.cells[r.readOperand()]!;
          const k185 = module.constants[r.readOperand()] as PropertyKey;
          const target185 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!compareLocalProp(frame, f185, s185, k185, "=="))
            r.pos = target185;
          break;
        }
        case 186: {
          // CMP_NE_LOCAL_PROP_SHORT：first != second[key] 为假时短跳转。
          const f186 = frame.environment.cells[r.readOperand()]!;
          const s186 = frame.environment.cells[r.readOperand()]!;
          const k186 = module.constants[r.readOperand()] as PropertyKey;
          const rel186 = (r.readU8() << 24) >> 24;
          if (!compareLocalProp(frame, f186, s186, k186, "!="))
            r.pos = r.pos + rel186;
          break;
        }
        case 187: {
          const f187 = frame.environment.cells[r.readOperand()]!;
          const s187 = frame.environment.cells[r.readOperand()]!;
          const k187 = module.constants[r.readOperand()] as PropertyKey;
          const target187 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!compareLocalProp(frame, f187, s187, k187, "!="))
            r.pos = target187;
          break;
        }
        case 42: {
          // await：交付待等待的值，恢复后把结果压栈。
          const av = stPop(frame);
          vm.site = RESUME_VALUE;
          vm.suspValue = av;
          return false;
        }
        case 61: {
          // yield：交付 {type:"yield"} 标记，恢复后把 sent 值压栈。
          const yv = stPop(frame);
          vm.site = RESUME_VALUE;
          vm.suspValue = { type: "yield", value: yv };
          return false;
        }
        case 95: {
          const a95 = r.readOperand();
          const b95 = r.readOperand();
          const ca95 = frame.environment.cells[a95]!;
          const cb95 = frame.environment.cells[b95]!;
          if (!ca95.initialized || !cb95.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          stPush2(frame, ca95.value, cb95.value);
          break;
        }
        case 5: {
          const ni5 = r.readOperand();
          const gname5 = module.constants[ni5];
          if (typeof gname5 !== "string") {
            throw new Error("invalid global name index");
          }
          const lex5 = lookupGlobalLex(vm.rt);
          if (lex5 !== undefined) {
            const cell5 = lex5.get(gname5);
            if (cell5 !== undefined) {
              if (!cell5.initialized) {
                throw new ReferenceError(
                  "Byteveil VM: cannot access binding before initialization",
                );
              }
              stPush(frame, cell5.value);
              break;
            }
          }
          if (vm.rt.nameToFunc && Object.hasOwn(vm.rt.nameToFunc, gname5)) {
            const fid5 = vm.rt.nameToFunc[gname5]!;
            stPush(
              frame,
              vm.rt.getGlobalFunction(
                fid5,
                // fid 0 是模块入口本身：它的句柄按 (fid, undefined) 缓存，
                // 环境由入口帧自己持有，不再从调用帧借用。
                fid5 === 0 ? undefined : frame.environment,
              ),
            );
          } else if (gname5 in vm.rt.globals) {
            stPush(frame, Reflect.get(vm.rt.globals, gname5));
          } else {
            const lx5 = readHostLexical(gname5);
            if (lx5 === LEXICAL_NOT_FOUND) {
              throw new ReferenceError(gname5 + " is not defined");
            }
            stPush(frame, lx5 as Value);
          }
          break;
        }
        case 20: {
          // CALL：调用句柄 / 宿主函数。原先走 OP_HANDLERS 表，而那张表的调用点
          // 是极端多态的（一百来个处理器共用一个 `handler(vm)` 调用点），V8 无
          // 法内联，每次调用还要写回 vm.frame / vm.r / vm.frames 三个字段。
          // CALL 与 RETURN 递归场景里占指令数的一半以上，内联后 fib 快约 10%。
          const argc20 = r.readOperand();
          const argv20 = stTakeTop(frame, argc20);
          const callee20 = stPop(frame);
          const thisArg20 = stPop(frame);
          if (isHandle(callee20)) {
            // 同上：一次读出 metadata 与 flags，按位判定生成器 / 异步 / 严格。
            const fnMeta20 = module.functions[callee20.functionId];
            const flags20 = fnMeta20 !== undefined ? fnMeta20.flags : 0;
            if ((flags20 & 4) !== 0) {
              stPush(
                frame,
                makeGeneratorObject(
                  vm.rt,
                  callee20.functionId,
                  callee20.environment,
                  thisArg20,
                  argv20,
                  callee20.brand,
                  callee20,
                  callee20.home,
                ),
              );
            } else if ((flags20 & 1) !== 0) {
              stPush(
                frame,
                vm.rt.spawn(
                  callee20.functionId,
                  argv20,
                  thisArg20,
                  callee20.environment,
                  callee20.home,
                  undefined,
                  callee20.brand,
                  callee20,
                ),
              );
            } else {
              const isStrict20 = (flags20 & 2) !== 0;
              const t20 =
                isStrict20 &&
                (thisArg20 === globalThis || thisArg20 === vm.rt.globals)
                  ? undefined
                  : !isStrict20 && thisArg20 === undefined
                    ? vm.rt.globals
                    : thisArg20;
              pushFrame(
                frames,
                module,
                callee20.functionId,
                t20,
                argv20,
                callee20.environment,
                callee20.home,
                undefined,
                undefined,
                undefined,
                callee20.brand,
                callee20,
              );
            }
          } else {
            assertNoDynamicCode(callee20);
            stPush(frame, callHost(callee20, thisArg20, argv20));
          }
          break;
        }
        case 21: {
          // RETURN：弹出返回值、退帧、把结果压回调用方；没有调用方时结束 VM。
          let rv21;
          if (frame.derived) {
            const exp21 = frame.sp > 0 ? stPop(frame) : undefined;
            if (exp21 === undefined) {
              if (frame.constructResult === undefined) {
                throw new ReferenceError(
                  "Byteveil VM: must call super() before returning from a derived constructor",
                );
              }
              rv21 = frame.constructResult;
            } else if (
              exp21 === null ||
              (typeof exp21 !== "object" && typeof exp21 !== "function")
            ) {
              // 不在此处抛错（会被构造器体内的 try/catch 误捕获），交由构造边界处理。
              rv21 = makeDerivedReturn();
            } else {
              rv21 = exp21;
            }
          } else {
            const exp21 = frame.sp > 0 ? stPop(frame) : undefined;
            // 基构造器显式返回对象时用它覆盖新实例；返回原始值则仍用实例。
            rv21 =
              exp21 !== null &&
              (typeof exp21 === "object" || typeof exp21 === "function")
                ? exp21
                : frame.constructResult !== undefined
                  ? frame.constructResult
                  : exp21;
          }
          const finishedFrame = frame;
          frames.length--;
          const resuming =
            frames.length > 0 ? frames[frames.length - 1]! : undefined;
          // 二次 super()：父构造器已经执行完，现在回到（或退出）调用方再抛
          // ReferenceError —— BindThisValue 在构造之后才失败，且必须能被派生
          // 构造器体内的 try/catch 捕获。这里不把返回值压回调用方：抛错路径上
          // 调用方栈必须是干净的，异常处理只会压入错误对象本身。
          if (resuming !== undefined) throwPendingSuperErrorIfAny(resuming);
          throwPendingSuperErrorIfAny(finishedFrame);
          if (resuming !== undefined) stPush(resuming, rv21);
          // 派生构造器以非 undefined 原始值完成：在构造边界抛 TypeError。
          // 此处已退出构造器帧，故不会被构造器体内的 try/catch 捕获。
          if (finishedFrame.isConstruct === true && isDerivedReturn(rv21)) {
            throw new TypeError(
              "Byteveil VM: derived constructor may only return an object or undefined",
            );
          }
          if (resuming !== undefined) {
            // 超类构造器帧返回时把实例回写到派生构造器帧：这才是 BindThisValue。
            applySuperCallBind(finishedFrame, resuming, rv21);
          } else {
            vm.returnValue = rv21;
            return true;
          }
          break;
        }
        case 190: {
          // PAUSE：生成器 body 起点。创建生成器对象时驱动只执行参数初始化
          // （prologue），到这里挂起；首次 next() 由新驱动从下一条指令继续。
          vm.site = RESUME_NONE;
          vm.suspValue = undefined;
          return false;
        }
        default: {
          vm.frame = frame;
          vm.r = r;
          vm.frames = frames;
          vm.returnValue = undefined;
          const handler = OP_HANDLERS[op];
          if (handler !== undefined) {
            if (handler(vm) === "return") return true;
          } else {
            // 未内联在核心 switch 的特性 Opcode 交给可选处理器（按需组合运行时）。
            const fh = vm.rt.featureHandlers?.[op];
            if (fh !== undefined) {
              const ctx = vm.featureCtx ?? createFeatureCtx(vm);
              ctx.frame = frame;
              ctx.reader = r;
              if (fh(ctx) === "suspend") return false;
              break;
            }
            throw new Error("invalid opcode: " + op);
          }
          break;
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
            completedErr =
              foldDisposeErrors(vm.rt.globals, err, pending) ?? err;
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
  return true;
}

/**
 * 生成器 / 异步函数的执行入口：把 step 的挂起交付给调用方，把恢复值送回 step。
 * 外部协议（.next / .throw / .return 与 yield 标记）完全由生成器对象包装层处理，
 * 这里只做「挂起 ⇄ 恢复」的搬运。
 */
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
  const vm = createExecState(
    rt,
    functionId,
    args,
    thisValue,
    captured,
    home,
    newTarget,
    startOverride,
    endOverride,
    existingFrames,
    brand,
    callee,
  );
  for (;;) {
    if (step(vm)) return vm.returnValue;
    let resumed: Value;
    try {
      resumed = yield vm.suspValue;
    } catch (err) {
      // await 被拒绝（stepTask 用 gen.throw 送入）与 yield 处的 throw 完成
      // 都从这里回到挂起点。
      vm.hasResume = true;
      vm.resumeIsThrow = true;
      vm.resumeValue = err;
      continue;
    }
    vm.hasResume = true;
    vm.resumeIsThrow = false;
    vm.resumeValue = resumed;
  }
}

/** 同步入口：一次 step 必须跑完，出现挂起即内部一致性错误。 */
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
  const vm = createExecState(
    rt,
    functionId,
    args,
    thisValue,
    captured,
    home,
    newTarget,
    startOverride,
    endOverride,
    existingFrames,
    brand,
    callee,
  );
  if (!step(vm)) syncSuspend();
  return vm.returnValue;
}

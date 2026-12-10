/* eslint-disable @typescript-eslint/no-this-alias, @typescript-eslint/no-unsafe-function-type, eqeqeq, prefer-rest-params */
/**
 * 字节码运行时：帧执行、调用、调度与实例创建。
 */

import { decode } from "../../backend/bytecode/decoder.js";
import { decodeBase64 } from "../../backend/bytecode/base64.js";
import { BytecodeReader } from "../../backend/bytecode/reader.js";
import type { BytecodeModule } from "../../backend/bytecode/container.js";
import type { EnvironmentRecord } from "../frame.js";
import type {
  CreateRuntimeOptions,
  FunctionHandle,
  ImportFn,
  OpcodeHandler,
  RuntimeHandle,
  Task,
  Value,
  VMFrame,
} from "./types.js";
import { CLASS_META } from "./types.js";
import {
  ReturnSignal,
  isDerivedReturn,
  makeDerivedReturn,
} from "./completion.js";

export type { CreateRuntimeOptions, ImportFn, RuntimeHandle } from "./types.js";

/** 宿主全局词法绑定不存在时的哨兵值。 */
const LEXICAL_NOT_FOUND: unique symbol = Symbol("byteveil.lexicalNotFound");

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
import {
  NO_NAME,
  addBrand,
  callHost,
  checkStrictEval,
  copyArgs,
  findHandler,
  isAsync,
  isClassHandle,
  isGenerator,
  isHandle,
  forInKeys,
  getPrivateMember,
  makeArgumentsObject,
  resolveCell,
  toNumeric,
  toPropertyKey,
} from "./helpers.js";

function makeGeneratorObject(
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
    frames.push = Array.prototype.push;
    frames.pop = Array.prototype.pop;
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
  // 异步生成器：返回 async 迭代器（next/return/throw 返回 Promise，自身为
  // Symbol.asyncIterator）。支持内层 await：驱动时遇 await 标记则等待 settle 后恢复。
  if (isAsync(rt.module, fid)) {
    async function asyncStep(type: "next" | "return" | "throw", value: Value) {
      if (done) {
        return { value: undefined, done: true };
      }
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
      const isSuspend = (v: Value): boolean => {
        const t = v && (v as { type?: string }).type;
        return t === "yield" || t === "yield-star";
      };
      while (!res.done && !isSuspend(res.value)) {
        const resolved: Value = await res.value;
        res = gen.next(resolved);
      }
      if (res.done) {
        done = true;
        return { value: res.value, done: true };
      }
      const marker = res.value as { type?: string; value?: Value };
      if (marker.type === "yield-star") return marker.value;
      return { value: marker.value, done: false };
    }
    const ait = {
      next: function (v: Value) {
        return asyncStep("next", v);
      },
      return: function (v: Value) {
        return asyncStep("return", v);
      },
      throw: function (v: Value) {
        return asyncStep("throw", v);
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

function pushFrame(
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
  const cells = new Array(fn.localCount);
  for (let i = 0; i < fn.localCount; i++) {
    // 用 defineProperty 而非下标赋值：避免触发 Object.prototype 上用户安装的
    // 同名 setter（如 arguments-object 测试在 Object.prototype[0] 上装 setter），
    // 否则 VM 内部数组赋值会递归调用用户函数并栈溢出。
    Object.defineProperty(cells, String(i), {
      value: { value: undefined, initialized: false },
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  for (let j = 0; j < fn.paramCount; j++) {
    cells[j]!.value = argv[j];
    cells[j]!.initialized = true;
  }
  const dynamicHome = home as { __byteveilDynamicHome?: unknown } | undefined;
  const actualHome =
    typeof home === "function" && dynamicHome?.__byteveilDynamicHome === true
      ? (home as unknown as (thisArg: Value) => Value)(thisArg)
      : home;
  const reader = new BytecodeReader(
    module.code,
    fn.codeOffset + (startOverride || 0),
    fn.codeOffset + (endOverride || fn.codeLength),
  );
  reader.operandWidth = module.operandWidth;
  frames.push({
    reader,
    environment: { parent: captured, cells: cells },
    stack: (function () {
      const s = [] as Value[];
      Object.setPrototypeOf(s, null);
      s.length = 0;
      s.push = Array.prototype.push;
      s.pop = Array.prototype.pop;
      s.slice = Array.prototype.slice;
      s.splice = Array.prototype.splice;
      s.indexOf = Array.prototype.indexOf;
      s.shift = Array.prototype.shift;
      s.unshift = Array.prototype.unshift;
      return s;
    })(),
    thisValue: thisArg,
    args: argv,
    constructResult: undefined,
    functionId: fid,
    homeObject: actualHome,
    newTarget: newTarget,
    isArrow: (fn.flags & 8) !== 0,
    derived: (fn.flags & 16) !== 0,
    strict: (fn.flags & 2) !== 0,
    brand: brand !== undefined ? brand : captured,
    callee: callee,
    disposeErrors: undefined,
  });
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

function* run(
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
    frames.push = Array.prototype.push;
    frames.pop = Array.prototype.pop;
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
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    const r = frame.reader;
    // 生成器 prologue 暂停：reader 恰好到达 pauseAt（body 起点）时暂停。
    // 必须用精确相等而非 >=：解构参数会在 body 起点之后追加异常清理/
    // 续接块，用 >= 会在尚未执行完 prologue 时就提前暂停。
    if (frame.pauseAt !== undefined && r.pos === frame.pauseAt) {
      return;
    }
    if (r.remaining() === 0) {
      frames.pop();
      const ev =
        frame.constructResult !== undefined ? frame.constructResult : undefined;
      if (frames.length > 0) {
        frames[frames.length - 1]!.stack.push(ev);
      } else {
        return ev;
      }
      continue;
    }
    const op = r.readU8();
    try {
      switch (op) {
        case 0:
          break;
        case 1: {
          const idx = r.readOperand();
          if (idx >= module.constants.length) {
            throw new Error("constant index out of range");
          }
          frame.stack.push(module.constants[idx]);
          break;
        }
        case 2:
          frame.stack.push(undefined);
          break;
        case 3: {
          const s3 = r.readOperand();
          const c3 = resolveCell(frame, 0, s3);
          if (!c3.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          frame.stack.push(c3.value);
          break;
        }
        case 4: {
          const s4 = r.readOperand();
          const c4 = resolveCell(frame, 0, s4);
          if (c4.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          // 命名函数表达式名称绑定：严格模式抛 TypeError，非严格静默忽略。
          if (c4.fnNameBinding === true) {
            const v4 = frame.stack.pop();
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            void v4;
            break;
          }
          // TDZ：对 let/const/class 绑定赋值时，若尚未初始化则抛 ReferenceError。
          if (c4.tdz === true && !c4.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          c4.value = frame.stack.pop();
          c4.initialized = true;
          break;
        }
        case 5: {
          const ni = r.readOperand();
          const gname = module.constants[ni];
          if (typeof gname !== "string") {
            throw new Error("invalid global name index");
          }
          if (rt.nameToFunc && Object.hasOwn(rt.nameToFunc, gname)) {
            const fid5 = rt.nameToFunc[gname]!;
            frame.stack.push(
              rt.makeFunction(fid5, rt.funcEnvByFid[fid5] ?? frame.environment),
            );
          } else if (gname in rt.globals) {
            frame.stack.push(Reflect.get(rt.globals, gname));
          } else {
            // 宿主脚本（如 Test262 harness）的顶层 let / const 不在全局对象上，
            // 只在 realm 的全局词法环境里，用间接 eval 读取。
            const lx5 = readHostLexical(gname);
            if (lx5 === LEXICAL_NOT_FOUND) {
              throw new ReferenceError(gname + " is not defined");
            }
            frame.stack.push(lx5 as Value);
          }
          break;
        }
        case 118: {
          // SET_GLOBAL_VAR：全局代码的顶层 var / 函数绑定写入同步到全局属性。
          const n118 = module.constants[r.readOperand()];
          if (typeof n118 !== "string") {
            throw new Error("invalid global name index");
          }
          Reflect.set(rt.globals, n118, frame.stack.pop());
          break;
        }
        case 117: {
          // DECLARE_GLOBAL_VAR：全局代码的顶层 var / 函数声明。
          // 不存在时创建不可配置、可写、可枚举的属性；已存在且可配置时收紧为不可配置。
          const n117 = module.constants[r.readOperand()];
          if (typeof n117 !== "string") {
            throw new Error("invalid global name index");
          }
          const desc117 = Object.getOwnPropertyDescriptor(rt.globals, n117);
          if (desc117 === undefined) {
            if (!Object.isExtensible(rt.globals)) {
              throw new TypeError(
                "Cannot declare global property on a non-extensible object",
              );
            }
            Object.defineProperty(rt.globals, n117, {
              value: undefined,
              writable: true,
              enumerable: true,
              configurable: false,
            });
          } else if (desc117.configurable === true) {
            // 保留既有值与可写 / 可枚举性，仅把属性收紧为不可配置。
            Object.defineProperty(rt.globals, n117, { configurable: false });
          }
          break;
        }
        case 77: {
          const tn = frame.stack.pop();
          if (rt.nameToFunc && Object.hasOwn(rt.nameToFunc, tn)) {
            frame.stack.push("function");
          } else if (tn in rt.globals) {
            frame.stack.push(typeof Reflect.get(rt.globals, tn));
          } else {
            const lx77 = readHostLexical(String(tn));
            frame.stack.push(
              lx77 === LEXICAL_NOT_FOUND ? "undefined" : typeof lx77,
            );
          }
          break;
        }
        case 80: {
          frame.stack.push(rt.__byteveilDynamicHome);
          break;
        }
        case 88:
          frame.stack.push(toPropertyKey(frame.stack.pop()));
          break;
        case 89: {
          // DEFINE_FIELD：CreateDataProperty（数组元素、对象字面量属性、类字段）。
          // 普通字面量也会发射，因此留在核心；`__proto__:` 不走这里。
          const fv89 = frame.stack.pop();
          const fk89 = frame.stack.pop();
          const fo89 = frame.stack.pop();
          Object.defineProperty(fo89 as object, fk89 as PropertyKey, {
            value: fv89,
            writable: true,
            enumerable: true,
            configurable: true,
          });
          break;
        }
        case 119: {
          // SET_PROTO_LITERAL：对象字面量 `__proto__: v`。只有对象或 null 才设置
          // 原型，其他原始值被忽略（也不创建同名自有属性）。
          const pv119 = frame.stack.pop();
          const po119 = frame.stack.pop();
          if (
            pv119 === null ||
            typeof pv119 === "object" ||
            typeof pv119 === "function"
          ) {
            Object.setPrototypeOf(po119 as object, pv119 as object | null);
          }
          break;
        }
        case 93: {
          // COPY_LOCAL：target = source（由优化器折叠 load-local + store-local 而来）。
          // 必须保留 store-local 的写保护语义：const / using 等不可变绑定被赋值时
          // 抛 TypeError，否则优化会绕过运行时的常量检查。
          const src = r.readOperand();
          const dst = r.readOperand();
          const srcCell = resolveCell(frame, 0, src);
          if (!srcCell.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          const dstCell = resolveCell(frame, 0, dst);
          if (dstCell.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          if (dstCell.fnNameBinding === true) {
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            break;
          }
          if (dstCell.tdz === true && !dstCell.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          dstCell.value = srcCell.value;
          dstCell.initialized = true;
          break;
        }
        case 94: {
          // GET_PROP_CONST：以常量键取属性。
          const idx94 = r.readOperand();
          const key94 = module.constants[idx94] as PropertyKey;
          const obj94 = frame.stack.pop();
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
            frame.stack.push(getPrivateMember(obj94, key94));
            break;
          }
          // receiver 保留原始值：原始值属性访问的 getter 中 this 仍是原始值。
          frame.stack.push(Reflect.get(Object(obj94), key94, obj94));
          break;
        }
        case 95: {
          // LOAD_LOCAL2：一次读取两个槽位压栈。
          const a95 = r.readOperand();
          const b95 = r.readOperand();
          const ca95 = resolveCell(frame, 0, a95);
          const cb95 = resolveCell(frame, 0, b95);
          if (!ca95.initialized || !cb95.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          frame.stack.push(ca95.value, cb95.value);
          break;
        }
        case 84: {
          const cr84 = frame.stack.pop();
          frame.constructResult = cr84;
          if (frame.derived && frame.brand !== undefined) {
            addBrand(cr84, frame.brand);
          }
          break;
        }
        case 85: {
          const csargs = frame.stack.pop();
          const csfn = frame.stack.pop();
          frame.stack.push(
            Reflect.construct(csfn, csargs, frame.newTarget || csfn),
          );
          break;
        }
        case 6: {
          const k6 = frame.stack.pop();
          const o6 = frame.stack.pop();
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
            frame.stack.push(getPrivateMember(o6, k6));
            break;
          }
          frame.stack.push(Reflect.get(Object(o6), k6, o6));
          break;
        }
        case 7: {
          const v7 = frame.stack.pop();
          const k7 = frame.stack.pop();
          const o7 = frame.stack.pop();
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
          if (!Reflect.set(Object(o7), k7, v7) && frame.strict) {
            throw new TypeError(
              "Cannot assign to read only property " +
                String(k7) +
                " of " +
                typeof o7,
            );
          }
          break;
        }
        case 8:
          frame.stack.push(frame.stack[frame.stack.length - 1]);
          break;
        case 9:
          frame.stack.pop();
          break;
        case 10: {
          const r10 = frame.stack.pop();
          const l10 = frame.stack.pop();
          frame.stack.push(l10 + r10);
          break;
        }
        case 11: {
          const r11 = frame.stack.pop();
          const l11 = frame.stack.pop();
          frame.stack.push(l11 - r11);
          break;
        }
        case 12: {
          const r12 = frame.stack.pop();
          const l12 = frame.stack.pop();
          frame.stack.push(l12 * r12);
          break;
        }
        case 13: {
          const r13 = frame.stack.pop();
          const l13 = frame.stack.pop();
          frame.stack.push(l13 / r13);
          break;
        }
        case 14: {
          const r14 = frame.stack.pop();
          const l14 = frame.stack.pop();
          frame.stack.push(l14 === r14);
          break;
        }
        case 15: {
          const r15 = frame.stack.pop();
          const l15 = frame.stack.pop();
          frame.stack.push(l15 < r15);
          break;
        }
        case 16:
          frame.stack.push(!frame.stack.pop());
          break;
        case 17:
          frame.stack.push(-frame.stack.pop());
          break;
        case 18: {
          const t18 = module.targetWidth === 2 ? r.readU16() : r.readU32();
          r.pos = t18;
          break;
        }
        case 19: {
          const t19 = module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!frame.stack.pop()) {
            r.pos = t19;
          }
          break;
        }
        case 96: {
          // JUMP_SHORT：i8 相对操作数结束位置。
          const rel96 = (r.readU8() << 24) >> 24;
          r.pos = r.pos + rel96;
          break;
        }
        case 97: {
          const rel97 = (r.readU8() << 24) >> 24;
          if (!frame.stack.pop()) {
            r.pos = r.pos + rel97;
          }
          break;
        }
        case 99: {
          // MAKE_CONST：把局部槽标记为不可变绑定。
          resolveCell(frame, 0, r.readOperand()).constant = true;
          break;
        }
        case 103: {
          // REFRESH_BINDING：为 let/const 循环变量换一个新 Cell，并让当前帧
          // 指向一张新的环境记录；此前创建的闭包仍持有旧记录，从而各自捕获
          // 本轮迭代的绑定值（for-of / for-in 的 per-iteration binding）。
          const idx = r.readOperand();
          const oldEnv = frame.environment;
          const oldCells = oldEnv.cells;
          const oldCell = oldCells[idx];
          const newCells = oldCells.slice();
          // 同 pushFrame：避免触发 Object.prototype 上的用户 setter。
          Object.defineProperty(newCells, String(idx), {
            value: {
              value: oldCell ? oldCell.value : undefined,
              initialized: oldCell ? oldCell.initialized : false,
              constant: oldCell?.constant,
              tdz: oldCell?.tdz,
              fnNameBinding: oldCell?.fnNameBinding,
            },
            writable: true,
            enumerable: true,
            configurable: true,
          });
          frame.environment = { parent: oldEnv.parent, cells: newCells };
          break;
        }
        case 104: {
          // MARK_TDZ：把绑定标记为 let/const/class，初始化前读写抛 ReferenceError。
          resolveCell(frame, 0, r.readOperand()).tdz = true;
          break;
        }
        case 105: {
          // INIT_BINDING：声明初始化，写入并清除 TDZ。
          const c105 = resolveCell(frame, 0, r.readOperand());
          c105.value = frame.stack.pop();
          c105.initialized = true;
          break;
        }
        case 20: {
          const argc = r.readOperand();
          const argv = frame.stack.splice(frame.stack.length - argc, argc);
          const callee = frame.stack.pop();
          const thisArg = frame.stack.pop();
          if (isHandle(callee)) {
            if (isGenerator(module, callee.functionId)) {
              frame.stack.push(
                makeGeneratorObject(
                  rt,
                  callee.functionId,
                  callee.environment,
                  thisArg,
                  argv,
                  callee.brand,
                  callee,
                  callee.home,
                ),
              );
            } else if (isAsync(module, callee.functionId)) {
              frame.stack.push(
                rt.spawn(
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
              const fnMeta = module.functions[callee.functionId];
              const isStrict = fnMeta ? (fnMeta.flags & 2) !== 0 : false;
              const t20 =
                isStrict && (thisArg === globalThis || thisArg === rt.globals)
                  ? undefined
                  : !isStrict && thisArg === undefined
                    ? rt.globals
                    : thisArg;
              pushFrame(
                frames,
                module,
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
            const fnMeta20 = module.functions[frame.functionId];
            const isStrict20 = fnMeta20 ? (fnMeta20.flags & 2) !== 0 : false;
            if (
              isStrict20 &&
              callee === (rt.globals as Record<string, unknown>).eval &&
              typeof argv[0] === "string"
            ) {
              checkStrictEval(argv[0]);
            }
            frame.stack.push(callHost(callee, thisArg, argv));
          }
          break;
        }
        case 21: {
          let rv;
          if (frame.derived) {
            const exp = frame.stack.length > 0 ? frame.stack.pop() : undefined;
            if (exp === undefined) {
              if (frame.constructResult === undefined) {
                throw new ReferenceError(
                  "Byteveil VM: must call super() before returning from a derived constructor",
                );
              }
              rv = frame.constructResult;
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
            const exp = frame.stack.length > 0 ? frame.stack.pop() : undefined;
            // 基构造器显式返回对象时用它覆盖新实例；返回原始值则仍用实例。
            rv =
              exp !== null &&
              (typeof exp === "object" || typeof exp === "function")
                ? exp
                : frame.constructResult !== undefined
                  ? frame.constructResult
                  : exp;
          }
          frames.pop();
          // 派生构造器以非 undefined 原始值完成：在构造边界抛 TypeError。
          // 此处已退出构造器帧，故不会被构造器体内的 try/catch 捕获。
          if (frame.isConstruct === true && isDerivedReturn(rv)) {
            throw new TypeError(
              "Byteveil VM: derived constructor may only return an object or undefined",
            );
          }
          if (frames.length > 0) {
            const parent = frames[frames.length - 1]!;
            parent.stack.push(rv);
            // 超类构造器帧返回时，把其实例回写到父帧（派生构造器）的
            // constructResult，避免在父帧无显式返回值时误判"未调用 super()"，
            // 以及避免 super 属性访问误判"super() 尚未调用"。
            // 普通函数在 super() 之前设置的 constructResult 会被 SUPER_CALL 重设，
            // 故只在 constructResult 仍为 undefined 时回写是安全的。
            if (parent.derived && parent.constructResult === undefined) {
              parent.constructResult = rv;
            }
          } else {
            return rv;
          }
          break;
        }
        case 22:
          throw frame.stack.pop();
        case 23:
          return undefined;
        case 24: {
          const r24 = frame.stack.pop();
          const l24 = frame.stack.pop();
          frame.stack.push(l24 % r24);
          break;
        }
        case 59: {
          const r59 = frame.stack.pop();
          const l59 = frame.stack.pop();
          frame.stack.push(l59 ** r59);
          break;
        }
        case 25: {
          const r25 = frame.stack.pop();
          const l25 = frame.stack.pop();
          frame.stack.push(l25 !== r25);
          break;
        }
        case 26: {
          const r26 = frame.stack.pop();
          const l26 = frame.stack.pop();
          frame.stack.push(l26 == r26);
          break;
        }
        case 27: {
          const r27 = frame.stack.pop();
          const l27 = frame.stack.pop();
          frame.stack.push(l27 != r27);
          break;
        }
        case 28: {
          const r28 = frame.stack.pop();
          const l28 = frame.stack.pop();
          frame.stack.push(l28 > r28);
          break;
        }
        case 29: {
          const r29 = frame.stack.pop();
          const l29 = frame.stack.pop();
          frame.stack.push(l29 <= r29);
          break;
        }
        case 30: {
          const r30 = frame.stack.pop();
          const l30 = frame.stack.pop();
          frame.stack.push(l30 >= r30);
          break;
        }
        case 31:
          frame.stack.push(frame.thisValue);
          break;
        case 32:
          frame.stack.push({});
          break;
        case 33: {
          const alen = r.readOperand();
          frame.stack.push(new Array(alen));
          break;
        }
        case 34:
          frame.stack.push(typeof frame.stack.pop());
          break;
        case 35:
          frame.stack.pop();
          frame.stack.push(undefined);
          break;
        case 36: {
          const d36 = r.readOperand();
          const s36 = r.readOperand();
          const c36 = resolveCell(frame, d36, s36);
          if (!c36.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          frame.stack.push(c36.value);
          break;
        }
        case 37: {
          const d37 = r.readOperand();
          const s37 = r.readOperand();
          const c37 = resolveCell(frame, d37, s37);
          if (c37.constant === true) {
            throw new TypeError("Assignment to constant variable");
          }
          // 命名函数表达式名称绑定：严格模式抛 TypeError，非严格静默忽略。
          if (c37.fnNameBinding === true) {
            const v37 = frame.stack.pop();
            if (frame.strict) {
              throw new TypeError("Assignment to constant variable");
            }
            void v37;
            break;
          }
          if (c37.tdz === true && !c37.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          c37.value = frame.stack.pop();
          c37.initialized = true;
          break;
        }
        case 38: {
          const f38 = r.readOperand();
          const isArrow38 = (module.functions[f38]!.flags & 8) !== 0;
          rt.funcEnvByFid[f38] = frame.environment;
          frame.stack.push(
            rt.makeFunction(
              f38,
              frame.environment,
              isArrow38 ? frame.homeObject : undefined,
              frame.brand,
            ),
          );
          break;
        }
        case 39: {
          const rs = r.readOperand();
          frame.stack.push(frame.args.slice(rs));
          break;
        }
        case 41: {
          const cc = r.readOperand();
          const cargs = frame.stack.splice(frame.stack.length - cc, cc);
          const ccallee = frame.stack.pop();
          if (isClassHandle(ccallee)) {
            const cmeta = ccallee[CLASS_META];
            const inst = Object.create(ccallee.prototype);
            const home = Object.getPrototypeOf(ccallee.prototype);
            if (cmeta.ctor !== NO_NAME) {
              if (isAsync(module, cmeta.ctor)) {
                frame.stack.push(
                  rt.spawn(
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
                  frames,
                  module,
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
                const ctorFrame = frames[frames.length - 1]!;
                ctorFrame.isConstruct = true;
                ctorFrame.constructResult =
                  (module.functions[cmeta.ctor]!.flags & 16) !== 0
                    ? undefined
                    : inst;
              }
            } else if (cmeta.superCtor !== undefined) {
              const sp = cmeta.superCtor;
              if (isClassHandle(sp) && sp[CLASS_META].ctor !== NO_NAME) {
                const spmeta = sp[CLASS_META];
                const sphome = Object.getPrototypeOf(sp.prototype);
                const sres = rt.callSync(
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
                frame.stack.push(sresObj);
              } else {
                const nativeRes = Reflect.construct(
                  sp as Function,
                  cargs,
                  ccallee as unknown as Function,
                );
                addBrand(nativeRes, ccallee.prototype);
                frame.stack.push(nativeRes);
              }
            } else {
              addBrand(inst, ccallee.prototype);
              frame.stack.push(inst);
            }
          } else if (typeof ccallee === "function") {
            // 生成器 / 异步函数不可作为构造器：new g() 抛 TypeError。
            if (
              isHandle(ccallee) &&
              (isGenerator(module, ccallee.functionId) ||
                isAsync(module, ccallee.functionId))
            ) {
              throw new TypeError("Byteveil VM: function is not a constructor");
            }
            frame.stack.push(Reflect.construct(ccallee, cargs));
          } else {
            throw new TypeError(
              "Byteveil VM: construct target is not constructible",
            );
          }
          break;
        }
        case 42: {
          const av = frame.stack.pop();
          const ar = yield av;
          if (ar instanceof ReturnSignal) throw ar;
          frame.stack.push(ar);
          break;
        }
        case 72:
          frame.stack.push(frame.newTarget);
          break;
        case 75:
          frame.stack.push(rt.importMeta);
          break;
        case 76: {
          const a76 = r.readOperand();
          const v76 = frame.stack.splice(frame.stack.length - a76, a76);
          frame.stack.push(rt.importFn(v76[0], v76[1]));
          break;
        }
        case 73: {
          const scargc = r.readOperand();
          const scargv = frame.stack.splice(
            frame.stack.length - scargc,
            scargc,
          );
          const sccallee = frame.stack.pop();
          const scthis = frame.stack.pop();
          // SuperCall 在构造父类之后才检查 this 是否已初始化（重复 super()
          // 或经箭头函数晚调用）：父构造仍会被调用，随后抛 ReferenceError。
          const thisWasInitialized = frame.constructResult !== undefined;
          if (
            isClassHandle(sccallee) &&
            sccallee[CLASS_META].ctor !== NO_NAME
          ) {
            const smeta = sccallee[CLASS_META];
            const schome = Object.getPrototypeOf(sccallee.prototype);
            const scmeta = module.functions[smeta.ctor];
            pushFrame(
              frames,
              module,
              smeta.ctor,
              scthis,
              scargv,
              smeta.ctorEnv,
              schome,
              frame.newTarget,
              undefined,
              undefined,
              sccallee.prototype,
              sccallee,
            );
            frames[frames.length - 1]!.constructResult =
              (scmeta!.flags & 16) !== 0 ? undefined : scthis;
          } else if (typeof sccallee === "function") {
            const scres = Reflect.construct(
              sccallee,
              scargv,
              frame.newTarget || sccallee,
            );
            frame.thisValue = scres;
            frame.constructResult = scres;
            frame.stack.push(scres);
          } else {
            frame.stack.push(callHost(sccallee, scthis, scargv));
          }
          if (thisWasInitialized) {
            throw new ReferenceError(
              "Byteveil VM: super() called after this was initialized",
            );
          }
          break;
        }
        case 60:
          frame.stack.push(+frame.stack.pop());
          break;
        case 109:
          frame.stack.push(toNumeric(frame.stack.pop()));
          break;
        case 110: {
          const v110 = frame.stack.pop();
          frame.stack.push(
            typeof v110 === "bigint" ? v110 + 1n : (v110 as number) + 1,
          );
          break;
        }
        case 111: {
          const v111 = frame.stack.pop();
          frame.stack.push(
            typeof v111 === "bigint" ? v111 - 1n : (v111 as number) - 1,
          );
          break;
        }
        case 112: {
          const site112 = r.readOperand();
          frame.stack.push(rt.templateCache.get(site112));
          break;
        }
        case 113: {
          const site113 = r.readOperand();
          const tmpl113 = frame.stack.pop();
          rt.templateCache.set(site113, tmpl113);
          frame.stack.push(tmpl113);
          break;
        }
        case 116: {
          const slot116 = r.readOperand();
          const cell116 = frame.environment.cells[slot116];
          frame.stack.push(
            cell116 !== undefined && cell116.initialized
              ? cell116.value
              : undefined,
          );
          break;
        }
        case 114: {
          const raw114 = frame.stack.pop() as unknown[];
          const cooked114 = frame.stack.pop() as unknown[];
          Object.freeze(raw114);
          Object.defineProperty(cooked114, "raw", {
            value: raw114,
            writable: false,
            enumerable: false,
            configurable: false,
          });
          Object.freeze(cooked114);
          frame.stack.push(cooked114);
          break;
        }
        case 61: {
          const yv = frame.stack.pop();
          const ys = yield { type: "yield", value: yv };
          if (ys instanceof ReturnSignal) throw ys;
          frame.stack.push(ys);
          break;
        }
        case 74: {
          const ydi = frame.stack.pop();
          const ydm = Reflect.get(Object(ydi), Symbol.iterator);
          if (typeof ydm !== "function") {
            throw new TypeError("Byteveil VM: value is not iterable");
          }
          const ydit = Reflect.apply(ydm, ydi, []);
          if (
            ydit === null ||
            (typeof ydit !== "object" && typeof ydit !== "function")
          ) {
            throw new TypeError("Byteveil VM: iterator is not an object");
          }
          const ydn = Reflect.get(Object(ydit), "next");
          if (typeof ydn !== "function") {
            throw new TypeError("Byteveil VM: iterator has no next method");
          }
          let yds: Value = undefined;
          let nextYield: Value;
          // 首轮 next() 的 resume 值为 undefined，与后续轮次分开，避免把
          // 调用方传入的首个 next 值误当作迭代器的 resume 值。
          const ydr0: Value = Reflect.apply(ydn, ydit, [yds]);
          if (
            ydr0 === null ||
            (typeof ydr0 !== "object" && typeof ydr0 !== "function")
          ) {
            throw new TypeError(
              "Byteveil VM: iterator next() did not return an object",
            );
          }
          if (ydr0.done) {
            frame.stack.push(ydr0.value);
            break;
          }
          nextYield = ydr0;
          for (;;) {
            let resumed: Value;
            try {
              // yield* 原样透传内层结果对象（含 done 字段）。
              resumed = yield { type: "yield-star", value: nextYield };
            } catch (err) {
              // throw 完成：优先委托内层迭代器的 throw()，让其结果继续驱动
              // yield*；没有 throw 时才按 IteratorClose 关闭并抛出原异常。
              const tm = Reflect.get(Object(ydit), "throw");
              if (tm !== undefined && tm !== null) {
                if (typeof tm !== "function") {
                  throw new TypeError(
                    "Byteveil VM: iterator throw method is not callable",
                  );
                }
                const innerThrow: Value = Reflect.apply(tm, ydit, [err]);
                if (
                  innerThrow === null ||
                  (typeof innerThrow !== "object" &&
                    typeof innerThrow !== "function")
                ) {
                  throw new TypeError(
                    "Byteveil VM: iterator throw did not return an object",
                  );
                }
                if (Reflect.get(Object(innerThrow), "done")) {
                  // 内层 throw 以 done 结束：yield* 表达式正常完成，其值为
                  // 内层结果的 value，生成器体继续执行（不是 return 完成）。
                  frame.stack.push(Reflect.get(Object(innerThrow), "value"));
                  break;
                }
                nextYield = innerThrow;
                continue;
              }
              // 内层没有 throw 方法：先关闭迭代器。关闭过程抛出的错误优先；
              // 否则以 TypeError 完成（与主流引擎一致）。
              let closeError: Value | undefined;
              try {
                const rm = Reflect.get(Object(ydit), "return");
                if (
                  rm !== undefined &&
                  rm !== null &&
                  typeof rm === "function"
                ) {
                  Reflect.apply(rm, ydit, []);
                }
              } catch (closeErr) {
                closeError = closeErr as Value;
              }
              if (closeError !== undefined) throw closeError;
              throw new TypeError(
                "Byteveil VM: iterator does not provide a throw method",
              );
            }
            if (resumed instanceof ReturnSignal) {
              // return 完成：把 received 值交给内层 return()，用其结果决定
              // 生成器的完成值（内层未完成则把结果继续 yield 出去）。
              const rm = Reflect.get(Object(ydit), "return");
              if (rm === undefined || rm === null) throw resumed;
              if (typeof rm !== "function") {
                throw new TypeError(
                  "Byteveil VM: iterator return method is not callable",
                );
              }
              const inner: Value = Reflect.apply(rm, ydit, [resumed.value]);
              if (
                inner === null ||
                (typeof inner !== "object" && typeof inner !== "function")
              ) {
                throw new TypeError(
                  "Byteveil VM: iterator return did not return an object",
                );
              }
              if (Reflect.get(Object(inner), "done")) {
                throw new ReturnSignal(Reflect.get(Object(inner), "value"));
              }
              nextYield = inner;
              continue;
            }
            yds = resumed;
            const ydr: Value = Reflect.apply(ydn, ydit, [yds]);
            if (
              ydr === null ||
              (typeof ydr !== "object" && typeof ydr !== "function")
            ) {
              throw new TypeError(
                "Byteveil VM: iterator next() did not return an object",
              );
            }
            if (ydr.done) {
              frame.stack.push(ydr.value);
              break;
            }
            nextYield = ydr;
          }
          break;
        }
        case 43: {
          const i43 = r.readOperand();
          const l43 = frame.stack.pop();
          frame.stack.push(l43 + (module.constants[i43] as number));
          break;
        }
        case 44: {
          const i44 = r.readOperand();
          const l44 = frame.stack.pop();
          frame.stack.push(l44 - (module.constants[i44] as number));
          break;
        }
        case 45: {
          const i45 = r.readOperand();
          const l45 = frame.stack.pop();
          frame.stack.push(l45 * (module.constants[i45] as number));
          break;
        }
        case 46: {
          const i46 = r.readOperand();
          const l46 = frame.stack.pop();
          frame.stack.push(l46 / (module.constants[i46] as number));
          break;
        }
        case 47: {
          const i47 = r.readOperand();
          const l47 = frame.stack.pop();
          frame.stack.push(l47 % (module.constants[i47] as number));
          break;
        }
        case 48: {
          const r48 = frame.stack.pop();
          const l48 = frame.stack.pop();
          frame.stack.push(l48 & r48);
          break;
        }
        case 49: {
          const r49 = frame.stack.pop();
          const l49 = frame.stack.pop();
          frame.stack.push(l49 | r49);
          break;
        }
        case 50: {
          const r50 = frame.stack.pop();
          const l50 = frame.stack.pop();
          frame.stack.push(l50 ^ r50);
          break;
        }
        case 51: {
          const r51 = frame.stack.pop();
          const l51 = frame.stack.pop();
          frame.stack.push(l51 << r51);
          break;
        }
        case 52: {
          const r52 = frame.stack.pop();
          const l52 = frame.stack.pop();
          frame.stack.push(l52 >> r52);
          break;
        }
        case 53: {
          const r53 = frame.stack.pop();
          const l53 = frame.stack.pop();
          frame.stack.push(l53 >>> r53);
          break;
        }
        case 54:
          frame.stack.push(~frame.stack.pop());
          break;
        case 55: {
          const r55 = frame.stack.pop();
          const l55 = frame.stack.pop();
          frame.stack.push(l55 instanceof r55);
          break;
        }
        case 56: {
          const r56 = frame.stack.pop();
          const l56 = frame.stack.pop();
          frame.stack.push(l56 in r56);
          break;
        }
        case 57: {
          const k57 = frame.stack.pop();
          const o57 = frame.stack.pop();
          // 原始值作为基对象时先装箱；null/undefined 在属性访问阶段就抛 TypeError。
          if (o57 === null || o57 === undefined) {
            throw new TypeError("Cannot convert undefined or null to object");
          }
          const target57 = Object(o57);
          const deleted57 = Reflect.deleteProperty(target57, k57);
          if (frame.strict && !deleted57) {
            throw new TypeError(
              `Cannot delete property '${String(k57)}' of ${String(o57)}`,
            );
          }
          frame.stack.push(deleted57);
          break;
        }
        case 70: {
          const isAsync70 = r.readOperand() === 1;
          const res70 = frame.stack.pop();
          if (res70 === null || res70 === undefined) {
            // null/undefined 的 sync-dispose 资源不登记（规范 AddDisposableResource 早退）。
            frame.stack.push(null);
            break;
          }
          // 非对象原始值不能作为 using 资源：CreateDisposableResource 会抛 TypeError。
          // 函数也是对象，允许通过。
          if (typeof res70 !== "object" && typeof res70 !== "function") {
            throw new TypeError(
              "Byteveil VM: resource must be an object or null/undefined",
            );
          }
          const dispKey70 = isAsync70 ? Symbol.asyncDispose : Symbol.dispose;
          const disp70 = res70[dispKey70];
          if (!isHandle(disp70) && typeof disp70 !== "function") {
            throw new TypeError(
              "Byteveil VM: resource has no " +
                (isAsync70 ? "Symbol.asyncDispose" : "Symbol.dispose") +
                " method",
            );
          }
          frame.stack.push(disp70);
          break;
        }
        case 71: {
          const isAsync71 = r.readOperand() === 1;
          const disp71 = frame.stack.pop();
          const rec71 = frame.stack.pop();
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
            if (frame.disposeErrors === undefined) frame.disposeErrors = [];
            frame.disposeErrors.push(disposeErr);
          }
          break;
        }
        case 58: {
          let ai = frames.length - 1;
          while (ai > 0 && frames[ai]!.isArrow) {
            ai--;
          }
          const af = frames[ai]!;
          if (!af.argumentsObject) {
            const fn58 = module.functions[af.functionId];
            const mapped58 = !!fn58 && (fn58.flags & 64) !== 0;
            const cells58 = mapped58
              ? af.environment.cells.slice(
                  0,
                  Math.min(fn58.paramCount, af.args.length),
                )
              : undefined;
            af.argumentsObject = makeArgumentsObject(
              af.args,
              af.strict,
              cells58,
              af.callee,
            );
          }
          frame.stack.push(af.argumentsObject);
          break;
        }
        case 102: {
          // CHECK_DISPOSE_ERROR：正常完成路径释放阶段若捕获到异常，按规范
          // 折叠成 SuppressedError 链后抛出；body 正常完成（completion=undefined）
          // 时首个异常直接成为最终异常，不会自抑制。
          const pending = frame.disposeErrors;
          if (pending !== undefined && pending.length > 0) {
            frame.disposeErrors = undefined;
            throw foldDisposeErrors(rt, undefined, pending);
          }
          break;
        }
        case 107: {
          // for-in 键快照：自身 + 原型链的可枚举字符串键，null/undefined 为空。
          frame.stack.push(forInKeys(frame.stack.pop()));
          break;
        }
        case 108: {
          // INIT_FN_NAME：将当前函数句柄写入名称绑定槽并标记 fnNameBinding。
          const slot108 = r.readOperand();
          const c108 = resolveCell(frame, 0, slot108);
          c108.value = frame.callee;
          c108.initialized = true;
          c108.fnNameBinding = true;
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
          fr.stack.push(completedErr);
          fr.reader.pos = entry.handler;
          handled = true;
          break;
        }
        frames.pop();
      }
      if (!handled) {
        throw err;
      }
      continue;
    }
  }
  return undefined;
}

class Runtime {
  module: BytecodeModule;
  globals: object;
  importMeta: object;
  importFn: ImportFn;
  tasks: Task[] = [];
  nameToFunc: Record<string, number> = {};
  /** 按源码位置缓存的模板对象（每个模板字面量一个）。 */
  templateCache = new Map<number, Value>();
  // NFE（命名函数表达式）按名称引用时复用创建时捕获的环境，避免 env 丢失。
  funcEnvByFid: Record<number, EnvironmentRecord | undefined> = {};
  privMaps: WeakMap<object, Record<number, Value>>[] = [];
  privStatic: Value[] = [];
  featureHandlers?: Record<number, OpcodeHandler>;
  readonly __byteveilDynamicHome: symbol;
  /** %GeneratorFunction.prototype%：继承 Function.prototype，其 prototype 为生成器对象原型。 */
  readonly generatorFunctionProto: object;
  /** %GeneratorFunction.prototype.prototype%：生成器对象共享原型。 */
  readonly generatorObjectProto: object;
  /** %AsyncGeneratorFunction.prototype% 与其 prototype 属性对象。 */
  readonly asyncGeneratorFunctionProto: object;
  readonly asyncGeneratorObjectProto: object;
  /** %AsyncFunction.prototype%：所有 async 函数（含箭头函数）的 [[Prototype]]。 */
  readonly asyncFunctionProto: object;
  constructor(
    module: BytecodeModule,
    globals: object,
    importMeta: object,
    importFn?: ImportFn,
    featureHandlers?: Record<number, OpcodeHandler>,
  ) {
    this.module = module;
    this.globals =
      globals || (typeof globalThis !== "undefined" ? globalThis : {});
    this.importMeta = importMeta || {};
    this.importFn =
      importFn ||
      function () {
        throw new Error("Byteveil VM: dynamic import is not configured");
      };
    this.tasks = [];
    this.nameToFunc = {};
    this.funcEnvByFid = {};
    this.privMaps = [];
    this.privStatic = [];
    this.featureHandlers = featureHandlers;
    // 用于对象字面量访问器中 super 的动态 home 解析。
    this.__byteveilDynamicHome = Symbol("byteveil.dynamic.home");
    // 复用宿主的 %GeneratorFunction% / %AsyncFunction% 内建原型，使 VM 内
    // 的函数对象与 (async function(){}).constructor.prototype 等反射结果一致。
    const genFnProto = Object.getPrototypeOf(function* () {}) as object;
    const genObjProto = (genFnProto as { prototype: object }).prototype;
    this.generatorObjectProto = genObjProto;
    this.generatorFunctionProto = genFnProto;
    const asyncGenFnProto = Object.getPrototypeOf(
      async function* () {},
    ) as object;
    const asyncGenObjProto = (asyncGenFnProto as { prototype: object })
      .prototype;
    this.asyncGeneratorObjectProto = asyncGenObjProto;
    this.asyncGeneratorFunctionProto = asyncGenFnProto;
    this.asyncFunctionProto = Object.getPrototypeOf(
      async function () {},
    ) as object;
    // 只把模块入口函数注册为全局可解析名称，用于入口函数的递归调用。
    // 嵌套闭包（含块级函数声明）属于外层函数的局部绑定，不能按名字当作全局：
    // 否则 `{ function g(){} }` 之后的 `typeof g` 会错误地返回 "function"，
    // 严格模式下块外引用也应抛 ReferenceError。
    const rootFn = module.functions[0];
    if (rootFn && rootFn.nameIndex !== NO_NAME && (rootFn.flags & 32) === 0) {
      const nm = module.constants[rootFn.nameIndex];
      if (typeof nm === "string") this.nameToFunc[nm] = 0;
    }
  }
  privMap(pid: number) {
    let m = this.privMaps[pid];
    if (!m) {
      m = new WeakMap();
      this.privMaps[pid] = m;
    }
    return m;
  }
  spawn(
    fid: number,
    argv: Value[],
    thisArg: Value,
    captured?: EnvironmentRecord | undefined,
    home?: object | undefined,
    newTarget?: Value,
    brand?: Value,
    callee?: Value,
  ): Promise<Value> {
    let resolve!: (value: Value) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<Value>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const fnEntry = this.module.functions[fid];
    const bodyOffset = fnEntry ? fnEntry.bodyOffset : 0;
    // 同上：VM CALL 直接 spawn async 函数时也要应用 sloppy this 绑定。
    if (fnEntry && (fnEntry.flags & 2) === 0) {
      if (thisArg === undefined || thisArg === null) thisArg = this.globals;
      else if (typeof thisArg !== "object" && typeof thisArg !== "function")
        thisArg = Object(thisArg);
    }
    let gen: Generator<unknown, unknown, unknown>;
    if (bodyOffset > 0) {
      const frames = [] as VMFrame[];
      Object.setPrototypeOf(frames, null);
      frames.length = 0;
      frames.push = Array.prototype.push;
      frames.pop = Array.prototype.pop;
      const calleeToUse =
        callee ?? this.makeFunction(fid, captured, home, brand);
      pushFrame(
        frames,
        this.module,
        fid,
        thisArg,
        argv,
        captured,
        home,
        newTarget,
        undefined,
        undefined,
        brand,
        calleeToUse,
      );
      frames[0]!.pauseAt = fnEntry!.codeOffset + bodyOffset;
      const prologueGen = run(
        this,
        fid,
        argv,
        thisArg,
        captured,
        home,
        newTarget,
        undefined,
        undefined,
        frames,
        brand,
        calleeToUse,
      );
      prologueGen.next();
      frames[0]!.pauseAt = undefined;
      gen = run(
        this,
        fid,
        argv,
        thisArg,
        captured,
        home,
        newTarget,
        undefined,
        undefined,
        frames,
        brand,
      );
    } else {
      const callee2 = callee ?? this.makeFunction(fid, captured, home, brand);
      gen = run(
        this,
        fid,
        argv,
        thisArg,
        captured,
        home,
        newTarget,
        undefined,
        undefined,
        undefined,
        brand,
        callee2,
      );
    }
    const task: Task = {
      gen: gen,
      done: false,
      waiting: false,
      hasResume: false,
      resumeIsError: false,
      resumeValue: undefined,
      resumeError: undefined,
      resolve: resolve,
      reject: reject,
    };
    // async 函数体在调用时就同步执行到首个 await（与原生一致）：否则调用方在
    // 下一个微任务前看到的副作用会缺失（如静态块里立刻读取赋值结果）。
    try {
      const step = gen.next();
      if (step.done) {
        task.done = true;
        resolve(step.value);
      } else {
        task.waiting = true;
        Promise.resolve(step.value).then(
          (value: Value) => {
            task.waiting = false;
            task.resumeIsError = false;
            task.resumeValue = value;
            task.hasResume = true;
          },
          (err: unknown) => {
            task.waiting = false;
            task.resumeIsError = true;
            task.resumeError = err;
            task.hasResume = true;
          },
        );
      }
    } catch (err) {
      // async 函数不会同步抛错：转为 rejected promise。
      task.done = true;
      reject(err);
    }
    this.tasks.push(task);
    return promise;
  }
  makeMethod(
    fid: number,
    env?: EnvironmentRecord,
    home?: object,
    brand?: Value,
  ): FunctionHandle {
    // 方法句柄复用真实函数包装，但以“方法简写”创建：方法是非构造器且没有
    // prototype，与原生 class / 对象方法一致（`'prototype' in method === false`）。
    const fn: FunctionHandle = this.makeFunction(fid, env, home, brand, true);
    fn.__byteveilMethod = true;
    return fn;
  }
  makeFunction(
    fid: number,
    env?: EnvironmentRecord,
    home?: object,
    brand?: Value,
    asMethod = false,
  ): FunctionHandle {
    const rt = this;
    const meta = this.module.functions[fid];
    const strict = meta ? (meta.flags & 2) !== 0 : false;
    // 统一入口：按 metadata 走帧。严格函数保留 this 原样；非严格函数模拟 sloppy
    // this 绑定（null/undefined → 全局对象，原始值 → 装箱对象）。
    const invoke = (
      thisArg: Value,
      args: ArrayLike<Value>,
      newTarget: Value,
    ): Value => {
      let t = thisArg;
      if (!strict) {
        if (t === undefined || t === null) t = rt.globals;
        else if (typeof t !== "object" && typeof t !== "function")
          t = Object(t);
      }
      return rt.callSync(
        fid,
        env,
        t,
        copyArgs(args),
        home,
        newTarget,
        fn.brand !== undefined ? fn.brand : brand,
        fn,
      );
    };
    // 严格函数句柄本身也由严格包装器创建：这样 caller / arguments 走
    // Function.prototype 的毒化访问器，既没有自有属性，直接访问时也能抛 TypeError。
    let fn!: FunctionHandle;
    // 箭头函数同样用“方法简写”句柄：它没有 [[Construct]]，也没有 prototype
    // 属性（`Object.defineProperty(f, "prototype", …)` 在原生是可用的）。
    if (
      asMethod ||
      (meta !== undefined &&
        ((meta.flags & 8) !== 0 ||
          (isAsync(this.module, fid) && !isGenerator(this.module, fid))))
    ) {
      // 方法简写：非构造器、无 prototype（new.target 恒为 undefined）。
      const holder = {
        wrapper(this: Value): Value {
          return invoke(
            this,
            arguments as unknown as ArrayLike<Value>,
            undefined,
          );
        },
      };
      fn = holder.wrapper as unknown as FunctionHandle;
    } else if (strict) {
      fn = function (this: Value) {
        "use strict";
        return invoke(
          this,
          arguments as unknown as ArrayLike<Value>,
          new.target,
        );
      } as unknown as FunctionHandle;
    } else {
      fn = function (this: Value) {
        return invoke(
          this,
          arguments as unknown as ArrayLike<Value>,
          new.target,
        );
      } as unknown as FunctionHandle;
    }
    const nm =
      meta && meta.nameIndex !== NO_NAME
        ? String(this.module.constants[meta.nameIndex])
        : "";
    Object.defineProperty(fn, "length", {
      value: meta ? meta.length : 0,
      configurable: true,
    });
    Object.defineProperty(fn, "name", { value: nm, configurable: true });
    fn.__byteveilVM = true;
    // 生成器 / 异步函数 / 箭头函数不是构造器：`class X extends (()=>{})`
    // 必须抛 TypeError，`new f()` 也必须失败。
    if (
      isGenerator(this.module, fid) ||
      isAsync(this.module, fid) ||
      (meta !== undefined && (meta.flags & 8) !== 0)
    ) {
      fn.__byteveilNonConstructor = true;
    }
    fn.functionId = fid;
    fn.environment = env;
    fn.__functionId = fid;
    fn.__environment = env;
    // 保存 home 供内部 CALL 传播到子帧，否则类方法中的 super 解析会拿到 undefined。
    fn.home = home;
    fn.brand = brand;
    // 生成器 / 异步函数对象：原型链指向对应的内建函数原型。生成器函数还
    // 拥有自有 prototype，它是生成器实例的默认 [[Prototype]]。
    if (isGenerator(this.module, fid)) {
      const asyncGenerator = isAsync(this.module, fid);
      Object.setPrototypeOf(
        fn,
        asyncGenerator
          ? this.asyncGeneratorFunctionProto
          : this.generatorFunctionProto,
      );
      Object.defineProperty(fn, "prototype", {
        value: Object.create(
          asyncGenerator
            ? this.asyncGeneratorObjectProto
            : this.generatorObjectProto,
        ),
        writable: true,
        enumerable: false,
        configurable: false,
      });
    } else if (isAsync(this.module, fid)) {
      Object.setPrototypeOf(fn, this.asyncFunctionProto);
    }
    return fn;
  }
  callSync(
    fid: number,
    env: EnvironmentRecord | undefined,
    thisArg: Value,
    args: Value[],
    home?: object | undefined,
    newTarget?: Value,
    brand?: Value,
    callee?: Value,
  ): Value {
    const meta = this.module.functions[fid];
    const strict = meta ? (meta.flags & 2) !== 0 : false;
    // 严格函数保留调用方传入的 this（包括显式传入的全局对象）；
    // 只有非严格函数才把 undefined 换成全局对象。
    if (!strict && thisArg === undefined) {
      thisArg = this.globals;
    }
    if (isGenerator(this.module, fid)) {
      return makeGeneratorObject(
        this,
        fid,
        env,
        thisArg,
        copyArgs(args),
        brand,
        callee,
        home,
      );
    }
    if (isAsync(this.module, fid)) {
      return this.spawn(
        fid,
        copyArgs(args),
        thisArg,
        env,
        home,
        newTarget,
        brand,
      );
    }
    const gen = run(
      this,
      fid,
      copyArgs(args),
      thisArg,
      env,
      home,
      newTarget,
      undefined,
      undefined,
      undefined,
      brand,
      callee,
    );
    let step = gen.next();
    while (!step.done) {
      step = gen.next();
    }
    return step.value;
  }
  async drive() {
    for (;;) {
      for (let i = 0; i < this.tasks.length; i++) {
        // 用 let 捕获每个任务：Promise 回调必须绑定到自己的 task，
        // 否则多个挂起任务会互相覆写状态（嵌套 async 会死锁）。
        const task = this.tasks[i]!;
        if (task.done || task.waiting) {
          continue;
        }
        let step;
        try {
          if (task.hasResume) {
            task.hasResume = false;
            step = task.resumeIsError
              ? task.gen.throw(task.resumeError)
              : task.gen.next(task.resumeValue);
          } else {
            step = task.gen.next();
          }
        } catch (err) {
          task.done = true;
          task.reject(err);
          continue;
        }
        if (step.done) {
          task.done = true;
          task.resolve(step.value);
          continue;
        }
        task.waiting = true;
        Promise.resolve(step.value).then(
          function (value: Value) {
            task.waiting = false;
            task.resumeIsError = false;
            task.resumeValue = value;
            task.hasResume = true;
          },
          function (err: unknown) {
            task.waiting = false;
            task.resumeIsError = true;
            task.resumeError = err;
            task.hasResume = true;
          },
        );
      }
      let allDone = true;
      for (let k = 0; k < this.tasks.length; k++) {
        if (!this.tasks[k]!.done) {
          allDone = false;
          break;
        }
      }
      if (allDone) {
        return;
      }
      await new Promise<void>((r) => {
        setTimeout(r, 0);
      });
    }
  }
}

const ByteveilRuntime = {
  create: function (
    input: Uint8Array | string,
    globals: object,
    importMeta: object,
    importFn?: ImportFn,
    featureHandlers?: Record<number, OpcodeHandler>,
  ) {
    // 输入可以是容器字节，也可以是产物中的 base64 字符串。
    const m = decode(typeof input === "string" ? decodeBase64(input) : input);
    const rt = new Runtime(m, globals, importMeta, importFn, featureHandlers);
    return {
      call: function (fid: number, argv: Value[], thisArg: Value) {
        const args = argv || [];
        if (isGenerator(m, fid)) {
          return makeGeneratorObject(rt, fid, undefined, thisArg, args);
        }
        if (isAsync(m, fid)) {
          const p = rt.spawn(fid, args, thisArg);
          rt.drive();
          return p;
        }
        const callee = rt.makeFunction(fid, undefined, undefined, undefined);
        const gen = run(
          rt,
          fid,
          args,
          thisArg,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          callee,
        );
        const step = gen.next();
        while (!step.done) {
          throw new Error(
            "Byteveil VM: synchronous function suspended unexpectedly",
          );
        }
        return step.value;
      },
    };
  },
};

/** 创建“核心”运行时实例：仅内联核心 Opcode，特性 Opcode 需通过 `featureHandlers` 注入。 */
export function createCoreRuntime(
  bytes: Uint8Array | string,
  options: CreateRuntimeOptions = {},
): RuntimeHandle {
  return ByteveilRuntime.create(
    bytes,
    options.globals ?? (globalThis as object),
    options.importMeta ?? {},
    options.importFn,
    options.featureHandlers,
  );
}

/**
 * 唯一的字节码运行时（可导入模块）。
 *
 * 运行时是普通 ESM 模块，由使用方 `import { createRuntime } from "byteveil/runtime"`；
 * 不再内嵌进产物。输入为 `Uint8Array` 字节码容器（自描述：含 Opcode 随机化种子）。
 */

import { decode } from "../bytecode/decoder.js";
import { BytecodeReader } from "../bytecode/reader.js";

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-this-alias, eqeqeq, prefer-rest-params */

const NO_NAME = 4294967295;

function pop(stack: any) {
  if (stack.length === 0) {
    throw new Error("Byteveil VM: operand stack underflow");
  }
  return stack.pop();
}
// 内部复制实参：不能用 Array.from —— 它会读取元素的 Symbol.iterator，
// 用户覆盖 Array.prototype[Symbol.iterator] 时会把 VM 自身拖入递归。
function copyArgs(source: any) {
  const out = [];
  if (source != null) {
    const n = source.length >>> 0;
    for (let i = 0; i < n; i++) {
      out.push(source[i]);
    }
  }
  return out;
}
// 按 ToPropertyKey 转换：Symbol 保留，其余交给宿主 defineProperty 做
// ToPrimitive(hint string) 与字符串化，完整保留规范抛错语义。
function toPropertyKey(value: any) {
  if (typeof value === "symbol") {
    return value;
  }
  return Reflect.ownKeys(Object.defineProperty({}, value, { value: 0 }))[0];
}
function isHandle(v: any) {
  return (
    v != null &&
    (typeof v === "function" || typeof v === "object") &&
    v.__byteveilVM === true
  );
}
// 私有品牌映射：对象（实例 / 类句柄）→ 品牌列表。
const brands = new WeakMap();
function hasBrand(target: any, brand: any) {
  if (
    target === null ||
    (typeof target !== "object" && typeof target !== "function")
  ) {
    return false;
  }
  if (brand === undefined) {
    return true;
  }
  const list = brands.get(target);
  return !!list && list.indexOf(brand) !== -1;
}
function addBrand(target: any, brand: any) {
  if (
    target === null ||
    brand === undefined ||
    (typeof target !== "object" && typeof target !== "function")
  ) {
    return;
  }
  const list = brands.get(target);
  if (!list) {
    brands.set(target, [brand]);
  } else if (list.indexOf(brand) === -1) {
    list.push(brand);
  } else {
    throw new TypeError(
      "Byteveil VM: private method or accessor already installed",
    );
  }
}
function isClassHandle(v: any) {
  return (
    (typeof v === "function" || typeof v === "object") &&
    v !== null &&
    v.__byteveilClass === true
  );
}
const STRICT_RESERVED_RE =
  /\b(?:implements|interface|let|package|private|protected|public|static|yield)\b/;
const STRICT_EVAL_ARGS_RE = /\b(?:eval|arguments)\s*=/;
function checkStrictEval(code: any) {
  if (typeof code !== "string") {
    return;
  }
  if (STRICT_RESERVED_RE.test(code) || STRICT_EVAL_ARGS_RE.test(code)) {
    throw new SyntaxError("Invalid or unexpected token");
  }
}
function buildClass(
  rt: any,
  proto: any,
  ctor: any,
  superCtor: any,
  ctorEnv: any,
  brand: any,
) {
  const C = function (this: any) {
    // 类构造器禁止作为普通函数调用（不带 new），与原生 class 行为一致。
    if (new.target === undefined) {
      throw new TypeError("Class constructor cannot be invoked without 'new'");
    }
    // 以 new.target 构造实例：派生类 super() 时保持原型链与 new.target 传播。
    const newTarget = new.target || C;
    if (ctor !== NO_NAME) {
      const instance = this instanceof C ? this : Object.create(proto);
      const result = rt.callSync(
        ctor,
        ctorEnv,
        instance,
        copyArgs(arguments),
        Object.getPrototypeOf(proto),
        newTarget,
        brand,
      );
      return (typeof result === "object" && result !== null) ||
        typeof result === "function"
        ? result
        : instance;
    }
    if (superCtor !== undefined) {
      const result = Reflect.construct(
        superCtor,
        copyArgs(arguments),
        newTarget,
      );
      addBrand(result, brand);
      return result;
    }
    const instance = this instanceof C ? this : Object.create(proto);
    addBrand(instance, brand);
    return instance;
  };
  Object.defineProperty(C, "prototype", { value: proto, writable: false });
  // 当原型上没有自有 constructor 属性，或只有预置的 undefined 占位时才设置
  // proto.constructor = C。这匹配原生行为，且属性顺序保持 constructor 在首位。
  const ctorDesc = Object.getOwnPropertyDescriptor(proto, "constructor");
  if (ctorDesc === undefined || ctorDesc.value === undefined) {
    Object.defineProperty(proto, "constructor", {
      value: C,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  Object.defineProperty(C, "__byteveilClass", { value: true });
  Object.defineProperty(C, "ctor", { value: ctor });
  Object.defineProperty(C, "ctorEnv", { value: ctorEnv });
  if (superCtor !== undefined && superCtor !== null) {
    Object.setPrototypeOf(C, superCtor);
  }
  Object.defineProperty(C, "superCtor", { value: superCtor });
  // 静态私有方法品牌：类句柄以自身为品牌。
  addBrand(C, C);
  return C;
}
function callHost(fn: any, thisArg: any, args: any) {
  if (typeof fn !== "function") {
    throw new TypeError("Byteveil VM: attempt to call a non-function value");
  }
  return Reflect.apply(fn, thisArg, args);
}
function resolveCell(frame: any, depth: any, index: any) {
  let env = frame.environment;
  for (let d = 0; d < depth; d++) {
    env = env ? env.parent : undefined;
    if (!env) {
      throw new Error("Byteveil VM: environment depth out of range: " + depth);
    }
  }
  const cell = env.cells[index];
  if (!cell) {
    throw new Error("Byteveil VM: cell index out of range: " + index);
  }
  return cell;
}
function findHandler(module: any, functionId: any, ip: any) {
  for (let i = 0; i < module.exceptions.length; i++) {
    const e = module.exceptions[i];
    if (e.functionId === functionId && ip >= e.start && ip < e.end) {
      return e;
    }
  }
  return undefined;
}
function isAsync(module: any, fid: any) {
  const fn = module.functions[fid];
  return !!fn && (fn.flags & 1) !== 0;
}

function isGenerator(module: any, fid: any) {
  const fn = module.functions[fid];
  return !!fn && (fn.flags & 4) !== 0;
}

function makeGeneratorObject(
  rt: any,
  fid: any,
  env: any,
  thisArg: any,
  args: any,
  brand?: any,
) {
  const fnEntry = rt.module.functions[fid];
  const bodyOffset = fnEntry ? fnEntry.bodyOffset : 0;
  let gen: any;
  if (bodyOffset > 0) {
    const frames: any[] = [];
    pushFrame(
      frames,
      rt.module,
      fid,
      thisArg,
      args,
      env,
      undefined,
      undefined,
      undefined,
      undefined,
      brand,
    );
    frames[0].pauseAt = fnEntry.codeOffset + bodyOffset;
    const prologueGen = run(
      rt,
      fid,
      args,
      thisArg,
      env,
      undefined,
      undefined,
      undefined,
      undefined,
      frames,
      brand,
    );
    prologueGen.next();
    frames[0].pauseAt = undefined;
    gen = run(
      rt,
      fid,
      args,
      thisArg,
      env,
      undefined,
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
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      brand,
    );
  }
  let done = false;
  function step(type: any, value: any) {
    if (done) {
      return { value: undefined, done: true };
    }
    let res;
    if (type === "throw") {
      res = gen.throw(value);
    } else if (type === "return") {
      res = gen.return(value);
    } else {
      res = gen.next(value);
    }
    if (res.done) {
      done = true;
      return { value: res.value, done: true };
    }
    if (res.value && res.value.type === "yield") {
      return { value: res.value.value, done: false };
    }
    return { value: res.value, done: false };
  }
  // 异步生成器：返回 async 迭代器（next/return/throw 返回 Promise，自身为
  // Symbol.asyncIterator）。支持内层 await：驱动时遇 await 标记则等待 settle 后恢复。
  if (isAsync(rt.module, fid)) {
    async function asyncStep(type: any, value: any) {
      if (done) {
        return { value: undefined, done: true };
      }
      let res;
      if (type === "throw") {
        res = gen.throw(value);
      } else if (type === "return") {
        res = gen.return(value);
      } else {
        res = gen.next(value);
      }
      while (!res.done && !(res.value && res.value.type === "yield")) {
        const resolved: any = await res.value;
        res = gen.next(resolved);
      }
      if (res.done) {
        done = true;
        return { value: res.value, done: true };
      }
      return { value: res.value.value, done: false };
    }
    const ait = {
      next: function (this: any, v: any) {
        return asyncStep("next", v);
      },
      return: function (this: any, v: any) {
        return asyncStep("return", v);
      },
      throw: function (this: any, v: any) {
        return asyncStep("throw", v);
      },
    };
    (ait as any)[Symbol.asyncIterator] = function (this: any) {
      return ait;
    };
    (ait as any)[Symbol.iterator] = function (this: any) {
      return ait;
    };
    return ait;
  }
  const it = {
    next: function (this: any, v: any) {
      return step("next", v);
    },
    return: function (this: any, v: any) {
      return step("return", v);
    },
    throw: function (this: any, v: any) {
      return step("throw", v);
    },
  };
  (it as any)[Symbol.iterator] = function (this: any) {
    return it;
  };
  return it;
}

function pushFrame(
  frames: any,
  module: any,
  fid: any,
  thisArg: any,
  argv: any,
  captured: any,
  home: any,
  newTarget: any,
  startOverride: any,
  endOverride: any,
  brand: any,
) {
  const fn = module.functions[fid];
  if (!fn) {
    throw new Error("Byteveil VM: invalid function index " + fid);
  }
  const cells = new Array(fn.localCount);
  for (let i = 0; i < fn.localCount; i++) {
    cells[i] = { value: undefined, initialized: false };
  }
  for (let j = 0; j < fn.paramCount; j++) {
    cells[j].value = argv[j];
    cells[j].initialized = true;
  }
  const actualHome =
    typeof home === "function" && home.__byteveilDynamicHome === true
      ? home(thisArg)
      : home;
  frames.push({
    reader: new BytecodeReader(
      module.code,
      fn.codeOffset + (startOverride || 0),
      fn.codeOffset + (endOverride || fn.codeLength),
    ),
    environment: { parent: captured, cells: cells },
    stack: [],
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
  });
}

function* run(
  rt: any,
  functionId: any,
  args: any,
  thisValue: any,
  captured?: any,
  home?: any,
  newTarget?: any,
  startOverride?: any,
  endOverride?: any,
  existingFrames?: any,
  brand?: any,
): Generator<any, any, any> {
  const module = rt.module;
  const frames: any[] = existingFrames || [];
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
    );
  }
  while (frames.length > 0) {
    const frame = frames[frames.length - 1];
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
        frames[frames.length - 1].stack.push(ev);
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
          const idx = r.readU32();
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
          const s3 = r.readU32();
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
          const s4 = r.readU32();
          const c4 = resolveCell(frame, 0, s4);
          c4.value = pop(frame.stack);
          c4.initialized = true;
          break;
        }
        case 5: {
          const ni = r.readU32();
          const gname = module.constants[ni];
          if (typeof gname !== "string") {
            throw new Error("invalid global name index");
          }
          if (
            rt.nameToFunc &&
            Object.prototype.hasOwnProperty.call(rt.nameToFunc, gname)
          ) {
            frame.stack.push(rt.makeFunction(rt.nameToFunc[gname]));
          } else {
            if (!(gname in rt.globals)) {
              throw new ReferenceError(gname + " is not defined");
            }
            frame.stack.push(Reflect.get(rt.globals, gname));
          }
          break;
        }
        case 77: {
          const tn = pop(frame.stack);
          if (
            rt.nameToFunc &&
            Object.prototype.hasOwnProperty.call(rt.nameToFunc, tn)
          ) {
            frame.stack.push("function");
          } else {
            frame.stack.push(
              tn in rt.globals
                ? typeof Reflect.get(rt.globals, tn)
                : "undefined",
            );
          }
          break;
        }
        case 78: {
          const k78 = pop(frame.stack);
          const h78 = pop(frame.stack);
          if (h78 === null || h78 === undefined) {
            throw new TypeError(
              "Byteveil VM: cannot read super property of null",
            );
          }
          frame.stack.push(Reflect.get(Object(h78), k78, frame.thisValue));
          break;
        }
        case 79: {
          const fn79 = r.readU32();
          let h79 = pop(frame.stack);
          if (h79 === rt.__byteveilDynamicHome) {
            h79 = function (this: any, thisArg: any) {
              return Object.getPrototypeOf(thisArg);
            };
            h79.__byteveilDynamicHome = true;
          }
          frame.stack.push(rt.makeFunction(fn79, frame.environment, h79));
          break;
        }
        case 80: {
          frame.stack.push(rt.__byteveilDynamicHome);
          break;
        }
        case 81: {
          const v81 = pop(frame.stack);
          const m81 = Reflect.get(Object(v81), Symbol.iterator);
          frame.stack.push(Reflect.apply(m81, v81, []));
          break;
        }
        case 82: {
          const it82 = pop(frame.stack);
          const nm82 = Reflect.get(Object(it82), "next");
          frame.stack.push(Reflect.apply(nm82, it82, []));
          break;
        }
        case 83: {
          const it83 = pop(frame.stack);
          const rm83 = Reflect.get(Object(it83), "return");
          if (rm83 === undefined || rm83 === null) {
            break;
          }
          if (typeof rm83 !== "function") {
            throw new TypeError(
              "Byteveil VM: iterator return method is not callable",
            );
          }
          const rr83 = Reflect.apply(rm83, it83, []);
          if (
            rr83 === null ||
            (typeof rr83 !== "object" && typeof rr83 !== "function")
          ) {
            throw new TypeError(
              "Byteveil VM: iterator return method did not return an object",
            );
          }
          break;
        }
        case 87: {
          const it87 = pop(frame.stack);
          try {
            const rm87 = Reflect.get(Object(it87), "return");
            if (
              rm87 !== undefined &&
              rm87 !== null &&
              typeof rm87 === "function"
            ) {
              Reflect.apply(rm87, it87, []);
            }
          } catch {
            // body 的 throw 优先，关闭过程中的错误被吞掉
          }
          break;
        }
        case 88:
          frame.stack.push(toPropertyKey(pop(frame.stack)));
          break;
        case 89: {
          const v89 = pop(frame.stack);
          const k89 = pop(frame.stack);
          const o89 = pop(frame.stack);
          Object.defineProperty(Object(o89), k89, {
            value: v89,
            writable: true,
            enumerable: true,
            configurable: true,
          });
          break;
        }
        case 90: {
          const b91 = pop(frame.stack);
          const h91 = frame.stack[frame.stack.length - 1];
          h91.brand = b91;
          break;
        }
        case 91: {
          addBrand(frame.thisValue, frame.brand);
          break;
        }
        case 92: {
          const st93 = r.readU32() === 1;
          const r93 = pop(frame.stack);
          const bd93 = frame.brand;
          if (bd93 !== undefined) {
            const ex93 =
              typeof bd93 === "function"
                ? st93
                  ? bd93
                  : bd93.prototype
                : st93
                  ? bd93.constructor
                  : bd93;
            if (!hasBrand(r93, ex93)) {
              throw new TypeError(
                "Byteveil VM: cannot access private member on non-instance",
              );
            }
          }
          break;
        }
        case 84: {
          const cr84 = pop(frame.stack);
          frame.constructResult = cr84;
          if (frame.derived && frame.brand !== undefined) {
            addBrand(cr84, frame.brand);
          }
          break;
        }
        case 85: {
          const csargs = pop(frame.stack);
          const csfn = pop(frame.stack);
          frame.stack.push(
            Reflect.construct(csfn, csargs, frame.newTarget || csfn),
          );
          break;
        }
        case 6: {
          const k6 = pop(frame.stack);
          const o6 = pop(frame.stack);
          if (o6 === null || o6 === undefined) {
            throw new TypeError("cannot read property of " + o6);
          }
          frame.stack.push(Reflect.get(Object(o6), k6));
          break;
        }
        case 7: {
          const v7 = pop(frame.stack);
          const k7 = pop(frame.stack);
          const o7 = pop(frame.stack);
          if (o7 === null || o7 === undefined) {
            throw new TypeError("cannot set property of " + o7);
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
          pop(frame.stack);
          break;
        case 10: {
          const r10 = pop(frame.stack);
          const l10 = pop(frame.stack);
          frame.stack.push(l10 + r10);
          break;
        }
        case 11: {
          const r11 = pop(frame.stack);
          const l11 = pop(frame.stack);
          frame.stack.push(l11 - r11);
          break;
        }
        case 12: {
          const r12 = pop(frame.stack);
          const l12 = pop(frame.stack);
          frame.stack.push(l12 * r12);
          break;
        }
        case 13: {
          const r13 = pop(frame.stack);
          const l13 = pop(frame.stack);
          frame.stack.push(l13 / r13);
          break;
        }
        case 14: {
          const r14 = pop(frame.stack);
          const l14 = pop(frame.stack);
          frame.stack.push(l14 === r14);
          break;
        }
        case 15: {
          const r15 = pop(frame.stack);
          const l15 = pop(frame.stack);
          frame.stack.push(l15 < r15);
          break;
        }
        case 16:
          frame.stack.push(!pop(frame.stack));
          break;
        case 17:
          frame.stack.push(-pop(frame.stack));
          break;
        case 18: {
          const t18 = r.readU32();
          r.pos = t18;
          break;
        }
        case 19: {
          const t19 = r.readU32();
          if (!pop(frame.stack)) {
            r.pos = t19;
          }
          break;
        }
        case 20: {
          const argc = r.readU32();
          const argv = frame.stack.splice(frame.stack.length - argc, argc);
          const callee = pop(frame.stack);
          const thisArg = pop(frame.stack);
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
              );
            }
          } else {
            const fnMeta20 = module.functions[frame.functionId];
            const isStrict20 = fnMeta20 ? (fnMeta20.flags & 2) !== 0 : false;
            if (
              isStrict20 &&
              callee === rt.globals.eval &&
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
              throw new TypeError(
                "Byteveil VM: derived constructor may only return an object or undefined",
              );
            } else {
              rv = exp;
            }
          } else {
            rv =
              frame.constructResult !== undefined
                ? frame.constructResult
                : frame.stack.pop();
          }
          frames.pop();
          if (frames.length > 0) {
            frames[frames.length - 1].stack.push(rv);
          } else {
            return rv;
          }
          break;
        }
        case 22:
          throw pop(frame.stack);
        case 23:
          return undefined;
        case 24: {
          const r24 = pop(frame.stack);
          const l24 = pop(frame.stack);
          frame.stack.push(l24 % r24);
          break;
        }
        case 59: {
          const r59 = pop(frame.stack);
          const l59 = pop(frame.stack);
          frame.stack.push(l59 ** r59);
          break;
        }
        case 25: {
          const r25 = pop(frame.stack);
          const l25 = pop(frame.stack);
          frame.stack.push(l25 !== r25);
          break;
        }
        case 26: {
          const r26 = pop(frame.stack);
          const l26 = pop(frame.stack);
          frame.stack.push(l26 == r26);
          break;
        }
        case 27: {
          const r27 = pop(frame.stack);
          const l27 = pop(frame.stack);
          frame.stack.push(l27 != r27);
          break;
        }
        case 28: {
          const r28 = pop(frame.stack);
          const l28 = pop(frame.stack);
          frame.stack.push(l28 > r28);
          break;
        }
        case 29: {
          const r29 = pop(frame.stack);
          const l29 = pop(frame.stack);
          frame.stack.push(l29 <= r29);
          break;
        }
        case 30: {
          const r30 = pop(frame.stack);
          const l30 = pop(frame.stack);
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
          const alen = r.readU32();
          frame.stack.push(new Array(alen));
          break;
        }
        case 34:
          frame.stack.push(typeof pop(frame.stack));
          break;
        case 35:
          pop(frame.stack);
          frame.stack.push(undefined);
          break;
        case 36: {
          const d36 = r.readU32();
          const s36 = r.readU32();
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
          const d37 = r.readU32();
          const s37 = r.readU32();
          const c37 = resolveCell(frame, d37, s37);
          c37.value = pop(frame.stack);
          c37.initialized = true;
          break;
        }
        case 38: {
          const f38 = r.readU32();
          const isArrow38 = (module.functions[f38].flags & 8) !== 0;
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
          const rs = r.readU32();
          frame.stack.push(frame.args.slice(rs));
          break;
        }
        case 40: {
          const mc = r.readU32();
          const proto = pop(frame.stack);
          frame.stack.push(
            buildClass(rt, proto, mc, undefined, frame.environment, proto),
          );
          break;
        }
        case 41: {
          const cc = r.readU32();
          const cargs = frame.stack.splice(frame.stack.length - cc, cc);
          const ccallee = pop(frame.stack);
          if (isClassHandle(ccallee)) {
            const inst = Object.create(ccallee.prototype);
            const home = Object.getPrototypeOf(ccallee.prototype);
            if (ccallee.ctor !== NO_NAME) {
              if (isAsync(module, ccallee.ctor)) {
                frame.stack.push(
                  rt.spawn(
                    ccallee.ctor,
                    cargs,
                    inst,
                    ccallee.ctorEnv,
                    home,
                    ccallee,
                    undefined,
                    ccallee.prototype,
                  ),
                );
              } else {
                pushFrame(
                  frames,
                  module,
                  ccallee.ctor,
                  inst,
                  cargs,
                  ccallee.ctorEnv,
                  home,
                  ccallee,
                  undefined,
                  undefined,
                  ccallee.prototype,
                );
                frames[frames.length - 1].constructResult =
                  (module.functions[ccallee.ctor].flags & 16) !== 0
                    ? undefined
                    : inst;
              }
            } else if (ccallee.superCtor !== undefined) {
              const sp = ccallee.superCtor;
              if (isClassHandle(sp) && sp.ctor !== NO_NAME) {
                const sphome = Object.getPrototypeOf(sp.prototype);
                const sres = rt.callSync(
                  sp.ctor,
                  sp.ctorEnv,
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
                const nativeRes = Reflect.construct(sp, cargs, ccallee);
                addBrand(nativeRes, ccallee.prototype);
                frame.stack.push(nativeRes);
              }
            } else {
              addBrand(inst, ccallee.prototype);
              frame.stack.push(inst);
            }
          } else if (typeof ccallee === "function") {
            frame.stack.push(Reflect.construct(ccallee, cargs));
          } else {
            throw new TypeError(
              "Byteveil VM: construct target is not constructible",
            );
          }
          break;
        }
        case 42: {
          const av = pop(frame.stack);
          const ar = yield av;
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
          const a76 = r.readU32();
          const v76 = frame.stack.splice(frame.stack.length - a76, a76);
          frame.stack.push(rt.importFn(v76[0], v76[1]));
          break;
        }
        case 73: {
          const scargc = r.readU32();
          const scargv = frame.stack.splice(
            frame.stack.length - scargc,
            scargc,
          );
          const sccallee = pop(frame.stack);
          const scthis = pop(frame.stack);
          if (isClassHandle(sccallee) && sccallee.ctor !== NO_NAME) {
            const schome = Object.getPrototypeOf(sccallee.prototype);
            const scmeta = module.functions[sccallee.ctor];
            pushFrame(
              frames,
              module,
              sccallee.ctor,
              scthis,
              scargv,
              sccallee.ctorEnv,
              schome,
              frame.newTarget,
              undefined,
              undefined,
              sccallee.prototype,
            );
            frames[frames.length - 1].constructResult =
              (scmeta.flags & 16) !== 0 ? undefined : scthis;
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
          break;
        }
        case 60:
          frame.stack.push(+pop(frame.stack));
          break;
        case 61: {
          const yv = pop(frame.stack);
          const ys = yield { type: "yield", value: yv };
          frame.stack.push(ys);
          break;
        }
        case 74: {
          const ydi = pop(frame.stack);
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
          let yds: any = undefined;
          for (;;) {
            const ydr: any = Reflect.apply(ydn, ydit, [yds]);
            if (ydr.done) {
              frame.stack.push(ydr.value);
              break;
            }
            yds = yield { type: "yield", value: ydr.value };
          }
          break;
        }
        case 62:
          frame.stack.push(frame.homeObject);
          break;
        case 63: {
          const f63 = r.readU32();
          let home63 = pop(frame.stack);
          if (home63 === rt.__byteveilDynamicHome) {
            home63 = function (this: any, thisArg: any) {
              return Object.getPrototypeOf(thisArg);
            };
            home63.__byteveilDynamicHome = true;
          }
          frame.stack.push(rt.makeMethod(f63, frame.environment, home63));
          break;
        }
        case 64: {
          const o64 = pop(frame.stack);
          frame.stack.push(Object.getPrototypeOf(Object(o64)));
          break;
        }
        case 65: {
          const c65 = r.readU32();
          const sc65 = pop(frame.stack);
          const pr65 = pop(frame.stack);
          frame.stack.push(
            buildClass(rt, pr65, c65, sc65, frame.environment, pr65),
          );
          break;
        }
        case 66: {
          const p66 = r.readU32();
          const rec66 = pop(frame.stack);
          const sl66 = rt.privMap(p66).get(rec66);
          if (sl66 === undefined || !(p66 in sl66)) {
            throw new TypeError(
              "Byteveil VM: cannot read private field without an instance from the declaring class",
            );
          }
          const val66 = sl66[p66];
          if (frame.brand !== undefined) {
            const ex66 =
              typeof frame.brand === "function"
                ? frame.brand.prototype
                : frame.brand;
            if (!hasBrand(rec66, ex66)) {
              throw new TypeError(
                "Byteveil VM: cannot read private field without an instance from the declaring class",
              );
            }
          }
          if (
            val66 &&
            typeof val66 === "object" &&
            "get" in val66 &&
            typeof val66.get === "function"
          ) {
            frame.stack.push(val66.get.call(rec66));
          } else {
            frame.stack.push(val66);
          }
          break;
        }
        case 67: {
          const p67 = r.readU32();
          const v67 = pop(frame.stack);
          const rec67 = pop(frame.stack);
          const m67 = rt.privMap(p67);
          const sl67 = m67.get(rec67);
          if (sl67 === undefined || !(p67 in sl67)) {
            throw new TypeError(
              "Byteveil VM: cannot set private field without an instance from the declaring class",
            );
          }
          if (frame.brand !== undefined) {
            const ex67 =
              typeof frame.brand === "function"
                ? frame.brand.prototype
                : frame.brand;
            if (!hasBrand(rec67, ex67)) {
              throw new TypeError(
                "Byteveil VM: cannot set private field without an instance from the declaring class",
              );
            }
          }
          const cur67 = sl67[p67];
          if (
            cur67 &&
            typeof cur67 === "object" &&
            "set" in cur67 &&
            typeof cur67.set === "function"
          ) {
            cur67.set.call(rec67, v67);
          } else {
            sl67[p67] = v67;
          }
          break;
        }
        case 68: {
          const p68 = r.readU32();
          frame.stack.push(rt.privStatic[p68]);
          break;
        }
        case 69: {
          const p69 = r.readU32();
          rt.privStatic[p69] = pop(frame.stack);
          break;
        }
        case 86: {
          const p86 = r.readU32();
          const v86 = pop(frame.stack);
          const rec86 = pop(frame.stack);
          const m86 = rt.privMap(p86);
          let sl86 = m86.get(rec86);
          if (sl86 === undefined) {
            sl86 = {};
            m86.set(rec86, sl86);
          }
          sl86[p86] = v86;
          break;
        }
        case 43: {
          const i43 = r.readU32();
          const l43 = pop(frame.stack);
          frame.stack.push(l43 + module.constants[i43]);
          break;
        }
        case 44: {
          const i44 = r.readU32();
          const l44 = pop(frame.stack);
          frame.stack.push(l44 - module.constants[i44]);
          break;
        }
        case 45: {
          const i45 = r.readU32();
          const l45 = pop(frame.stack);
          frame.stack.push(l45 * module.constants[i45]);
          break;
        }
        case 46: {
          const i46 = r.readU32();
          const l46 = pop(frame.stack);
          frame.stack.push(l46 / module.constants[i46]);
          break;
        }
        case 47: {
          const i47 = r.readU32();
          const l47 = pop(frame.stack);
          frame.stack.push(l47 % module.constants[i47]);
          break;
        }
        case 48: {
          const r48 = pop(frame.stack);
          const l48 = pop(frame.stack);
          frame.stack.push(l48 & r48);
          break;
        }
        case 49: {
          const r49 = pop(frame.stack);
          const l49 = pop(frame.stack);
          frame.stack.push(l49 | r49);
          break;
        }
        case 50: {
          const r50 = pop(frame.stack);
          const l50 = pop(frame.stack);
          frame.stack.push(l50 ^ r50);
          break;
        }
        case 51: {
          const r51 = pop(frame.stack);
          const l51 = pop(frame.stack);
          frame.stack.push(l51 << r51);
          break;
        }
        case 52: {
          const r52 = pop(frame.stack);
          const l52 = pop(frame.stack);
          frame.stack.push(l52 >> r52);
          break;
        }
        case 53: {
          const r53 = pop(frame.stack);
          const l53 = pop(frame.stack);
          frame.stack.push(l53 >>> r53);
          break;
        }
        case 54:
          frame.stack.push(~pop(frame.stack));
          break;
        case 55: {
          const r55 = pop(frame.stack);
          const l55 = pop(frame.stack);
          frame.stack.push(l55 instanceof r55);
          break;
        }
        case 56: {
          const r56 = pop(frame.stack);
          const l56 = pop(frame.stack);
          frame.stack.push(l56 in r56);
          break;
        }
        case 57: {
          const k57 = pop(frame.stack);
          const o57 = pop(frame.stack);
          frame.stack.push(Reflect.deleteProperty(o57, k57));
          break;
        }
        case 70: {
          const isAsync70 = r.readU32() === 1;
          const res70 = pop(frame.stack);
          if (res70 === null || res70 === undefined) {
            frame.stack.push(null);
            break;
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
          const isAsync71 = r.readU32() === 1;
          const disp71 = pop(frame.stack);
          const rec71 = pop(frame.stack);
          let dres71;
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
          break;
        }
        case 58: {
          let ai = frames.length - 1;
          while (ai > 0 && frames[ai].isArrow) {
            ai--;
          }
          const af = frames[ai];
          if (!af.argumentsObject) af.argumentsObject = copyArgs(af.args);
          frame.stack.push(af.argumentsObject);
          break;
        }
        default:
          throw new Error("invalid opcode: " + op);
      }
    } catch (err) {
      let handled = false;
      while (frames.length > 0) {
        const fr = frames[frames.length - 1];
        const entry = findHandler(module, fr.functionId, fr.reader.pos - 1);
        if (entry) {
          fr.stack.push(err);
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
  module: any;
  globals: any;
  importMeta: any;
  importFn: any;
  tasks: any[] = [];
  nameToFunc: Record<string, number> = {};
  privMaps: any[] = [];
  privStatic: any[] = [];
  readonly __byteveilDynamicHome: symbol;
  constructor(module: any, globals: any, importMeta: any, importFn: any) {
    this.module = module;
    this.globals =
      globals || (typeof globalThis !== "undefined" ? globalThis : {});
    this.importMeta = importMeta || {};
    this.importFn =
      importFn ||
      function (this: any) {
        throw new Error("Byteveil VM: dynamic import is not configured");
      };
    this.tasks = [];
    this.nameToFunc = {};
    this.privMaps = [];
    this.privStatic = [];
    // 用于对象字面量访问器中 super 的动态 home 解析。
    this.__byteveilDynamicHome = Symbol("byteveil.dynamic.home");
    for (let i = 0; i < module.functions.length; i++) {
      const fn = module.functions[i];
      if (fn.nameIndex !== NO_NAME) {
        const nm = module.constants[fn.nameIndex];
        if (typeof nm === "string" && !(nm in this.nameToFunc)) {
          this.nameToFunc[nm] = i;
        }
      }
    }
  }
  privMap(pid: any) {
    let m = this.privMaps[pid];
    if (!m) {
      m = new WeakMap();
      this.privMaps[pid] = m;
    }
    return m;
  }
  spawn(
    fid: any,
    argv: any,
    thisArg: any,
    captured?: any,
    home?: any,
    newTarget?: any,
    brand?: any,
  ): any {
    let resolve: any, reject: any;
    const promise = new Promise(function (this: any, res: any, rej: any) {
      resolve = res;
      reject = rej;
    });
    const fnEntry = this.module.functions[fid];
    const bodyOffset = fnEntry ? fnEntry.bodyOffset : 0;
    let gen: any;
    if (bodyOffset > 0) {
      const frames: any[] = [];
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
      );
      frames[0].pauseAt = fnEntry.codeOffset + bodyOffset;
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
      );
      prologueGen.next();
      frames[0].pauseAt = undefined;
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
      );
    }
    this.tasks.push({
      gen: gen,
      done: false,
      waiting: false,
      hasResume: false,
      resumeIsError: false,
      resumeValue: undefined,
      resumeError: undefined,
      resolve: resolve,
      reject: reject,
    });
    return promise;
  }
  makeMethod(fid: any, env: any, home: any, brand: any) {
    // 方法句柄复用真实函数包装：保证 typeof / length / name 与原生一致，
    // 同时保留 home 供 super 解析；内部调用仍按 metadata 走帧。
    const fn: any = this.makeFunction(fid, env, home, brand);
    fn.__byteveilMethod = true;
    return fn;
  }
  makeFunction(fid: any, env: any, home?: any, brand?: any): any {
    const rt = this;
    const meta = this.module.functions[fid];
    const strict = meta ? (meta.flags & 2) !== 0 : false;
    // 严格函数句柄本身也由严格包装器创建（函数体内 use strict）：这样
    // caller / arguments 走 Function.prototype 的毒化访问器，既没有自有属性，
    // 直接访问时也能抛 TypeError。非严格函数保留 sloppy 包装器以归一 this。
    let fn: any;
    if (strict) {
      fn = function (this: any) {
        "use strict";
        return rt.callSync(
          fid,
          env,
          this,
          arguments,
          home,
          new.target,
          fn.brand !== undefined ? fn.brand : brand,
        );
      };
    } else {
      // 运行时是 ESM（严格）模块，包装器本身也严格；这里显式模拟 sloppy
      // this 绑定：null/undefined → 全局对象，原始值 → 装箱对象。
      fn = function (this: any) {
        let t = this;
        if (t === undefined || t === null) {
          t = rt.globals;
        } else if (typeof t !== "object" && typeof t !== "function") {
          t = Object(t);
        }
        return rt.callSync(
          fid,
          env,
          t,
          arguments,
          home,
          new.target,
          fn.brand !== undefined ? fn.brand : brand,
        );
      };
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
    fn.functionId = fid;
    fn.environment = env;
    fn.__functionId = fid;
    fn.__environment = env;
    // 保存 home 供内部 CALL 传播到子帧，否则类方法中的 super 解析会拿到 undefined。
    fn.home = home;
    fn.brand = brand;
    return fn;
  }
  callSync(
    fid: any,
    env: any,
    thisArg: any,
    args: any,
    home?: any,
    newTarget?: any,
    brand?: any,
  ): any {
    const meta = this.module.functions[fid];
    const strict = meta ? (meta.flags & 2) !== 0 : false;
    if (strict && (thisArg === globalThis || thisArg === this.globals)) {
      thisArg = undefined;
    } else if (!strict && thisArg === undefined) {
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
        const task = this.tasks[i];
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
          function (this: any, value: any) {
            task.waiting = false;
            task.resumeIsError = false;
            task.resumeValue = value;
            task.hasResume = true;
          },
          function (this: any, err: any) {
            task.waiting = false;
            task.resumeIsError = true;
            task.resumeError = err;
            task.hasResume = true;
          },
        );
      }
      let allDone = true;
      for (let k = 0; k < this.tasks.length; k++) {
        if (!this.tasks[k].done) {
          allDone = false;
          break;
        }
      }
      if (allDone) {
        return;
      }
      await new Promise(function (this: any, r: any) {
        setTimeout(r, 0);
      });
    }
  }
}

const ByteveilRuntime = {
  create: function (input: any, globals: any, importMeta: any, importFn: any) {
    // 输入为字节码容器 Uint8Array。
    const m = decode(input);
    const rt = new Runtime(m, globals, importMeta, importFn);
    return {
      call: function (this: any, fid: any, argv: any, thisArg: any) {
        const args = argv || [];
        if (isGenerator(m, fid)) {
          return makeGeneratorObject(rt, fid, undefined, thisArg, args);
        }
        if (isAsync(m, fid)) {
          const p = rt.spawn(fid, args, thisArg);
          rt.drive();
          return p;
        }
        const gen = run(rt, fid, args, thisArg);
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

/** 运行时实例：按函数编号调用字节码函数。 */
export interface RuntimeHandle {
  call(functionId: number, argv?: unknown[], thisArg?: unknown): unknown;
}

/** 宿主动态 import 实现。 */
export type ImportFn = (
  specifier: unknown,
  options?: unknown,
) => Promise<unknown>;

export interface CreateRuntimeOptions {
  /** 宿主全局对象（缺省当前 realm 的 globalThis）。 */
  globals?: object;
  /** 宿主提供的 import.meta 对象。 */
  importMeta?: object;
  /** 宿主提供的动态 import 实现。 */
  importFn?: ImportFn;
}

/** 用字节码容器创建一个运行时实例。 */
export function createRuntime(
  bytes: Uint8Array,
  options: CreateRuntimeOptions = {},
): RuntimeHandle {
  return ByteveilRuntime.create(
    bytes,
    options.globals ?? (globalThis as object),
    options.importMeta ?? {},
    options.importFn,
  );
}

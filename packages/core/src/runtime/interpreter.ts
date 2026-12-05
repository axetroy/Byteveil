/**
 * 栈式虚拟机解释器（M4：async/await 版）。
 *
 * 解释器主体是一个生成器：遇到 AWAIT 时 `yield` 挂起，由 {@link Runtime} 的
 * 任务调度器在 Promise settle 后恢复。async 函数调用返回 Promise；同步函数
 * 在同一生成器内执行到底。变量访问基于环境单元（Cell），支持闭包与 this。
 */

import { ByteveilError } from "../diagnostics/diagnostic.js";
import { NO_NAME, type BytecodeModule } from "../bytecode/container.js";
import { isOpcode, opcodeName, OP } from "../bytecode/isa.js";
import { BytecodeFormatError, BytecodeReader } from "../bytecode/reader.js";
import type { EnvironmentRecord, VMFrame } from "./frame.js";
import {
  callHost,
  getGlobal,
  getProperty,
  setProperty,
} from "./host-interop.js";

// 内部属性使用 string key（通过 defineProperty 设为不可枚举）。
// 注意：这些属性会出现在 Object.getOwnPropertyNames 中，但不会影响功能正确性。

/** VM 函数值句柄：携带定义处环境，CALL 时分派到对应 VM 帧。 */
export interface VMFunctionHandle {
  readonly __byteveilVM: true;
  readonly functionId: number;
  readonly environment?: EnvironmentRecord;
  /** 方法定义处的 home 对象（父原型 / 父构造），供 `super` 解析。 */
  readonly home?: object;
}

/** 判断是否为内部 VM 方法句柄（`make-method` 生成，非宿主可调用包装）。 */
function isVMMethodHandle(value: unknown): value is VMFunctionHandle {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __byteveilVM?: unknown }).__byteveilVM === true &&
    (value as { __byteveilMethod?: unknown }).__byteveilMethod === true
  );
}

/** 严格模式下不能作为标识符的未来保留字。 */
const STRICT_RESERVED_RE =
  /\b(?:implements|interface|let|package|private|protected|public|static|yield)\b/;

/** 严格模式下 eval / arguments 不能作为赋值目标。 */
const STRICT_EVAL_ARGS_RE = /\b(?:eval|arguments)\s*=/;

/**
 * 严格模式直接 eval 调用时校验代码字符串。
 * 若包含未来保留字或对 eval/arguments 赋值，抛 SyntaxError。
 */
function checkStrictEval(code: unknown): void {
  if (typeof code !== "string") return;
  if (STRICT_RESERVED_RE.test(code) || STRICT_EVAL_ARGS_RE.test(code)) {
    throw new SyntaxError("Invalid or unexpected token");
  }
}

export function makeVMFunction(
  functionId: number,
  environment?: EnvironmentRecord,
  home?: object,
): VMFunctionHandle {
  return { __byteveilVM: true, functionId, environment, home };
}

export function isVMFunctionHandle(value: unknown): value is VMFunctionHandle {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __byteveilVM?: unknown }).__byteveilVM === true
  );
}

/** VM 类句柄：持有原型对象与构造函数编号。 */
export interface VMClassHandle {
  readonly __byteveilClass: true;
  readonly prototype: object;
  readonly ctor: number;
  /** 父类构造（`extends` 时存在），用于静态继承与默认派生构造。 */
  readonly superCtor?: unknown;
  /** 类定义处的环境记录（构造器闭包环境），供 CONSTRUCT / 宿主 new 传入构造器。 */
  readonly ctorEnv?: EnvironmentRecord;
}

/** 运行时构造类的可构造函数（typeof 为 "function"，可 new，原型 constructor 自指）。 */
export function buildClassFunction(
  rt: {
    callSync(
      functionId: number,
      env: EnvironmentRecord | undefined,
      thisArg: unknown,
      args: unknown[],
      home?: object,
    ): unknown;
  },
  proto: object,
  ctor: number,
  superCtor?: unknown,
  ctorEnv?: EnvironmentRecord,
): unknown {
  const C = function (this: unknown, ...args: unknown[]) {
    // 宿主侧 new C()：创建实例并执行构造函数（构造器闭包环境为类定义处环境）。
    const instance = this instanceof C ? this : Object.create(proto);
    if (ctor !== NO_NAME) {
      rt.callSync(ctor, ctorEnv, instance, args, Object.getPrototypeOf(proto));
    } else if (superCtor !== undefined) {
      // 派生类无显式构造函数：默认执行父构造。
      Reflect.apply(superCtor as (...a: unknown[]) => unknown, instance, args);
    }
    return instance;
  };
  Object.defineProperty(C, "prototype", { value: proto, writable: false });
  // 只有当原型上没有自有 constructor 属性时，才设置 proto.constructor = C。
  // 这匹配原生行为：类体中通过计算属性名定义的 "constructor" 方法会覆盖默认 constructor。
  if (!Object.prototype.hasOwnProperty.call(proto, "constructor")) {
    Object.defineProperty(proto, "constructor", {
      value: C,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  // __byteveilClass / ctor 以不可枚举属性挂载（prototype 已单独定义）。
  Object.defineProperty(C, "__byteveilClass", { value: true });
  Object.defineProperty(C, "ctor", { value: ctor });
  if (superCtor !== undefined) {
    // 静态继承：C.__proto__ = 父构造，使静态方法 / 字段可经原型链查找。
    Object.setPrototypeOf(C, superCtor as object);
  }
  // 将 superCtor 与构造器闭包环境挂到类句柄上，供 CONSTRUCT 默认派生构造 / 构造器读取。
  Object.defineProperty(C, "superCtor", { value: superCtor });
  Object.defineProperty(C, "ctorEnv", { value: ctorEnv });
  return C;
}

export function isVMClassHandle(value: unknown): value is VMClassHandle {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    (value as { __byteveilClass?: unknown }).__byteveilClass === true
  );
}

export interface ExecuteOptions {
  args?: unknown[];
  thisValue?: unknown;
  globalObject?: object;
  /** 宿主提供的 import.meta 对象（缺省空对象）。 */
  importMeta?: object;
  /** 宿主提供的动态 import 实现（缺省抛「未配置」）。 */
  importFn?: ImportFn;
}

/** 宿主动态 import 实现：返回模块命名空间的 Promise。 */
export type ImportFn = (
  specifier: unknown,
  options?: unknown,
) => Promise<unknown>;

/** 缺省 importFn：未注入宿主实现时抛出明确错误。 */
function defaultImportFn(): Promise<unknown> {
  throw new Error("Byteveil VM: dynamic import is not configured");
}

function popStack(frame: VMFrame): unknown {
  if (frame.stack.length === 0) {
    throw new ByteveilError("Byteveil VM: operand stack underflow");
  }
  return frame.stack.pop();
}

/** 归一 this：strict 下 undefined 保持；sloppy 下 undefined → 全局对象。 */
function coerceThis(
  thisArg: unknown,
  strict: boolean,
  globals: object,
): unknown {
  if (strict && (thisArg === globalThis || thisArg === globals))
    return undefined;
  if (!strict && thisArg === undefined) return globals;
  return thisArg;
}

function pushFrame(
  frames: VMFrame[],
  module: BytecodeModule,
  functionId: number,
  thisValue: unknown,
  args: unknown[],
  captured?: EnvironmentRecord,
  home?: object,
  newTarget?: unknown,
  startOverride?: number,
  endOverride?: number,
): void {
  const fn = module.functions[functionId];
  if (!fn) {
    throw new ByteveilError(
      `Byteveil VM: invalid function index ${functionId}`,
    );
  }
  const cells = new Array(fn.localCount);
  for (let i = 0; i < fn.localCount; i++) {
    cells[i] = { value: undefined, initialized: false };
  }
  // 形参槽位全部初始化为已初始化（缺失实参为 undefined），避免误判 TDZ。
  for (let i = 0; i < fn.paramCount; i++) {
    cells[i]!.value = args[i];
    cells[i]!.initialized = true;
  }

  const reader = new BytecodeReader(
    module.code,
    fn.codeOffset + (startOverride ?? 0),
    fn.codeOffset + (endOverride ?? fn.codeLength),
  );
  frames.push({
    functionId,
    reader,
    environment: { parent: captured, cells },
    stack: [],
    thisValue,
    homeObject: home,
    args,
    newTarget,
    isArrow: (fn.flags & 8) !== 0,
  });
}

function resolveCell(
  frame: VMFrame,
  depth: number,
  index: number,
): { value: unknown; initialized: boolean } {
  let env: EnvironmentRecord | undefined = frame.environment;
  for (let i = 0; i < depth; i++) {
    env = env?.parent;
    if (!env) {
      throw new ByteveilError(
        `Byteveil VM: environment depth out of range: ${depth}`,
      );
    }
  }
  const cell = env!.cells[index];
  if (!cell) {
    throw new ByteveilError(`Byteveil VM: cell index out of range: ${index}`);
  }
  return cell;
}

function findHandler(
  module: BytecodeModule,
  functionId: number,
  ip: number,
): { handler: number } | undefined {
  for (const entry of module.exceptions) {
    if (
      entry.functionId === functionId &&
      ip >= entry.start &&
      ip < entry.end
    ) {
      return entry;
    }
  }
  return undefined;
}

function isAsyncFunction(module: BytecodeModule, functionId: number): boolean {
  const fn = module.functions[functionId];
  return !!fn && (fn.flags & 1) !== 0;
}

function isGeneratorFunction(
  module: BytecodeModule,
  functionId: number,
): boolean {
  const fn = module.functions[functionId];
  return !!fn && (fn.flags & 4) !== 0;
}

function isAsyncGeneratorFunction(
  module: BytecodeModule,
  functionId: number,
): boolean {
  const fn = module.functions[functionId];
  return !!fn && (fn.flags & 5) === 5; // async (1) | generator (4)
}

/** 生成器对象：按需驱动 VM 生成器，实现 next / return / throw 与自迭代。 */
function makeGeneratorObject(
  rt: Runtime,
  functionId: number,
  environment: EnvironmentRecord | undefined,
  thisArg: unknown,
  args: unknown[],
): Generator<unknown, unknown, unknown> {
  // 生成器函数：先在调用时执行 prologue（参数初始化），再创建 generator 复用同一帧。
  const fnEntry = rt.module.functions[functionId];
  const bodyOffset = fnEntry?.bodyOffset ?? 0;
  let gen: Generator<unknown, unknown, unknown>;
  if (bodyOffset > 0) {
    // 创建帧（全范围），设置 pauseAt 暂停点。
    const frames: VMFrame[] = [];
    pushFrame(frames, rt.module, functionId, thisArg, args, environment);
    frames[0]!.pauseAt = fnEntry!.codeOffset + bodyOffset;
    // 用已有帧运行 prologue - 到达 pauseAt 时暂停（不弹帧）。
    const prologueGen = runGenerator(
      rt,
      functionId,
      args,
      thisArg,
      environment,
      undefined,
      undefined,
      undefined,
      undefined,
      frames,
    );
    prologueGen.next(); // 运行 prologue 到 pauseAt
    // 清除暂停点，用同一帧创建 body generator。
    frames[0]!.pauseAt = undefined;
    gen = runGenerator(
      rt,
      functionId,
      args,
      thisArg,
      environment,
      undefined,
      undefined,
      undefined,
      undefined,
      frames,
    );
  } else {
    gen = runGenerator(rt, functionId, args, thisArg, environment);
  }
  let done = false;
  const step = (
    type: "next" | "return" | "throw",
    value: unknown,
  ): IteratorResult<unknown> => {
    if (done) return { value: undefined, done: true };
    let res: IteratorResult<unknown>;
    if (type === "throw") res = gen.throw(value);
    else if (type === "return") res = gen.return(value);
    else res = gen.next(value);
    if (res.done) {
      done = true;
      return { value: res.value, done: true };
    }
    const marker = res.value as { type?: string; value?: unknown } | undefined;
    if (marker && marker.type === "yield") {
      return { value: marker.value, done: false };
    }
    // 生成器内部出现 await（不支持）：直接返回该值。
    return { value: res.value, done: false };
  };
  // 异步生成器（async function*）：返回 async 迭代器，next/return/throw 返回
  // Promise。支持内层 await：驱动生成器时遇到 await 标记则等待其 Promise settle，
  // 再以其结果恢复；遇到 yield 标记则产出给调用方。
  if (isAsyncFunction(rt.module, functionId)) {
    const asyncStep = async (
      type: "next" | "return" | "throw",
      value: unknown,
    ): Promise<IteratorResult<unknown>> => {
      if (done) return { value: undefined, done: true };
      let res: IteratorResult<unknown>;
      if (type === "throw") res = gen.throw(value);
      else if (type === "return") res = gen.return(value);
      else res = gen.next(value);
      // 内层 await：OP.AWAIT 直接产出被 await 的原始值；非 yield 标记即视为 await，
      // 等待 settle 后以其结果恢复生成器（循环处理连续 await）。
      while (!res.done) {
        const marker = res.value as
          { type?: string; value?: unknown } | undefined;
        if (marker && marker.type === "yield") break;
        const resolved = await res.value;
        res = gen.next(resolved);
      }
      if (res.done) {
        done = true;
        return { value: res.value, done: true };
      }
      return { value: (res.value as { value?: unknown }).value, done: false };
    };
    const asyncIterator = {
      next: (value?: unknown) => asyncStep("next", value),
      return: (value?: unknown) => asyncStep("return", value),
      throw: (value?: unknown) => asyncStep("throw", value),
      [Symbol.asyncIterator]() {
        return asyncIterator;
      },
      [Symbol.iterator]() {
        return asyncIterator;
      },
    };
    return asyncIterator as unknown as Generator<unknown, unknown, unknown>;
  }
  const iterator: Generator<unknown, unknown, unknown> = {
    next: (value?: unknown) => step("next", value),
    return: (value?: unknown) => step("return", value),
    throw: (value?: unknown) => step("throw", value),
    [Symbol.iterator]() {
      return iterator;
    },
  } as Generator<unknown, unknown, unknown>;
  return iterator;
}

/** 异步生成器对象：返回异步迭代器，next/return/throw 返回 Promise。 */
function makeAsyncGeneratorObject(
  rt: Runtime,
  functionId: number,
  environment: EnvironmentRecord | undefined,
  thisArg: unknown,
  args: unknown[],
): AsyncGenerator<unknown, unknown, unknown> {
  const fnEntry = rt.module.functions[functionId];
  const bodyOffset = fnEntry?.bodyOffset ?? 0;
  let gen: Generator<unknown, unknown, unknown>;
  if (bodyOffset > 0) {
    // 创建帧（全范围），设置 pauseAt 暂停点。
    const frames: VMFrame[] = [];
    pushFrame(frames, rt.module, functionId, thisArg, args, environment);
    frames[0]!.pauseAt = fnEntry!.codeOffset + bodyOffset;
    // 用已有帧运行 prologue - 到达 pauseAt 时暂停（不弹帧）。
    const prologueGen = runGenerator(
      rt,
      functionId,
      args,
      thisArg,
      environment,
      undefined,
      undefined,
      undefined,
      undefined,
      frames,
    );
    prologueGen.next(); // 运行 prologue 到 pauseAt
    // 清除暂停点，用同一帧创建 body generator。
    frames[0]!.pauseAt = undefined;
    gen = runGenerator(
      rt,
      functionId,
      args,
      thisArg,
      environment,
      undefined,
      undefined,
      undefined,
      undefined,
      frames,
    );
  } else {
    gen = runGenerator(rt, functionId, args, thisArg, environment);
  }
  let done = false;
  const step = async (
    type: "next" | "return" | "throw",
    value: unknown,
  ): Promise<IteratorResult<unknown>> => {
    if (done) return { value: undefined, done: true };
    let res: IteratorResult<unknown>;
    if (type === "throw") res = gen.throw(value);
    else if (type === "return") res = gen.return(value);
    else res = gen.next(value);
    if (res.done) {
      done = true;
      return { value: res.value, done: true };
    }
    const marker = res.value as { type?: string; value?: unknown } | undefined;
    if (marker && marker.type === "yield") {
      return { value: marker.value, done: false };
    }
    // 内层 await：OP.AWAIT 直接产出被 await 的原始值；非 yield 标记即视为 await，
    // 等待 settle 后以其结果恢复生成器（循环处理连续 await）。
    while (!res.done) {
      const marker = res.value as
        { type?: string; value?: unknown } | undefined;
      if (marker && marker.type === "yield") break;
      const resolved = await res.value;
      res = gen.next(resolved);
    }
    if (res.done) {
      done = true;
      return { value: res.value, done: true };
    }
    return { value: (res.value as { value?: unknown }).value, done: false };
  };
  const asyncIterator: AsyncIterator<unknown, unknown, unknown> = {
    next: (value?: unknown) => step("next", value),
    return: (value?: unknown) => step("return", value),
    throw: (value?: unknown) => step("throw", value),
    [Symbol.asyncIterator]() {
      return asyncIterator;
    },
    [Symbol.iterator]() {
      return asyncIterator;
    },
  };
  return asyncIterator;
}

interface Task {
  readonly gen: Generator<unknown, unknown, unknown>;
  done: boolean;
  waiting: boolean;
  hasResume: boolean;
  resumeIsError: boolean;
  resumeValue: unknown;
  resumeError: unknown;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

/** 生成器形式的解释器主体：遇到 AWAIT 时挂起。 */
function* runGenerator(
  rt: Runtime,
  functionId: number,
  args: unknown[],
  thisValue: unknown,
  captured?: EnvironmentRecord,
  home?: object,
  newTarget?: unknown,
  startOverride?: number,
  endOverride?: number,
  existingFrames?: VMFrame[],
): Generator<unknown, unknown, unknown> {
  const module = rt.module;
  const frames: VMFrame[] = existingFrames ?? [];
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
    );
  }

  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    const reader = frame.reader;

    // 生成器 prologue 暂停：reader 到达 pauseAt 时暂停（不弹帧）。
    if (frame.pauseAt !== undefined && reader.pos >= frame.pauseAt) {
      return;
    }

    if (reader.remaining() === 0) {
      frames.pop();
      const value: unknown =
        frame.constructResult !== undefined ? frame.constructResult : undefined;
      if (frames.length > 0) frames[frames.length - 1]!.stack.push(value);
      else return value;
      continue;
    }

    const op = reader.readU8();
    if (!isOpcode(op)) {
      throw new BytecodeFormatError(`invalid opcode ${op} @ ${reader.pos - 1}`);
    }

    try {
      switch (op) {
        case OP.NOP:
          break;
        case OP.PUSH_CONST: {
          const index = reader.readU32();
          if (index >= module.constants.length) {
            throw new BytecodeFormatError(
              `constant index out of range: ${index}`,
            );
          }
          frame.stack.push(module.constants[index]);
          break;
        }
        case OP.PUSH_UNDEFINED:
          frame.stack.push(undefined);
          break;
        case OP.LOAD_LOCAL: {
          const slot = reader.readU32();
          const cell = resolveCell(frame, 0, slot);
          if (!cell.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          frame.stack.push(cell.value);
          break;
        }
        case OP.STORE_LOCAL: {
          const slot = reader.readU32();
          const cell = resolveCell(frame, 0, slot);
          cell.value = popStack(frame);
          cell.initialized = true;
          break;
        }
        case OP.LOAD_UP: {
          const depth = reader.readU32();
          const slot = reader.readU32();
          const cell = resolveCell(frame, depth, slot);
          if (!cell.initialized) {
            throw new ReferenceError(
              "Byteveil VM: cannot access binding before initialization",
            );
          }
          frame.stack.push(cell.value);
          break;
        }
        case OP.STORE_UP: {
          const depth = reader.readU32();
          const slot = reader.readU32();
          const cell = resolveCell(frame, depth, slot);
          cell.value = popStack(frame);
          cell.initialized = true;
          break;
        }
        case OP.MAKE_CLOSURE: {
          const fid = reader.readU32();
          frame.stack.push(rt.makeFunction(fid, frame.environment));
          break;
        }
        case OP.REST: {
          const start = reader.readU32();
          frame.stack.push(frame.args.slice(start));
          break;
        }
        case OP.MAKE_CLASS: {
          const ctor = reader.readU32();
          const proto = popStack(frame);
          frame.stack.push(
            buildClassFunction(
              rt,
              proto as object,
              ctor,
              undefined,
              frame.environment,
            ),
          );
          break;
        }
        case OP.MAKE_DERIVED_CLASS: {
          const ctor = reader.readU32();
          const superCtor = popStack(frame);
          const proto = popStack(frame);
          frame.stack.push(
            buildClassFunction(
              rt,
              proto as object,
              ctor,
              superCtor,
              frame.environment,
            ),
          );
          break;
        }
        case OP.MAKE_METHOD: {
          const fid = reader.readU32();
          const home = popStack(frame);
          frame.stack.push(
            rt.makeHandle(fid, frame.environment, home as object),
          );
          break;
        }
        case OP.LOAD_HOME:
          frame.stack.push(frame.homeObject);
          break;
        case OP.GET_PROTO: {
          const object = popStack(frame);
          frame.stack.push(Object.getPrototypeOf(Object(object)));
          break;
        }
        case OP.GET_PRIV: {
          const privId = reader.readU32();
          const receiver = popStack(frame);
          const slot = rt.privMap(privId).get(receiver as object);
          if (slot === undefined) {
            // 与原生一致：非类实例访问私有字段抛 TypeError（品牌检查）。
            throw new TypeError(
              `Byteveil VM: cannot read private field without an instance from the declaring class`,
            );
          }
          const value = slot[privId];
          // 如果是访问器，value 是 { get, set } 对象，调用 getter
          if (
            value &&
            typeof value === "object" &&
            "get" in value &&
            typeof value.get === "function"
          ) {
            frame.stack.push(value.get.call(receiver));
          } else {
            frame.stack.push(value);
          }
          break;
        }
        case OP.SET_PRIV: {
          const privId = reader.readU32();
          const value = popStack(frame);
          const receiver = popStack(frame);
          const map = rt.privMap(privId);
          let slot = map.get(receiver as object);
          if (slot === undefined) {
            slot = {};
            map.set(receiver as object, slot);
          }
          const current = slot[privId];
          // 如果是访问器，调用 setter
          if (
            current &&
            typeof current === "object" &&
            "set" in current &&
            typeof current.set === "function"
          ) {
            current.set.call(receiver, value);
          } else {
            slot[privId] = value;
          }
          break;
        }
        case OP.GET_PRIV_STATIC: {
          const privId = reader.readU32();
          frame.stack.push(rt.privStatic[privId]);
          break;
        }
        case OP.SET_PRIV_STATIC: {
          const privId = reader.readU32();
          const value = popStack(frame);
          rt.privStatic[privId] = value;
          break;
        }
        case OP.CONSTRUCT: {
          const argc = reader.readU32();
          const argv = frame.stack.splice(frame.stack.length - argc, argc);
          const callee = popStack(frame);
          if (isVMClassHandle(callee)) {
            const instance = Object.create(callee.prototype as object);
            const home = Object.getPrototypeOf(callee.prototype as object);
            const ctor = callee.ctor;
            if (ctor !== NO_NAME) {
              if (isAsyncFunction(module, ctor)) {
                // 异步构造函数（罕见）：返回 Promise<实例>。
                const p = rt.spawn(
                  ctor,
                  argv,
                  instance,
                  callee.ctorEnv,
                  home,
                  callee,
                );
                frame.stack.push(p);
              } else {
                // 构造器闭包环境 = 类定义处环境，使实例字段初始化可捕获外层变量。
                // new.target = 被 new 的类句柄。
                pushFrame(
                  frames,
                  module,
                  ctor,
                  instance,
                  argv,
                  callee.ctorEnv,
                  home,
                  callee,
                );
                frames[frames.length - 1]!.constructResult = instance;
              }
            } else {
              const superCtor = callee.superCtor;
              if (superCtor !== undefined) {
                // 派生类无显式构造函数：默认执行父构造，并传播 new.target = 被 new 的类。
                if (isVMClassHandle(superCtor) && superCtor.ctor !== NO_NAME) {
                  const parentHome = Object.getPrototypeOf(
                    superCtor.prototype as object,
                  );
                  rt.callSync(
                    superCtor.ctor,
                    superCtor.ctorEnv,
                    instance,
                    argv,
                    parentHome,
                    callee,
                  );
                } else {
                  Reflect.apply(
                    superCtor as (...a: unknown[]) => unknown,
                    instance,
                    argv,
                  );
                }
                frame.stack.push(instance);
              } else {
                frame.stack.push(instance);
              }
            }
          } else if (typeof callee === "function") {
            frame.stack.push(Reflect.construct(callee, argv));
          } else {
            throw new TypeError(
              "Byteveil VM: construct target is not constructible",
            );
          }
          break;
        }
        case OP.LOAD_GLOBAL: {
          const nameIndex = reader.readU32();
          const name = module.constants[nameIndex];
          if (
            nameIndex >= module.constants.length ||
            typeof name !== "string"
          ) {
            throw new BytecodeFormatError(
              `invalid global name index: ${nameIndex}`,
            );
          }
          // 读取未声明的全局标识符抛 ReferenceError（与 ECMAScript 一致）。
          if (!(name in (rt.globals as object))) {
            throw new ReferenceError(`${name} is not defined`);
          }
          frame.stack.push(getGlobal(rt.globals, name));
          break;
        }
        case OP.TYPEOF_GLOBAL: {
          // typeof 未声明标识符：返回 "undefined" 而不抛错。
          const name = popStack(frame) as string;
          const g = rt.globals as object;
          frame.stack.push(name in g ? typeof getGlobal(g, name) : "undefined");
          break;
        }
        case OP.SUPER_GET: {
          // super.x：Reflect.get(home, key, this)，receiver 为当前 this。
          const key = popStack(frame);
          const home = popStack(frame);
          frame.stack.push(
            Reflect.get(Object(home), key as PropertyKey, frame.thisValue),
          );
          break;
        }
        case OP.MAKE_ACCESSOR: {
          // 访问器闭包：携带 home（父原型/父类）以支持 super。
          const fn = reader.readU32();
          const home = popStack(frame);
          frame.stack.push(
            rt.makeFunction(fn, frame.environment, home as object | undefined),
          );
          break;
        }
        case OP.GET_ITERATOR: {
          // 弹出值，调用 value[Symbol.iterator]()，压入迭代器。
          const value = popStack(frame);
          const method = getProperty(value, Symbol.iterator);
          frame.stack.push(callHost(method, value, []));
          break;
        }
        case OP.ITERATOR_STEP: {
          // 弹出迭代器，调用 iter.next()，压入结果。
          const iter = popStack(frame);
          const nextMethod = getProperty(iter, "next");
          frame.stack.push(callHost(nextMethod, iter, []));
          break;
        }
        case OP.ITERATOR_CLOSE: {
          // 弹出迭代器，若存在 return 方法则调用。
          const iter = popStack(frame);
          const returnMethod = getProperty(iter, "return");
          if (typeof returnMethod === "function") {
            callHost(returnMethod, iter, []);
          }
          break;
        }
        case OP.GET_PROP: {
          const key = popStack(frame);
          const object = popStack(frame);
          frame.stack.push(getProperty(object, key));
          break;
        }
        case OP.SET_PROP: {
          const value = popStack(frame);
          const key = popStack(frame);
          const object = popStack(frame);
          if (object === null || object === undefined)
            throw new TypeError(
              `cannot set property '${String(key)}' of ${object}`,
            );
          setProperty(object, key, value);
          break;
        }
        case OP.DUP:
          frame.stack.push(frame.stack[frame.stack.length - 1]);
          break;
        case OP.POP:
          popStack(frame);
          break;
        case OP.ADD: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) + (right as number));
          break;
        }
        case OP.SUB: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) - (right as number));
          break;
        }
        case OP.MUL: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) * (right as number));
          break;
        }
        case OP.DIV: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) / (right as number));
          break;
        }
        case OP.MOD: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) % (right as number));
          break;
        }
        case OP.EXP: {
          const right = popStack(frame);
          const left = popStack(frame);
          // ** 与原生一致：使用 ToNumeric 语义（BigInt 也可）。
          frame.stack.push((left as number) ** (right as number));
          break;
        }
        case OP.STRICT_EQ: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push(left === right);
          break;
        }
        case OP.STRICT_NEQ: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push(left !== right);
          break;
        }
        case OP.EQ: {
          const right = popStack(frame);
          const left = popStack(frame);
          // eslint-disable-next-line eqeqeq
          frame.stack.push((left as never) == (right as never));
          break;
        }
        case OP.NEQ: {
          const right = popStack(frame);
          const left = popStack(frame);
          // eslint-disable-next-line eqeqeq
          frame.stack.push((left as never) != (right as never));
          break;
        }
        case OP.LT: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) < (right as number));
          break;
        }
        case OP.GT: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) > (right as number));
          break;
        }
        case OP.LTE: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) <= (right as number));
          break;
        }
        case OP.GTE: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) >= (right as number));
          break;
        }
        case OP.LOAD_THIS:
          frame.stack.push(frame.thisValue);
          break;
        case OP.NEW_OBJECT:
          frame.stack.push({});
          break;
        case OP.NEW_ARRAY: {
          const length = reader.readU32();
          frame.stack.push(new Array(length));
          break;
        }
        case OP.TYPEOF:
          frame.stack.push(typeof popStack(frame));
          break;
        case OP.VOID:
          popStack(frame);
          frame.stack.push(undefined);
          break;
        case OP.NOT:
          frame.stack.push(!popStack(frame));
          break;
        case OP.NEG:
          frame.stack.push(-(popStack(frame) as number));
          break;
        case OP.JUMP: {
          const target = reader.readU32();
          reader.pos = target;
          break;
        }
        case OP.JUMP_IF_FALSE: {
          const target = reader.readU32();
          if (!popStack(frame)) reader.pos = target;
          break;
        }
        case OP.CALL: {
          const argc = reader.readU32();
          const argv = frame.stack.splice(frame.stack.length - argc, argc);
          const callee = popStack(frame);
          const thisArg = popStack(frame);
          if (isVMMethodHandle(callee)) {
            if (isAsyncGeneratorFunction(module, callee.functionId)) {
              // 异步生成器：返回异步生成器对象，由调度器驱动。
              frame.stack.push(
                makeAsyncGeneratorObject(
                  rt,
                  callee.functionId,
                  callee.environment,
                  thisArg,
                  argv,
                ),
              );
            } else if (isGeneratorFunction(module, callee.functionId)) {
              // 生成器 VM 函数：返回惰性迭代器对象。
              frame.stack.push(
                makeGeneratorObject(
                  rt,
                  callee.functionId,
                  callee.environment,
                  thisArg,
                  argv,
                ),
              );
            } else if (isAsyncFunction(module, callee.functionId)) {
              // 异步 VM 函数：返回 Promise，由调度器驱动。
              frame.stack.push(
                rt.spawn(
                  callee.functionId,
                  argv,
                  thisArg,
                  callee.environment,
                  callee.home,
                ),
              );
            } else {
              const fnMeta = module.functions[callee.functionId];
              const isStrict = fnMeta ? (fnMeta.flags & 2) !== 0 : false;
              pushFrame(
                frames,
                module,
                callee.functionId,
                coerceThis(thisArg, isStrict, rt.globals),
                argv,
                callee.environment,
                callee.home,
              );
            }
          } else if (
            callee !== null &&
            (typeof callee === "object" || typeof callee === "function") &&
            (callee as { __byteveilVM?: boolean }).__byteveilVM === true
          ) {
            // VM 函数句柄（对象句柄或 makeFunction 真实函数）。
            // 同步函数压入同一帧栈（与生成式 Runtime 一致），
            // 使箭头函数的词法 this / arguments 可跨帧向上解析。
            const handle = callee as VMFunctionHandle;
            if (
              isAsyncFunction(module, handle.functionId) ||
              isGeneratorFunction(module, handle.functionId)
            ) {
              frame.stack.push(
                rt.callSync(
                  handle.functionId,
                  handle.environment,
                  thisArg,
                  argv,
                  handle.home,
                ),
              );
            } else {
              const fnMeta = module.functions[handle.functionId];
              const isStrict = fnMeta ? (fnMeta.flags & 2) !== 0 : false;
              pushFrame(
                frames,
                module,
                handle.functionId,
                coerceThis(thisArg, isStrict, rt.globals),
                argv,
                handle.environment,
                handle.home,
              );
            }
          } else {
            // 严格模式直接 eval 调用：校验代码字符串中的保留字。
            const fnMeta = module.functions[frame.functionId];
            const isStrict = fnMeta ? (fnMeta.flags & 2) !== 0 : false;
            if (
              isStrict &&
              callee === (rt.globals as Record<string, unknown>).eval &&
              typeof argv[0] === "string"
            ) {
              checkStrictEval(argv[0]);
            }
            frame.stack.push(callHost(callee, thisArg, argv));
          }
          break;
        }
        case OP.TO_NUMBER:
          // 一元加号语义：ToNumber（对象走 valueOf/toString；BigInt/Symbol 抛错）。
          frame.stack.push(+(popStack(frame) as number));
          break;
        case OP.AWAIT: {
          // 挂起当前任务，等待被 await 的 Promise settle。
          const awaited = popStack(frame);
          const resolved = yield awaited;
          frame.stack.push(resolved);
          break;
        }
        case OP.YIELD: {
          // 生成器产出：挂起当前任务，next(v) 的 v 作为 yield 结果。
          const produced = popStack(frame);
          const sent = yield { type: "yield", value: produced };
          frame.stack.push(sent);
          break;
        }
        case OP.YIELD_DELEGATE: {
          // yield*：取得迭代器，逐个 next(sent) 并产出；done 时压入迭代器返回值。
          const iterable = popStack(frame);
          const iteratorMethod = getProperty(iterable, Symbol.iterator);
          if (typeof iteratorMethod !== "function") {
            throw new TypeError("Byteveil VM: value is not iterable");
          }
          const iterator = callHost(iteratorMethod, iterable, []);
          if (
            iterator === null ||
            (typeof iterator !== "object" && typeof iterator !== "function")
          ) {
            throw new TypeError("Byteveil VM: iterator is not an object");
          }
          const nextMethod = getProperty(iterator, "next");
          if (typeof nextMethod !== "function") {
            throw new TypeError("Byteveil VM: iterator has no next method");
          }
          let sent: unknown = undefined;
          for (;;) {
            const result = callHost(nextMethod, iterator, [sent]) as {
              value: unknown;
              done: boolean;
            };
            if (result.done) {
              frame.stack.push(result.value);
              break;
            }
            sent = yield { type: "yield", value: result.value };
          }
          break;
        }
        case OP.ADD_CONST: {
          const index = reader.readU32();
          const left = popStack(frame);
          frame.stack.push(
            (left as number) + (module.constants[index] as number),
          );
          break;
        }
        case OP.SUB_CONST: {
          const index = reader.readU32();
          const left = popStack(frame);
          frame.stack.push(
            (left as number) - (module.constants[index] as number),
          );
          break;
        }
        case OP.MUL_CONST: {
          const index = reader.readU32();
          const left = popStack(frame);
          frame.stack.push(
            (left as number) * (module.constants[index] as number),
          );
          break;
        }
        case OP.DIV_CONST: {
          const index = reader.readU32();
          const left = popStack(frame);
          frame.stack.push(
            (left as number) / (module.constants[index] as number),
          );
          break;
        }
        case OP.MOD_CONST: {
          const index = reader.readU32();
          const left = popStack(frame);
          frame.stack.push(
            (left as number) % (module.constants[index] as number),
          );
          break;
        }
        case OP.BIT_AND: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) & (right as number));
          break;
        }
        case OP.BIT_OR: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) | (right as number));
          break;
        }
        case OP.BIT_XOR: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) ^ (right as number));
          break;
        }
        case OP.SHL: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) << (right as number));
          break;
        }
        case OP.SHR: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) >> (right as number));
          break;
        }
        case OP.USHR: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) >>> (right as number));
          break;
        }
        case OP.BIT_NOT:
          frame.stack.push(~(popStack(frame) as number));
          break;
        case OP.INSTANCEOF: {
          const right = popStack(frame);
          const left = popStack(frame);
          // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
          frame.stack.push((left as object) instanceof (right as Function));
          break;
        }
        case OP.IN: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as PropertyKey) in (right as object));
          break;
        }
        case OP.DELETE: {
          const key = popStack(frame);
          const object = popStack(frame);
          frame.stack.push(
            Reflect.deleteProperty(object as object, key as PropertyKey),
          );
          break;
        }
        case OP.USING: {
          // 声明处：弹出资源，压入其释放方法（资源为 null/undefined 时压入 null）。
          const isAsync = reader.readU32() === 1;
          const resource = popStack(frame);
          if (resource === null || resource === undefined) {
            frame.stack.push(null);
            break;
          }
          const disposeKey = isAsync ? Symbol.asyncDispose : Symbol.dispose;
          const disposeMethod = (resource as Record<symbol, unknown>)[
            disposeKey
          ];
          if (
            !isVMFunctionHandle(disposeMethod) &&
            typeof disposeMethod !== "function"
          ) {
            throw new TypeError(
              `Byteveil VM: resource has no ${
                isAsync ? "Symbol.asyncDispose" : "Symbol.dispose"
              } method`,
            );
          }
          frame.stack.push(disposeMethod);
          break;
        }
        case OP.DISPOSE: {
          // 作用域退出：弹出释放方法与资源并调用；async 释放需 await（挂起）。
          const isAsync = reader.readU32() === 1;
          const disposeMethod = popStack(frame);
          const resource = popStack(frame);
          let result: unknown;
          if (isVMFunctionHandle(disposeMethod)) {
            // VM 闭包：经 callSync 同步驱动（async 函数返回 Promise）。
            result = rt.callSync(
              disposeMethod.functionId,
              disposeMethod.environment,
              resource,
              [],
              disposeMethod.home,
            );
          } else if (typeof disposeMethod === "function") {
            result = disposeMethod.call(resource);
          } else {
            break;
          }
          if (isAsync) {
            yield result;
          }
          break;
        }
        case OP.LOAD_NEW_TARGET:
          frame.stack.push(frame.newTarget);
          break;
        case OP.LOAD_IMPORT_META:
          frame.stack.push(rt.importMeta);
          break;
        case OP.DYNAMIC_IMPORT: {
          // 动态 import：调用宿主 importFn(source[, options])，压入其 Promise。
          const argc = reader.readU32();
          const argv = frame.stack.splice(frame.stack.length - argc, argc);
          frame.stack.push(rt.importFn(argv[0], argv[1]));
          break;
        }
        case OP.SUPER_CALL: {
          // 调用父构造并传播当前 new.target（thisArg 为已存在的实例）。
          const argc = reader.readU32();
          const argv = frame.stack.splice(frame.stack.length - argc, argc);
          const callee = popStack(frame);
          const thisArg = popStack(frame);
          if (isVMClassHandle(callee) && callee.ctor !== NO_NAME) {
            const home = Object.getPrototypeOf(callee.prototype as object);
            frame.stack.push(
              rt.callSync(
                callee.ctor,
                callee.ctorEnv,
                thisArg,
                argv,
                home,
                frame.newTarget,
              ),
            );
          } else {
            frame.stack.push(callHost(callee, thisArg, argv));
          }
          break;
        }
        case OP.LOAD_ARGUMENTS:
          // 箭头函数词法 arguments：向上取最近非箭头帧的 arguments 对象。
          {
            let i = frames.length - 1;
            while (i > 0 && frames[i]!.isArrow) i--;
            const f = frames[i]!;
            if (!f.argumentsObject) f.argumentsObject = Array.from(f.args);
            frame.stack.push(f.argumentsObject);
          }
          break;
        case OP.RETURN: {
          const value =
            frame.constructResult !== undefined
              ? frame.constructResult
              : frame.stack.pop();
          frames.pop();
          if (frames.length > 0) frames[frames.length - 1]!.stack.push(value);
          else return value;
          break;
        }
        case OP.THROW:
          throw popStack(frame);
        case OP.HALT:
          return undefined;
        default:
          throw new BytecodeFormatError(
            `未实现的 Opcode: ${opcodeName(op)} (${op})`,
          );
      }
    } catch (err) {
      // 异常处理：在当前帧及调用者中查找处理器；命中则跳转，否则继续传播。
      let handled = false;
      while (frames.length > 0) {
        const f = frames[frames.length - 1]!;
        const entry = findHandler(module, f.functionId, f.reader.pos - 1);
        if (entry) {
          f.stack.push(err);
          f.reader.pos = entry.handler;
          handled = true;
          break;
        }
        frames.pop();
      }
      if (!handled) throw err;
      continue;
    }
  }

  return undefined;
}

/** 任务调度器：驱动一个或多个 async 任务直到全部完成。 */
class Runtime {
  readonly tasks: Task[] = [];
  readonly nameToFunc: Record<string, number>;
  /** 私有实例字段存储：privId → WeakMap(实例 → {privId: 值})，惰性创建。 */
  readonly privMaps: WeakMap<object, Record<number, unknown>>[] = [];
  /** 私有静态字段存储：privId → 值（每类一份，模块级共享槽）。 */
  readonly privStatic: (unknown | undefined)[] = [];

  privMap(privId: number): WeakMap<object, Record<number, unknown>> {
    let m = this.privMaps[privId];
    if (!m) {
      m = new WeakMap();
      this.privMaps[privId] = m;
    }
    return m;
  }

  constructor(
    readonly module: BytecodeModule,
    readonly globals: object,
    /** 宿主提供的 import.meta 对象（每模块一份）。 */
    readonly importMeta: object = {},
    /** 宿主提供的动态 import 实现。 */
    readonly importFn: ImportFn = defaultImportFn,
  ) {
    this.nameToFunc = {};
    for (let i = 0; i < module.functions.length; i++) {
      const fn = module.functions[i]!;
      if (fn.nameIndex !== NO_NAME) {
        const name = module.constants[fn.nameIndex];
        if (typeof name === "string" && !(name in this.nameToFunc)) {
          this.nameToFunc[name] = i;
        }
      }
    }
  }

  /** 创建内部 VM 方法句柄（非宿主可调用），CALL 时直接压帧并携带 home。 */
  makeHandle(
    functionId: number,
    environment?: EnvironmentRecord,
    home?: object,
  ): VMFunctionHandle {
    const handle = makeVMFunction(functionId, environment, home);
    // 标记为内部方法句柄：CALL 时直接压帧，避免宿主包装丢失 this / home。
    return Object.assign(handle, { __byteveilMethod: true });
  }

  /** 创建宿主可调用的 VM 函数（带句柄元数据，内部调用仍走帧）。 */
  makeFunction(
    functionId: number,
    environment?: EnvironmentRecord,
    home?: object,
  ): VMFunctionHandle {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const rt = this;
    const meta = this.module.functions[functionId];
    const strict = meta ? (meta.flags & 2) !== 0 : false;
    const fn = function (this: unknown, ...args: unknown[]) {
      // sloppy 函数普通调用：undefined this 归一为全局对象（strict 保持 undefined）。
      const t = !strict && this === undefined ? rt.globals : this;
      // new.target 由调用方式决定：Reflect.construct 时为构造函数本身，普通调用为 undefined。
      return rt.callSync(functionId, environment, t, args, home, new.target);
    };
    const name =
      meta && meta.nameIndex !== NO_NAME
        ? String(this.module.constants[meta.nameIndex])
        : "";
    Object.defineProperty(fn, "length", {
      value: meta ? meta.paramCount : 0,
      configurable: true,
    });
    Object.defineProperty(fn, "name", { value: name, configurable: true });
    if (strict) {
      // 严格模式函数禁止访问 arguments / caller。
      const poison = function () {
        throw new TypeError("'arguments' / 'caller' are not accessible");
      };
      Object.defineProperty(fn, "arguments", {
        get: poison,
        configurable: true,
      });
      Object.defineProperty(fn, "caller", { get: poison, configurable: true });
    }
    return Object.assign(fn, {
      __byteveilVM: true,
      functionId,
      environment,
      home,
      __functionId: functionId,
      __environment: environment,
    }) as unknown as VMFunctionHandle;
  }

  /** 宿主侧同步调用：非 async 驱动生成器到完成；async 返回 Promise。 */
  callSync(
    functionId: number,
    environment: EnvironmentRecord | undefined,
    thisArg: unknown,
    args: unknown[],
    home?: object,
    newTarget?: unknown,
  ): unknown {
    const meta = this.module.functions[functionId];
    const strict = meta ? (meta.flags & 2) !== 0 : false;
    thisArg = coerceThis(thisArg, strict, this.globals);
    if (isGeneratorFunction(this.module, functionId)) {
      return makeGeneratorObject(this, functionId, environment, thisArg, args);
    }
    if (isAsyncFunction(this.module, functionId)) {
      return this.spawn(
        functionId,
        args,
        thisArg,
        environment,
        home,
        newTarget,
      );
    }
    const gen = runGenerator(
      this,
      functionId,
      args,
      thisArg,
      environment,
      home,
      newTarget,
    );
    let step = gen.next();
    while (!step.done) step = gen.next();
    return step.value;
  }

  spawn(
    functionId: number,
    args: unknown[],
    thisArg: unknown,
    captured?: EnvironmentRecord,
    home?: object,
    newTarget?: unknown,
  ): Promise<unknown> {
    let resolve!: (value: unknown) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const fnEntry = this.module.functions[functionId];
    const bodyOffset = fnEntry?.bodyOffset ?? 0;
    let gen: Generator<unknown, unknown, unknown>;
    if (bodyOffset > 0) {
      const frames: VMFrame[] = [];
      pushFrame(
        frames,
        this.module,
        functionId,
        thisArg,
        args,
        captured,
        home,
        newTarget,
      );
      frames[0]!.pauseAt = fnEntry!.codeOffset + bodyOffset;
      const prologueGen = runGenerator(
        this,
        functionId,
        args,
        thisArg,
        captured,
        home,
        newTarget,
        undefined,
        undefined,
        frames,
      );
      prologueGen.next();
      frames[0]!.pauseAt = undefined;
      gen = runGenerator(
        this,
        functionId,
        args,
        thisArg,
        captured,
        home,
        newTarget,
        undefined,
        undefined,
        frames,
      );
    } else {
      gen = runGenerator(
        this,
        functionId,
        args,
        thisArg,
        captured,
        home,
        newTarget,
      );
    }
    this.tasks.push({
      gen,
      done: false,
      waiting: false,
      hasResume: false,
      resumeIsError: false,
      resumeValue: undefined,
      resumeError: undefined,
      resolve,
      reject,
    });
    return promise;
  }

  async drive(): Promise<void> {
    for (;;) {
      for (const task of this.tasks) {
        if (task.done || task.waiting) continue;
        let step: IteratorResult<unknown, unknown>;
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
          (value) => {
            task.waiting = false;
            task.resumeIsError = false;
            task.resumeValue = value;
            task.hasResume = true;
          },
          (err) => {
            task.waiting = false;
            task.resumeIsError = true;
            task.resumeError = err;
            task.hasResume = true;
          },
        );
      }
      if (this.tasks.every((task) => task.done)) return;
      // 让出事件循环，等待 Promise settle（避免忙等饿死宏任务）。
      await new Promise<void>((r) => setTimeout(r, 0));
    }
  }
}

/** 在指定模块中执行某个函数。async 入口返回 Promise，同步入口返回值。 */
export function executeFunction(
  module: BytecodeModule,
  functionId: number,
  options: ExecuteOptions = {},
): unknown {
  if (module.functions.length === 0) {
    throw new ByteveilError("Byteveil VM: module has no executable function");
  }

  const rt = new Runtime(
    module,
    options.globalObject ?? globalThis,
    options.importMeta ?? {},
    options.importFn ?? defaultImportFn,
  );
  const args = options.args ?? [];

  if (isGeneratorFunction(module, functionId)) {
    return makeGeneratorObject(
      rt,
      functionId,
      undefined,
      options.thisValue,
      args,
    );
  }

  if (isAsyncFunction(module, functionId)) {
    const promise = rt.spawn(functionId, args, options.thisValue);
    // 后台驱动调度器；promise 在任务完成时 settle。
    void rt.drive();
    return promise;
  }

  // 同步函数：生成器不应挂起。
  const gen = runGenerator(rt, functionId, args, options.thisValue);
  const step = gen.next();
  while (!step.done) {
    throw new ByteveilError(
      "Byteveil VM: synchronous function suspended unexpectedly",
    );
  }
  return step.value;
}

/** 执行模块入口函数（函数 #0）。 */
export function execute(
  module: BytecodeModule,
  options: ExecuteOptions = {},
): unknown {
  return executeFunction(module, 0, options);
}

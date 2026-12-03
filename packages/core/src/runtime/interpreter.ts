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

/** VM 函数值句柄：携带定义处环境，CALL 时分派到对应 VM 帧。 */
export interface VMFunctionHandle {
  readonly __byteveilVM: true;
  readonly functionId: number;
  readonly environment?: EnvironmentRecord;
}

export function makeVMFunction(
  functionId: number,
  environment?: EnvironmentRecord,
): VMFunctionHandle {
  return { __byteveilVM: true, functionId, environment };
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
}

/** 运行时构造类的可构造函数（typeof 为 "function"，可 new，原型 constructor 自指）。 */
export function buildClassFunction(
  rt: {
    callSync(
      functionId: number,
      env: undefined,
      thisArg: unknown,
      args: unknown[],
    ): unknown;
  },
  proto: object,
  ctor: number,
): unknown {
  const C = function (this: unknown, ...args: unknown[]) {
    // 宿主侧 new C()：创建实例并执行构造函数。
    const instance = this instanceof C ? this : Object.create(proto);
    if (ctor !== NO_NAME) rt.callSync(ctor, undefined, instance, args);
    return instance;
  };
  Object.defineProperty(C, "prototype", { value: proto, writable: false });
  Object.defineProperty(proto, "constructor", {
    value: C,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  // __byteveilClass / ctor 以不可枚举属性挂载（prototype 已单独定义）。
  Object.defineProperty(C, "__byteveilClass", { value: true });
  Object.defineProperty(C, "ctor", { value: ctor });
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
}

function popStack(frame: VMFrame): unknown {
  if (frame.stack.length === 0) {
    throw new ByteveilError("Byteveil VM: operand stack underflow");
  }
  return frame.stack.pop();
}

function pushFrame(
  frames: VMFrame[],
  module: BytecodeModule,
  functionId: number,
  thisValue: unknown,
  args: unknown[],
  captured?: EnvironmentRecord,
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
    fn.codeOffset,
    fn.codeOffset + fn.codeLength,
  );
  frames.push({
    functionId,
    reader,
    environment: { parent: captured, cells },
    stack: [],
    thisValue,
    args,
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

/** 生成器对象：按需驱动 VM 生成器，实现 next / return / throw 与自迭代。 */
function makeGeneratorObject(
  rt: Runtime,
  functionId: number,
  environment: EnvironmentRecord | undefined,
  thisArg: unknown,
  args: unknown[],
): Generator<unknown, unknown, unknown> {
  const gen = runGenerator(rt, functionId, args, thisArg, environment);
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
): Generator<unknown, unknown, unknown> {
  const module = rt.module;
  const frames: VMFrame[] = [];
  pushFrame(frames, module, functionId, thisValue, args, captured);

  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    const reader = frame.reader;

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
          frame.stack.push(buildClassFunction(rt, proto as object, ctor));
          break;
        }
        case OP.CONSTRUCT: {
          const argc = reader.readU32();
          const argv = frame.stack.splice(frame.stack.length - argc, argc);
          const callee = popStack(frame);
          if (isVMClassHandle(callee)) {
            const instance = Object.create(callee.prototype as object);
            if (callee.ctor !== NO_NAME) {
              if (isAsyncFunction(module, callee.ctor)) {
                // 异步构造函数（罕见）：返回 Promise<实例>。
                const p = rt.spawn(callee.ctor, argv, instance, undefined);
                frame.stack.push(p);
              } else {
                pushFrame(frames, module, callee.ctor, instance, argv);
                frames[frames.length - 1]!.constructResult = instance;
              }
            } else {
              frame.stack.push(instance);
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
          frame.stack.push(getGlobal(rt.globals, name));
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
          if (isVMFunctionHandle(callee)) {
            if (isGeneratorFunction(module, callee.functionId)) {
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
              // 异步 VM 函数：立即返回 Promise，由调度器驱动。
              frame.stack.push(
                rt.spawn(callee.functionId, argv, thisArg, callee.environment),
              );
            } else {
              pushFrame(
                frames,
                module,
                callee.functionId,
                thisArg,
                argv,
                callee.environment,
              );
            }
          } else {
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
          // 生成器产出：挂起并把值交给迭代器调用方；next(v) 的 v 作为 yield 结果。
          const produced = popStack(frame);
          const sent = yield { type: "yield", value: produced };
          frame.stack.push(sent);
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
        case OP.LOAD_ARGUMENTS:
          if (!frame.argumentsObject)
            frame.argumentsObject = Array.from(frame.args);
          frame.stack.push(frame.argumentsObject);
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

  constructor(
    readonly module: BytecodeModule,
    readonly globals: object,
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

  /** 创建宿主可调用的 VM 函数（带句柄元数据，内部调用仍走帧）。 */
  makeFunction(
    functionId: number,
    environment?: EnvironmentRecord,
  ): VMFunctionHandle {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const rt = this;
    const meta = this.module.functions[functionId];
    const strict = meta ? (meta.flags & 2) !== 0 : false;
    const fn = function (this: unknown, ...args: unknown[]) {
      return rt.callSync(functionId, environment, this, args);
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
  ): unknown {
    const meta = this.module.functions[functionId];
    const strict = meta ? (meta.flags & 2) !== 0 : false;
    // 严格模式函数以 undefined 作为 this（sloppy 包装器会传入全局对象）。
    if (strict && (thisArg === globalThis || thisArg === this.globals)) {
      thisArg = undefined;
    }
    if (isGeneratorFunction(this.module, functionId)) {
      return makeGeneratorObject(this, functionId, environment, thisArg, args);
    }
    if (isAsyncFunction(this.module, functionId)) {
      return this.spawn(functionId, args, thisArg, environment);
    }
    const gen = runGenerator(this, functionId, args, thisArg, environment);
    let step = gen.next();
    while (!step.done) step = gen.next();
    return step.value;
  }

  spawn(
    functionId: number,
    args: unknown[],
    thisArg: unknown,
    captured?: EnvironmentRecord,
  ): Promise<unknown> {
    let resolve!: (value: unknown) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const gen = runGenerator(this, functionId, args, thisArg, captured);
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

  const rt = new Runtime(module, options.globalObject ?? globalThis);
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

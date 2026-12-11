/* eslint-disable @typescript-eslint/no-this-alias, prefer-rest-params */
/**
 * 字节码运行时：帧执行、调用、调度与实例创建。
 */

import { decode } from "../../backend/bytecode/decoder.js";
import { decodeBase64 } from "../../backend/bytecode/base64.js";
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

import { pushFrame, makeGeneratorObject, run, runSync } from "./interpreter.js";

export type { CreateRuntimeOptions, ImportFn, RuntimeHandle } from "./types.js";

import { NO_NAME, copyArgs, isAsync, isGenerator } from "./helpers.js";

// 内建函数原型在模块加载时解析一次，避免每次创建 Runtime 都构造临时函数。
const GENERATOR_FUNCTION_PROTO = Object.getPrototypeOf(
  function* () {},
) as object;
const GENERATOR_OBJECT_PROTO = (
  GENERATOR_FUNCTION_PROTO as { prototype: object }
).prototype;
const ASYNC_GENERATOR_FUNCTION_PROTO = Object.getPrototypeOf(
  async function* () {},
) as object;
const ASYNC_GENERATOR_OBJECT_PROTO = (
  ASYNC_GENERATOR_FUNCTION_PROTO as { prototype: object }
).prototype;
const ASYNC_FUNCTION_PROTO = Object.getPrototypeOf(
  async function () {},
) as object;

export class Runtime {
  module: BytecodeModule;
  globals: object;
  importMeta: object;
  importFn: ImportFn;
  tasks: Task[] = [];
  /** 异步任务泵是否已经启动：保证一个 Runtime 同时只有一个 drive 循环。 */
  private driving = false;
  nameToFunc: Record<string, number> = {};
  /** 按源码位置缓存的模板对象（每个模板字面量一个）。 */
  templateCache = new Map<number, Value>();
  // NFE（命名函数表达式）按名称引用时复用创建时捕获的环境，避免 env 丢失。
  funcEnvByFid: Record<number, EnvironmentRecord | undefined> = {};
  /**
   * 全局函数引用缓存：`LOAD_GLOBAL` 命中函数名时，同一 (环境, 函数体) 只建一个
   * 句柄。原实现每次都走 makeFunction（新建闭包 + 两次 defineProperty），递归
   * 调用时这是最大的单点开销。缓存也让 `f === f` 与原生语义一致。
   */
  private readonly globalHandleCache = new WeakMap<
    EnvironmentRecord,
    Map<number, FunctionHandle>
  >();
  private readonly globalHandlesNoEnv = new Map<number, FunctionHandle>();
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
    // 这些原型在模块加载时计算一次即可，避免每次创建 Runtime 都构造临时函数。
    this.generatorObjectProto = GENERATOR_OBJECT_PROTO;
    this.generatorFunctionProto = GENERATOR_FUNCTION_PROTO;
    this.asyncGeneratorObjectProto = ASYNC_GENERATOR_OBJECT_PROTO;
    this.asyncGeneratorFunctionProto = ASYNC_GENERATOR_FUNCTION_PROTO;
    this.asyncFunctionProto = ASYNC_FUNCTION_PROTO;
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
    // 同步入口调用的 async 函数也 spawn 任务：必须在这里启动驱动，
    // 否则只有 async 入口才会 drive，其余异步任务永远挂起。
    this.kick();
    return promise;
  }

  /** 启动异步任务泵；drive() 退出后若又有新任务则重新启动。 */
  kick(): void {
    if (this.driving) return;
    this.driving = true;
    void this.drive().finally(() => {
      this.driving = false;
      if (this.tasks.some((task) => !task.done)) this.kick();
    });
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
  /**
   * 取全局函数引用，按 (环境, 函数编号) 复用句柄。
   *
   * 只用于 `LOAD_GLOBAL` 命中的函数名：语义上全局绑定本来就返回同一个函数对象，
   * 复用句柄比每次重建更接近原生。闭包（带 home/brand 的方法句柄）不走这里，
   * 因为它们的品牌字段可能被 `SET_HANDLE_BRAND` 就地修改。
   */
  getGlobalFunction(fid: number, env?: EnvironmentRecord): FunctionHandle {
    if (env === undefined) {
      const cached = this.globalHandlesNoEnv.get(fid);
      if (cached !== undefined) return cached;
      const created = this.makeFunction(fid);
      this.globalHandlesNoEnv.set(fid, created);
      return created;
    }
    let bucket = this.globalHandleCache.get(env);
    if (bucket !== undefined) {
      const cached = bucket.get(fid);
      if (cached !== undefined) return cached;
    } else {
      bucket = new Map();
      this.globalHandleCache.set(env, bucket);
    }
    const created = this.makeFunction(fid, env);
    bucket.set(fid, created);
    return created;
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
    return runSync(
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
          // spawn 内部已经启动任务泵，无需再单独 drive。
          return rt.spawn(fid, args, thisArg);
        }
        const callee = rt.makeFunction(fid, undefined, undefined, undefined);
        return runSync(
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

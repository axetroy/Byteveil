/* eslint-disable @typescript-eslint/no-this-alias, prefer-rest-params */
/**
 * 字节码运行时：帧执行、调用、调度与实例创建。
 */

import { decode } from "../../bytecode/decoder.js";
import { decodeBase64 } from "../../bytecode/base64.js";
import type { BytecodeModule } from "../../bytecode/container.js";
import { BytecodeFormatError } from "../../bytecode/reader.js";
import { instructionSize } from "../../bytecode/opcodes.js";
import { predecodeModule } from "../predecode.js";
import { createBareArray } from "../bare-array.js";
import type { BitwisePlanRunner } from "./bitwise-plan-runner.js";
import type { LoopPlanRunner } from "./loop-plan-runner.js";
import type { Cell, EnvironmentRecord } from "../frame.js";
import type {
  CreateRuntimeOptions,
  FunctionHandle,
  ImportFn,
  OpcodeHandler,
  PrivateSlot,
  ResumeHandler,
  RuntimeHandle,
  Task,
  Value,
  VMFrame,
} from "./types.js";

import {
  CORE_OPCODE_HANDLERS,
  precomputeConstantTables,
  pushFrame,
  makeGeneratorObject,
  run,
  runSync,
} from "./interpreter.js";
import { ensureResourceManagementGlobals } from "./realm.js";
import { setSloppyArgumentsFactory } from "./helpers.js";
import { classesFeature } from "./features/classes/index.js";
import { delegationFeature } from "./features/delegation/index.js";
import { iteratorsFeature } from "./features/iterators/index.js";
import { loopsFeature } from "./features/loops/index.js";
import { methodsFeature } from "./features/methods/index.js";
import { resourcesFeature } from "./features/resources/index.js";

/**
 * 运行时始终携带全部特性：不再按产物用到的 Opcode 组合子集。
 *
 * 树摇曾让精简入口体积更小，但要求编译器、插件、CLI 与文档共同维护一套
 * 特性检测契约；命中新语法时一旦漏登记，产物就会在用户机器上因 invalid
 * opcode 失败。完整运行时把这份复杂度收回运行时内部，产物只需一个入口。
 */
const ALL_FEATURES = [
  delegationFeature,
  resourcesFeature,
  classesFeature,
  iteratorsFeature,
  loopsFeature,
  methodsFeature,
] as const;

export type { CreateRuntimeOptions, ImportFn, RuntimeHandle } from "./types.js";

import {
  NO_NAME,
  bindThis,
  copyArgs,
  isAsync,
  isGenerator,
} from "./helpers.js";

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

/**
 * Await 用到的内建 Promise 在模块加载时定型。
 *
 * 规范里 `await v` 走的是内建操作（PromiseResolve + PerformPromiseThen），全程不做
 * 属性读取；用户对 `Promise.prototype.then`、实例自有 `then`（如测试把 `patched.then`
 * 换掉）或 `Promise` 全局的改写都不可观察。运行时的任务 Promise 也因此固定用内建
 * 构造器创建，不随全局绑定变化。
 */
const NativePromise: PromiseConstructor = Promise;

/**
 * Await 的接续动作：settle 后回调，语义等价于 Await(value) 的
 * PromiseResolve(%Promise%, value) + PerformPromiseThen。
 *
 * 这里用真正的 `await` 而不是 `Promise.prototype.then`：后者会额外做一次
 * SpeciesConstructor（读 `constructor`、`Symbol.species`），而规范的
 * PerformPromiseThen 用的是固定的 %Promise%，这些读取在原生下不可观察；
 * `await` 正好只做一次构造器查找，与原生 Await 的观察次数一致。
 */
function awaitSettle(
  value: Value,
  onFulfilled: (value: Value) => void,
  onRejected: (err: unknown) => void,
): void {
  void (async (): Promise<void> => {
    let settled: Value;
    try {
      settled = await value;
    } catch (err) {
      // PromiseResolve 同步抛错（constructor getter）与异步 reject 都走这里，
      // 前者与原生一样在调用栈内同步结束。
      onRejected(err);
      return;
    }
    onFulfilled(settled);
  })();
}

/** 句柄包装器的统一调用入口签名。 */
type HandleInvoke = (
  thisArg: Value,
  args: ArrayLike<Value>,
  newTarget: Value,
) => Value;

/** 包装器工厂：给出名字与调用入口，返回一个可直接被 JS 调用的句柄。 */
type WrapperFactory = (name: string, invoke: HandleInvoke) => FunctionHandle;

/**
 * 包装器能「天然」提供的形参个数上限。声明 5 个以上形参的函数占比极低，
 * 超出者只需补一次 `length`（`name` 仍由属性定义写入）。
 */
const MAX_NATIVE_ARITY = 4;

/**
 * 句柄包装器工厂表：一行对应一个形参个数。
 *
 * 这两张表只为一件事存在：**让 `name` 与 `length` 在创建时就正确**。
 * 用计算键定义属性时，引擎按属性名做 SetFunctionName，`length` 取自形参
 * 个数；方法简写还天然没有 [[Construct]] 与自有 `prototype`。因此句柄创建
 * 完全不需要 `Object.defineProperty`。
 *
 * 为什么必须两个一起省掉：`length` / `name` 都是**不可写**的自有属性，
 * 重定义会走 V8 的慢路径，并把函数对象的 map 推成字典模式，此后每个字段
 * 写入都变贵。closure-capture 场景（每次调用建 50 个闭包）实测：两次都去掉
 * 快 30%，只去掉其中一次只快 5%——「省一次 defineProperty」没有意义，
 * 要么两个都省，要么别动。
 *
 * 包装器全部定义在模块顶层，模块代码恒为严格模式：旧实现里 strict / sloppy
 * 两条分支在产物中其实同属严格模式，故合并为一张表，但仍保留 `"use strict"`
 * 指令，使脱离模块上下文（例如被内联进非严格脚本）时语义不变。
 */
const METHOD_WRAPPERS: readonly WrapperFactory[] = [
  (n, i) =>
    ({
      [n]() {
        return i(this, arguments, undefined);
      },
    })[n] as unknown as FunctionHandle,
  (n, i) =>
    ({
      [n](_a: Value) {
        return i(this, arguments, undefined);
      },
    })[n] as unknown as FunctionHandle,
  (n, i) =>
    ({
      [n](_a: Value, _b: Value) {
        return i(this, arguments, undefined);
      },
    })[n] as unknown as FunctionHandle,
  (n, i) =>
    ({
      [n](_a: Value, _b: Value, _c: Value) {
        return i(this, arguments, undefined);
      },
    })[n] as unknown as FunctionHandle,
  (n, i) =>
    ({
      [n](_a: Value, _b: Value, _c: Value, _d: Value) {
        return i(this, arguments, undefined);
      },
    })[n] as unknown as FunctionHandle,
];

/** 构造器句柄包装器：`new.target` 直传，`caller` / `arguments` 仍走毒化访问器。 */
const CTOR_WRAPPERS: readonly WrapperFactory[] = [
  (n, i) =>
    ({
      [n]: function () {
        "use strict";
        return i(this, arguments, new.target);
      },
    })[n] as unknown as FunctionHandle,
  (n, i) =>
    ({
      [n]: function (_a: Value) {
        "use strict";
        return i(this, arguments, new.target);
      },
    })[n] as unknown as FunctionHandle,
  (n, i) =>
    ({
      [n]: function (_a: Value, _b: Value) {
        "use strict";
        return i(this, arguments, new.target);
      },
    })[n] as unknown as FunctionHandle,
  (n, i) =>
    ({
      [n]: function (_a: Value, _b: Value, _c: Value) {
        "use strict";
        return i(this, arguments, new.target);
      },
    })[n] as unknown as FunctionHandle,
  (n, i) =>
    ({
      [n]: function (_a: Value, _b: Value, _c: Value, _d: Value) {
        "use strict";
        return i(this, arguments, new.target);
      },
    })[n] as unknown as FunctionHandle,
];

export class Runtime {
  module: BytecodeModule;
  globals: object;
  /**
   * 全局对象操作的 receiver：读写、sloppy 函数的 this 都要用。
   *
   * 产物把 VM 的 globals 建成 `Object.create(globalThis)`：桥接绑定是它的自有
   * 属性，其它全局名沿原型链落到真正的全局对象。浏览器里 `window` / `document`
   * / `location` 这类 [LegacyUnforgeable] 属性是全局对象上的原生 accessor，拿
   * 派生对象当 this 会抛 "Illegal invocation"；sloppy 函数的 this 也必须是真正
   * 的全局对象，否则 `this === globalThis` 为假，宿主桥接还会从 `this` 泄漏。
   * 沿原型链找到 globalThis 并以它为 receiver；globals 本身就是全局对象或是
   * 普通对象时 receiver 保持为 globals。构造时算一次，全局操作是热点路径。
   */
  readonly globalReceiver: object;
  importMeta: object;
  importFn: ImportFn;
  tasks: Task[] = [];
  /**
   * 异步任务泵的挂起 promise 与其 resolve。
   *
   * 旧实现每轮唤醒都新建一个 idle promise 再 `await`，收尾用 `.finally`：
   * `await` 与 `.finally` 都会读 `constructor`（PromiseResolve / SpeciesConstructor），
   * 用户改写 `Promise.prototype.constructor` 时能观察到多余读取，也白付了每次
   * 唤醒一个 Promise 的分配。现在一个泵只建一个 promise，全部任务结束时 resolve。
   */
  private drivePromise: Promise<void> | null = null;
  private driveResolve: (() => void) | null = null;
  nameToFunc: Record<string, number> = {};
  /**
   * 按模板站点常量索引缓存的模板对象（每个模板字面量一个）。
   *
   * 裸数组下标读写替代 Map 哈希：模板站点数有限且索引远小于常量池长度，
   * 读取变为一次数组访问，也不会触发 Object.prototype 上的数字 setter。
   */
  templateCache: Value[] = createBareArray<Value>();
  /**
   * 位运算链计划的编译缓存：常量索引 → 专用执行函数。
   *
   * BITWISE_CHAIN 的操作数是计划字符串的常量索引；字符串首次执行时编译成
   * 直线 JS 函数并缓存在这里（按常量索引下标存取，热路径只需一次数组读取）。
   */
  bitwisePlans: (BitwisePlanRunner | undefined)[] = [];
  /** 循环计划执行器缓存：常量索引 → 专用执行函数（LOOP_PLAN 使用）。 */
  loopPlans: (LoopPlanRunner | undefined)[] = [];
  /** 连续整数 switch 跳转表解码缓存：常量索引 → { min, targets }。 */
  switchTables: (
    { readonly min: number; readonly targets: readonly number[] } | undefined
  )[] = [];
  /**
   * realm 的全局词法环境：脚本顶层 let / const / class 的绑定槽。
   *
   * 挂在全局对象上（一个不可枚举的 symbol 属性）而非运行时实例上：同一 realm
   * 里可以有多个运行时实例（例如测试运行器把每段脚本编译成独立产物），但全局
   * 词法环境按规范属于 realm，必须共享，否则跨脚本的重声明与解析都不成立。
   * `undefined` 表示尚未解析，`null` 表示该 realm 还没有词法绑定（不创建属性）。
   */
  globalLexCache: Map<string, Cell> | null | undefined;
  /** 静态生成的宿主全局词法桥接（见 CreateRuntimeOptions.hostLexicalBridge）。 */
  hostLexicalBridge:
    ((name: string, value: unknown, write: boolean) => unknown) | undefined;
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
  /**
   * 模块入口函数（fid 0）的全局句柄缓存：`LOAD_ENTRY_FUNC` 快路径直接取用。
   * 与 nameToFunc["入口名"] → getGlobalFunction(0) 返回同一对象，保持 === 身份。
   */
  entryFuncHandle: FunctionHandle | undefined = undefined;
  /**
   * `LOAD_ENTRY_FUNC` 的全局词法遮蔽判定缓存：仅当共享词法环境对象与版本号
   * 同时命中时，才信任「入口名未被全局词法绑定遮蔽」这一结论。
   */
  entryUnshadowedLex: object | undefined = undefined;
  entryUnshadowedVersion = -1;
  /**
   * 顶层调用用的 callee 句柄，按 fid 缓存（见 getTopHandle）。
   *
   * 必须是裸数组（或 Map）：普通数组的下标写入会沿原型链查找，用户在
   * `Object.prototype` 上装数字 setter 时会被顶层调用触发（回归用例见
   * test/top-level-call.test.ts）。
   */
  private topHandles = createBareArray<FunctionHandle>();
  privMaps: WeakMap<object, Record<number, PrivateSlot>>[] = [];
  privStatic: Value[] = [];
  featureHandlers?: Record<number, OpcodeHandler>;
  /** 单次执行允许的字节码指令步数上限；Infinity 表示不限制。 */
  maxSteps: number = Infinity;
  /**
   * 调用方是否注入过自定义特性处理器。编译期折叠的 using 快路径会跳过
   * USING / DISPOSE 指令，有自定义覆盖时必须回退完整字节码路径以尊重覆盖。
   */
  readonly hasCustomFeatureHandlers: boolean;
  /** 核心 + 特性 + 用户覆盖合并后的单表，执行循环直接按 opcode 索引。 */
  opcodeHandlers: (OpcodeHandler | undefined)[] = [];
  /** 挂起续点 → 恢复钩子，由结构化特性注入；核心续点仍由解释器直接处理。 */
  resumeSites: Record<number, ResumeHandler> = {};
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
    maxSteps?: number,
  ) {
    this.module = module;
    this.maxSteps = maxSteps ?? Infinity;
    this.globals =
      globals || (typeof globalThis !== "undefined" ? globalThis : {});
    let receiver: object = this.globals;
    let proto = Object.getPrototypeOf(this.globals);
    while (proto !== null) {
      if (proto === globalThis) {
        receiver = globalThis;
        break;
      }
      proto = Object.getPrototypeOf(proto);
    }
    this.globalReceiver = receiver;
    // using / await using 依赖 Symbol.dispose / Symbol.asyncDispose 与
    // SuppressedError，而独立 realm 未必自带；缺失时在此补齐。
    ensureResourceManagementGlobals(this.globals);
    this.importMeta = importMeta || {};
    this.importFn =
      importFn ||
      function () {
        throw new Error("Byteveil VM: dynamic import is not configured");
      };
    this.tasks = [];
    this.drivePromise = null;
    this.driveResolve = null;
    // 空原型对象：热路径可直接用属性读取查函数名，不必每次 Object.hasOwn，
    // 也不会把 Object.prototype 上的名字（toString 等）误判成全局函数。
    this.nameToFunc = Object.create(null) as Record<string, number>;
    this.privMaps = [];
    this.privStatic = [];
    // 全部特性一次性装配；用户传入的 featureHandlers 覆盖特性实现，
    // 但核心内联处理器仍保持原有优先级（与原两次查表语义一致）。
    const merged: Record<number, OpcodeHandler> = {};
    for (const feature of ALL_FEATURES) {
      Object.assign(merged, feature.handlers);
      if (feature.resumeSites !== undefined) {
        Object.assign(this.resumeSites, feature.resumeSites);
      }
    }
    Object.assign(merged, featureHandlers);
    this.featureHandlers = merged;
    this.hasCustomFeatureHandlers =
      featureHandlers !== undefined && Object.keys(featureHandlers).length > 0;
    // 合并为单一密集分发表：热路径不再先查核心表再回退特性表。
    const table: (OpcodeHandler | undefined)[] = [];
    for (let i = 0; i < CORE_OPCODE_HANDLERS.length; i++) {
      table[i] = CORE_OPCODE_HANDLERS[i];
    }
    for (const key of Object.keys(merged)) {
      const op = Number(key);
      if (CORE_OPCODE_HANDLERS[op] === undefined) {
        table[op] = merged[op];
      }
    }
    this.opcodeHandlers = table;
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
    // 只把模块入口函数与带 4096 标记的模块顶层函数声明根注册为全局可解析名称。
    // 嵌套闭包（含块级函数声明）属于外层函数的局部绑定，不能按名字当作全局：
    // 否则 `{ function g(){} }` 之后的 `typeof g` 会错误地返回 "function"，
    // 严格模式下块外引用也应抛 ReferenceError。
    for (let fid = 0; fid < module.functions.length; fid++) {
      const fn = module.functions[fid]!;
      if (
        fn.nameIndex === NO_NAME ||
        (fn.flags & 32) !== 0 ||
        (fid !== 0 && (fn.flags & 4096) === 0)
      ) {
        continue;
      }
      const nm = module.constants[fn.nameIndex];
      if (typeof nm === "string" && !Object.hasOwn(this.nameToFunc, nm)) {
        this.nameToFunc[nm] = fid;
      }
    }
    // 位运算计划与 switch 跳转表在加载期一次解码，首次调用不再付解析成本。
    precomputeConstantTables(this);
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
    const promise = new NativePromise<Value>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const fnEntry = this.module.functions[fid];
    const bodyOffset = fnEntry ? fnEntry.bodyOffset : 0;
    // 同上：VM CALL 直接 spawn async 函数时也要应用 sloppy this 绑定。
    thisArg = bindThis(
      fnEntry ? fnEntry.flags : 0,
      thisArg,
      this.globalReceiver,
    );
    let gen: Generator<unknown, unknown, unknown>;
    if (bodyOffset > 0) {
      const frames = createBareArray<VMFrame>();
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
      // 只执行 prologue：编译器在 body 起点发射 PAUSE，这一轮驱动停在那里。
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
    this.tasks.push(task);
    // async 函数体在调用时就同步执行到首个 await（与原生一致）：否则调用方在
    // 下一个微任务前看到的副作用会缺失（如静态块里立刻读取赋值结果）。
    // 后续每一步由 await 的 settle 回调在微任务里推进，顺序与 PromiseReactionJob 一致。
    this.stepTask(task);
    // 同步入口调用的 async 函数也 spawn 任务：必须在这里启动驱动，
    // 否则只有 async 入口才会 drive，其余异步任务永远挂起。
    this.kick();
    return promise;
  }

  /**
   * 启动异步任务泵。
   *
   * 泵用 `drivePromise` 自身做「是否已在运行」的判据，不再需要 `.finally`：
   * 后者会走 SpeciesConstructor（读 `constructor`），在用户改写
   * `Promise.prototype.constructor` 时是可观察的副作用。
   */
  kick(): void {
    void this.drive();
  }
  makeMethod(
    fid: number,
    env?: EnvironmentRecord,
    home?: object,
    brand?: Value,
    nameOverride?: string,
  ): FunctionHandle {
    // 方法句柄复用真实函数包装，但以“方法简写”创建：方法是非构造器且没有
    // prototype，与原生 class / 对象方法一致（`'prototype' in method === false`）。
    const fn: FunctionHandle = this.makeFunction(
      fid,
      env,
      home,
      brand,
      true,
      nameOverride,
    );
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

  /**
   * 宿主顶层调用（{@link RuntimeHandle.call}）作为 callee 传进帧的句柄。
   *
   * 每次调用都 makeFunction 一次是纯浪费：顶层句柄没有环境 / home / brand，
   * 语义上「同一函数对象」也正是规范要的身份（`arguments.callee`、`fn === fn`）。
   * 按 fid 缓存后，重复调用只付一次数组下标查找。
   *
   * 独立于 getGlobalFunction 的缓存：那里可能被 SET_HANDLE_BRAND 就地改写，
   * 顶层句柄不该共享那份可变状态。
   */
  getTopHandle(fid: number): FunctionHandle {
    const cached = this.topHandles[fid];
    if (cached !== undefined) return cached;
    const created = this.makeFunction(fid);
    this.topHandles[fid] = created;
    return created;
  }

  makeFunction(
    fid: number,
    env?: EnvironmentRecord,
    home?: object,
    brand?: Value,
    asMethod = false,
    nameOverride?: string,
  ): FunctionHandle {
    const rt = this;
    const meta = this.module.functions[fid];
    // flags 一次读出后按位判断：旧实现每个分支都重新查 module.functions 并调用
    // isGenerator / isAsync，热路径上最多要付 6 次函数调用。
    const flags = meta === undefined ? 0 : meta.flags;
    const isGeneratorFn = (flags & 4) !== 0;
    const isAsyncFn = (flags & 1) !== 0;
    const nonConstructor = (flags & 8) !== 0 || isAsyncFn || isGeneratorFn;
    const nm =
      nameOverride !== undefined
        ? nameOverride
        : meta !== undefined && meta.nameIndex !== NO_NAME
          ? String(this.module.constants[meta.nameIndex])
          : "";
    const arity = meta === undefined ? 0 : meta.length;
    // 统一入口：按 metadata 走帧。严格函数保留 this 原样；非严格函数模拟 sloppy
    // this 绑定（null/undefined → 全局对象，原始值 → 装箱对象）。
    const invoke: HandleInvoke = (thisArg, args, newTarget) => {
      const t = bindThis(flags, thisArg, rt.globalReceiver);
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
    // name / length 由包装器在创建时天然给出（见 METHOD_WRAPPERS）：箭头函数、
    // 生成器、异步函数与方法简写一律用「方法简写」句柄——它们没有 [[Construct]]，
    // 也没有自有的 prototype 属性（生成器的 prototype 由下面按需定义），这样
    // `class X extends fn`、`new fn()` 以及 `fn.bind()` 之后再用作构造目标，
    // 都与原生的「非构造器」判定一致。
    const slot = arity >= 0 && arity <= MAX_NATIVE_ARITY ? arity : 0;

    // 零参数快速路径：省略包装器创建开销；brand 仍需读 fastFn.brand，
    // 因为 SET_HANDLE_BRAND 可能在创建后就地补写品牌，私有字段访问依赖它。
    if (
      (asMethod || nonConstructor) &&
      arity === 0 &&
      !isGeneratorFn &&
      !isAsyncFn &&
      brand === undefined
    ) {
      const fastFn = {
        [nm]() {
          return rt.callSync(
            fid,
            env,
            bindThis(flags, this, rt.globalReceiver),
            copyArgs(arguments),
            home,
            undefined,
            fastFn.brand,
            fastFn,
          );
        },
      }[nm] as unknown as FunctionHandle;
      fastFn.__byteveilVM = true;
      fastFn.functionId = fid;
      fastFn.environment = env;
      fastFn.home = home;
      fastFn.brand = brand;
      if (nonConstructor) fastFn.__byteveilNonConstructor = true;
      return fastFn;
    }

    const fn = (asMethod || nonConstructor ? METHOD_WRAPPERS : CTOR_WRAPPERS)[
      slot
    ]!(nm, invoke);
    if (slot !== arity) {
      // 形参个数超出表宽（>4）：只补 length，name 已在属性定义时写入，
      // 不会再落到「两次重定义 → 字典模式」的慢路径。
      Object.defineProperty(fn, "length", {
        value: arity,
        configurable: true,
      });
    }
    fn.__byteveilVM = true;
    // 生成器 / 异步函数 / 箭头函数不是构造器：`class X extends (()=>{})`
    // 必须抛 TypeError，`new f()` 也必须失败。
    if (nonConstructor) fn.__byteveilNonConstructor = true;
    fn.functionId = fid;
    fn.environment = env;
    // 保存 home 供内部 CALL 传播到子帧，否则类方法中的 super 解析会拿到 undefined。
    fn.home = home;
    fn.brand = brand;
    // 生成器 / 异步函数对象：原型链指向对应的内建函数原型。生成器函数还
    // 拥有自有 prototype，它是生成器实例的默认 [[Prototype]]。
    if (isGeneratorFn) {
      const asyncGenerator = isAsyncFn;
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
    } else if (isAsyncFn) {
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
    // 非严格函数按 OrdinaryCallBindThis 绑定。
    thisArg = bindThis(strict ? 2 : 0, thisArg, this.globalReceiver);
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
  /** 就绪任务的微任务恢复入口：await settle 后立即单步推进该任务。 */
  private stepTask(task: Task): void {
    if (task.done) return;
    let step;
    try {
      step = task.hasResume
        ? task.resumeIsError
          ? task.gen.throw(task.resumeError)
          : task.gen.next(task.resumeValue)
        : task.gen.next();
    } catch (err) {
      // async 函数体内的异常不会同步抛出：转为 rejected promise。
      task.done = true;
      task.reject(err);
      this.settleDrive();
      return;
    }
    task.hasResume = false;
    if (step.done) {
      task.done = true;
      task.resolve(step.value);
      this.settleDrive();
      return;
    }
    // 内层 await：settle 后直接 resume。reject 以 throw 完成送回生成器内部，
    // 生成器自己的 try/catch / finally 才会生效。
    task.waiting = true;
    const onFulfilled = (value: Value): void => {
      task.waiting = false;
      task.hasResume = true;
      task.resumeIsError = false;
      task.resumeValue = value;
      this.stepTask(task);
    };
    const onRejected = (err: unknown): void => {
      task.waiting = false;
      task.hasResume = true;
      task.resumeIsError = true;
      task.resumeError = err;
      this.stepTask(task);
    };
    // Await 只用内建操作：原生 Promise 原样接续（不读 then 属性），其余值按
    // PromiseResolve 做 thenable 解包。
    awaitSettle(step.value, onFulfilled, onRejected);
  }
  /**
   * 等待当前批次所有异步任务结束。
   *
   * 泵本身不用 async 循环：不用每次唤醒重建 promise，也不用 `.finally` 收尾，
   * 因而在用户改写 `Promise.prototype.constructor` 时不会产生额外可观察读取。
   */
  drive(): Promise<void> {
    if (this.drivePromise !== null) return this.drivePromise;
    const promise = new NativePromise<void>((resolve) => {
      this.driveResolve = resolve;
    });
    this.drivePromise = promise;
    // 任务可能已经全部结束：同步 resolve，避免多挂一个微任务。
    this.settleDrive();
    return promise;
  }
  /** 任务全部完成时结束本轮驱动；没有挂起的泵时为幂等空操作。 */
  private settleDrive(): void {
    const resolve = this.driveResolve;
    if (resolve === null) return;
    for (const task of this.tasks) {
      if (!task.done) return;
    }
    this.driveResolve = null;
    this.drivePromise = null;
    // 清掉已完成的任务，避免长时间运行时 tasks 无限增长。
    this.tasks = this.tasks.filter((task) => !task.done);
    resolve();
  }
}

/**
 * 仅用数值层布局扫描模块实际用到的逻辑 Opcode。
 *
 * 不复用 `bytecode/transform.ts` 的 collectUsedOpcodes：那个模块会引入 isa.ts
 * 的语义层字符串，破坏「运行时零字符串」的边界门禁。
 */
function collectRuntimeOpcodes(module: BytecodeModule): Set<number> {
  const used = new Set<number>();
  const code = module.code;
  let pos = 0;
  while (pos < code.length) {
    const op = code[pos]! | (code[pos + 1]! << 8);
    used.add(op);
    const size = instructionSize(op, module.targetWidth, module.operandWidth);
    if (size <= 0) {
      throw new BytecodeFormatError(`invalid opcode layout: ${op}`);
    }
    pos += size;
  }
  return used;
}

const ByteveilRuntime = {
  create: function (
    input: Uint8Array | string,
    globals: object,
    importMeta: object,
    importFn?: ImportFn,
    featureHandlers?: Record<number, OpcodeHandler>,
    supportedOpcodes?: Iterable<number>,
    hostLexicalBridge?: (
      name: string,
      value: unknown,
      write: boolean,
    ) => unknown,
    maxSteps?: number,
  ) {
    // 输入可以是容器字节，也可以是产物中的 base64 字符串。
    // 加载期预解码：把 u8 操作数展开为 u16，短跳转保持相对形态并在越界时整体
    // 回退；热路径统一走 operandWidth=2 的内联直读快路径（不改变序列化格式）。
    const m = predecodeModule(
      decode(typeof input === "string" ? decodeBase64(input) : input),
    );
    // 精简运行时可能只保留部分 Opcode；创建期就拒绝白名单外的字节码，避免
    // 执行到一半才在 default 分支抛 invalid opcode。
    if (supportedOpcodes !== undefined) {
      const allowed = new Set(supportedOpcodes);
      for (const op of collectRuntimeOpcodes(m)) {
        if (!allowed.has(op)) {
          throw new BytecodeFormatError(
            `bytecode uses opcode ${op} that this runtime does not support`,
          );
        }
      }
    }
    const rt = new Runtime(
      m,
      globals,
      importMeta,
      importFn,
      featureHandlers,
      maxSteps,
    );
    rt.hostLexicalBridge = hostLexicalBridge;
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
        const callee = rt.getTopHandle(fid);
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

/** 创建运行时实例：完整解释器 + 全部语法特性。 */
export function createRuntime(
  bytes: Uint8Array | string,
  options: CreateRuntimeOptions = {},
): RuntimeHandle {
  if (options.sloppyArgumentsFactory) {
    setSloppyArgumentsFactory(options.sloppyArgumentsFactory);
  }
  return ByteveilRuntime.create(
    bytes,
    options.globals ?? (globalThis as object),
    options.importMeta ?? {},
    options.importFn,
    options.featureHandlers,
    options.supportedOpcodes,
    options.hostLexicalBridge,
    options.maxSteps,
  );
}

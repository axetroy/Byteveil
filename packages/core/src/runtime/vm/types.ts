/**
 * 运行时内部类型定义。
 *
 * VM 操作数本质是动态值，统一用 `Value` 表示（已隔离为单一别名）；帧、环境、
 * 类句柄、函数句柄、任务等结构都使用具体接口。
 */

import type { BytecodeReader } from "../../bytecode/reader.js";
import type { BytecodeModule } from "../../bytecode/container.js";
import type { Cell, EnvironmentRecord } from "../frame.js";
import type { Runtime } from "./runtime.js";

/** VM 动态值：栈 / 局部 / this / 参数等。解释器本质是动态类型。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Value = any;

/** 内部函数句柄：`__byteveilVM` 标记，运行时可直接分发。 */
export interface FunctionHandle {
  __byteveilVM: true;
  __byteveilMethod?: boolean;
  /** 生成器 / 异步函数不是构造器。 */
  __byteveilNonConstructor?: boolean;
  functionId: number;
  environment?: EnvironmentRecord;
  /** 方法定义处的 home（父原型 / 父构造），供 super 解析。 */
  home?: object;
  /** 私有品牌。 */
  brand?: Value;
  length: number;
  name: string;
}

/** 类实现的内部元数据：WeakMap 不产生自有属性，避免污染 getOwnPropertySymbols。 */
export const CLASS_META = new WeakMap<object, ClassMeta>();

/** 类元数据内容。 */
export interface ClassMeta {
  readonly ctor: number;
  readonly ctorEnv?: EnvironmentRecord;
  readonly superCtor?: Value;
  /** 类子树无私有名 / super / 动态计算键：构造与调用跳过品牌登记。 */
  readonly noBrand?: boolean;
}

/** 类句柄：元数据存放在 CLASS_META WeakMap 中，句柄自身只暴露 prototype。 */
export interface ClassHandle {
  readonly prototype: object;
}

/**
 * 一次类求值的私有名作用域。
 *
 * 私有名的身份是「哪一次类求值声明的」，不是源码位置；`parent` 是词法外层类的
 * 作用域，也就是该私有名的可见范围。详见 `private.ts`。
 */
export interface ClassScope {
  readonly parent: ClassScope | undefined;
}

/** 私有字段槽：值 + 安装它的那次类求值。 */
export interface PrivateSlot {
  readonly scope: ClassScope | undefined;
  value: Value;
}

/** VM 帧。 */
export interface VMFrame {
  functionId: number;
  reader: BytecodeReader;
  environment: EnvironmentRecord;
  /** 预分配的 PACKED 操作数栈（容量可增长）；有效区间为 [0, sp)。 */
  stack: Value[];
  /** 操作数栈指针：栈顶下标 + 1。 */
  sp: number;
  /**
   * 累加器值跨帧切换（CALL / RETURN）与挂起（await / yield）时的暂存槽。
   * step() 内部以 JS 局部变量 `acc` 持行，V8 可将其寄存器化；仅在帧
   * 边界与挂起点才落入此字段，避免每条指令都读写对象属性。
   */
  acc?: Value;
  thisValue: Value;
  homeObject?: Value;
  args: Value[];
  constructResult?: Value;
  newTarget?: Value;
  isArrow: boolean;
  derived: boolean;
  /** 由 `new`（CONSTRUCT）在本帧栈内直接压入的构造帧。 */
  isConstruct?: boolean;
  strict: boolean;
  brand?: Value;
  /** 当前帧对应的函数句柄（用于 NFE 名称绑定初始化）。 */
  callee?: Value;
  argumentsObject?: Value;
  /** IteratorStep 失败时为真：next() 抛错不应触发 IteratorClose。 */
  skipIteratorClose?: boolean;
  /** 二次 super()：父构造器返回后需要补抛 ReferenceError（BindThisValue 失败）。 */
  pendingSuperError?: boolean;
  /** 派生构造器的 [[thisBindingStatus]]：箭头闭包捕获同一盒子。 */
  superThisBox?: { initialized: boolean; frame?: VMFrame };
  /** 本帧由 super() 压入（SuperCall 调用父构造器）：返回时才是 BindThisValue。 */
  fromSuperCall?: boolean;
  /**
   * using 释放阶段按发生顺序捕获的异常列表。
   * 逆序释放多个资源时可能有多个异常，需按规范折叠成 SuppressedError 链。
   */
  disposeErrors?: Value[];
}

/** 调度任务（async 驱动）。 */
export interface Task {
  gen: Generator<unknown, unknown, unknown>;
  done: boolean;
  waiting: boolean;
  hasResume: boolean;
  resumeIsError: boolean;
  resumeValue: unknown;
  resumeError: unknown;
  readonly resolve: (value: Value) => void;
  readonly reject: (reason: unknown) => void;
}

/** buildClass 需要的运行时能力（避免与 Runtime 类循环依赖）。 */
export interface RuntimeLike {
  /** 当前模块（用于读取函数元数据，如 length）。 */
  readonly module: {
    readonly functions: readonly { readonly length: number }[];
  };
  callSync(
    functionId: number,
    environment: EnvironmentRecord | undefined,
    thisArg: Value,
    args: Value[],
    home?: object,
    newTarget?: Value,
    brand?: Value,
    callee?: Value,
  ): Value;
}

/** 可选特性处理器可见的运行时能力（类 / 私有成员等）。 */
export interface RuntimeApi extends RuntimeLike {
  /** 宿主全局对象（含 SuppressedError 等内建）。 */
  readonly globals: object;
  /** 全局操作的 receiver：globals 派生自 globalThis 时指向真正的全局对象。 */
  readonly globalReceiver: object;
  /** 每个私有字段编号对应一张“实例 → 槽”弱映射。 */
  privMap(pid: number): WeakMap<object, Record<number, PrivateSlot>>;
  /** 静态私有字段槽。 */
  privStatic: Value[];
  /** 创建方法句柄（带 home，供 super 解析）；可带最终名称，免去后续改名。 */
  makeMethod(
    fid: number,
    env: EnvironmentRecord | undefined,
    home?: object,
    brand?: Value,
    nameOverride?: string,
  ): FunctionHandle;
  /** 创建函数句柄。 */
  makeFunction(
    fid: number,
    env: EnvironmentRecord | undefined,
    home?: object,
    brand?: Value,
  ): FunctionHandle;
  /** 对象字面量方法的动态 home 标记。 */
  readonly __byteveilDynamicHome: symbol;
}

/** 解释器执行上下文：供未内联在核心 switch 中的特性处理器使用。 */
export interface OpcodeContext {
  rt: Runtime;
  frame: VMFrame;
  reader: BytecodeReader;
  module: BytecodeModule;
  frames: VMFrame[];
  /** 核心表驱动处理器写回返回值；返回 "return" 时由执行循环读取。 */
  returnValue?: Value;
  /**
   * 发起挂起：记录续点与交付值，处理器返回 "suspend" 后 step 停止本轮执行。
   * 这让特性（如 yield*）无需把自己的状态机塞进核心 switch。
   */
  suspend(site: number, value: Value): void;
  /**
   * 挂起状态的宿主槽位。跨挂起存活，核心不解释其内容，由各特性的
   * resumeSite 自己读写。
   */
  resumeState?: unknown;
}

/** 单个 Opcode 的处理器。返回 "suspend" 表示挂起，"return" 表示整个 VM 返回。 */
export type OpcodeHandler = (ctx: OpcodeContext) => void | "suspend" | "return";

/**
 * 挂起点的恢复钩子。
 *
 * 接收特性上下文，返回 true 表示补完恢复语义后再次挂起，false 表示继续
 * 分发下一条指令。特性通过 ctx.resumeState 读写自己的跨挂起状态。
 */
export type ResumeHandler = (
  ctx: OpcodeContext,
  isThrow: boolean,
  value: Value,
) => boolean;

/**
 * 一个自包含的运行时特性。
 *
 * handlers 按逻辑 Opcode 索引；resumeSites 按挂起续点编号索引。核心解释器
 * 不认识任何具体语义，只按这两张表分派 —— 新增特性无需修改解释器。
 *
 * 运行时启动时统一装配全部特性；调用方无需（也不能）按产物选择子集。
 */
export interface RuntimeFeature {
  readonly key: string;
  readonly handlers: Record<number, OpcodeHandler>;
  readonly resumeSites?: Record<number, ResumeHandler>;
}

/** 运行时实例：按函数编号调用字节码函数。 */
export interface RuntimeHandle {
  call(functionId: number, argv?: Value[], thisArg?: Value): Value;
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
  /** 覆盖 / 扩展特性处理器（按逻辑 Opcode 索引）；同名项覆盖内建实现。 */
  featureHandlers?: Record<number, OpcodeHandler>;
  /**
   * 本运行时支持的逻辑 Opcode 白名单。传入后会在创建期扫描模块，
   * 发现白名单外的 Opcode 立即报错，而不是等到执行时才抛 invalid opcode。
   * 不传则保持完整运行时的现有行为。
   */
  supportedOpcodes?: Iterable<number>;
  /**
   * 静态生成的宿主全局词法桥接：编译产物在同 realm 静态声明访问器，
   * 供运行时读写宿主脚本顶层 let / const / class，无需 eval / new Function。
   */
  hostLexicalBridge?: (name: string, value: unknown, write: boolean) => unknown;
  /**
   * 静态声明的非严格 arguments 工厂：在同 realm 的非严格作用域返回 arguments 本体。
   * 缺省时退化为 defineProperties 构造的等价对象。
   */
  sloppyArgumentsFactory?: (...args: Value[]) => Value;
  /**
   * 单次执行允许的字节码指令步数上限，超过时抛错终止。
   * 缺省不限制：规范语义下合法程序可以执行任意多步。注入受限沙箱（如
   * 模糊测试）可显式传入一个预算，防止死循环拖死进程。
   */
  maxSteps?: number;
}

/** 供 Cell 复用的类型（环境单元）。 */
export type { Cell };

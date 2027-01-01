/**
 * 中间表示（IR）节点定义（M2）。
 *
 * M2 采用“与逻辑指令同构的栈式 IR”：指令通过操作数栈传递中间值，局部变量
 * 用 BindingId 表达（而非物理槽位），控制流用基本块 + 终结指令表达。它是不
 * 依赖 Acorn 的稳定边界，便于验证、测试与后续升级为 SSA / 三地址。
 */

import type { BindingId } from "../analysis/binding.js";
import type { Constant } from "../bytecode/container.js";
import type { LoopPlanInstruction } from "./loop-plan.js";

export type { LoopPlanInstruction } from "./loop-plan.js";

export type BlockId = number;

/**
 * 临时绑定 ID 的下界：IR 构建期为表达式暂存、解构 lref、迭代器状态等分配的
 * 临时绑定，ID 都不小于该值。
 *
 * 用户绑定的槽位由作用域分析固定（且可能被嵌套函数通过 `load-up` 访问），
 * 临时绑定则只在本函数帧内按槽位读写，可被优化 pass 重新安排。
 */
export const TEMP_BINDING_BASE = 0x40000000;

export type BinaryOperator =
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "==="
  | "!=="
  | "=="
  | "!="
  | "<"
  | ">"
  | "<="
  | ">="
  | "&"
  | "|"
  | "^"
  | "<<"
  | ">>"
  | ">>>"
  | "instanceof"
  | "in"
  | "**";

/**
 * 可融合进累加指令的运算符。
 *
 * 与 `*-locals` 同族：`first op second`，结果写回 `first`。覆盖算术赋值
 * （`+= -= *= /= %=`）与位运算赋值（`&= |= ^= <<= >>= >>>=`）——两者都是
 * 「读改写同一个槽」的形态，位运算的 JS 语义（含 BigInt）与二元运算一致。
 */
export type AccumOperator =
  "+" | "-" | "*" | "/" | "%" | "&" | "|" | "^" | "<<" | ">>" | ">>>";

/** `accum-local-index-local` 只由算术赋值生成。 */
export type ArithAccumOperator = "+" | "-" | "*" | "/" | "%";

export type UnaryOperator = "-" | "+" | "!" | "typeof" | "void" | "~";

/**
 * 可融合进条件跳转的比较运算符。
 *
 * 只收比较运算符：它们的结果恒为布尔值，且 `binary` 的实现就是 JS 原生运算符，
 * 融合时按同一顺序求值即可复现语义。`in` / `instanceof` 不走这条路径。
 */
export type CompareOperator =
  "<" | ">" | "<=" | ">=" | "===" | "!==" | "==" | "!=";

export type IRInstruction =
  | { readonly op: "push-const"; readonly value: Constant }
  | { readonly op: "push-undefined" }
  | { readonly op: "load-local"; readonly binding: BindingId }
  | {
      readonly op: "add-locals";
      readonly first: BindingId;
      readonly second: BindingId;
    }
  | {
      readonly op: "sub-locals";
      readonly first: BindingId;
      readonly second: BindingId;
    }
  | {
      readonly op: "mul-locals";
      readonly first: BindingId;
      readonly second: BindingId;
    }
  | {
      readonly op: "div-locals";
      readonly first: BindingId;
      readonly second: BindingId;
    }
  | {
      readonly op: "mod-locals";
      readonly first: BindingId;
      readonly second: BindingId;
    }
  | {
      readonly op: "load-local2";
      readonly first: BindingId;
      readonly second: BindingId;
    }
  | { readonly op: "store-local"; readonly binding: BindingId }
  /**
   * 把常量池项写入局部槽：`slot = constant`，栈不变。
   *
   * 由 `push-const k; store-local a` 融合而来（`let x = 1` / `x = 5` 的固定形状）。
   * 运行时顺序与展开一致：读常量池 → 检查 slot 的 constant / fnNameBinding / tdz → 写回。
   */
  | {
      readonly op: "store-const-local";
      readonly binding: BindingId;
      readonly value: Constant;
    }
  /**
   * 从栈顶对象读常量键属性并写入局部槽：`slot = stack[top].value[key]`，栈 -1。
   *
   * 由 `get-property-const k; store-local a` 融合而来（`const x = obj.prop` 的栈顶对象形状）。
   * 对象来自操作数栈顶，不通过操作数指定源槽。
   * 运行时顺序与展开一致：从栈顶弹出对象（TDZ）→ 读常量键 → 属性读取 → 检查目标槽的
   * constant / fnNameBinding / tdz → 写回。
   */
  | {
      readonly op: "get-property-const-local";
      readonly binding: BindingId;
      readonly key: Constant;
    }
  /**
   * 从局部槽位读常量键属性并写入另一个局部槽：`target = source.value[key]`，栈不变。
   *
   * 由 `load-local obj; get-property-const k; store-local a` 融合而来（`const x = obj.prop` 的局部接收者形状）。
   * 运行时顺序与展开一致：读对象槽（TDZ）→ 读常量键 → 属性读取 → 检查目标槽的 constant / fnNameBinding / tdz → 写回。
   */
  | {
      readonly op: "get-property-local-const-store";
      readonly target: BindingId;
      readonly source: BindingId;
      readonly key: Constant;
    }
  | {
      readonly op: "load-up";
      readonly depth: number;
      readonly binding: BindingId;
    }
  | {
      readonly op: "store-up";
      readonly depth: number;
      readonly binding: BindingId;
    }
  | { readonly op: "make-closure"; readonly function: number }
  /**
   * 单属性计算键方法字面量超指令：栈 [key, home] → [object]。
   *
   * 一次完成键 ToPropertyKey、方法句柄创建与最终命名，以及 `{ [key]: method }`
   * 对象拼装，避免多条指令分派与临时槽往返。
   */
  | { readonly op: "make-object-method"; readonly function: number }
  /** 创建方法句柄；带 nameKey 时直接按运行时键推导最终名称。 */
  | {
      readonly op: "make-method";
      readonly function: number;
      readonly nameKey?: BindingId;
      readonly namePrefix?: "get" | "set";
    }
  | {
      readonly op: "make-class";
      readonly ctor: number;
      readonly noBrand?: boolean;
    }
  | {
      readonly op: "make-derived-class";
      readonly ctor: number;
      readonly noBrand?: boolean;
    }
  | { readonly op: "construct"; readonly argc: number }
  | { readonly op: "load-home" }
  | { readonly op: "get-proto" }
  | { readonly op: "get-priv"; readonly priv: number; readonly depth: number }
  | { readonly op: "set-priv"; readonly priv: number; readonly depth: number }
  | { readonly op: "init-priv"; readonly priv: number; readonly depth: number }
  | { readonly op: "get-priv-static"; readonly priv: number }
  | { readonly op: "set-priv-static"; readonly priv: number }
  | { readonly op: "init-priv-static"; readonly priv: number }
  | { readonly op: "await" }
  | { readonly op: "yield" }
  | { readonly op: "delete" }
  | { readonly op: "load-arguments" }
  | { readonly op: "rest"; readonly start: number }
  | { readonly op: "load-global"; readonly name: string }
  /** 读取全局内建 Symbol 的 well-known 属性（如 Symbol.dispose）。 */
  | { readonly op: "load-well-known-symbol"; readonly name: string }
  /**
   * 全局内建 `Symbol` 与 `Symbol.dispose` 是否都处于未改写状态。
   * 用于 `using` 空 dispose 资源对象的编译期折叠守卫：为真时跳过资源对象
   * 构造与释放调用；为假时回退原 using 路径。
   */
  | { readonly op: "is-intrinsic-symbol-dispose" }
  /**
   * 循环不变量 `BigInt(x)` 外提守卫与缓存：若全局 `BigInt` 仍是内建构造器、
   * 局部槽位绑定是原始值，则把转换结果缓存在目标槽并压入 true；否则不写缓存
   * 并压入 false。供循环不变量纯内建调用外提的循环版本化快路径使用。
   */
  | {
      readonly op: "cache-bigint-call";
      readonly binding: BindingId;
      readonly target: BindingId;
    }
  | { readonly op: "declare-global-var"; readonly name: string }
  /** 全局代码顶层的 let / const / class：登记到 realm 的全局词法环境。 */
  | {
      readonly op: "declare-global-lex";
      readonly name: string;
      readonly binding: BindingId;
    }
  /** CopyDataProperties：栈上为 [源对象, 排除键…]，弹出后压入新对象。 */
  | { readonly op: "copy-data-excluded"; readonly count: number }
  | { readonly op: "set-global-var"; readonly name: string }
  /** 解析全局名（全局属性或 realm 全局词法绑定），压入布尔值。 */
  | { readonly op: "resolve-global"; readonly name: string }
  /** 写入全局名并压回值：优先全局属性，找不到属性时写 realm 的全局词法绑定。 */
  | { readonly op: "set-global-ref"; readonly name: string }
  | { readonly op: "load-this" }
  | { readonly op: "new-object" }
  | { readonly op: "new-array"; readonly length: number }
  /**
   * 新建空裸数组（原型链截断）：供展开构造内部使用，写入元素不会触发
   * Array.prototype / Object.prototype 上的数字属性；暴露给用户前用
   * `finalize-array` 恢复为普通数组。
   */
  | { readonly op: "new-bare-array" }
  /** 原生展开为普通数组：弹出可迭代对象，压入按规范展开的新数组。 */
  | { readonly op: "spread-to-array" }
  /** 展开并追加到裸数组：弹出 [target, iterable]，逐元素写入 target。 */
  | { readonly op: "spread-append" }
  /** 恢复裸数组的原型为 Array.prototype：栈 [arr] → [arr]。 */
  | { readonly op: "finalize-array" }
  /** 弹出栈顶 count 个值，按原顺序构造稠密数组并压回。 */
  | { readonly op: "make-array"; readonly count: number }
  /**
   * 标量替换后的数组展开守卫：栈顶 count 个元素保持原值（默认迭代器），
   * 或按被篡改的原型迭代器展开后替换为结果的前 count 个下标值。
   */
  | { readonly op: "resolve-array-spread"; readonly count: number }
  /** 弹出栈顶 count 对 key/value，构造对象并压回。 */
  | { readonly op: "make-object"; readonly count: number }
  /**
   * 常量键对象字面量：弹出栈顶 keys.length 个值，按 keys 顺序构造对象并压回。
   *
   * 由全部为静态键的纯数据对象字面量直接生成（构建期即知道键，无需把键
   * 逐对压栈）；属性定义仍等价于 CreateDataProperty（可写 / 可枚举 / 可配置），
   * 重复键后写覆盖前写，枚举顺序与对象字面量一致。
   */
  | { readonly op: "make-object-keys"; readonly keys: readonly string[] }
  /** 弹出 [obj, key, value]，写入可写 / 可枚举 / 可配置的数据属性。 */
  | { readonly op: "define-data-property" }
  /**
   * 类成员安装：弹出 [target, key, value]，按原生 class 属性特征定义成员。
   *
   * - `method`：不可枚举 / 可写 / 可配置的数据属性；
   * - `get` / `set`：不可枚举 / 可配置的访问器属性。
   *
   * 属性键与描述符特征都是编译期常量，运行时由一条类专用指令完成，
   * 不再逐字段拼装描述符对象或读取全局 `Object.defineProperty`。
   */
  | {
      readonly op: "define-class-member";
      readonly kind: "method" | "get" | "set";
    }
  /** 类原型 constructor 占位安装：弹出 [target]，定义 `constructor: undefined`。 */
  | { readonly op: "define-class-constructor" }
  /** 弹出 [arr, value]，以 arr.length 为键追加元素。 */
  | { readonly op: "array-push" }
  /** 设置栈顶函数句柄的 name：[fn] → [fn]，操作数为预计算的名称字符串。 */
  | { readonly op: "set-function-name"; readonly value: Constant }
  /**
   * 由运行时属性键推导函数名并设置到栈顶函数句柄：[fn] → [fn]。
   *
   * 键可以是字符串、数字或 Symbol：Symbol 取 `[description]`，其余取 ToString，
   * 访问器再加 `get ` / `set ` 前缀。名称推导与写入全部由运行时内建完成，
   * 不展开成全局 `Object.getOwnPropertyDescriptor` 等反射调用。
   */
  | {
      readonly op: "set-function-name-key";
      readonly key: BindingId;
      readonly prefix?: "get" | "set";
    }
  /**
   * 对象展开：栈 [target, source] → []，把 source 的自有可枚举属性复制到 target。
   * 语义同 CopyDataProperties：CreateDataProperty 写入，不触发目标原型上的 setter。
   */
  | { readonly op: "copy-data-to" }
  | { readonly op: "get-property" }
  | { readonly op: "get-property-const"; readonly key: Constant }
  /**
   * 从局部槽位读常量键属性：`push cell.binding.value[key]`，栈 +1。
   *
   * 由 `load-local a; get-property-const key` 融合而来（`obj.a` 的固定形状）。
   * 运行时顺序与展开一致：读槽（TDZ）→ null/undefined 检查 → 私有 mangled
   * 成员校验 → `Reflect.get(obj, key, obj)`。
   */
  | {
      readonly op: "get-property-local-const";
      readonly binding: BindingId;
      readonly key: Constant;
    }
  /**
   * 可选中属性读取：`target = source == null ? undefined : source[key]`。
   *
   * 由 `?.` 的判空菱形（`cmp-local-const == null` + 空值块 + 属性读取块）融合而来：
   * 基值（source）为 null / undefined 时目标槽直接得 undefined（不读取属性），
   * 否则按普通属性读取语义取值（getter / Proxy / 私有键品牌校验 / 原始值装箱均
   * 不变）。source / target 必须是临时槽，读槽 TDZ 检查与属性读取 / 写槽顺序与
   * 展开一致（两者可以是同一槽，也可以是链式访问的相邻临时槽）。
   */
  | {
      readonly op: "optional-get-property-const";
      readonly source: BindingId;
      readonly target: BindingId;
      readonly key: Constant;
    }
  /**
   * 空值合并常量选择：`binding = binding == null ? value : binding`。
   *
   * 由 `??` 常量右操作数的判空菱形（`cmp-local-const == null` + store-const-local）融合
   * 而来：非空值时保持原值不写槽，空值时写入常量（保留写保护检查顺序）。
   */
  | {
      readonly op: "nullish-select-local";
      readonly binding: BindingId;
      readonly value: Constant;
    }
  /**
   * 动态键属性读取：`target[key]`，压入属性值。
   *
   * 由 `LOAD_LOCAL obj_slot; LOAD_LOCAL key_slot; GET_PROPERTY` 融合而来（`obj[key]` 的固定形状）。
   * 运行时顺序照搬展开：读对象槽与键槽（TDZ）→ 属性读取（含 null 检查 /
   * 私有 mangled 成员校验 → Reflect.get(obj, key, obj)）。
   */
  | {
      readonly op: "get-property-local-dynamic";
      readonly target: BindingId;
      readonly key: BindingId;
    }
  | {
      readonly op: "copy-local";
      readonly source: BindingId;
      readonly target: BindingId;
    }
  | { readonly op: "set-property" }
  | { readonly op: "binary"; readonly operator: BinaryOperator }
  /**
   * 两个槽位比较 + 条件跳转：「`first op second` 为假时跳到 `target`，为真时
   * 落到终结符指定的块」。
   *
   * 由 `load-local2 a b; binary op` + `branch` 终结符在优化器里融合而来，是
   * `for (…; i < n; …)` / `if (a === b)` 的固定形状。融合后节拍从「两次装载
   * + 比较 + 条件跳转」压到一条指令，字节从 6 降到 4。
   *
   * 这是一条**带出边**的指令：基本块的正常后继包含 `target`，参见
   * `ir/successors.ts`。终结符只表达「比较为真」那一半的控制流。
   */
  | {
      readonly op: "cmp-branch";
      readonly operator: CompareOperator;
      readonly first: BindingId;
      readonly second: BindingId;
      readonly target: BlockId;
    }
  /**
   * 局部槽位与另一个槽位的常量键属性比较 + 「为假则跳转」。
   *
   * 由 `load-local2 i arr; get-property-const key; binary op` + `branch`
   * 融合而来（`for (let i = 0; i < arr.length; i++)` 的固定形状），是
   * `cmp-branch` 的属性版，同样是一条**带出边**的指令。
   */
  | {
      readonly op: "cmp-local-prop-const";
      readonly operator: CompareOperator;
      readonly first: BindingId;
      readonly second: BindingId;
      readonly key: Constant;
      readonly target: BlockId;
    }
  /**
   * 局部槽位与「两级常量键属性链」比较 + 「为假则跳转」。
   *
   * 由 `load-local2 i o; get-property-const k1; get-property-const k2;
   * binary < / <=` + `branch` 融合而来（`i < o.arr.length` 的对象字段数组
   * 循环条件）。求 `first op second[k1][k2]`，为假时跳 `target`；求值顺序与
   * 展开一致（先读两个槽，再依次读取两级属性，可能触发 getter）。
   */
  | {
      readonly op: "cmp-local-prop-chain-const";
      readonly operator: "<" | "<=";
      readonly first: BindingId;
      readonly second: BindingId;
      readonly firstKey: Constant;
      readonly secondKey: Constant;
      readonly target: BlockId;
    }
  /**
   * 槽位与常量比较 + 「为假则跳转」：`first operator value` 为假时跳到
   * `target`，为真时落到终结符指定的块。
   *
   * 由 `load-local a; push-const k; binary op` + `branch` 融合而来（常量在左时
   * 交换为等价方向），覆盖有序比较与相等比较（`==` / `!=` / `===` / `!==`）。
   * 与 `cmp-branch` 同样是一条**带出边**的指令；语义与展开形态逐项一致：
   * 读槽（TDZ 检查）→ 取常量 → 比较（可能触发用户 valueOf）→ 为假跳转。
   */
  | {
      readonly op: "cmp-local-const";
      readonly operator: "<" | "<=" | ">" | ">=" | "===" | "!==" | "==" | "!=";
      readonly first: BindingId;
      readonly value: Constant;
      readonly target: BlockId;
    }
  /**
   * 回边融合：`slot += 1` 后与 `second[key]` 比较，**为真则跳转**（继续循环）。
   *
   * 由块末的 `inc-local`（delta = 1）与紧接块内**唯一**的
   * `cmp-local-prop-const`（`<` / `<=`）融合而来。`for (let i = 0;
   * i < arr.length; i++)` 的回边原本是「inc + jump + cmp」两条指令加一次
   * 跳转；融合后条件为真直接跳回循环体，为假落到终结符去循环出口，
   * 每轮不再执行无条件回跳。比较语义仍与 `cmp-local-prop-const` 完全一致
   * （含 NaN 与强制转换），因此只翻转跳转极性，不交换运算符。
   *
   * 语义与展开形态逐字一致：先自增（含 TDZ / 常量检查），再读属性，再比较。
   * 因此它是纯粹的指令数削减，不涉及「把哪次读取提到循环外」的问题。
   */
  /**
   * 回边融合的本地比较版：`slot += 1` 后与另一个槽位比较，为真则跳转。
   *
   * 与 {@link inc-cmp-local-prop-const} 同构，用于 `for (let i = 0; i < n; i++)`
   * （循环上界是参数 / 局部变量）的回边；`target` 指向循环体，块终结符指向出口。
   */
  | {
      readonly op: "inc-cmp-local";
      readonly operator: "<" | "<=" | ">" | ">=" | "===" | "!==" | "==" | "!=";
      readonly first: BindingId;
      readonly second: BindingId;
      readonly target: BlockId;
    }
  | {
      readonly op: "inc-cmp-local-prop-const";
      readonly operator: "<" | "<=" | ">" | ">=" | "===" | "!==" | "==" | "!=";
      readonly first: BindingId;
      readonly second: BindingId;
      readonly key: Constant;
      readonly target: BlockId;
    }
  | {
      readonly op: "inc-cmp-local-prop-chain-const";
      readonly operator: "<" | "<=";
      readonly first: BindingId;
      readonly second: BindingId;
      readonly firstKey: Constant;
      readonly secondKey: Constant;
      readonly target: BlockId;
    }
  | {
      readonly op: "binary-const";
      readonly operator: BinaryOperator;
      readonly value: Constant;
    }
  | { readonly op: "unary"; readonly operator: UnaryOperator }
  | { readonly op: "dup" }
  | { readonly op: "pop" }
  /**
   * 调用：栈 [thisArg, callee, ...args] → [result]。
   *
   * undefThis 为真表示无接收者调用：栈布局不再压 thisArg，只保留 [callee, ...args]，
   * 节省一次 PUSH_UNDEFINED 分发；运行时 thisArg 仍按 undefined 处理（语义不变）。
   */
  | { readonly op: "call"; readonly argc: number; readonly undefThis?: boolean }
  | { readonly op: "super-call"; readonly argc: number }
  | { readonly op: "set-construct-result" }
  | { readonly op: "super-construct-spread" }
  | { readonly op: "load-new-target" }
  | { readonly op: "yield-delegate" }
  | { readonly op: "load-import-meta" }
  | { readonly op: "dynamic-import"; readonly argc: number }
  | { readonly op: "typeof-global" }
  /**
   * `delete name`（未解析名）：[] → [boolean]。
   *
   * 不能编译成 `delete globalThis[name]`：命中全局词法绑定时原生解析到绑定、返回
   * false，而全局对象上并没有同名属性，属性删除会错成 true。
   */
  | { readonly op: "delete-global"; readonly name: string }
  | { readonly op: "to-property-key" }
  /** 栈 [base, key] → [propertyKey]：先检查 base 非空，再转换并缓存键。 */
  | { readonly op: "prepare-ref-key" }
  | { readonly op: "to-numeric" }
  | { readonly op: "update-numeric"; readonly delta: 1 | -1 }
  /**
   * 结果被丢弃的 `slot++` / `slot--`：读取 → ToNumeric → ±1 → 写回，无栈效应。
   *
   * 由 `load-local; to-numeric; update-numeric; store-local`（同槽）在优化器里
   * 融合而来，是 `for (let i = 0; …; i++)` 的固定形状。
   */
  | {
      readonly op: "inc-local";
      readonly binding: BindingId;
      readonly delta: 1 | -1;
    }
  /**
   * 累加：`first = first op second`，无栈效应。
   *
   * 由 `*-locals first second; store-local first` 融合而来（`s += i` 的固定形状）。
   * 运行时必须保持与展开形态一致的顺序：读两个槽（TDZ 检查）→ 计算（可能触发
   * 用户 valueOf）→ 检查目标槽的 constant / fnNameBinding / tdz → 写回。
   */
  | {
      readonly op: "accum-local";
      readonly first: BindingId;
      readonly second: BindingId;
      readonly operator: AccumOperator;
    }
  /**
   * 右操作数为编译期常量的累加：`slot = slot op constant`，无栈效应。
   *
   * 由 `load-local a; binary-const op k; store-local a` 融合而来（`s += "x"` /
   * `s -= 1` 的固定形状）。运行时顺序与展开一致：读槽（TDZ）→ 计算（可能
   * 触发用户 valueOf）→ constant / fnNameBinding / tdz 检查 → 写回。
   */
  | {
      readonly op: "accum-const-local";
      readonly binding: BindingId;
      readonly operator: AccumOperator;
      readonly value: Constant;
    }
  /**
   * 索引元素累加：`target = target op base[index]`，无栈效应。
   *
   * 由 `load-local2 target base; load-local index; get-property; binary op;
   * store-local target` 融合而来（`s += arr[i]` 的固定形状）。运行时顺序
   * 与展开一致：读三个槽（TDZ）→ 属性读取（含 null 检查 / 私有成员校验 /
   * getter）→ 计算（可能触发 valueOf）→ target 的 constant / fnNameBinding /
   * tdz 检查 → 写回。
   */
  | {
      readonly op: "accum-local-index-local";
      readonly target: BindingId;
      readonly base: BindingId;
      readonly index: BindingId;
      readonly operator: ArithAccumOperator;
    }
  /**
   * 循环步超级指令：`target += base[index]; index += 1; if (index < base[key]) jump loop`。
   *
   * 由块末 `accum-local-index-local`（`+`）与紧接单前驱块内唯一的
   * `inc-cmp-local-prop-const`（`<`，且 first === index、second === base）融合而来。
   * 运行时顺序与展开逐字一致：先用旧 index 读 `base[index]` 并累加（含 getter /
   * valueOf 可见副作用），再按当时的 index 值自增，最后读 `base[key]` 比较并决定
   * 是否跳回 `loop`。完整的检查顺序与两条原指令逐项相同，不改变异常时机。
   */
  | {
      readonly op: "accum-index-loop-step";
      readonly target: BindingId;
      readonly base: BindingId;
      readonly index: BindingId;
      readonly key: Constant;
      readonly loop: BlockId;
    }
  /**
   * 本地循环步超级指令：`target += first [或 first * index]; index += 1;
   * if (index < bound) jump loop`。
   *
   * 由块末 `accum-local`（`+`）或 `accum-local-mul`（`*`）与回边
   * `inc-cmp-local`（`<`，first === index）融合而来。运行时的读槽、算术、
   * 写保护与自增检查顺序与展开形态逐项一致；`loop` 是比较为真时的循环体入口。
   */
  | {
      readonly op: "accum-local-loop-step";
      readonly operator: "+" | "*";
      readonly target: BindingId;
      readonly first: BindingId;
      readonly index: BindingId;
      readonly bound: BindingId;
      readonly loop: BlockId;
    }
  /**
   * 常量上界本地循环步：`target += first; index += 1;
   * if (index < value) jump loop`。
   *
   * 由 `accum-local`、`inc-local` 与 `cmp-local-const`（`<`）三块固定形状
   * 融合而来；运行时检查顺序与展开逐项一致，`loop` 是比较为真时的循环体入口。
   */
  | {
      readonly op: "accum-local-const-loop-step";
      readonly target: BindingId;
      readonly first: BindingId;
      readonly index: BindingId;
      readonly value: Constant;
      readonly loop: BlockId;
    }
  /**
   * 常量累加循环步：`target = target op value; index += 1;
   * if (index < bound) jump loop`。
   *
   * 由块末 `accum-const-local`（算术运算符）与回边 `inc-cmp-local`（`<`）
   * 融合而来，覆盖 `s += "x"`、`s *= 2` 这类循环体。运行时先按原顺序完成
   * 读槽 / 算术 / 写保护检查，再重新读取 index 槽自增并比较。
   */
  | {
      readonly op: "accum-const-loop-step";
      readonly operator: ArithAccumOperator;
      readonly target: BindingId;
      readonly index: BindingId;
      readonly value: Constant;
      readonly bound: BindingId;
      readonly loop: BlockId;
    }
  /**
   * 本地算术循环步：`target = target op first; index += 1;
   * if (index < bound) jump loop`。
   *
   * 由块末 `accum-local`（`- * / %`）与回边 `inc-cmp-local`（`<`）融合而来；
   * `+` 仍走 `accum-local-loop-step`。`target` 与 `index` 可能重叠，运行时
   * 在写回 target 后重新读取 index 槽，保持与展开形态逐项一致的检查顺序。
   */
  | {
      readonly op: "accum-local-arith-loop-step";
      readonly operator: "-" | "*" | "/" | "%";
      readonly target: BindingId;
      readonly first: BindingId;
      readonly index: BindingId;
      readonly bound: BindingId;
      readonly loop: BlockId;
    }
  /**
   * 常量乘法累加循环步：`target += index * value; index += 1;
   * if (index < bound) jump loop`。
   *
   * 由块末 `accum-local-mul-const`（first === index）与回边
   * `inc-cmp-local`（`<`）融合而来，对应 `s += i * 2` 的循环体。
   */
  | {
      readonly op: "accum-local-mul-const-loop-step";
      readonly target: BindingId;
      readonly index: BindingId;
      readonly value: Constant;
      readonly bound: BindingId;
      readonly loop: BlockId;
    }
  /**
   * 索引元素累加乘法：`target = target + first * second`，无栈效应。
   *
   * 由 `load-local2 target first; load-local second; binary *; binary +;
   * store-local target` 融合而来（`s += i * j` 的固定形状，如 matMul）。
   * 运行时顺序与展开一致：读三个槽（TDZ）→ 乘法（可能触发 valueOf）→
   * 加法 → target 的 constant / fnNameBinding / tdz 检查 → 写回。
   */
  | {
      readonly op: "accum-local-mul";
      readonly target: BindingId;
      readonly first: BindingId;
      readonly second: BindingId;
    }
  /**
   * 常量乘法累加：`target = target + first * constant`，无栈效应。
   *
   * 由 `load-local2 target first; binary-const * k; binary +; store-local target`
   * 融合而来（`s += i * 2` 的固定形状）。运行时顺序与展开一致：读两槽（TDZ）→
   * 乘法（可能触发 valueOf）→ 加法 → target 的 constant / fnNameBinding / tdz
   * 检查 → 写回。
   */
  | {
      readonly op: "accum-local-mul-const";
      readonly target: BindingId;
      readonly first: BindingId;
      readonly value: Constant;
    }
  /**
   * 上值累加 `+=`：`target = target + source`，无栈效应。
   *
   * 由 `load-up depth binding; load-local source; binary +; store-up depth
   * binding` 融合而来（闭包内 `local += x` 的固定形状）。运行时顺序与展开
   * 一致：读上值与局部槽（TDZ）→ 加法（可能 valueOf）→ 上值写保护检查 → 写回。
   */
  | {
      readonly op: "accum-up-local";
      readonly depth: number;
      readonly binding: BindingId;
      readonly source: BindingId;
      readonly operator: "+" | "-" | "*" | "/" | "%";
    }
  /**
   * 上值间复合赋值：两个上值在同一深度，`target = target op source`，无栈效应。
   *
   * 由 `load-up d b; load-up d s; binary op; store-up d b` 融合而来
   * （闭包内 `total op= local` 的固定形状）。深度不同时不融合。
   */
  | {
      readonly op: "accum-up-up";
      readonly depth: number;
      readonly binding: BindingId;
      readonly source: BindingId;
      readonly operator: "+" | "-" | "*" | "/" | "%";
    }
  /**
   * 槽位属性写入：`obj[key] = value`，无栈效应。
   *
   * 由 `load-local2 obj key; load-local value; set-property` 融合而来（成员赋值
   * 回填阶段的固定形状）。运行时顺序与展开一致：读三槽（TDZ）→ 空值检查 /
   * 私有键校验 → `Reflect.set(Object(obj), key, value, obj)`，严格模式写入失败抛错。
   */
  | {
      readonly op: "set-property-local";
      readonly obj: BindingId;
      readonly key: BindingId;
      readonly value: BindingId;
    }
  /**
   * 常量键槽位属性写入：`obj[key] = value`（key 为编译期常量），无栈效应。
   *
   * 由 `store-const-local key; copy-local value; set-property-local obj keySlot valueSlot`
   * 融合而来（`this.x = x` / `o.a = v` 的固定形状）：键常量直接随指令编码，
   * 省掉键槽写入、值槽拷贝与一次额外分发。运行时顺序与展开一致：读 obj / value
   * 槽（TDZ）→ 空值检查 / 常量键私有标志校验 → `Reflect.set` 语义写入，严格模
   * 式写入失败抛错。
   */
  | {
      readonly op: "set-property-local-const";
      readonly obj: BindingId;
      readonly value: BindingId;
      readonly key: Constant;
    }
  /**
   * 常量键值槽位属性写入：`obj[key] = value`（key / value 均为编译期常量），无栈效应。
   *
   * 由 `store-const-local key; store-const-local value; set-property-local obj keySlot valueSlot`
   * 融合而来（`this.label = "sq"` / `o.n = 0` 的固定形状）：键与值常量直接随
   * 指令编码，省掉两次常量槽写入。运行时先读 obj 槽（TDZ），再做空值检查 /
   * 常量键私有标志校验与 `Reflect.set` 语义写入。
   */
  | {
      readonly op: "set-property-const-local";
      readonly obj: BindingId;
      readonly key: Constant;
      readonly value: Constant;
    }
  /**
   * 属性复合赋值（局部右操作数）：`result = obj[key] op source; obj[key] = result`，无栈效应。
   *
   * 由 `get-property-local-dynamic obj key; load-local source; binary op;
   * store-local result; set-property-local obj key result` 融合而来（`o.x op= v`
   * 的固定形状）。运行时照搬展开顺序：读 obj/key 槽（TDZ）→ 属性读取 →
   * 读 source 槽（TDZ）→ 二元运算 → 写 result 槽（含 constant / NFE / TDZ 检查）→
   * 重读 obj/key/result 槽 → `SET_PROPERTY` 语义写回属性。
   */
  | {
      readonly op: "prop-accum-local";
      readonly obj: BindingId;
      readonly key: BindingId;
      readonly source: BindingId;
      readonly result: BindingId;
      readonly operator: "+" | "-" | "*" | "/" | "%";
    }
  /**
   * 属性复合赋值（常量右操作数）：`result = obj[key] op rhs; obj[key] = result`，无栈效应。
   *
   * 由 `get-property-local-dynamic obj key; binary-const op rhs;
   * store-local result; set-property-local obj key result` 融合而来（`o.x op= 1`）。
   * 语义与 `prop-accum-local` 相同，只是右操作数直接取自常量池。
   */
  | {
      readonly op: "prop-accum-const-local";
      readonly obj: BindingId;
      readonly key: BindingId;
      readonly result: BindingId;
      readonly operator: "+" | "-" | "*" | "/" | "%";
      readonly rhs: Constant;
    }
  | { readonly op: "load-template-cache"; readonly site: number }
  | { readonly op: "store-template-cache"; readonly site: number }
  | { readonly op: "make-template-object" }
  | { readonly op: "load-local-optional"; readonly binding: BindingId }
  | { readonly op: "define-field" }
  | { readonly op: "set-proto-literal" }
  | { readonly op: "set-handle-brand" }
  | { readonly op: "init-brand" }
  | { readonly op: "brand-check"; readonly static: boolean }
  | { readonly op: "super-get" }
  | { readonly op: "super-set" }
  | { readonly op: "super-check-this" }
  | { readonly op: "mark-const"; readonly binding: BindingId }
  | { readonly op: "has-priv"; readonly priv: number; readonly depth: number }
  | { readonly op: "check-dispose-error" }
  | { readonly op: "refresh-binding"; readonly binding: BindingId }
  | { readonly op: "mark-tdz"; readonly binding: BindingId }
  | { readonly op: "init-binding"; readonly binding: BindingId }
  /** 常量声明初始化融合：`push-const; init-binding`（不经过操作数栈）。 */
  | {
      readonly op: "init-const-binding";
      readonly binding: BindingId;
      readonly value: Constant;
    }
  /** 局部槽声明初始化融合：`load-local; init-binding`（先读源槽 TDZ 再写目标）。 */
  | {
      readonly op: "init-local-binding";
      readonly target: BindingId;
      readonly source: BindingId;
    }
  /** undefined 声明初始化融合：`push-undefined; init-binding`。 */
  | { readonly op: "init-undefined-binding"; readonly binding: BindingId }
  | { readonly op: "init-fn-name"; readonly binding: BindingId }
  /**
   * 空值合并选择：栈 [left, right] → [left ?? right]。
   * 仅在两侧均为无副作用读取（参数槽 / 字面量）时由逻辑运行符 `??` 降级，
   * 可安全地先求值右侧再选择，避免分支基本块开销。
   */
  | { readonly op: "nullish-select" }
  | { readonly op: "check-constructor" }
  | { readonly op: "for-in-keys" }
  /**
   * for-in 循环步进：测试 / 取键 / `key in obj` 检查 / 索引自增合并为一条指令。
   * 命中时把键写入 key 槽并跳到 target（assignBlock）；快照耗尽时落空到终结符
   * 指定的循环出口。对象在枚举期间被删除键时在指令内继续扫描，不执行循环体。
   */
  | {
      readonly op: "for-in-step";
      readonly obj: BindingId;
      readonly keys: BindingId;
      readonly index: BindingId;
      readonly key: BindingId;
      readonly target: BlockId;
    }
  | { readonly op: "make-accessor"; readonly function: number }
  | { readonly op: "load-dynamic-home" }
  | { readonly op: "get-iterator" }
  | { readonly op: "iterator-step" }
  /**
   * 数组解构单步：读取 iterator 槽并执行 IteratorStep，同时把 done 原值写入
   * done 槽，再按 done 决定压入 value 或 undefined（done 为真时不读 value）。
   * 合并原先 load-local / iterator-step / result 存取 / done 读取 / 分支取 value
   * 的一整段指令，语义与展开序列一致（包含 next 抛错时的 skipIteratorClose 标记）。
   */
  | {
      readonly op: "iterator-step-value";
      readonly iterator: BindingId;
      readonly done: BindingId;
    }
  /** 数组解构初始化：弹出可迭代对象，写迭代器槽并把 done 槽置为 false。 */
  | {
      readonly op: "iterator-init";
      readonly iterator: BindingId;
      readonly done: BindingId;
    }
  /** 解构结束检查：done 槽为假时读取迭代器槽并调用 IteratorClose。 */
  | {
      readonly op: "iterator-close-if-not-done";
      readonly iterator: BindingId;
      readonly done: BindingId;
    }
  /**
   * `for…of` 专用的 GetIterator：弹出可迭代对象，压入迭代器。
   *
   * 与 `get-iterator` 的区别只在语义完整性（缺失 / 非函数 / 返回值非对象都要
   * 抛 TypeError）与内建数组的快速路径，供 `for-of` 单条指令完成取迭代器。
   */
  | { readonly op: "iterator-open" }
  /**
   * 一次性判定 `iterator-open` 得到的迭代器是否为内建数组快速迭代器，
   * 压入布尔值供循环入口分支；循环内不再逐轮检查 `isFastIterator`。
   */
  | { readonly op: "iterator-is-fast"; readonly iterator: BindingId }
  /**
   * `for…of` 快路径迭代步 + 分支融合：仅读迭代器槽，按下标取值；迭代未结束
   * 时压入 value 并跳到 `target`（循环体入口），结束压入 undefined 并落空继续。
   *
   * 只在 `iterator-is-fast` 为真时进入，且两槽由循环前置块定值、循环内不改写，
   * 因此无需 TDZ 检查与 `next` 槽。
   */
  | {
      readonly op: "iterator-next-fast-branch";
      readonly iterator: BindingId;
      readonly target: BlockId;
    }
  /**
   * `for…of` 慢路径迭代步 + 分支融合：直接读迭代器与缓存的 `next`；迭代
   * 未结束时压入 value 并跳到 `target`，结束压入 undefined 并落空继续。
   *
   * 只在 `iterator-is-fast` 为假时进入，因此不再判 `isFastIterator`；两槽
   * 同样由循环前置块定值、循环内不改写，无需 TDZ 检查。
   */
  | {
      readonly op: "iterator-next-slow-branch";
      readonly iterator: BindingId;
      readonly next: BindingId;
      readonly target: BlockId;
    }
  /**
   * `for…of` 专用迭代步 + 分支融合：读两个槽位的迭代器与 `next`；迭代未结束
   * 时压入 value 并跳到 `target`（循环体入口），结束压入 undefined 并落空继续。
   *
   * done 由 Get(result, "done") 转布尔得到；done 为真时不读 `value`（与规范
   * 一致，避免触发多余的 value getter）。`next` 由循环前置块只读一次后传入，
   * 保证每轮迭代不会重新触发 next getter。
   */
  | {
      readonly op: "iterator-next-branch";
      readonly iterator: BindingId;
      readonly next: BindingId;
      readonly target: BlockId;
      /** 编译期已证明两槽在循环前已初始化且循环内不改写，运行时跳过 TDZ 检查。 */
      readonly unchecked?: boolean;
    }
  /**
   * 数组 `for-of` 下标访问守卫：压入 `arr` 是否为内建未篡改数组。
   * 用模块加载时定型的迭代器引用判定，取代连续 11 条基础指令。
   */
  | { readonly op: "check-array-iterable"; readonly arr: BindingId }
  /**
   * 数组 `for-of` 下标访问迭代步 + 分支：每轮读 `arr.length`，
   * `i < len` 时压入 `arr[i]`、自增 `i` 并跳到 `target`（循环体入口），
   * 否则压入 undefined 占位落空。两槽由编译期证明已初始化且 index 仅由此改写。
   */
  | {
      readonly op: "array-index-step-branch";
      readonly arr: BindingId;
      readonly index: BindingId;
      readonly target: BlockId;
    }
  /**
   * 数组 `for-of` 下标迭代步 + 循环变量初始化 + 累加融合：
   * `if (i < arr.length) { index = i + 1; binding = arr[i]; target += binding;
   * jump loop } else { push undefined; fall through }`。
   *
   * 由 `array-index-step-branch`、循环体唯一的 `init-binding` 与
   * `accum-local`（`+`）三块融合而来，每轮迭代从四次分发压成一次。
   * 成功路径不经过操作数栈；失败路径压入 undefined 占位，与展开形态在
   * 循环出口处的栈深度一致。
   */
  | {
      readonly op: "array-index-accum-loop-step";
      readonly arr: BindingId;
      readonly index: BindingId;
      readonly binding: BindingId;
      readonly target: BindingId;
      readonly loop: BlockId;
    }
  /**
   * 连续整数 case 的 `switch` 跳转表：编译期已证明所有 case 是唯一且连续的
   * 安全整数，运行时只需一次整数范围检查即可按下标跳转，未命中落到 default。
   * 判别值取自操作数栈顶（不占临时槽）；作为块内最后一条指令携带出边
   * （与 `cmp-branch` 同构）。
   */
  | {
      readonly op: "switch-int-table";
      readonly min: number;
      readonly targets: readonly BlockId[];
      readonly defaultTarget: BlockId;
    }
  | { readonly op: "iterator-close" }
  | { readonly op: "iterator-close-throw" }
  /** 同步迭代器 → AsyncFromSyncIterator（for-await 回退路径）。 */
  | { readonly op: "async-from-sync" }
  | { readonly op: "prologue-end" }
  | { readonly op: "using"; readonly isAsync: boolean }
  | { readonly op: "dispose"; readonly isAsync: boolean }
  /** 窥视栈顶被调用者：是否仍是模块入口函数句柄，压入布尔值。 */
  | { readonly op: "guard-self-callee" }
  | LoopPlanInstruction;

export type Terminator =
  | { readonly op: "jump"; readonly target: BlockId }
  | { readonly op: "branch"; readonly then: BlockId; readonly else: BlockId }
  | { readonly op: "return" }
  | { readonly op: "throw" }
  | { readonly op: "unreachable" };

export interface BasicBlock {
  readonly id: BlockId;
  readonly instructions: IRInstruction[];
  terminator: Terminator;
  /** 若该块属于某个 try 体，则记录其异常处理器块。 */
  handler?: BlockId;
  /** handler 的类型：catch 捕获普通异常；finally 还会捕获完成信号。 */
  handlerKind?: "catch" | "finally";
  /** 额外的清理处理器（try 同时有 catch 与 finally 时指向 rethrow 块）。 */
  finallyHandler?: BlockId;
}

export interface FunctionIR {
  readonly id: number;
  readonly name?: string;
  readonly params: BindingId[];
  /** 函数 length（用于 Function.prototype.length 语义）。 */
  readonly length: number;
  readonly locals: BindingId[];
  readonly blocks: BasicBlock[];
  readonly entry: BlockId;
  readonly sourceRange: { start: number; end: number };
  /** 是否为 async 函数（调用返回 Promise，可含 await）。 */
  readonly async: boolean;
  /** 是否为严格模式函数。 */
  readonly strict: boolean;
  /** 是否为生成器函数（function*）。 */
  readonly generator: boolean;
  /** 是否为箭头函数（词法 this / arguments）。 */
  readonly arrow?: boolean;
  /** 是否为派生类构造器（super() 之前 this 处于 TDZ）。 */
  readonly derived?: boolean;
  /** 是否为类构造器（普通 / 派生均算）。 */
  readonly isClassConstructor?: boolean;
  /**
   * 是否为类方法（实例 / 静态方法与访问器，不含构造器）。
   *
   * 由 IR 构建期根据作用域分析的 classInfo 填充；供后续虚调用消除 /
   * 方法内联使用。本阶段仅作元数据，不改变运行时行为。
   */
  readonly isClassMethod?: boolean;
  /**
   * 本方法所属类的构造器函数 id（owning class 的 ctor）；仅 isClassMethod 为 true 时有效。
   * 供构建「类构造器 → 方法函数」映射表使用。
   */
  readonly owningClassConstructorId?: number;
  /**
   * 本方法所属类的父类构造器函数 id（若为派生类）；仅 isClassMethod 为 true 时有效。
   * 供继承链上的方法解析使用。
   */
  readonly owningClassSuperConstructorId?: number;
  /** 是否为命名函数表达式的函数体（名称绑定不泄漏到外层）。 */
  readonly nfe?: boolean;
  /** 是否为可创建映射 arguments 的简单参数列表（非严格、无解构/默认/rest）。 */
  readonly mappedArguments?: boolean;
  /** arguments 是否只发生属性读取，可使用轻量等价对象替代完整描述符对象。 */
  readonly argumentsReadOnly?: boolean;
  /**
   * 本函数体内是否创建了任何函数对象（嵌套函数 / 箭头 / 类方法与访问器 /
   * 静态块 / 默认参数里的函数）。
   *
   * 为 false 时，本帧的环境记录不会被任何闭包持有：`MAKE_CLOSURE` 只在本函数
   * 体内出现，没有创建点就没有持有者。运行时可据此选择更扁平的环境表示
   * （见 DESIGN §11.2.10），字节码里对应 flags 位 128。
   */
  readonly hasNestedFunction?: boolean;
  /**
   * 本函数（含参数初始化）是否读取或写入属于祖先函数的绑定。
   *
   * 与 {@link hasNestedFunction} 正交：`function f(a) { return () => a }` 的
   * f 有嵌套函数但不捕获外层，它的子函数两者皆是；`(() => x)` 只捕获外层。
   * 目前只作为分析结果暴露，供帧 / 闭包表示改造与后续中端分析使用。
   */
  readonly capturesOuter?: boolean;
  /** 生成器函数 prologue（参数初始化）的指令数。非生成器为 0。 */
  readonly prologueInstructionCount: number;
}

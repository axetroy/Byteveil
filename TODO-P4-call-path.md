# TODO P4：调用路径编译期专化

> 来源：编译期优化评估（P4）。
> 目标：减少每次函数调用在 VM 内的固定开销：一是省掉「无接收者调用」多压的一次 `PUSH_UNDEFINED` 与一次分发；二是在能证明绑定不可变、无宿主遮蔽时，把递归自调用/模块函数调用从 `LOAD_GLOBAL` 的多跳查找降为直接函数引用。

## 现状证据

- 普通调用约定固定压 thisArg：`fib(n - 1)` 反汇编每次都出现
  `PUSH_UNDEFINED; CALL`（`bytecode/compiler.ts` 约 342 行 `push-undefined`、
  约 1007 行 `call` → `builder.call(argc)`，`bytecode/builder.ts` 约 1404 行）。
  每轮调用多一次指令分发 + 一次栈写入，调用密集/递归场景（`fib`、`sum` 三类基准）直接命中。
- `CALL`（opcode 76）的处理器已内联并做过跨帧同步优化（`interpreter.ts` 约 5487 行起），
  它从栈上取 `[callee, thisArg, ...args]`，并通过 `bindThis(flags, thisArg, globalReceiver)`
  处理非严格函数的 `this` 装箱。
- 递归自调用走 `LOAD_GLOBAL "fib"`：运行时依次 `lookupGlobalLex` → `nameToFunc` →
  `getGlobalFunction` 多跳查找（`interpreter.ts` 约 5368–5392 行）。
- `obfuscate()` 已分析 `hostScopes.written` / `topLevel` / `globalReferences` / `declared`
  （`obfuscate.ts` 约 631–898 行多处），但默认桥接下顶层函数名仍是可写宿主绑定，
  不能无条件假设函数引用不变。

## 实施清单

### 1. 无接收者调用（低风险，先做）

- [x] 方案：在 `CALL` 操作数最高位编码 thisArg 缺省（bit 7，argc ≤ 127；反汇编器显示为
      `CALL_UNDEF`），语义等于把 `PUSH_UNDEFINED` 省掉、由处理器用 `undefined` 作 thisArg：
  - 严格函数：`this` 为 `undefined`（与 `bindThis` 现行为一致）；
  - 非严格函数：`bindThis` 映射到 `globalReceiver`（复用同一个 `bindThis`）；
  - 生成器/异步分支（flags & 4、flags & 1）里的 `thisArg` 同样传 `undefined`。
- [x] 编译期识别：IR 里 `push-undefined` 紧邻作为 `call` 的 thisArg 时折叠为无接收者调用
      （`builder.callUndef`），块内相邻判断，成员调用不受影响。
- [x] 同步：`opcodes.ts`、`isa.ts`、`builder.ts`、`interpreter.ts`、`collectUsedOpcodes`、反汇编器
      （按 `LAYOUT_ARGC` 处理的栈高度/校验逻辑同步）。
- [x] `new.target` / 构造调用（`NEW`）、`super()`、`f.apply/call` 路径不受影响。
- [x] 差分用例：`tests/differential/call-undef.test.ts` 覆盖严格/非严格 `this`、
      `Function.prototype.call` 改写、成员/动态键接收者、生成器/异步函数、箭头函数。

### 2. 模块函数引用直接化（需严格守卫，后做）

- [x] 先补分析：`hostScopes.written` 收集赋值 / 更新 / delete 目标；
      `hostScopes.hasDynamicCode` 保守标记 eval / Function 引用与 `with`；
      `obfuscate` 仅对「ES 模块源码 + module/IIFE 包装 + aggregate 模块 + 顶层函数声明根 +
      未写入 + 非 import」的名字传入 `compileFunctionNodes(..., directFunctions)`。
- [x] 实现采用函数 flags 位 4096（而非新 opcode `LOAD_FUNC_REF`）：运行时把这些顶层函数声明根
      登记进 `nameToFunc`，`LOAD_GLOBAL` 直接取得模块函数句柄（`getGlobalFunction(fid)`，
      无调用帧环境），跳过宿主桥接包装器的调用往返；不满足守卫时仍走原 `LOAD_GLOBAL` 路径。
- [x] 不满足条件时自动回退原路径，无需开关；仅影响显式 `aggregate: "module"` 且满足全部守卫的
      产物，聚合模块内跨函数引用与第二目标的递归均直接命中模块句柄。
- [x] 风险核对：写入名字（`helper = ...`）时关闭优化并保持桥接写法；
      全局词法遮蔽仍按原优先级（`globalLex → nameToFunc → globals → hostLex`）处理；
      句柄按 `(fid, undefined)` 缓存，身份在模块内一致，不提前创建函数对象。
- [x] 同步：未新增 opcode / 容器字段，未 bump `FORMAT_VERSION`；函数 flags 通过 varuint 序列化，
      校验与反汇编无需变更。

### 3. 不做的方向

- 不要引入调用点内联（inline cache / 自修改字节码 / 编译器内联用户函数）：与
  「字节码可反汇编、语义可证明、运行时最小化」原则冲突，且 DESIGN 已把复杂度预算留给别处。
- 不要改变 `CALL` 现有的栈布局给已有成员调用加投机路径，除非有独立基准证明收益。

## 验收标准

- [x] 反汇编：`fib(n - 1)` 等无接收者调用不再出现 `PUSH_UNDEFINED; CALL`；成员调用字节码不变。
- [x] 差分测试覆盖上面列出的 `this` 绑定/改写/遮蔽用例，结果与原生 JS 逐项一致。
- [x] Test262 `--baseline tests/test262/baseline.json` 无 `[REGRESSION]`（重点跑 `10.6` arguments、
      `this` 绑定、严格模式相关集）。
- [x] 基准：递归与调用密集场景（`fib`、`sum` 调用点）有可复现实测改善，独立进程 min-of-N；
      第 2 项仅在聚合模块的严格守卫下启用，单函数基准不涉及，已由聚合测试验证语义。
- [x] 涉及 `packages/core/src/**` → 附带 changeset；`check:runtime` 通过。

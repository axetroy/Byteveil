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

- [ ] 方案：新增 `CALL_UNDEF argc` 变体（或在 `CALL` 操作数中编码 thisArg 缺省），
      语义等于把 `PUSH_UNDEFINED` 省掉、由处理器用 `undefined` 作 thisArg：
  - 严格函数：`this` 为 `undefined`（与 `bindThis` 现行为一致）；
  - 非严格函数：`bindThis` 映射到 `globalReceiver`（必须复用同一个 `bindThis`，不能硬编码）；
  - 生成器/异步分支（flags & 4、flags & 1）里的 `thisArg` 同样传 `undefined`。
- [ ] 编译期识别：IR 里 `push-undefined` 紧邻作为 `call` 的 thisArg 时折叠为无接收者调用。
      必须保证无跳转目标落入两条指令之间（在 IR 层按块内相邻判断，不要用 builder 窥孔）；
      成员调用 `obj.m()` 的 thisArg 是 `obj`，不受影响。
- [ ] 同步：`opcodes.ts`、`isa.ts`、`interpreter.ts`、`collectUsedOpcodes`、反汇编器，
      以及任何按 `LAYOUT_ARGC` 生成栈高度/校验逻辑的地方。
- [ ] 注意 `new.target` / 构造调用（`NEW`）、`super()`、`f.apply/call` 路径不受影响。
- [ ] 差分用例：严格/非严格函数内 `this`（`undefined` vs `globalThis` 属性读取）、
      `Function.prototype.call` 改写、`obj.m()` 保留接收者、`obj["m"]()` 动态键保留接收者、
      生成器/异步函数、箭头函数（`this` 由环境决定）。

### 2. 模块函数引用直接化（需严格守卫，后做）

- [ ] 先补分析：模块顶层函数声明 `f` 在模块内是否**从未被写入**（赋值、`delete`、
      `Object.defineProperty`、解构赋值、`++` 等）且不通过 `export`/`globalThis`/宿主对象暴露为可写；
      相关事实可从 `hostScopes` 与 AST/IR 侧收集，输出到编译元数据。
- [ ] 只有同时满足以下条件才把 `LOAD_GLOBAL f` 专化为 `LOAD_FUNC_REF fid`（或常量池函数引用）：
  1. `f` 是模块作用域内声明的函数，且整个模块内无赋值/删除/重定义；
  2. 产物形态下 `f` 不暴露为宿主可改写绑定（无 `globalThis.f = ...` 语义，脚本直出模式默认不满足；
     仅 IIFE/模块包装且宿主桥接不暴露该名时成立）；
  3. 不存在同名宿主全局/导入遮蔽（`hostScopes.visibleAt` 等判定为空）；
  4. 不存在 `with`/direct eval（当前不支持，但保持断言）。
- [ ] 不满足条件时一律回退原 `LOAD_GLOBAL` 路径，**默认关闭**该优化，先以开关/实验模式跑通
      `fib` 等递归基准与 Test262 再评估是否默认开启。
- [ ] 风险：宿主在运行期给全局同名赋值或 `fib = ...` 必须能被观察到；`f` 的 `name`/`length`/
      函数对象身份（`===` 必须是同一个句柄）要保持一致；函数对象不应被提前创建导致可观察副作用。
- [ ] 同步：任何新 opcode/元数据字段需更新序列化、校验、反汇编并 bump `FORMAT_VERSION`。

### 3. 不做的方向

- 不要引入调用点内联（inline cache / 自修改字节码 / 编译器内联用户函数）：与
  「字节码可反汇编、语义可证明、运行时最小化」原则冲突，且 DESIGN 已把复杂度预算留给别处。
- 不要改变 `CALL` 现有的栈布局给已有成员调用加投机路径，除非有独立基准证明收益。

## 验收标准

- [ ] 反汇编：`fib(n - 1)` 等无接收者调用不再出现 `PUSH_UNDEFINED; CALL`；成员调用字节码不变。
- [ ] 差分测试覆盖上面列出的 `this` 绑定/改写/遮蔽用例，结果与原生 JS 逐项一致。
- [ ] Test262 `--baseline tests/test262/baseline.json` 无 `[REGRESSION]`（重点跑 `10.6` arguments、
      `this` 绑定、严格模式相关集）。
- [ ] 基准：递归与调用密集场景（`fib`、`sum` 调用点）有可复现实测改善，独立进程 min-of-N；
      第 2 项若收益不稳定或守卫难以证明，保留关闭并记录结论。
- [ ] 涉及 `packages/core/src/**` → 附带 changeset；`check:runtime` 通过。

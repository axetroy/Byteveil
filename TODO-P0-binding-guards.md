# TODO P0：绑定保护检查静态化（TDZ / const / fnName）

> 来源：编译期优化评估（P0，收益最大的一项）。
> 目标：把运行时每条读/写/融合指令上重复执行的「绑定保护检查」（`initialized`、`constant`、`fnNameBinding`、`tdz`）在编译期证明为恒假，从而在生成的字节码路径上省略这些属性读取与分支。**不改变任何可观察行为**（包括抛错种类与时机）。

## 现状证据

- 检查无处不在且落在热路径上：
  - `packages/core/src/runtime/vm/interpreter.ts` 中 `.initialized` 出现约 **234 处**、`fnNameBinding` 约 **72 处**，分布在 `LOAD_LOCAL`（约 2505 行）、`STORE_LOCAL`（约 2517–2534 行）、比较族（约 281 行 `compareLocalProp`）、位运算/算术/属性复合超指令（约 2047–2300 行）以及累加器族与融合指令（约 5800 行以后）等。
  - `LOAD_LOCAL` 每次都要查 `!cell.initialized`；`STORE_LOCAL` 每次依次查 `constant`、`fnNameBinding`、`tdz && !initialized`；`ADD_LOCAL_TO_ACC_AND_STORE` 一次做 2 次初始化检查 + 3 个写保护检查。
  - 典型循环（`sum` 内层）每轮都执行上述检查，但这些检查在 `sum` 中全部可静态证明为假。
- 编译期已完全掌握所需事实：
  - `packages/core/src/analysis/binding.ts` 的 `Binding` 带 `kind`（`var | let | const | parameter | function | using`）、`captured`、`slot`、`functionId`，并有 `TEMP_BINDING_BASE`（`ir/nodes.ts`）区分临时槽；
  - `ir/builder.ts` 约 99–109 行显式发出 `mark-tdz` / `mark-const` / `init-fn-name`；`classes.ts`（85、281 行）、`patterns.ts`（628、778 行）、`statements.ts`（226、1020 行）是仅有的其余发射点；
  - 没有这些标记的绑定，运行时永远不会设置对应 Cell 标记；参数、`var`、函数声明、临时槽天然「已初始化且非 const / 非 NFE」；
  - `optimizer.ts` 已在 `optimizeFunctionIR` 中收集 `protectedBindings`（`mark-const` / `mark-tdz` 目标），说明这类集合在编译期已可计算。
- 未初始化（TDZ）只可能来自 `let` / `const` / `using` / 类名绑定：这些绑定由 `mark-tdz` 声明，其读取被写块支配时才可视为恒已初始化；异常处理器入口、循环回边、`refresh-binding` 处必须保守。

## 设计：分两阶段推进

### 阶段 A：函数级「无保护」快速路径（先落地，改动最小）

在函数粒度判定「本函数不存在任何可能触发运行时保护检查的绑定」，判据：

1. 无 `mark-tdz` / `mark-const` / `init-fn-name` 指令；
2. 无指向本帧槽位的 `refresh-binding`（异常刷新会临时改写 Cell 状态）；
3. 无 `using` 绑定、无类名绑定；
4. 所有访问都直接按 plain 槽位处理（被捕获的绑定若仍共享 Cell，只要其 Cell 形态仍是 `{value, initialized}` 就仍需判定；阶段 A 可保守要求「无捕获绑定」或「捕获绑定也无保护标记」二者都满足——注意闭包共享的是 Cell 引用，读槽仍走 `initialized` 判断，因此作为初版最稳妥是只对「无保护标记且无捕获」的帧启用，或保持读路径不变仅省写保护）。

运行时实现方式二选一，建议先用 **标志位 + 处理器顶部分支**：

- 在函数表 `flags` 增加一位或新增 `slotFlags`（当前 8 位已满，需扩位并 bump `FORMAT_VERSION`）；
- 每个热处理器开头 `if (fn.flags & GUARDED) { ...原逻辑... } else { ...裸路径... }`；
- 裸路径直接读写 `cell.value`（阶段 A 仍保留 Cell 以兼容 `captured` 与闭包，除非同时满足 P1）。
- 这条分支在 V8 中可被隐藏类/常量折叠，成本远低于 3 次属性读取 + 多个抛错分支；且不新增 opcode、不改 switch 布局，风险与验证成本低。
- **收益验证后再决定是否进阶段 B**：若测量显示函数级分支仍有可测成本，再把最热的几条（`LOAD_LOCAL`、`STORE_LOCAL`、比较、`ADD_LOCAL_TO_ACC_AND_STORE`、`INC_CMP_*`）改为无检查的专用 opcode / 操作数标志位（例如 slot 操作数高位作为 guard 位，操作数仍 16 位；注意掩码指令成本与反汇编、校验、常量操作数区分）。

### 阶段 B：流敏感的 `let` / `const` 去保护（进阶）

- 目标：覆盖 `sum` 的循环计数器 `i` 这类常见形态——绑定带 `mark-tdz` / `mark-const`，但其**读取被初始化支配、写入不违反 const**，仍可去保护。
- 做法：基于 `ir/cfg.ts` 做前向数据流（可能未初始化 / 已初始化 / 被再次置为未初始化），
  - 读：若入口状态恒为「已初始化」且无异常处理器入口可绕过初始化，则省略 TDZ 检查；
  - 写：若写入在当前点已初始化，且绑定非 const / 非 NFE 名，则省略写保护；const 绑定只允许其初始化写入（`mark-const` 之后的第一次写）走保护路径，后续写入本来就必须抛错，保持原样；
  - 保守清空点：异常处理器入口（handler 入口块）、循环头/回边、`refresh-binding`、任何未知写入点。
- 输出去保护位给字节码发射器：按绑定/按指令位置记录「已证明已初始化」「已证明可写」。
- 注意 `const` 重新赋值必须照常抛 TypeError、TDZ 读取必须照常抛 ReferenceError，哪怕分支永远到不了——编译器只能在**能证明不可达这些抛错路径**时省略检查，不能把可达的抛错优化成静默。

## 实施步骤

1. **编译期分析**
   - 在 `packages/core/src/ir/` 新增分析模块（如 `guards.ts`）：
     - `collectProtectedBindings(ir)`：合并 `mark-const` / `mark-tdz` / `init-fn-name` / `refresh-binding` 目标，得到带保护绑定的最小集合；
     - `classifyBindings(ir, analyzed)`：对每个槽位输出 `plain | guarded`（阶段 A 只需布尔），并依据 `Binding.kind`、`captured`、`TEMP_BINDING_BASE`；
     - 阶段 B 再加 CFG 数据流函数。
   - 与现有 `optimizer.ts` 的 `protectedBindings` 统一口径，避免两处规则漂移（抽公共函数）。
2. **元数据与发射**
   - 阶段 A：`compiler.ts` 组装函数表时写入 `guarded` 位；轮询所有 `mark-*` / `refresh-binding` 指令或使用分析结果，不要只靠临时 `ir` 上易失字段。
   - 若选阶段 B 的 opcode 变体：同步 `bytecode/opcodes.ts`、`bytecode/isa.ts`、`interpreter.ts`、`collectUsedOpcodes`、反汇编、预解码；用「独立进程 + min-of-N + 多时间窗」测量；新 case 贴近同类热指令（DESIGN §11.2.11）。
3. **运行时改造**
   - 阶段 A 仅改热处理器路径；所有需要 Cell 形态的辅助函数（`resolveCell`、闭包创建、`arguments` 映射、`refresh-binding`）保持原样。
   - 逐处理器核对裸路径是否与受保护路径在每个分支等价：
     - `LOAD_LOCAL`：裸路径无 TDZ 检查（仅当分析证明）；
     - `STORE_LOCAL`：裸路径跳过 const/fnName/tdz 检查；
     - 所有超指令（约 2047–2300、5800+ 行）：成组核对，必要时先用测试矩阵覆盖再改；
     - 属性写入复合指令（`obj.x = value` 等）：目标槽与对象槽的保护检查分别处理，不能漏掉 `obj` 是 const 的情况。
4. **回归防护**
   - 差分测试必须包含：`const` 重赋值（严格/非严格）、TDZ 读取（`let x = x`、循环内闭包）、NFE 名称赋值（严格抛 TypeError / 非严格静默）、`refresh-binding` 路径（`for (let i...)` 每轮新绑定）、异常处理器入口跳过初始化的用例、`arguments` 与参数别名、`using` 资源释放。
   - Test262 重点：`let`/`const`/TDZ/NFE/`using` 相关集；`--baseline tests/test262/baseline.json` 无 `[REGRESSION]`。

## 与 P1 / P2 的关系

- **P1（flat 帧）依赖本项的分析结果**：只有把「哪些槽位需要 Cell / 检查」判定清楚，才敢整函数去掉 Cell；本项先落阶段 A，可同时为 P1 提供 `classifyBindings`。
- 与 **P2** 独立：P2 的折叠/融合无需等待 P0；建议先做 P2 小项并建立基准，再做 P0 阶段 A，最后评估是否进阶段 B / P1。
- 不要重复投入：不建议恢复 CSE/GVN、帧/环境池化（DESIGN §8.5、§11.2 已实测证伪）。

## 验收标准

- [x] 差分测试全绿：返回值、异常种类与消息时机、副作用序列均与原生 JS 一致；上述专项用例全部覆盖。
- [x] Test262 `--baseline tests/test262/baseline.json` 无 `[REGRESSION]`。
- [x] 反汇编/运行时路径核对：受保护绑定仍走完整检查路径（用 `let`/`const`/NFE 样例反汇编确认不被误去保护）。
- [x] 基准：`sum`、`array-sum`、`fib` 等有可复现实测改善，独立进程 min-of-N；记录数字。
- [x] 若阶段 B 或 opcode 变体收益不稳定，保留阶段 A 并记录结论；涉及 `packages/core/src/**` 改动 → 附带 changeset；bump 元数据格式时写清兼容性；`check:runtime` 通过。

## 实施结果（已采纳）

- 函数级无保护标志：`compiler.ts` 的 `computeGuardFlags` 写入函数 flags 位 256 / 512 / 768，
  分别表示无 const/fnName 标记、无 TDZ 标记、两者皆无；`FLAT_SAFE_OPCODES` + `PLAIN_*`
  别名与平坦帧（bit 1024）走裸值路径。
- 阶段 B 的流敏感部分落地为 `bytecode/lexical-guards.ts`（must-initialized 前向数据流）：
  带 `let` / `const` 的普通循环也能证明保护检查不可达并置位 768。
- 验证：`packages/core/test/` 的保护/平坦帧用例、`tests/differential/binding-guards.test.ts`、
  `tests/differential/flat-frame-let.test.ts`；Test262 基线无回归；`check:runtime` 通过。

# TODO P1：flat 帧 —— 去掉每帧每槽的 Cell 分配与解引用

> 来源：编译期优化评估（P1）。依赖 P0「绑定保护检查静态化」的分析结果，但不要求 P0 全部落地即可独立立项。
> 目标：让「全部槽位都可证明为普通值绑定」的函数不再逐槽创建 `{ value, initialized }` Cell 对象，帧槽直接存裸值，读槽不再解引用 `.value`。

## 现状证据

- `packages/core/src/runtime/vm/interpreter.ts` `pushFrame`（约 1836 行起）：
  - 约 1871 行：参数槽 `cells[i] = { value: argv[i], initialized: true }`；
  - 约 1874 行：其余槽 `cells[i] = { value: undefined, initialized: false }`；
  - `fib` 每帧 4 个、`sum` 每帧 6 个短命对象；环境记录数组本身就是帧槽数组。
- 编译期已经算出 `ir.hasNestedFunction`，并写入函数表 `flags` 第 128 位
  （`packages/core/src/bytecode/compiler.ts` 约 226–229 行），但运行时从未读取该位
  （全局 grep 确认只在编码侧出现）。
- `EnvironmentRecord` 是数组子类，允许槽位直接存值；`captured` / `mappedArguments` /
  `mark-tdz` / `mark-const` / `init-fn-name` / `refresh-binding` 等场景才真正需要 Cell。

## 适用范围（阶段 1：整函数全 plain，否则整函数回退旧路径）

一个函数可以启用 flat 帧，当且仅当同时满足：

1. `ir.hasNestedFunction === false`（不存在任何可能捕获槽位的闭包/类/箭头）；
2. `!ir.mappedArguments`（mapped `arguments` 需要按索引回写 Cell）；
3. 函数体不出现 `mark-tdz` / `mark-const` / `init-fn-name` / `refresh-binding` 针对任何槽位
   （即没有 TDZ、const 写保护、NFE 名绑定、异常刷新语义的槽位）；
4. 无 `using` / 资源释放 / 生成器挂起需要把环境暴露给宿主的情况（保守排除带 `await`/`yield`
   的函数，先只做同步普通函数）；
5. 没有通过 `arguments` 别名、`eval`（当前不支持，但保持断言）或调试器句柄拿到 Cell 的路径。

不满足时保持现状，不做「同函数内混合 Cell / 裸值」的二分布局——那会把开销换到每个读写点。

## 实施步骤

1. **编译期布局判定**
   - 在 `packages/core/src/ir/`（或 `bytecode/compiler.ts` 组装函数表处）新增
     `isFlatFrameEligible(ir)`，严格按上面 5 条判断，结果写入函数 flags 的预留位
     （`flags` 8 位已用满 → 扩展为 16 位或新增 `slotFlags` 字段；同步
     `bytecode/container.ts`、序列化/反序列化、预解码、反汇编、`runtime/predecode.ts`，
     并 bump `FORMAT_VERSION`）。
   - 同步给 `EnvironmentRecord` 构造处标明「裸值环境」，避免靠 `flags` 反复判断。
2. **帧构造**
   - `pushFrame` 里 flat 分支：用裸数组填参数值，其余槽填 `undefined`，不建任何 Cell；
     保持 `createBareArray` + 直接下标赋值，不得退回普通数组/fill/defineProperty
     （见该处注释的 Test262 与 V8 字典模式教训）。
   - 帧上加一个布尔字段（或沿用函数 flags）区分两种环境形态；同函数内形态恒定，
     避免热路径多态。
3. **运行时读写点**
   - `LOAD_LOCAL` / `STORE_LOCAL` 及累加器族、比较族、增量族、`LOAD_LOCAL_*_CONST`
     等所有直接读 `cells[i]` 的处理器：flat 分支直接取值/写值，并**跳过** `initialized`、
     `constant`、`fnNameBinding` 检查（这些位在 flat 函数中编译期即恒为假）。
   - 审查所有通过 `resolveCell` / `cell.value` / `mark-tdz` 等访问环境的辅助函数
     （`helpers.ts`、`runtime/frame.ts`、`vm/features/**`），flat 函数必须走不到需要 Cell
     的内建操作（创建闭包、`arguments` 对象、类构造器、迭代器环境等），必要时在入口断言。
4. **基准校准**
   - 先记录现状基线（`benchmarks/bench-suite.mjs` 中 `fib`、`sum`、`array-sum` 等），
     再逐级合入；验证「独立进程 + min-of-N + 多时间窗」，注意 switch case 位置变化会翻转
     分支预测结论（DESIGN §11.2.11）。
5. **文档与矩阵**
   - 不改语法支持矩阵（用户不可见）；在 `DESIGN.md` 的运行时小节补一段 flat 帧布局说明。

## 风险与边界

- `arguments` 对象构造、mapped 参数、`Function.prototype.caller/arguments` 访问路径；
- 抛出时机：flat 函数内已排除 TDZ/const，故不存在「读未初始化槽应抛 ReferenceError」的情况；
  若排除条件有漏，行为会从抛错变为 `undefined`，必须用测试锁定；
- `flags` 扩展与 `FORMAT_VERSION`：旧产物不兼容，需在发布说明写清；
- 运行时内嵌产物（`scripts/runtime-bundle.mjs`）体积与字符串门禁；
- 不要与帧池化混做（DESIGN §11.2.1 已实测证伪复用热点帧）。

## 验收标准

- [x] 差分测试：`fib`、`sum`、闭包工厂、mapped `arguments`、类方法、生成器、异常路径
      在原生 JS 与 VM 下返回值/异常/副作用一致（新增 `tests/differential/flat-frame-let.test.ts`）。
- [x] `pnpm run build && node tests/test262/runner.mjs --baseline tests/test262/baseline.json`
      无 `[REGRESSION]`。
- [x] 基准：flat 适用函数调用吞吐与每帧分配有可复现实测改善（记录数字到 PR）。
- [x] `pnpm run check:runtime` 通过；包含 `packages/*/src/**` 改动 → 附带 changeset。

## 实施结果（已采纳）

- P1 基础（`PLAIN_*` 指令 + `flatEnvironment` + 裸数组帧构造）已在前置提交落地；本次补齐
  「带 `let` / `const` 的普通循环无法进入平坦帧」的盲区：
  - 新增 `packages/core/src/bytecode/lexical-guards.ts`：must-initialized 前向数据流证明
    词法绑定的 TDZ / const 保护不可达，`computeGuardFlags` 据此置位 `768`。
  - 不新增 opcode：在原有局部槽 / 比较 / 累加指令 case 内按
    `env.constructor !== EnvironmentRecord` 走裸值分支；`FLAT_SAFE_OPCODES` 增加对应白名单项。
  - 覆盖 `ADD_ACCUMULATE_MUL_LOCAL`、`ADD_ACCUMULATE_LOCAL_INDEX`、
    `CMP_LESS_THAN_LOCAL_PROP_SHORT`、`INC_CMP_LESS_THAN_LOCAL_PROP_SHORT`、
    `MUL_CONST_TO_ACC_AND_STORE`、`MARK_*`、`INIT_*` 等指令的平坦路径。
  - 修复 `permuteConstantPool` 未回填 `PLAIN_GET_PROPERTY_LOCAL_CONST` /
    `PLAIN_GET_PROPERTY_CONST_LOCAL` 常量索引的问题。
- 基准（同一进程交替 A/B，自适应迭代至约 120ms/轮、7 轮取最小，HEAD → 新构建）：

  | 场景                    | 比例（越小越好） |
  | ----------------------- | ---------------- |
  | `arithmetic-sum`        | 0.863            |
  | `array-sum`             | 0.894            |
  | `nested-loop`           | 0.823            |
  | `string-concat`         | 0.876            |
  | `bitwise-ops`           | 0.866            |
  | `exponentiation`        | 0.879            |
  | `deep-recursion`        | 0.742            |
  | `arithmetic-two-locals` | ~1.00            |

- 负收益教训（已回退，勿重复）：
  1. 把新增 `PLAIN_MARK_*` / `PLAIN_ADD_LOCALS` 等 335–357 号指令走 `OP_HANDLERS` 表驱动后，
     多个 let 循环场景回退 30%+（每指令多一次 default 分支 + 表查 + 函数调用 + 上下文写回）。
     最终不新增 opcode，只在原 case 内联裸值分支。
  2. 给 `INCREMENT_LOCAL` / `DECREMENT_LOCAL` 也加平坦分支后重建，所有 let 循环基准整体
     回退约 30%（大 `step()` 函数代码量变化影响 V8 优化决策）；已撤回，`while` 循环中的
     `i++` 暂留受保护路径。
- 验证：`pnpm run test` 1578 通过；`pnpm run typecheck`、`pnpm run lint`、
  `pnpm run format:check`、`pnpm run check:runtime` 通过；Test262 17006/17006。

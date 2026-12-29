# TODO P2：补齐中端已有但未接通的折叠 / 融合

> 来源：编译期优化评估（P2，低风险、确定收益的一批小项）。
> 目标：把编译器已经算出的常量信息与相邻指令形状转成更少、更专的字节码，减少运行时分发；不引入新的运行时状态。

## 现状证据

- 一元运算不折叠：`function k() { return !"x" + (typeof 1) + (1 + 2 * 3); }` 仍产出
  `PUSH_CONST "x"; NOT; PUSH_CONST 1; TYPEOF; ADD; ADD_CONST 7`。
  `packages/core/src/ir/fold.ts` 只有 `foldBinary`（约 55 行）与 `foldConstantBinary`（约 162 行）。
- `RETURN_LOCAL` / `RETURN_CONST`（opcode 290 / 291）运行时处理器已完整
  （`interpreter.ts` 约 6204 / 6229 行，`RETURN_LOCAL` 保留 TDZ 检查），但
  `bytecode/compiler.ts` 约 1030–1032 行 `emitTerminator` 的 `return` 分支仍以
  `TODO: 暂时禁用，需进一步验证跨基本块安全性` 直接 `builder.return_()`。
- `LOAD_LOCAL_*_CONST`（opcode 292–296）运行时已实现（`interpreter.ts` 约 6258 行起），
  但编译器从不发射；`binary-const` 的 emitted 路径也被禁（`compiler.ts` 约 985–991 行 TODO）。
- 常量传播只在 `optimizeFunctionIR` **之前**跑一轮：`compile.ts` 约 143–144 行
  `propagateConstants` → `optimizeFunctionIR`；融合产生的 `cmp-local-const` /
  `inc-cmp-*` 不再回灌常量折叠。
- `fuseCompareConstBranch`（`ir/optimizer.ts` 约 1010 行）目前只覆盖有限的比较形态
  （`<` / `<=` 且槽位在左），`x > 0`、`x === 0` 等常见条件仍多指令。

## 实施清单

### 1. 一元常量折叠

- [x] `ir/fold.ts` 新增 `foldConstantUnary(operator, value)`，覆盖
      `!`、`typeof`、`void`、`+`、`-`、`~`；对象常量只折叠不触发 ToPrimitive 的
      `!` / `typeof` / `void`，`+1n` 等运行期抛错情形返回 `NO_FOLD` 保留运行时抛错；
      `void` 的合法结果 `undefined` 用 `NO_FOLD` 哨兵与失败区分。
- [x] 接两处：`ir/constant-prop.ts` 的块内常量传播（含已知常量绑定的 `load-local` 后接一元
      运算时让替换「值得做」），以及 `ir/optimizer.ts` 的 `simplifyBlock`。
- [x] 补差分用例：`-0`、`1/0`、`typeof null`、`!"0"`、`~(-1)`、`void 0`、BigInt 各形态、
      RegExp 转换、`void` 不吞副作用、参数动态值。

### 2. 返回指令融合（已实施）

- [x] 同一基本块内紧邻的 `PUSH_CONST k; RETURN` / `LOAD_LOCAL s; RETURN` 收敛为
      `RETURN_CONST` / `RETURN_LOCAL`，省一次压栈与分发。最终在 `builder.return_()`
      做：`label()` 在块首清空 `lastEmittedOp`，能触发时两条指令必然同块紧邻；
      改写只截断函数尾部字节，不移动既有跳转目标或异常区间端点。
- [x] 类构造器（含派生类、合成构造器）经分析层 `isClassConstructor` 标记并在
      `beginFunction` 传 `suppressReturnFusion`，跳过返回融合 —— 290/291 处理器
      走简化尾段，不带 constructResult / derived 的返回替换语义，普通 RETURN（case 77）
      继续负责构造器帧。
- [x] 只融合 `load-local`（291 保留 TDZ 检查）与 `push-const`；不融合可能抛错 /
      走 getter 的指令（抛错栈信息会变）。
- [x] 290 / 291 加入 `FLAT_SAFE_OPCODES`；291 处理器按环境类型读取槽位
      （`EnvironmentRecord` 走 Cell + TDZ 检查，平坦帧裸值数组直接取值），
      平坦帧函数也能使用。无需新增 opcode / 修改格式版本。

### 3. `LOAD_LOCAL_*_CONST` 家族发射（已实施）

- [x] 在 optimizer 里把 `load-local s; binary-const op k`（结果按当前约定压栈/存累加器）
      融合为对应的 `load-local-<op>-const`；先只覆盖运行时处理器语义已核对的 op（292–296）。
      **实施调整**：在 `BytecodeBuilder` 的 `addConst/subConst/mulConst/divConst/modConst`
      里对上一条 `LOAD_LOCAL` 原位改写，覆盖全部发射路径；只在同块紧邻时触发。
- [x] 先逐条对照处理器与「`LOAD_LOCAL` + `*_CONST`」两指令版本：操作数顺序（局部在左）、
      `+` 的字符串拼接分支、`ToNumeric` 抛错时机、BigInt 混算抛 TypeError 的时机。
      （二者均直接使用 JS 原生运算符，语义一致；补了字符串拼接 / BigInt 差分用例。）
- [x] 若两指令版本在某分支的抛错栈/时机不同，宁可不融合，并在代码注释写明原因。
- [x] 编译期 `binary-const` 的禁用 TODO：在完成上一条核对前保持禁用，不要顺手打开。
      （核对完成，已启用；292–296 处理器补充按环境读取槽位的分支以兼容平坦帧。）

### 4. 扩展 `cmp-local-const` 与第二轮常量传播

- [x] 有序比较（`<` / `<=` / `>` / `>=`）全部覆盖，常量在左的原始常量形态交换为等价方向。
      `>` / `>=` 不能用反转 `<=` / `<` 分支代替（NaN 下不等价），因此新增
      `CMP_GREATER_THAN_LOCAL_CONST(_SHORT)` / `CMP_GREATER_EQUAL_LOCAL_CONST(_SHORT)`
      及对应 PLAIN 短跳变体；相等比较没有对应常量 opcode，仍不融合。
- [x] 新增或复用现有 opcode 时同步 5 处：`opcodes.ts`、`isa.ts`、`interpreter.ts`、
      `collectUsedOpcodes`、反汇编器。（本轮新增 opcode 已同步并更新 ISA 快照。）
- [x] `compile.ts`：在 `optimizeFunctionIR` 之后补一轮 `propagateConstants` → 再简化
      （固定两轮上限，不循环到不动点）。
- [x] 检查第二轮不会把 `protectedBindings`（const/TDZ 绑定）折穿写保护：两轮都沿用
      `propagateConstants` 内基于 `mark-const` / `mark-tdz` 的 `immutable` 判定，
      `optimizeFunctionIR` 也会从当前 IR 重新收集保护绑定；经全量测试与 Test262 验证。

## 风险与注意

- 所有折叠必须保持「可观察行为完全一致」：抛错种类与时机、`-0`、字符串数字转换、
  属性访问副作用（这些指令本身不折）；
- switch case 布局会影响分支预测（DESIGN §11.2.11）：新增的 case 贴近同类热指令，
  用独立进程 min-of-N 复测，不要只看单次 microbench；实测往 `step()` 主 switch
  新增一批 PLAIN 变体会让无关循环场景显著回退，优先复用已存在但未发射的指令
  并原地扩展其处理器，而不是新增 opcode / case；
- `check:runtime` 对内嵌运行时体积与禁出现字符串有门禁；
- 涉及 `packages/core/src/**` 行为改动 → 附带 changeset（按 patch/minor 选）。

## 验收标准

- [x] 上述 4 个子项各有差分用例（`tests/` + `packages/core/test/`），覆盖异常与副作用次序。
- [x] 反汇编确认：`abs`/`fib`/`sum` 等典型函数不再以 `LOAD_LOCAL; RETURN` 收尾，
      `x > 0`、`x === 0` 为单条比较分支指令，递归里不再出现 `LOAD_LOCAL; SUB_CONST`。
      （相等常量比较没有对应常量 opcode，仍保持通用形态，已在第 4 项注明。）
- [x] `pnpm run test`、`format:check`、`lint`、`typecheck` 全绿；
      Test262 `--baseline tests/test262/baseline.json` 无 `[REGRESSION]`。
- [x] 基准：`fib`/`sum`/`array-sum` 有可复现实测改善或至少不退化（记录数字）。

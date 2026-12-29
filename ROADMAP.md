# Byteveil 路线图（ROADMAP）

本文件记录项目的长期方向、质量目标与执行方法。架构细节见 [DESIGN.md](./DESIGN.md)，
当前能力边界见 [docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md)。

## 1. 愿景与定位

Byteveil 把受限的 JavaScript 函数子集编译成自定义字节码，并嵌入自包含的栈式 VM Runtime，
用**提高静态分析成本**的方式保护逻辑。它不提供密码学意义上的机密性，也不追求
「任何 JS 都能跑」——而是在**语义正确**的前提下选择性虚拟化。

由此得出两条不可让步的原则：

1. **语义正确优先于混淆强度**：跑不通的语法就拒绝或回退，不能产出错误结果。
2. **度量要诚实**：回归结论必须可复现、口径一致；任何通过率指标都必须同时报告忽略数。

## 2. 质量基线：Test262 语法层核验（按需诊断 + 门禁）

Test262 以**只读子模块**固定在 `test262/`（提交 `380d42b`），不修改其代码。
完整套件 54k 文件、全量需数十分钟，不进入 CI；日常回归仍以 Vitest 差分测试为主。
需要额外信号时运行 `pnpm run test:262`，范围仅限 `test/language/**`，
**不测标准库对象**（不含 `built-ins` / `intl402` / `staging` / `annexB`）。

测试范围的**唯一来源**是 `tests/test262/valid-list.txt`，由
`scripts/scan-test262.mjs` 用 Acorn AST 扫描生成。不维护 `features.yml` 分组，
也不复制 Test262 以 built-ins 为主的 `WEB_FEATURES.yml`。扫描器把文件分为三类：

| 列表                    | 含义                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `valid-list.txt`        | 可执行测试，唯一进入 runner 的清单；含 `negative: parse/early, type: SyntaxError` 的负向解析用例       |
| `invalid-list.txt`      | 明确不支持的语法（`eval` / `with` / `new Function` / 装饰器 / 动态 `import()` / 顶层 `await`），附原因 |
| `syntax-error-list.txt` | Acorn 解析失败且非负向解析用例的文件（真实语法错误或尚未支持的语法），附错误信息                       |

### 2.1 口径

- runner 只读 `valid-list.txt`，逐例执行，不再遍历目录、不按 frontmatter 过滤。
- `counts` 为 `total / pass / failed`；`failed` 细分为 `mismatch / unsupported / native-fail`。
  基线文件另含 `directories`（每个目录的通过数），便于定位是哪一类语义退化。
- 默认纯诊断（退出码 0）；传 `--baseline tests/test262/baseline.json` 时作为**门禁**：
  当前 `pass` 低于基线即判回退、退出码 1，并列出通过数下降的目录。CI 在 Node 26 上跑这道门禁。
- 明确不支持的语法记录在 `docs/guide/supported-syntax.md`，不维护 ignore 清单、不设通过率指标。
- 运行器为每个用例创建独立 realm，harness 先于测试执行，测试主体被包装为 `__bv_main` 真正虚拟化，
  避免「harness 被虚拟化、测试逻辑仍跑原生」的虚高。
- native 语法错误时 VM 只要没有运行时失败即记为 pass：既允许同样以语法错误拒绝，
  也允许 VM 正确接受宿主尚未实现的规范语法。

### 2.2 运行与扩充

```bash
git submodule update --init test262
pnpm run build
pnpm run test:262                                   # 从 valid-list 全量诊断
node tests/test262/runner.mjs --filter statements/try
node tests/test262/runner.mjs --report test262-report.json
node tests/test262/runner.mjs --baseline tests/test262/baseline.json  # CI 门禁

node scripts/scan-test262.mjs                        # 重新生成三份清单
node tests/test262/runner.mjs --update-baseline tests/test262/baseline.json
```

生成规则与失败分类见 `tests/test262/README.md`。要覆盖新的语法区域时重新运行扫描器，
并检查 `invalid-list.txt` 中是否有应从支持矩阵移入 `valid-list.txt` 的条目。

## 3. 后续里程碑

已完成的核心能力不再按里程碑展开；当前支持范围见
[docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md)。

### M7：ES5 收口到 90%+

按「一处修复覆盖多例」的原则排序：

1. **内置对象语义**（Array / String / Object.defineProperty / Date / Function.prototype 等）
   —— 可复用现有的独立 realm 测试能力。
2. **求值顺序细节**：MemberExpression 的 `base` 检查与 `ToPropertyKey` 顺序（compound assignment 系列）。
3. **getter / setter**：VM 函数已可被宿主调用，可重新实现访问器（此前因句柄不可调用而放弃）。
4. **`super` 与完整类继承**：`extends` 原型链、home object、父构造调用。
5. **mapped arguments**：✅ 已支持（非严格 + 简单形参列表双向映射；严格或非简单形参列表按规范为 unmapped）。
6. **annexB / global-code / function-code**：块级函数声明、全局代码语义。
7. **`eval` / `Function`**：不再列入目标。完整 eval 需要运行时可变环境记录，与
   「Runtime 最小化」冲突，已改为整体拒绝（编译期拒绝、运行期守卫，见 §6）。

### M8：ES2015 达标

- `class` 完整语义（继承、super、静态块外的静态成员）
- 生成器 / 迭代器协议（`yield*`、`Symbol.iterator`）
- 解构、默认参数、rest/spread 的剩余边界
- 模块（ESM）边界与 TDZ
- `Proxy` / `Reflect` 常用路径

### M9：ES2016–ES2020

`async` 迭代、`Object` 新方法、可选链、空值合并、`BigInt`、`Promise` 组合子、
动态 `import()`、`import.meta`。

### M10：ES2021–ES2025

逻辑赋值、类字段与私有成员、`Array.prototype.at`/`findLast`、`Object.hasOwn`、
`Set` 方法、`Temporal`（如纳入范围）、装饰器（如纳入范围）。

### M11：工程化与生态

- **Test262 门禁**：`pnpm run test:262 -- --baseline tests/test262/baseline.json`（Node 26）进入 CI，
  只有 `pass` 不回退才放行；日常开发仍以 Vitest 差分测试为主。运行器覆盖 `module` / `async` 用例。
- 报告可视化：每版本 summary + 趋势
- 性能：VM 执行开销基准与优化（解释器热路径、常量池布局）
- 生态：Vite/Rollup/Webpack 插件完善、sourcemap 支持、CLI 增量构建

## 4. 每个特性的闭环流程

```bash
# 1) 在 packages/core/test/*.test.ts 中补该特性的差分测试（原生 vs VM）
# 2) 运行 Vitest 回归
pnpm run test

# 3) 按需用 Test262 语法层子集补充外部信号
pnpm run test:262 -- --filter <相关目录>

# 4) 提交
```

约定：

- 新增语法前先更新 [docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md) 的支持矩阵。
- 每个修复都要有**差分测试**（原生 vs VM 比对返回值、异常与副作用）。
- 大范围改动后 `pnpm run test` 必须通过，不允许以跳过用例代替修复；
  Test262 子集按需诊断，基线门禁进入 CI。

## 5. 度量与报告

| 文件                                  | 内容                                                |
| ------------------------------------- | --------------------------------------------------- |
| `test262/`                            | 只读 Test262 submodule（固定 commit）               |
| `scripts/scan-test262.mjs`            | AST 扫描器，生成三份清单                            |
| `tests/test262/valid-list.txt`        | 唯一测试范围来源                                    |
| `tests/test262/invalid-list.txt`      | 不支持语法（含原因）                                |
| `tests/test262/syntax-error-list.txt` | 语法错误文件（含错误信息）                          |
| `tests/test262/runner.mjs`            | 差分运行器（独立 realm + 主体虚拟化），支持基线门禁 |
| `tests/test262/baseline.json`         | CI 门禁基线（`counts` + 按目录通过数）              |
| `tests/test262/README.md`             | 准备、运行与清单生成规则                            |

运行器报告 `counts.total/pass/failed`（failed 细分为 mismatch / unsupported / native-fail），
不统计覆盖率；`--baseline` 检查 pass 不回退并定位下降的目录。不支持语法由支持矩阵单独维护。

## 6. 不支持语法治理

完整套件的 `ignore.txt` 已随套件移除；不再维护忽略清单，也不设通过率分母。
边界统一记录在 [docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md)：明确不支持的语法
（`with`、`eval` / `Function` 构造器、顶层 `await`、非标准提案等）在支持矩阵中标为 ❌/🟡 并说明限制。

规则：

- 新语法实现前先更新支持矩阵，再补差分测试；未列出的语法默认视为不支持。
- 无法证明语义正确的语法拒绝虚拟化或回退原生，绝不用近似实现换取「通过」。
- 每次能力扩展复审一次边界；能撤销的限制必须撤销。

## 7. 风险

| 风险                   | 影响                     | 应对                                                       |
| ---------------------- | ------------------------ | ---------------------------------------------------------- |
| `eval` 需运行时编译    | 与「Runtime 最小化」冲突 | 已放弃支持：编译期拒绝 + 运行期守卫（§6）                  |
| 混淆强度与语义正确冲突 | 产出错误结果             | 拒绝而非近似；失败回退原生                                 |
| 清单过时               | 新语法缺少外部诊断样本   | 每次能力扩展重跑 `scripts/scan-test262.mjs` 并核对三份清单 |

## 8. 体积与执行效率优化（待实施）

本章节记录对字节码产物体积和 VM 执行效率的优化方向，**暂不进入当前里程碑，仅作为后续实施的参考基线**。所有优化必须以语义正确为前提，差分测试通过为底线。

### 8.1 现状与问题

- **体积**：min 后完整运行时约 74.9 KB，仅核心约 66.5 KB（2026-12-13 实测）。无论函数实际使用多少条 Opcode，默认入口都引用一份完整运行时，对小函数而言固定开销占主导。曾计划按 Opcode 并集裁剪运行时（见 8.3 A），**现已否决**：运行时始终携带全部特性，避免编译器 / 插件 / CLI / 文档各自维护特性检测契约。
  - 2026-12-14：指令集元数据拆成数值层（`opcodes.ts`，运行时只引这个）与语义层
    （`isa.ts`，只给编译器 / 工具），运行时不再携带 197 条 name / operand 字符串，
    min 后 **104.0 → 88.8 KB（−14.6%）**；边界由 `pnpm run check:runtime` 与
    `compiled-output` 用例守着，见 DESIGN §9.6。
  - 2026-12-14：`inlineRuntime` 的内嵌运行时改为 min 产物（iife + `globalName` 锚定
    `createRuntime`），文档站 Playground 与导出产物共用同一份：**200.3 → 87.2 KB
    原始 / 18.0 KB gzip**；文档站不再带过期运行时（逐字节比对），见 DESIGN §11.1.2。
  - 2026-12-14：文档站「体积分解」补上计量口径——折叠只改展示，内嵌运行时照样计入
    完整产物；未内嵌时运行时由宿主提供、不计入产物。否则勾掉开关后那一栏从 87 KB
    掉到几百字节，很容易被误读成「运行时不要钱」。
- **效率**：解释器主循环基于 `function*` 生成器 + 超大 `switch` 分发；`pushFrame` 对每个局部槽位使用 `Object.defineProperty` 初始化 Cell；变量读写需 `resolveCell` 遍历环境链；操作数栈为动态 `push/pop` 数组。这些在调用密集型、变量访问密集型的热路径上是主要开销。

### 8.2 核心原则：运行时按模块共享，字节码按函数内联（已否决）

> **已否决（2026-12-29）**：按模块收集 Opcode 并集、裁剪生成精简运行时的方案不再实施。
> 运行时始终携带全部特性（`runtime/vm/runtime.ts` 顶部的「运行时始终携带全部特性」说明）：
> 精简运行时要求编译器、插件、CLI 与文档共同维护一套特性检测契约，命中新语法时一旦
> 漏登记，产物会在用户机器上因 invalid opcode 失败；完整运行时把这份复杂度收回运行时内部，
> 产物只需一个入口。下文保留为历史设计记录。

原先的设想：

1. 构建期扫描该模块中 **所有** 被选中的虚拟化函数，收集它们实际使用到的 Opcode 集合，取**并集**。
2. 根据这个并集生成 **一个** 精简运行时（只保留用到的 `case` 分支，未用到的 Opcode 直接省略，遇到则抛 invalid opcode）。
3. 所有该模块里的虚拟化函数共享这一份运行时实例；每个函数只携带自己的字节码 + 轻量包装器。
4. 进一步可将运行时作为公共 chunk 对外输出，多个输出文件在特性集相同时共享同一运行时，避免跨文件重复。

### 8.3 优化点（按收益排序）

#### A. 按模块粒度定制运行时（体积，架构级，已否决）

**不实施。** 原预期是收集模块内所有虚拟化函数的 Opcode 并集、生成专用精简运行时，把运行时
从核心约 27 KB / 完整约 31 KB 降至 3–8 KB，但该方案与「运行时始终携带全部特性」的
架构决定冲突，并引入跨包特性检测契约的漂移风险；产物统一使用完整运行时。

#### B. 解释器执行模型重构（效率，架构级）

- **同步路径去生成器化**：纯同步函数不再经 `function*` 状态机驱动，改为普通 `while` 循环 + 分发表。
  - 现状：`run` / `runSync` 已共用同一份 `step()` 循环（挂起语义只表达一次），同步入口不再
    走生成器协议；但 `step` 内部仍是「每指令一次 `while` 迭代」的形态。
- **局部变量直接寻址**：当前帧 Cell 数组直接作为 `frame.locals`，slot 访问改为数组下标，去掉 `resolveCell` 的环境链遍历（闭包/upvalue 访问保留深度遍历）。
  - 未实施。实测 `resolveCell` 只占约 3%：环境链深度通常是 0，遍历本身就是空循环。
    优先级因此下调——**先删不该执行的指令，再谈单项访问成本**。
- **固定容量栈 + 栈指针**：预分配固定大小数组，用 `stack[sp++]` / `stack[--sp]` 替代 `push/pop`。
  - 已是现状（`stPush` / `stPop` 直接操作 `frame.stack` 与 `frame.sp`）。
- **分发优化**：按 Opcode 家族拆分超大 `switch`，或采用直接线程化风格对象分发，提升 V8 内联率。
  - 实测反例：把 27 个热门表驱动 opcode 搬进主循环 `switch`，**慢了 5–8%**（`switch` 变大、
    跳转表密度变差）。**不要把「内联」当默认优化**，任何调度器改动必须先有基准。
- 已落地的两条（都是「删掉不该执行的指令」，不是调度器微调）：
  - **不为未被闭包捕获的循环变量发射 `REFRESH_BINDING`**。`for (let i …)` 换新
    Cell 只为让闭包各自捕获本轮值；没有嵌套函数引用时槽位身份不可观察，而运行时
    这条指令要复制整张 `cells` 数组 + 新建 Cell。实测占 `sum` 循环 25% 的执行时间。
  - **`INCREMENT_LOCAL` / `DECREMENT_LOCAL`（编号 137 / 138）**：把结果被丢弃的
    `x++` / `x--` 从 `LOAD_LOCAL; TO_NUMERIC; INCREMENT_NUMERIC; STORE_LOCAL`
    （4 条 8 字节）融合成一条 2 字节指令，在优化器里做（`load-local; to-numeric;
update-numeric; store-local` → `inc-local`）。
  - 两条合计：基准 `vmMs` 489 → 220（**2.22×**），`sum` 的载荷 218 B → 206 B。
  - **`CMP_*_LOCALS(_SHORT)`（编号 139–154）**：把循环条件
    `LOAD_LOCAL_PAIR a b; LESS_THAN; JUMP_IF_FALSE_SHORT`（3 条 6 字节、三次分发）融合成一条
    带条件跳转的指令（4 字节、一次分发）。融合跨越了终结符：比较结果不再上栈，
    `branch` 退化成「比较为真」那一半的 `jump`。8 个比较运算符各配短/长两种偏移形态。
  - 三条合计：`vmMs` 489 → ~185（**2.64×**），`sum` 的循环体（条件 → 回跳）
    从 10 条指令降到 5 条、13 字节。
  - **`ADD/SUB/MUL/DIV/MOD_ACCUMULATE_LOCAL`（编号 157–161）**：把算术赋值
    `s += i` 的 `*_LOCALS a b; STORE_LOCAL a`（8 字节、两次分发）融合成一条
    5 字节读改写指令。运行时保留 STORE_LOCAL 的 constant / fnNameBinding / tdz
    检查及顺序，右操作数是编译期常量时走 `BINARY_CONST`、不融合。
  - **`ITERATOR_OPEN` / `ITERATOR_NEXT`（编号 125 / 126）**：`for…of` 的循环头由
    「`CALL next` + 结果对象检查（8 条）+ 读 `done` + 分支 + 读 `value`」十余条指令
    压成一条读两个槽位的指令；内建数组走内部快速迭代器（跳过迭代器对象分配与逐元素
    `Reflect.apply`），`done` 为真时不读 `value`。基准 `array-iteration` 227.4 → 66.6 ms
    （**3.4×**），产物 449 → 265 B；`for-await` 与解构仍走原路径。
  - **已证伪：帧 / 读取器 / 环境池化**。被复用的对象在头几轮 GC 晋升老生代，之后每次
    写入都要付写屏障，比 bump 分配更贵；三种变体（帧+读取器+栈 / 只复用读取器+栈 /
    再复用环境+Cell）实测回退 0 ~ +6%，见 DESIGN §11.2.1。降低调用开销只能靠减少
    字段或减少指令，不能靠减少分配次数。
  - **函数句柄构造「创建即正确」**：`makeFunction` 不再用 `Object.defineProperty`
    写 `name` / `length`（两个不可写自有属性的重定义会把函数对象推成字典模式，之后
    每个字段写入都变贵），改为用计算键定义属性 + 按形参个数查包装器工厂表；形参 >4
    时才补一次 `length`。只去掉其中一个只快 5%，两个都去掉快 30%（closure-capture），
    见 DESIGN §11.2.2。基准 `closure-capture` 770 → 614 ms（**−20%**），
    `object-property-access` 14.9 → 9.0 ms、`conditional-branch` 10.9 → 8.0 ms。
  - **实参数组取值**：每次 `CALL` 的 `argv` 由 `new Array(n)` + 零原型 + 逐槽写入
    改为「≤4 个实参用数组字面量」（字面量索引走 `CreateDataProperty`，不需要零原型、
    PACKED），`closure-capture` 622 → 528 ms（−15%）。同时把 `MAKE_CLOSURE` 的
    `funcEnvByFid[fid]` 写入收敛成只对模块入口函数写（该表只服务入口函数的按名字
    解析），再降 5% 到 503 ms。**已证伪：`CALL` 惰性拷贝实参**——给 dist 打补丁跳过
    整个 `argv` 构造只再快约 1%，小数组分配已接近免费，为此加两个帧字段不划算，
    见 DESIGN §11.2.3。基准（`bench-suite`）`closure-capture` 614 → 496 ms（−19%）、
    `recursive-fib` 2021 → 1687 ms，基准总计 5089 → 4486 ms。
  - **摆脱字典元素**：操作数栈 / 槽位数组 / 帧数组原本用 `setPrototypeOf([], null)`
    切断原型链（防用户污染 `Array.prototype` 的数字属性），但 V8 会因此把元素
    **规范化成字典模式**，每次下标读写都走哈希表（2 ns → 17 ns），而这些数组每帧
    新建、每次压栈/填参都写。改为 Array 子类 `BareArray`，把原型链截断放在原型对象
    上：元素保持快速模式，原型链上同样没有数字属性。基准 `recursive-fib`
    1687 → 673 ms（**2.5×**）、`deep-recursion` 300 → 128 ms、`closure-capture`
    496 → 343 ms，总计 `slowdown` 10.87× → **6.77×**，见 DESIGN §11.2.4。
  - **`CALL` / `RETURN` 内联进主 switch**：`OP_HANDLERS` 的兜底调用点是「一个调用点
    服务一百来个处理器」的完全多态间接调用，还要每次写回 `vm.frame` / `vm.r` /
    `vm.frames`；这两条指令在递归场景里占指令数一半以上。搬进 switch 后
    `recursive-fib` 318–334 → 298–316 ms、`deep-recursion` 164–184 → 149–168 ms，
    其余场景在噪声内，见 DESIGN §11.2.5。
  - **属性读取改键控读取**：`GET_PROPERTY` / `GET_PROPERTY_CONST` / 融合读取原先走
    `Reflect.get(Object(base), key, base)`（通用内建，无法优化成单态键控读取），
    改为 `base[key]`——两者逐位等价（ToObject 后以原始值为 receiver）。
    `array-sum` 209–215 → 125–137 ms（**−38%**）、`object-property-access`
    428–430 → 386–416 ms，见 DESIGN §11.2.6。
  - **已证伪：把操作数解码摊进主循环**。`readU8` 是真调用（`step` 太大，Maglev 的
    累计内联预算轮不到它），但上限实验显示只在数组类循环上值 −10%、整体 ~3%，
    代价是两百多个 call site 的局部 `pos` + 边界写回不变量，风险不成比例。
    同时证伪：`readOperand` 直读（变慢）、操作数栈预分配容量（变慢 ~8%），
    见 DESIGN §11.2.7。
  - 执行循环的结构性改写也已完成：热路径局部槽位直接寻址（去掉 `resolveCell`）、
    主循环缓存当前帧与 reader、`INCREMENT_LOCAL` / `CMP_*_LOCALS` / `LOAD_LOCAL_PAIR` /
    `LOAD_GLOBAL` 内联，以及 `GET_ITERATOR` 的数组迭代快速路径。
  - **顶层调用的固定开销**（`RuntimeHandle.call` 每次都要付）：`copyArgs` 对 ≤4 个
    实参改用数组字面量（原先一律逐槽 `Object.defineProperty`，约 150 ns/次）；顶层
    callee 句柄按 fid 缓存，不再每次 `makeFunction`；`ExecState.featureCtx`（含闭包与
    一对访问器）改成首次分发到特性时才建，热路径用 `??` 而不是 helper 调用。短函数
    场景一次调用 1.7 µs → **0.5 µs**；`bench-suite`（min-of-5、新旧 dist 交替）
    `string-concat` 238–243 → 170–198 ms、`recursive-fib` 724–799 → 584–587 ms、
    `closure-capture` 154–155 → 115–117 ms、`array-sum` 28.7–30.6 → 24.7–24.8 ms，
    见 DESIGN §11.2.8。顺带删掉死状态 `funcEnvByFid`（写 fid 0、只读非 0 fid）。
  - **生成器暂停改为 `PAUSE` 指令（编号 80）**：原先靠帧上的 `pauseAt` 偏移，主循环
    每轮都要比较，且帧对象出现两种 shape（普通帧没有该字段，生成器首帧由外部追加）。
    现在编译器在 `prologue-end` 发射一条指令，`bodyOffset` 指向其后，`pauseAt` 字段与
    两处外部赋值删除。性能**未测出稳定差异**（独立进程、新旧 dist 交替 3 轮全在抖动内），
    保留理由是结构：暂停语义由指令表达，帧少一个可选字段。见 DESIGN §11.2.9。
  - **循环回边融合（`inc-cmp-*`，编号 189–196）**：`for (let i = 0; i < n; i++)` 的
    回边原本是 `inc-local` + `jump` + `cmp-*` 两次分发，融合成一条指令（自增部分与
    `INCREMENT_LOCAL` 逐字一致，比较部分不变）。这是指令数削减而非提升，`arr.length` 仍
    每轮重读。独立进程、7 轮取 min、新旧 dist 交替：`arithmetic-sum` −11%、
    `nested-loop` −5%、`array-sum` −7%。第一版把 case 追加在 switch 末尾是负收益
    （`array-sum` 反而 +15%），移到 `INCREMENT_LOCAL` 附近后消失——V8 对大型 switch 的
    分支布局敏感，新增 opcode 必须贴着同类热指令放，见 DESIGN §11.2.11。
  - **已证伪：用 flags 128 做「惰性环境」**（帧入栈不建 EnvironmentRecord，只在
    合成捕获点 `ensureEnvironment` 补建）。需要帧上多一个 `captured` 字段做 up-scope
    起点，实测 `closure-capture` −6% 但 `countdown(80)` +4%、其余打平，净收益为零，
    已回退。下一步的正确形态是「环境记录即槽位数组」（`EnvironmentRecord extends
BareArray<Cell>` + `parent` 属性），每帧一次分配且不多帧字段，见 DESIGN §11.2.12。
  - **已落地：环境记录即槽位数组**（`EnvironmentRecord extends BareArray<Cell>`，
    词法外层存末尾多出来的那一格元素，`envParent()` 读回）。每帧少一次对象分配、
    每次绑定读取少一次字段加载；帧字段不增（这就是它比惰性环境强的地方）。
    父指针**不能**做命名属性：数组实例挂命名属性要单独分配一份 PropertyArray，
    正好吃掉省下的 ~2 ns/帧（微基准 29.0 vs 22.6 ms / 3e6 次），工厂形态更差。
    独立进程、7 采样、新旧 dist 交替、四块时间窗：`array-sum` −2~3%、
    `nested-loop` −1~2%、`deep-recursion` −1~4%，递归 / 闭包 / 短调用在噪声带内，
    六场景中位数合计 −2.5%。收益来自读少一次加载而非分配，见 DESIGN §11.2.13。
  - **已证伪：`stPush` 手工内联**。`--trace-turbo-inlining` 显示 `stPush` / `stPop` /
    `readU8` 早已被内联进 `step`，它们的占比是写入与边界检查本身，不是调用开销。
  - **已证伪：帧加 `cells` 字段**（`frame.cells[slot]` 取代 `frame.environment.cells[slot]`，
    113 处）。省一次属性加载 ≈ 多一个帧字段，四轮交替 A/B 在噪声内。
  - **已证伪：Cell 单态化**（`pushFrame` 与 `REFRESH_BINDING` 用同一套 5 字段字面量）。
    每槽多 3 次字段写的代价高于多态访问，调用密集场景一致偏慢 1–3%。
  - **测量教训**：同一进程 import 两份 dist 交替跑会互相干扰 IC 与优化预算，`matMul`
    上给出过 −18% 的假象（独立进程复测只有 −7%，仍在噪声内）。小幅改动只能用「独立
    进程 + 每轮多采样 + min + 多轮看方向」，见 DESIGN §11.2.9。
- 当前整体水平（Node 26、5000 轮、`bench-suite`）：`arithmetic-sum` 减速比约
  155× → 81×，`recursive-fib` 373× → 123×，`array-sum` 166× → 106×
  （绝对耗时 52 → 34 ms），基准 vm 总计 3175 → **2986 ms**（单轮抖动 ±10%，判断
  回归请用新旧 dist 交替的 min-of-5）；短函数场景单次顶层调用 1.7 µs → 0.5 µs。
  `sum` 载荷 218 B → 202 B。
- 剩余空间：单函数顶层调用仍有 ~0.5 µs 固定成本，其中大头是每帧的
  frame / reader / stack / cells（含每槽一个 Cell，环境对象已与 cells 合并，
  见上一条）；`recursive-fib` 与深度递归同样停在「分发 + 帧构建」的量级，再往下
  要动帧的表示，属于结构性改造（池化已证伪，见 DESIGN §11.2.1）。`array-iteration`
  （≈290× 单轮样本波动大，
  绝对耗时 54–67 ms）与属性访问（78–110×）仍以对象模型为主。属性访问曾尝试
  `Object()` 装箱微优化，无稳定提升已回滚；再往下需要先有类型反馈才能做单态内联
  缓存，属于独立议题。
- 预期：同步算术/变量密集型函数执行速度提升 **3–10×**，帧创建开销大幅下降；具体以 `benchmarks/` 基准为准。

#### C. IR 层优化 Pass（体积 + 效率，中等架构改动）

- 在 IR → Bytecode 之间插入轻量优化 Pass：常量折叠、死代码消除、局部值编号（简单 CSE）、常见指令模式融合。
- 保持 IR 验证器在优化前后都运行，保证语义不变。
- **已落地**：常量折叠（`ir/fold.ts`，窥孔与数据流共用一份实现）、跨块常量传播 + 死存储删除
  （`ir/constant-prop.ts`，前向 must 分析 + 不动点）、常见指令模式融合（`load-local2` /
  `add-locals` / `binary-const` / `copy-local` 等，`ir/optimizer.ts`）、跳转线索化与不可达块消除、
  临时槽复用（`ir/slots.ts`）。
- **实测结论：局部值编号（CSE）在本 ISA 上恒为负收益**，见 DESIGN §8.5。栈式字节码里把复用值
  暂存到临时槽要额外付 `dup` + `store-local`（3 字节），而重算一条 `mul-locals` 只有 3 字节；
  少于 4 次复用就不可能省字节。JS 的 `+ - * /` 还要考虑 ToPrimitive，复用会少调一次用户代码。
- 预期：字节码指令数减少约 **15–30%**，体积同幅下降；执行时少解释同等比例的指令，速度提升 **10–30%**。
  - 实测：常量链与循环体内常量运算的体积收益是个位数百分比。**原因是产物体积被运行时主导**
    （min 后核心约 66.5 KB，完整约 74.9 KB；典型函数的字节码只有 200 B 量级），
    IR 层的百分比再大也改不动总产物。**体积优化的正确顺序是先削运行时，不是先削字节码。**

#### D. 常量池与指令编码微优化（体积，边际收益）

- 构建器默认尝试最紧 `targetWidth=2, operandWidth=1`（已部分实现，可提升为默认）；常见小整数常量（0、1、2、-1 等）在序列化端与池内去重。
- 保留 LZSS 作为可选压缩（已实现），对 gzip 链路保持可关闭。
- 预期：单函数体积再减约 **5–15%**。

### 8.4 综合期望表

| 优化点                              | 维度        | 预期收益                                 | 架构改动幅度                      | 验证方式                        |
| ----------------------------------- | ----------- | ---------------------------------------- | --------------------------------- | ------------------------------- |
| 按模块粒度定制运行时                | 体积        | 运行时 27 KB → 3–8 KB，总体积减 60–80%   | 大（数据层/原型已落地，接入待定） | 产物体积对比、tree-shaking 检查 |
| 解释器去生成器化 + 局部变量直接寻址 | 效率        | 同步热路径提升 3–10×，帧创建开销大幅下降 | 大（拆分 run、改 frame 布局）     | benchmarks/ 差分性能基准        |
| IR 优化 Pass（折叠/DCE/CSE）        | 体积 + 效率 | 指令数减 15–30%，体积同幅下降            | 中（新增 opt Pass）               | 指令数统计、差分执行时间        |
| 常量池/编码微优化                   | 体积        | 再减 5–15%                               | 小                                | 序列化输出大小对比              |

### 8.5 建议实施顺序

1. **按模块粒度定制运行时** —— 数据层与构建期原型已落地：`obfuscate()` 返回 `usedOpcodes`，
   `createRuntime()` 的 `supportedOpcodes` 在创建期校验白名单，`scripts/generate-runtime.mjs`
   可按并集生成精简运行时（实测 113 KB → 46 KB，gzip 20.7 → 12.9 KB）。默认入口仍是完整
   运行时；接入产物生成路径前需先定跨文件共享 chunk 的策略。
2. **再做解释器同步路径重构** —— 效率收益最大，但改动核心 `runtime.ts`，需配套完善差分/性能基准回归。
3. **最后做 IR 优化 Pass** —— 收益适中，可在上述两项之后累加。
4. 常量池/编码微优化可穿插在任意阶段，作为边际改进。

### 8.6 验收标准

- 所有优化必须保持差分测试（原生 vs VM）通过，返回值、异常与副作用一致。
- 产物体积与基准执行时间须在 `benchmarks/` 中有可复现的 before/after 对比。
- 不得以跳过用例代替修复；大范围改动后 `pnpm run test` 必须通过。

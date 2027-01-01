# @byteveil/core

## 0.8.0

### Minor Changes

- e0a0a39: 增强编译期中端优化，减少不必要的字节码与运行时保护检查
  
  - 常量传播现在覆盖复合赋值（`+=`、`&=` 等）、自增/自减与已融合的算术指令，纯常量计算链可在编译期折叠；字符串自增等仍按 ToNumeric 语义执行。
  - 判别式为编译期常量的 `switch` 跳转表会折叠为直接跳转，不可达 case 与死分支常量不再进入产物。
  - 常量传播与窥孔融合改为迭代到收敛，不再固定两轮。
  - 编译期已证明不存在 TDZ / const 写入保护的函数不再发射 `mark-tdz` / `mark-const` 指令，减少解释器分发与槽位状态写入。
- 83a2895: 新增 `commonjs` 输出格式
  
  - `obfuscate()` 与 CLI 的 `format` / `--format` 新增 `"commonjs"`：运行时通过 `require` 引入，源码中的 `import` / `export` 会转成 CommonJS。
  - Playground 的输出格式选项新增 `commonjs`。
- d6e79a9: 常量池扰动默认开启
  
  - `obfuscation.constantPoolShuffle` 默认值由 `false` 改为 `true`，常量池默认按 `seed` 打乱；显式传 `false` 可关闭。
  - CLI 新增 `--no-constant-pool-shuffle`，用于关闭常量池扰动。
  - 显式传入 `seed: 0` 时按 0 执行，不再套用混淆默认种子。

### Patch Changes

- 6f139cd: AOT 高级语法优化（二）：静态键对象字面量、常量键值写入与循环程序嵌套累加
  
  - 新增 `MAKE_OBJECT_KEYS`（472）：全静态键对象字面量直接把键列表（JSON 常量，运行时按模块 + 常量池下标缓存）随指令编码，只压入属性值；属性仍按 CreateDataProperty 语义依序定义，重复键 / 数字键 / 属性顺序 / `__proto__` 与计算键等回退路径保持原语义，标量替换同步支持新指令。
  - 新增 `SET_PROPERTY_CONST2_LOCAL`（473，`slot,const,const`）：融合 `store-const-local key; store-const-local value; set-property-local`（`this.label = "sq"` / `o.n = 0` 形态），键与值常量直接随指令编码；严格帧快路径、私有键校验与空值 / 原始值接收者语义不变。
  - 程序计划新增寄存器式 mini 指令 `assign`、`binary-local`、`binary-const-local`、`accum-nested`、`accum-nested-const`、`accum-nested3`：循环体翻译后做精确形状窥孔压缩，把 `s += a + b`、`s += a + b + c`、`s = s + (i + 1)`、`s = a & i` 等栈机小序列合成单条指令，读槽 / 运算 / 写槽顺序、TDZ / const 写保护与字符串 / BigInt / valueOf 求值顺序保持不变。
  - 新增指令追加在末尾，不改变既有编号与解码兼容性。
- cc3e39e: AOT 高级语法优化（三）：可选链 / 空值合并超级指令、迭代器 for-of 累加计划与 for-in / 类构造优化
  
  - 新增 `OPTIONAL_GET_PROPERTY_CONST`（474，`slot,slot,const`）与 `NULLISH_SELECT_LOCAL`（475，`slot,const`）：把 `?.` / `??` 的判空菱形（`cmp-local-const == null` + 空值块 + 属性读取 / 常量回退块）在 IR 层折成超级指令，省去每步条件跳转与分支块内指令分发；`a?.b?.c` 链式访问逐步融合，基值 nullish 时不读取属性，保留 getter 次数、Proxy、私有键校验、valueOf 不转换与 TDZ / const 写保护顺序。
  - 程序计划新增 mini 指令 `get-property`、`optional-get`、`nullish-select`，循环体内链式可选访问 + 空值合并整段编成单条 `LOOP_PLAN`；为保持其他程序计划场景的代码布局，新 mini 指令放在程序执行器的稀疏辅助分派中。
  - `LOOP_PLAN` 新增 kind 8（迭代器协议 for-of 累加计划）：把慢路径 `iterator-next-slow-branch` + 写循环变量 + `init-binding` / `accum-local` 整段循环融合成一条计划，保留 next getter 只读一次、done / value 求值顺序、next / 结果对象异常不触发 IteratorClose、循环体累加抛错时按 throw 完成关闭迭代器并吞掉关闭错误的语义。
  - `for-in` 键快照改用原生 `for...in` 收集，枚举顺序、原型链遮蔽与 Proxy 陷阱与规范一致且省去逐键描述符对象与 Set 分配。
  - 仅以 `super()` 构造调用使用父类的派生类可跳过品牌（静态 `super.prop` 仍保留动态基对象刷新所需品牌）；`CALL_METHOD_CONST` / `DUP_GET_PROPERTY_CONST` 增加非私有键直接读取快路径，`addBrand` 先判可扩展性再查品牌私有元素。
  - 新增 `optional-chain-fusion.test.ts` 与 `iterator-for-of-plan.test.ts`，并更新相关循环计划 / 迭代器 / 无品牌类 / for-in 测试。
- 7770440: AOT 高级语法优化：常量键属性写入融合、switch 整数表累加程序计划与构造快路径
  
  - 新增 `SET_PROPERTY_CONST_LOCAL`（471）超级指令，融合 `store-const-local key; copy-local value; set-property-local obj keySlot valueSlot`（`this.x = x` / `o.a = v` 的固定形状），键常量直接随指令编码；`copy-local` 仅在值槽无其它读取时一并消除，赋值表达式结果等后续读取保持原语义。属性写入的严格帧非空对象路径改为直接赋值（与 `Reflect.set` 的 `[[Set]]` 语义一致），私有键校验与 `null` / 原始值 receiver 行为不变。
  - `LOOP_PLAN` 程序计划新增 `switch-accum` mini 指令：`for (...) { switch (x) { case 0: acc += a; ... default: acc += z; } }` 的连续整数表分派 + 同槽同运算符常量累加整段编成一次分发，匹配规则与 `SWITCH_INT_TABLE` 完全一致（仅 number、范围/整数检查，非数字与 NaN / Infinity / 越界走默认分支），保留 TDZ / const / BigInt / 字符串 / 平坦帧与 Cell 帧语义。
  - `MAKE_OBJECT` 对 0–4 对键值的内联对象字面量快路径；迭代器慢路径用普通属性访问读取结果对象字段并共享空实参表。
  - 新增指令追加在末尾，不改变既有编号与解码兼容性。
- 5d27cda: 把动态键属性写入的多余临时槽搬运折叠进 `SET_PROPERTY_LOCAL`
  
  - `a[i] = v` / `depths[target] = depth` 这类语句原本先做三次 `copy-local` 搬到临时槽再写入，现在直接引用原槽位，四次分发降为一次
  - 临时槽还有其他读取（如赋值表达式结果）时不折叠，求值顺序、TDZ 检查与私有键写入语义保持不变
- 5c965eb: AOT 优化：局部对象 / 数组标量替换支持跨基本块读取（要求初始化块支配读取块）
- 208b127: AOT 循环计划支持 for-in 循环
  
  - 新增 `LOOP_PLAN` kind 12（`for-in`），将简单 `for-in` 循环（快照键数组扫描 + 键绑定初始化 + 循环体）融合为单条计划，循环体支持简单条件分支。
  - 运行时保持 for-in 键快照、删除键、原型链、TDZ、`const` 写保护与 throw 顺序语义；复杂循环体（调用、属性写入、break/continue 等）继续走展开路径。
  - for-in 基准场景独立进程 A/B 无稳定回退。
- b7c8335: AOT 解构循环计划覆盖迭代器快路径
  
  - 新增 `LOOP_PLAN` kind 11，将 for-of 迭代器快路径（内部快速数组迭代器分支）的简单数组解构循环也融合为单条计划，覆盖检查守卫失败但迭代器仍为内部快速迭代器的边界路径。
  - 保持数组式下标读取、迭代结果占位、解构协议与外层 `IteratorClose` 语义，复杂模式继续走展开路径。
- 5e65533: AOT 循环计划支持 for-of / 迭代器解构循环
  
  - 新增 `LOOP_PLAN` kind 9 / 10，将「数组 for-of 快路径」与「迭代器慢路径」中的简单数组解构循环（每轮取值 + `const/let [a, b, ...]` 解构 + 循环体）融合为单条计划，循环体支持简单条件分支。
  - 解构运行时保持迭代器协议、内层与外层 `IteratorClose` 的 throw / 正常完成顺序、`next()` / `done` / `value` 读取错误、TDZ 与 `const` 写保护等语义；复杂模式（默认值、rest、嵌套、非声明目标、捕获刷新）继续走展开路径。
  - 修复加载期预解码在短跳升格为长跳后仍保留旧紧凑 opcode 映射的问题，避免预解码后的模块无法重新序列化。
  - `for-of-destructure` 基准场景独立进程 A/B 中位数约提升 28%，其余场景无稳定回退。
- 4da9242: 放宽 AOT 词法保护检查静态化证明：可证明的 `try/catch/finally` 与仅捕获非受保护绑定的嵌套函数也省略 `mark-tdz` / `mark-const`；标量替换支持稠密数组字面量的 `.length` 折叠。
- 2234eb3: AOT 优化：扩展一般小函数内联（单块单 return 的 const 绑定函数）、LICM 支持位运算与一元运算符
- a724699: AOT 新增循环计划执行、版本化循环不变量外提与自递归小函数内联
  
  - 简单计数循环（`for` / `do…while` / 数组 `for…of` 快路径）整段编成常量池计划（新增 `LOOP_PLAN` 指令），运行时一次分发在紧凑循环里跑完全部迭代，并保留 valueOf / getter / TDZ / const / BigInt / 数组空洞等边界语义。
  - 循环内不变的数值算术表达式外提为带 `typeof === "number"` 守卫的快慢双版本循环，非 number 操作数走原路径逐轮求值。
  - 入口函数体内的直接自递归调用做一层内联（新增 `GUARD_SELF_CALLEE` 守卫），实参全为常量时直接写常量槽并由常量传播折叠被内联体的常量分支；被调用者被全局词法遮蔽时回退普通调用。
  - 移除已不可达的旧 `accum-prop-*` 规则与指令（编号保留空洞），属性复合赋值统一走 `prop-accum-*`。
  - 新增指令追加在末尾，不改变既有编号与解码兼容性。
- 82ba250: AOT 循环计划扩展：对象字段数组计数循环与 for-of 表达式体
  
  - 新增 IR 条件 / 回边指令 `cmp-local-prop-chain-const`、`inc-cmp-local-prop-chain-const`，把 `i < o.arr.length` 的两级属性链条件与回边各压成单条；`LOOP_PLAN` 程序计划上界新增 `prop-chain` 来源（`base[firstKey][secondKey]`），`i < o.arr.length` / `s += o.arr[i]` 计数循环整段进入循环计划
  - 新增 for-of 表达式体程序计划（kind 13–15：数组快路径 / 迭代器慢路径 / 快迭代器分支）：`for (const x of arr) s += x * x`、`s += x + 1`、`s -= x` 等纯表达式循环体由 mini 程序一次分发执行，保留 `s += x` 既有累加特化计划、闭包与 IteratorClose 语义
  - 循环计划执行器读取上界时先快照索引再读属性链，getter 改写循环变量的语义与原生一致；新增 `loop-plan-object-field.test.ts` 差分回归测试
- d7aab98: AOT 循环程序计划支持简单条件分支
  
  - 程序计划（`LOOP_PLAN` kind 7）的循环体融合从单块扩展到无环 CFG，支持循环体内 `if` / `if-else` / `else-if` / `continue` / 嵌套分支与 `while` 体，新增 `jump`、`branch-if-false`、`branch-cmp`、`branch-cmp-const` 等 mini 指令，保持计数循环步进与外层条件重查语义。
  - 新增 `get-property-dynamic`、`get-property-const`、`get-property-local-const`、`accum-index-local` mini 指令，使带数组索引读取与累加的简单分支循环也能融合，并保留 getter / valueOf / 抛错 / TDZ / const / BigInt 行为。
  - 新增分支/属性 mini 指令独立成执行器分支，既有程序计划的热路径保持原布局。
- fdce5b8: AOT 循环体程序计划、字符串累加特化与方法调用融合
  
  - 新增 `LOOP_PLAN` 程序计划（kind 7）：把直线型循环体（算术 / 位运算 / 幂 / 字符串拼接 / 数组展开 / 多语句累加）与计数循环头、回边（`inc-cmp-*`、`inc-local`、纯程序步进、`do…while`、`<=` / 递减 / 常量上界 / 属性上界）合并成一条计划指令，运行时一次分发内按原顺序执行 mini 程序，覆盖平坦帧与 Cell 帧并保留 valueOf / 抛错 / BigInt / TDZ / const / 迭代器篡改语义。
  - 字符串常量累加 `s += "x"` 在 `s` 为字符串、索引与上界为安全整数时走 `repeat` 快路径，超长或类型不符回退通用路径。
  - 新增 `DUP_GET_PROPERTY_CONST` 与 `CALL_METHOD_CONST` 超级指令，分别融合 `dup; get-property-const` 与零实参方法调用 `dup; get-property-const; call 0`。
  - 线性递归（单调用点）自递归内联允许沿克隆体继续展开；槽位复用不再把带 `mark-tdz` / `mark-const` 等状态标志的临时槽与其他临时槽共槽，避免 const / TDZ 状态串扰。
  - 新增指令追加在末尾，不改变既有编号与解码兼容性。
- d5411bf: AOT 循环程序计划：超级指令压缩、属性写入与 break 支持
  
  - 对象展开 / 模板字符串 / 常量左叶赋值等循环体进一步压缩成单条 mini 指令（`accum-nested-deep`、`accum-nested-left-const`、`binary-const-left-local`），仅在临时槽的全部读取都落在匹配窗口内时省略临时槽写回；对象展开与模板字符串累加循环的产物字节数分别减少约 9% / 8%，VM 耗时分别下降约 45% / 20%
  - 程序计划支持属性写入与属性复合赋值（`obj[key] = v`、`o.x = v`、`o.x += v` 等），以及 `?.` 判空读取临时槽直通，循环写对象 / 数组的计数循环与 for-of 循环体可进入单条 `LOOP_PLAN` 执行
  - 程序计划支持计数循环体内的 `break`：条件为真时直接跳出整段循环，不执行隐式索引步进、不再读取循环上界，外层索引与异常语义与原生一致
  - 新增 `loop-program-superops.test.ts` 覆盖新指令形状、valueOf / getter / setter / TDZ / 严格模式抛错顺序、迭代器篡改、Cell 帧、常量池扰动与序列化往返
  - 修复布局阶段裁掉末尾多余跳转后遗留的悬空标签：条件跳转目标正确落到程序末尾，不再产生空目标导致 for-in 程序计划无限循环；IR 验证器新增程序内跳转目标合法性检查
- 323697c: AOT 构造器内联与非逃逸 `new` 标量替换
  
  - 对只被常量属性读取 / 可内联方法消费的 `new` 结果，展开构造器（含派生类 `super(...)` 递归展开），去掉对象分配与构造帧，把字段写入与读取落到字段临时槽；支持循环携带绑定与同一绑定的多个构造点
  - 方法虚调用内联支持解析深度为 1 的 `load-up` 与 `construct` 方法体，并沿单次定义的临时槽别名继续内联；类句柄归属改由栈模拟扫描，类表达式等形态一并覆盖
  - 保守回退：实例逃逸、构造器含控制流 / 私有成员 / 访问器 / 动态键 / 无法证明未逃逸，或函数内出现原型改写相关操作时保留原 IR；同时修复 setter 内联与含写入区间的内联栈平衡问题
  - 基准套件中 `class-basic`、`class-inherit` 的 VM 耗时分别下降约 84% / 85%（约 6 倍），产物字节数增加约 2%；新增 `scalarize-new.test.ts` 覆盖字段读写、派生类、闭包 Cell 帧、抛错时机、逃逸回退、原型污染回退与常量池扰动往返
  - 补齐空体方法 / 空 getter / 显式 `return;` 内联后的 `undefined` 返回值（方法虚调用、通用小函数与自递归内联），避免调用点操作数栈下溢；新增 fuzz 场景回归测试
- 646bfb2: 增强 AOT 窥孔融合与死存储删除，减少热点循环与属性访问的指令数
  
  - 循环步融合扩展到常量累加、`for-of` 数组快路径与乘法累加形态；循环体内常见的累加语句进一步合并为单条超级指令。
  - 新增属性写入与复合赋值融合（`set-property-local` / `prop-accum-*`），写入路径不再经过操作数栈。
  - 新增局部槽真值分支、栈顶值与常量比较分支、值位置局部槽比较，以及属性链两级常量键读取的融合指令。
  - 常量传播会把属性链中的已知常量键替换为字面量以参与融合；普通局部绑定在确定不再被读取时删除死存储。
  - 字节码新增若干融合指令（追加在末尾，不改变既有编号与解码兼容性）。
- 7292908: AOT 属性 / 索引链超级指令与分支融合
  
  - 新增属性索引链读取指令（`GET_PROPERTY_LOCAL_CONST_INDEX`、`GET_PROPERTY_CONST_INDEX`、`GET_PROPERTY_LOCAL_DYNAMIC_INDEX`、`GET_PROPERTY_LOCAL_INDEX_CHAIN`）：把 `block.effects[i]`、`m[i][j]`、`a[b[i]]` 等读取融合成单条指令，省去中间值压栈与多次分发
  - 新增属性累加指令（`*_ACCUMULATE_LOCAL_PROP*`、`*_ACCUMULATE_LOCAL_PROP_INDEX*`、`*_ACCUMULATE_LOCAL_DOUBLE_INDEX*`，共 30 条）：把 `s += o.x`、`s += o.arr[i]`、`s += m[i][j]` 等语句与值位置复合赋值融合成单条指令，getter / valueOf 求值顺序、TDZ 与 const 写保护保持一致
  - 新增对象字段数组长度循环条件与回边指令（`CMP_*_LOCAL_PROP_CHAIN(_SHORT)`、`INC_CMP_*_LOCAL_PROP_CHAIN(_SHORT)`）及动态键比较分支指令（`CMP_STRICT_EQUAL_UNDEFINED_LOCAL_DYNAMIC(_SHORT)`、`CMP_STRICT_NOT_EQUAL_LOCAL_DYNAMIC_LOCAL(_SHORT)`），`i < block.effects.length`、`depths[target] === undefined`、`depths[target] !== depth` 单条分发完成
  - 新指令同时支持 Cell 帧与平坦帧、常量池扰动、宽操作数与短跳升格后长形态；新增 `property-index-chain-fusion.test.ts` 差分回归测试
  - `ir-stack-flow` 基准产物字节数 987 → 947，VM 耗时约下降 11%
- 0b49d86: perf(core): deepen branching recursion inlining
  
  Raises the inlining site limit for branching (multi-call-site) recursion
  from 3 to 6, guarded by MAX_TOTAL_BLOCKS to prevent code explosion.
  Exposes more constant-branch folding in recursive functions like fib.
  Semantics unchanged.
- 38be301: 类方法虚调用消除第二阶段：利用类方法表，对可证明为某类实例的局部绑定，将单块单 return 的小方法在调用点内联（`this` 绑定到接收者），消除属性查找与帧创建。禁用 super / 私有成员 / home 的方法，保留品牌与继承语义。Differential 120/120 通过，Test262 21220/21220 无回退。
- 38be301: 为方法分派虚调用消除准备基础设施：在 FunctionIR 中新增 `isClassMethod` 与 `owningClassConstructorId` 元数据（由 IR 构建期填充），并提供 `buildClassMethodTable` / `lookupClassMethod` 构建「类构造器 → 方法函数」映射表。本阶段不改变运行时行为。
- b642329: 编译期位宽预扫描减少重复发射
  
  编译前先统计槽位下标与必然入池的常量数量；确定需要 u16 操作数时直接跳过 u8 候选。发射过程中遇到操作数或跳转目标溢出后，按错误类型剪掉不可能成功的后续候选，避免最多 4 次全量重编。
- 50fe742: 聚合模块中安全直连模块顶层函数名
  
  多目标聚合产物在以下条件同时成立时，把模块顶层函数声明根的 `load-global` 解析直接落到模块内函数句柄（运行时 `nameToFunc`），跳过宿主桥接包装器的调用往返：
  
  - 输出为 module / IIFE 且源码为 ES module，目标为顶层函数声明；
  - 该名字在整份源码中从未被写入、不是 import，宿主代码不含 eval / Function / with。
  
  任一条件不满足时保持原有 `LOAD_GLOBAL` 桥接路径；函数名写入、自递归与全局词法遮蔽语义与原生一致。
- 7249698: 修复 `@virtualize` / `@native` 与 JSDoc 注释组合时的归属判定：紧邻函数的连续注释（中间只有空白或 `export`）现在视为同一组，无论指令写在 JSDoc 上方、下方还是 JSDoc 内部都能生效；多个指令同时出现时以最靠近函数的为准。
- 3a840b6: 修正 arguments 对象的性能回退
  
  - 对只读取 arguments 属性的函数使用轻量等价对象，避免每次调用构造完整描述符对象
  - 其余场景的纯 JS 回退对象也改用定长字面量与复用描述符构造
  - 不使用 `eval` / `new Function`，不依赖 Node.js 或浏览器 API；严格 CSP 下语义不变
  - 无行为变化：arguments 的属性、映射、严格模式毒丸访问器与宿主桥接语义保持不变
- bc227ed: 修复真实 npm 包回归测试发现的两个语义问题：嵌套对象字面量里的 `__proto__` 属性不再污染操作数栈导致外层对象构造错位；对象剩余解构排除属性超过 4 个时不再把内部裸数组直接交给 `Set` 构造器。
- 0987b40: 重新启用 `obj[key]` 动态键属性读取融合（`GET_PROPERTY_LOCAL_DYNAMIC`）
  
  - `load-local obj; load-local key; get-property` 合为一条指令，少两次分发且中间值不入栈
  - 支持平坦帧（裸值数组）路径；`typeof base[key] === constant` 与二维索引比较等块尾融合保持原有形态
  - 语义与原生一致（含 getter、键转换顺序、TDZ、私有键与异常）
- 2aa8651: perf(core): hoist frame.strict into a local in the program-plan cell runner
  
  Avoids repeated property reads on the frame in the MINI_OP_STORE and
  MINI_OP_INC hot paths of the program-plan cell-env runner. Semantics
  unchanged; Test262 and differential tests pass without regression.
- 786d0c1: 预解码在短跳转越界时升格为长跳转
  
  加载期把操作数从 u8 展开为 u16 时，若短跳转的相对偏移超出 i8 范围，不再放弃整个模块的预解码，而是把该条短跳转升格为对应的长跳转并重算目标。只有没有长跳变体的 PLAIN 短跳越界时才回退原始字节码。
- 06fd032: perf(core): deepen single-call-site recursion inlining
  
  Raises the chain-inlining limit for linear (single call site) recursion
  from 4 to 6 levels, exposing more constant-branch folding and loop fusion
  opportunities in recursive functions. Branching recursion limits are
  unchanged. Semantics unchanged.
- c5cdace: feat(core): eliminate tail-recursive self-calls into loops
  
  Tail-position self-calls (`return f(...)` where the call is the entire
  return value) are now converted into a jump back to the function entry,
  turning tail recursion into a loop and avoiding per-level frame creation.
  Non-tail recursion is unaffected and keeps the existing guarded inlining
  path. Semantics (argument evaluation order, TDZ/const checks, exception
  timing) are preserved.
- 3ab7b27: 模板对象缓存由 Map 改为按站点常量索引的裸数组
  
  `LOAD_TEMPLATE_CACHE` / `STORE_TEMPLATE_CACHE` 直接读写数组下标，去掉 Map 哈希查找；使用裸数组避免触发 `Object.prototype` 上的数字 setter。模板对象跨调用共享与 `raw` 语义不变。
- b1334e5: 在程序计划（LOOP_PLAN）中支持 try-finally 循环：当 finally 体为纯累加（如 `s += 1`）时，将 finally 折叠进正常与异常两条路径，使 try-finally 循环也能进入 LOOP_PLAN 加速路径。语义与原生一致，Test262 无回退。
- 3026894: VM 指令步数上限改为可选配置
  
  - 移除写死的 1,000,000 步默认上限：合法程序可以执行任意多步，不再把长时间运行的循环或 100,000 次尾调用误判为死循环（修复 8 个 Test262 TCO 用例回退）
  - 新增 `maxSteps` 选项（`ExecuteOptions` / `CreateRuntimeOptions`）：宿主可显式传入指令预算，超过时抛错终止；fuzz runner 仍传入 1,000,000 步预算保持死循环防护

## 0.7.0

### Minor Changes

- aa38e83: perf(core): 无捕获嵌套函数不再阻挡平坦帧与绑定保护消除

  编译期递归检查函数体内 `MAKE_CLOSURE` 的整个嵌套后代子树是否均不捕获外层绑定（含三级嵌套中孙函数捕获祖父的情形）；若全部无捕获，本帧环境不会被闭包持有，置位 `captureFreeNested`（2048）并允许 `lexicalGuardsRemovable` 继续做 must-initialized 证明，同时把 `MAKE_CLOSURE` / `SET_FUNCTION_NAME` 纳入平坦帧安全指令。典型无捕获箭头函数循环（`arrow-fn`）进入裸值数组帧，省去每轮 Cell 解引用与保护检查；仍捕获外层或孙函数捕获祖父的闭包保持受保护路径。

- 8697f44: 运行时不再依赖 `eval` / `new Function`，严格 CSP（禁止 unsafe-eval）下语义不变

  - 编译产物静态生成宿主全局词法访问器与非严格 arguments 工厂，运行时只回调这些静态代码；宿主顶层 `let` / `const` / `class` 的读写语义保持不变。
  - 移除运行时内的 `eval` / `new Function`：arguments 构造改为静态严格工厂 + 产物注入的 sloppy 工厂，位运算链计划改为等价解释器。
  - 未注入静态桥接（直接 `import { createRuntime }`）时按普通全局属性语义降级；ES module 恒严格，arguments 退回等价对象，语义不变。
  - Test262 全量通过（17006/17006），基准整体持平。

- 014b9e5: perf(core): `for-of` 在循环入口一次性判定快/慢迭代器并编译两条专用路径

  `ITERATOR_OPEN` 之后新增 `ITERATOR_IS_FAST`，把循环体编译成 `ITERATOR_NEXT_FAST`（直接按下标取值，不读 next 槽）与 `ITERATOR_NEXT_SLOW`（直接调用缓存的 next）两份，逐轮不再执行 `isFastIterator` 检查；内建数组快速迭代器改用固定隐藏类分配。字节码格式版本升至 26。

- c7a79e2: perf(core): 入口函数名读取专化为 `LOAD_ENTRY_FUNC`

  `LOAD_GLOBAL` 命中模块入口函数名（典型是顶层函数的递归自调用）时，运行时原需逐次走全局词法环境查询、`nameToFunc` 字典查找与句柄缓存 Map 读取。编译期在名字等于入口函数名且入口不是命名函数表达式时改发 `LOAD_ENTRY_FUNC`（无操作数）：

  - realm 无全局词法环境时直接压入缓存的入口函数句柄，省去每轮多次查表；
  - 存在全局词法环境时按共享版本号确认入口名未被遮蔽，遮蔽或处于 TDZ 时返回与 `LOAD_GLOBAL` 一致的结果；
  - 对非标准全局词法环境保留完整 `LOAD_GLOBAL` 回退路径。宿主改写 `globalThis[入口名]` 本就不被原 `LOAD_GLOBAL` 观察，语义无新增差异。

  字节码格式版本升至 30；递归场景（`recursive-fib`、`deep-recursion`）实测改善，其余基准无回退。

- a47e1ba: perf(core): 平坦帧函数自增/自减改用无保护专用指令

  新增 `PLAIN_INCREMENT_LOCAL` / `PLAIN_DECREMENT_LOCAL`（表驱动处理器，不扩大主循环 switch），编译期由 `PLAIN_OPCODE_ALIAS` 在无保护函数中原位改写。此前 `while (i < n) { i++; ... }` 这类形态仅因自增指令被挡在平坦帧之外；现在可进入裸值数组帧并省去 TDZ / const / fnNameBinding 检查。字节码格式版本升至 27。

- 70567a7: perf(core): 数组字面量展开编译期折叠为单条指令

  `[...[a, b, c]]` 编译期把同块紧邻的 `MAKE_ARRAY n; SPREAD_TO_ARRAY` 折叠为新增的 `SPREAD_ARRAY_LITERAL n`，运行时守卫 `Array.prototype[Symbol.iterator]` 未被篡改时直接复用字面量数组（省去迭代协议与浅拷贝），篡改时回退宿主原生展开。折叠后该类函数还可进入平坦帧。字节码格式版本升至 28。

- fbcdaef: perf(core): 连续整数 case 的 switch 编译为跳转表

  编译期识别唯一且连续的安全整数 case（≥3 个），生成 `switch-int-table` IR 指令与新增的 `SWITCH_INT_TABLE` 字节码（常量池保存 `"min;t0,t1,...,default"` 目标表），运行时只做一次整数范围检查即可按下标跳转，替代线性 `EQUAL_STRICT` 比较链；其他 case 形态回退原路径。同步 IR 后继/验证/槽位重映射、预解码目标表重映射与序列化路径。字节码格式版本升至 29。

### Patch Changes

- fadba82: 为 `arguments` 遍历和数组下标累加循环增加循环步超级指令，并清理两条已无发射点的旧指令

  - 新增 `accum-index-loop-step`：把 `target += base[index]`、`index += 1` 与 `index < base[key]` 回边判断合并为单条指令，`arguments-obj` 与 `array-sum` 等循环每轮少一次分发；`let`/`const`/getter 等语义与展开执行保持一致。
  - 移除不再被编译器发射的旧指令 `STORE_CONST_LOCAL` (256) 与 `SPREAD_NEXT` (300) 及其 IR / 运行时实现；编号保留为占位，不影响现有字节码编号与产物兼容性。

- ecebf38: 新增两个超级指令，削减热循环与递归调用的指令分发次数。

  - 将 `s += i * 常量` 的「读两槽 + 乘常量 + 加 + 写回」融合为 `ADD_ACCUMULATE_MUL_CONST_LOCAL`，`arrow-fn` 场景每轮循环从 4 条指令降为 1 条。
  - 将 `f(n - 1)` 这类入口函数单参数自递归调用融合为 `CALL_SELF_LOCAL_SUB_CONST`，`fib` / 深递归场景每次调用少两次分发。
  - 语义与展开形态一致：保留 TDZ、const / 命名函数表达式写保护检查与运算求值顺序。

- 0d2af7b: 引入累加器（Accumulator）+ 栈混合架构，提升热路径执行性能

  - 运行时新增 `let acc = 0;` 作为 JS 局部累加器，V8 可将其寄存器化，避免反复访问帧环境数组
  - 新增 16 条单操作数累加器指令（LOAD_CONST_TO_ACC / LOAD_LOCAL_TO_ACC / STORE_ACC_TO_LOCAL / ADD/SUB/MUL/DIV/MOD_TO_ACC_{CONST,LOCAL} / PUSH_ACC / POP_TO_ACC / RETURN_ACC），减少栈 push/pop 次数，避开多索引动态访问优化壁垒
  - 编译器对 `store-const-local`、`accum-local`、`accum-const-local`（算术运算符）发射累加器序列；位运算保留原有融合指令不变
  - 算术求和场景（如 `s += i` 的循环）VM 执行耗时降低约 8–10%，Test262 全量用例无回退

- 2e6eedb: 优化数组 for-of：下标访问快路径与两条超级指令

  - 新增 `CHECK_ARRAY_ITERABLE`：一条指令完成数组与内建迭代器未篡改守卫，替代连续 11 条基础指令
  - 新增 `ARRAY_INDEX_STEP_BRANCH`：每轮读 `arr.length` + 取值 + 索引自增 + 分支融合，减少循环 dispatch
  - 守卫失败时完整回退原生迭代器协议，迭代中修改数组长度、稀疏数组、自定义迭代器等语义均与原生一致
  - 修复此前快路径独立出口导致循环正常结束落入 HALT 的隐藏问题

  for-of-destructure 基准提速约 20%，数组 for-of 产物体积减少约 22%，其余基准无回退。

- 9c1fda0: 按基准优化建议实施五项核心改进

  - 编译器不再在运行时做反射来设置函数名：编译期直接设置名称，计算键路径新增 `SET_FUNCTION_NAME_KEY`，对象字面量展开在编译期扁平化；新增 `COPY_DATA_PROPERTIES_TO`
  - 数组展开新增快速迭代路径（`SPREAD_NEXT` / `NEW_BARE_ARRAY` / `FINALIZE_ARRAY` 与精简的 BareArray 原型）
  - 调用与函数体开销降低：`mark-tdz` 去重、新增初始化指令融合（`init-const-binding` / `init-local-binding` / `init-undefined-binding`）、顶层 const 箭头函数内联、全局函数名表改为无原型对象并直读
  - 累加器/循环优化：空值合并编译为 `NULLISH_SELECT`、位运算常量融合指令（`BITWISE_*_CONST` / `SHIFT_*_CONST`）、简单循环不变量空值合并外提
  - 运行时加载期预解码：一次性把 u8 紧凑操作数展开为 u16、短跳转保持短形态（越界时整体回退），热路径统一走 `operandWidth===2` 的内联直读分支

- b1fde55: 绑定保护检查静态化：编译期为可证明安全的函数生成无保护字节码指令，并为叶子函数启用平坦帧

  - 编译器扫描函数 IR 中的 mark-const / mark-tdz / init-fn-name / refresh-binding，写入函数 flags 第 256 / 512 位（constFree / tdzFree）
  - 同时满足闭合条件且全部指令可安全改写的函数会进一步标记 flatEnvironment（第 1024 位）：把本地槽读写、比较、属性读取等改写为 PLAIN_* 指令，运行时直接用裸值数组作为帧环境，省去逐槽 Cell 分配与 Cell 属性保护检查
  - 字节码格式升级到 v17（函数 flags 改为 varUint），旧产物需重新编译

- f1e2e81: 新增编译期编排的位运算链指令，把连续位运算的计算搬到编译器、运行时只做一次分发

  - 编译器把基本块内连续的「读局部槽 / 常量 / 位运算 / 写局部槽」编排成一条 `BITWISE_CHAIN`，计划以常量池字符串存储，运行时首次执行时解码并缓存
  - 运行时只在处理器表注册一个轻量解释循环，不进入热点 `step()` 分支；计划内合并了同槽双操作数运算与槽常量运算，读写的 TDZ / const / 命名函数表达式检查与原先逐条指令完全同序
  - `bitwise-ops` 基准中该循环由 17 条指令 62 字节缩减为 8 条指令 33 字节，VM 热点耗时降低约 25%

- 2c620ef: 无接收者调用不再经过 `PUSH_UNDEFINED`：编译期把 thisArg 标记进 `CALL` 操作数

  - 编译器识别 `f(x)`、`f()` 这类没有接收者的调用，把「栈上没有 thisArg」标志编码进 CALL 实参个数操作数的 bit 7，运行时直接按 `undefined` 处理 thisArg，省去一次指令分发与压栈
  - 不新增 opcode / switch 分支；成员调用、参数展开以及实参超过 127 个的调用保持原路径
  - 语义不变：严格 / 非严格 this 绑定、生成器、异步与宿主函数调用行为与原生一致；字节码格式版本升至 20

- b010378: 编译期消除可静态证明的 `extends` 构造器探测

  - `extends null` 与静态可证明必为构造器的父类表达式（类 / 普通函数表达式、从未改写且初值恒为构造器的局部词法 / 函数绑定）不再发射 `CHECK_CONSTRUCTOR`，省去每次类定义求值时的 Proxy `construct` 探测
  - 绑定改写（赋值、自增、解构写入、循环目标、与函数声明同名的 `var` 初始化）、可跨脚本改写的全局绑定及动态父类表达式一律保守保留运行时检查；异常与继承语义与原生保持一致

- b60e871: 类成员安装改为类专用指令，减少类定义开销与输出体积

  - 方法、getter/setter 与 constructor 占位不再在运行时创建描述符对象并逐字段 `SET_PROPERTY`，也不再查找和调用全局 `Object.defineProperty`；改由 `DEFINE_CLASS_METHOD` / `DEFINE_CLASS_GETTER` / `DEFINE_CLASS_SETTER` / `DEFINE_CLASS_CONSTRUCTOR` 四条类专用指令一次完成，处理器放在 classes 特性表里，不扩大解释器热 switch
  - 字节码格式版本升至 21；类成员安装不再依赖可被改写或缺失的全局 Object
  - 输出体积：`class-basic` 919 → 647 字节、`class-inherit` 1157 → 857 字节、`class-private` 845 → 593 字节
  - 基准实测（同进程交替 A/B，自适应多轮取最小值/中位数，HEAD → 新构建）：`class-basic` 0.91× / 0.88×、`class-inherit` 0.96× / 0.94×、`class-private` 0.91× / 0.93×、循环内反复建类场景 0.66× / 0.86×；非类场景在噪声内，无回退

- 55a465d: 无私有名的类跳过品牌安装与登记，减少实例构造的 WeakMap 写入

  - 编译器判定类子树内无私有名、无 `super`、无动态计算键 / `__bvP*` 键访问时，判定为「无需品牌」：跳过构造器入口的 `INIT_BRAND` 与类方法 / 访问器的 `SET_HANDLE_BRAND`，改用新的 `MAKE_CLASS_NO_BRAND` / `MAKE_DERIVED_CLASS_NO_BRAND` 指令
  - 运行时据此跳过实例 / 类句柄的品牌登记与类私有名作用域登记，`new` 与 `super()` 构造不再为每个实例写 WeakMap；语义不变的类行为保持一致
  - 字节码格式版本升至 22
  - 基准实测（修改前 → 后）：`class-basic` 635.98 → 485.50 ms（0.76×）、`class-inherit` 862.79 → 735.72 ms（0.85×）；其余场景在噪声内，无回退

- 7aa4ed7: 扩展槽位-常量比较融合到 `<` / `<=` / `>` / `>=` 及常量在左的形态

  - 新增 `CMP_GREATER_THAN_LOCAL_CONST(_SHORT)`、`CMP_GREATER_EQUAL_LOCAL_CONST(_SHORT)` 与平坦帧 PLAIN 短跳变体，字节码格式版本升至 18；`x > c`、`x >= c` 以及 `c < x`、`c <= x` 等降为单条比较跳转指令，不再经过 `PUSH_CONST` + 通用比较 + 条件跳转
  - `>` / `>=` 直接使用原生 JS 比较语义，不用反转 `<=` / `<` 分支代替，保证 NaN 与对象 `valueOf` 行为与原生一致
  - 常量在左的形态仅在常量为原始值时交换，避免对象常量与局部值的 ToPrimitive 顺序变化

- f4ebc52: 削减 `optional-chain` 与 `array-iteration` 热循环的指令分发次数。

  - 槽位-常量比较分支融合扩展到相等比较（`==` / `!=` / `===` / `!==`），并支持 `?.` / `??` 的 `dup; store-local t; push-const k; binary op; branch` 短路形态；平坦帧新增对应的无保护短跳变体。
  - 临时槽位的自拷贝（`copy-local t t`）不再发射字节码。
  - `for…of` 快路径直接把栈顶迭代值赋给循环目标，去掉每轮多余的临时槽存储与装载。
  - 语义与展开形态一致：保留 TDZ 检查、写保护检查、用户 `valueOf` / `toString` 调用顺序与异常时机。

- 60e127b: 加速 arguments 对象创建

  - 非严格无映射分支改为直接使用宿主 arguments exotic 对象，移除逐项 `defineProperty` 构造普通对象的慢路径，保留索引、`length`、迭代器与 `callee` 语义
  - 构造改用模块加载时缓存的 `Reflect.apply`，不依赖 `Array.prototype.slice` 或迭代器，用户改写原型时仍保持正确行为
  - `arguments-obj` 基准 VM 耗时约 `9.0ms → 3.3ms`（约 −63%），slowdown 约 `145x → 53x`

- aa3beac: 优化第一档：迭代步分支融合、跳转表消费栈顶、移除死算术累加指令

  - 新增 for-of 迭代步 + 分支融合指令 `ITERATOR_NEXT_BRANCH` (355)、`ITERATOR_NEXT_UNCHECKED_BRANCH` (356)、`ITERATOR_NEXT_FAST_BRANCH` (357)、`ITERATOR_NEXT_SLOW_BRANCH` (358)：一次分发完成「取下一步 + done 判断 + 跳转」，迭代未结束时压入 value 并跳到循环体，结束时压入 undefined 占位并落空。取代并移除 `ITERATOR_NEXT` (126)、`ITERATOR_NEXT_UNCHECKED` (341)、`ITERATOR_NEXT_FAST` (343)、`ITERATOR_NEXT_SLOW` (344) 及其 IR 指令与运行时处理器。
  - `SWITCH_INT_TABLE` (348) 改为直接弹出操作数栈顶的判别值（布局 `slot,const` → `const`），不再占用临时槽；同步移除 IR 的 `discriminant` 绑定与相关槽位/重定位逻辑。
  - 移除 10 个编译器不再发射的算术累加指令 `ADD_ACCUMULATE_LOCAL` (157) 至 `MOD_CONST_ACCUMULATE_LOCAL` (166) 及其解释器内联实现。
  - 已移除的 opcode 编号保留为 `LAYOUT_INVALID` 占位；新增 `LAYOUT_SLOT_TARGET` 布局表示「一个槽位 + 绝对跳转目标」。

  基准（`benchmarks/bench-suite.mjs`）：全部场景无回退，array-iteration / for-of-destructure / switch-dispatch 场景 VM 执行耗时明显下降。

- 982b1d8: 修复宿主污染 `Object.prototype.callee` 时 arguments 对象创建失败

  - 帧与 arguments 对象改用自有属性安装 `callee`，避免普通赋值沿原型链遇到只读属性或被 setter 劫持
  - 修复 Test262 `arguments-object/10.6-13-a-1`；全集 17006 用例全部通过，性能基准无回退

- d887a0b: 修复运行时构建与零参数方法句柄的品牌传递

  - 修正 `using` 资源缺少 dispose 方法时的错误提示对 symbol 的拼接，恢复 TypeScript 构建通过
  - 零参数快速路径的方法句柄调用时读取 `fn.brand`，保证 `SET_HANDLE_BRAND` 就地补写品牌后仍能正确访问私有字段

- 5a727a4: 放宽平坦帧资格：带 let / const 的普通循环函数也能走 PLAIN 指令与裸值槽位

  - 编译器新增 must-initialized 数据流分析，证明所有词法绑定在读写前均已初始化且 const 不存在声明外写入时，将函数标记为 constFree + tdzFree，从而进入平坦帧
  - 运行时在原有局部槽指令内按环境形态走裸值分支（新增 `ADD_ACCUMULATE_MUL_LOCAL`、`ADD_ACCUMULATE_LOCAL_INDEX`、`CMP_LESS_THAN_LOCAL_PROP_SHORT`、`INC_CMP_LESS_THAN_LOCAL_PROP_SHORT`、`MUL_CONST_TO_ACC_AND_STORE` 等指令的平坦路径），不新增 opcode，避免表驱动分发开销
  - 修复常量池重排未回填 `PLAIN_GET_PROPERTY_LOCAL_CONST` / `PLAIN_GET_PROPERTY_CONST_LOCAL` 常量索引的问题
  - 基准实测（自适应多轮取最小值，HEAD → 新构建）：`arithmetic-sum` 0.86×、`array-sum` 0.89×、`nested-loop` 0.82×、`string-concat` 0.88×、`bitwise-ops` 0.87×、`exponentiation` 0.88×、`deep-recursion` 0.74×；未发现语义回退，Test262 保持 17006/17006
  - 需要异常处理器、绑定刷新或嵌套闭包的词法绑定形态仍回退到受保护路径

- ca70c62: 循环不变量纯内建 `BigInt(x)` 调用外提（循环版本化）

  - 循环头条件含 `BigInt(x)` 且参数绑定循环内不变时，若循环体可证明为纯 bigint 运算（不执行用户代码），在前置块用 `CACHE_BIGINT_CALL` 守卫并缓存转换结果，循环复制一份快路径直接读缓存，慢路径保留原逐轮调用语义
  - `CACHE_BIGINT_CALL` 通过属性描述符确认全局 `BigInt` 仍是宿主内建构造器的数据属性，不触发用户 accessor；全局被改写、参数为对象、转换抛错等情形自动回退，求值次数与异常行为与原生一致
  - 新增 `CACHE_BIGINT_CALL` 指令（双槽位），`bigint-ops` 微基准从 151ms 降至 26ms，接近手写外提的 22ms；新增差分测试覆盖改写全局、accessor、对象参数、抛错与回退形态

- c885cfd: for-of 循环头跳过迭代器临时槽的 TDZ 检查

  - 编译期证明 `ITERATOR_NEXT` 的迭代器与 `next` 两个临时槽在循环前置块已初始化且循环内不再改写后，发射无检查变体 `ITERATOR_NEXT_UNCHECKED`；运行时直接读取 `cell.value`，每轮省去两次 `initialized` 检查。无法证明的场景保留原指令与检查。
  - 数组快速路径不再读取 `next` 槽（只读其操作数下标），字节码格式版本升至 24。

- 86f34b4: for 循环回边分支方向反转，热循环每轮省去无条件回跳

  - 循环回边融合指令 `inc-cmp-local` / `inc-cmp-local-prop-const` 改为「比较为真直接跳回循环体、为假落到循环出口」，原先每轮迭代末尾紧跟的无条件 `JUMP_SHORT` 不再生成；比较语义（含 NaN 与强制转换）保持不变。
  - 回边对应的 `INC_CMP_*` 字节码跳转极性同步反转，字节码格式版本升至 25。

- 82fb18b: 降低热循环与位运算链的解释开销

  - 新增本地循环步超级指令：将 `s += i` / `s += i * j` 与回边自增比较合并为单条指令，常量上界的三段循环也合并为单条循环步指令；平坦帧累加补上无保护变体。
  - `BITWISE_CHAIN` 首次执行时把微操作计划编译成专用直线 JS 函数，消除每轮嵌套分发与操作数栈往返，位运算密集循环显著加快。
  - 字节码格式新增 7 条逻辑 Opcode，语义与展开形态逐项一致，差分与 Test262 用例全部通过。

- b72741f: 为 `labeled-break`、`for-in-keys` 与 `for-of-destructure` 增加循环 / 解构超级指令与块尾融合

  - `for-in` 循环头合并为单条 `for-in-step` 指令，一次完成键快照扫描、`in` 检查与索引推进，并正确支持原始值字符串枚举。
  - 数组解构新增 `iterator-init`、单步+声明初始化 `iterator-step-binding` 与结束检查 `iterator-close-if-not-done`，减少每元素与关闭路径分发。
  - 二维索引循环比较与回边自增融合为带属性读取的超级指令，`labeled-break` 等嵌套循环每轮分发更少。
  - 新指令处理器放在独立 loops 特性模块，保持核心解释器主循环体积不增长，避免影响其它字节码的优化性能。

- 26e930f: 优化字节码读取器 readU16 热路径

  - 将 u16 读取拆为独立临时变量，减少重复数组索引与属性访问
  - 解释器基准总时间从 6939ms 降至约 6811-6850ms（约 -1.5% ~ -2%）

- 19b43e9: 私有成员可见性深度静态化与常量键前缀分类

  - 编译器在访问点计算私有名所属词法类深度，编入 `GET_PRIVATE` / `SET_PRIVATE` / `INIT_PRIVATE` / `HAS_PRIVATE` 的第 2 个操作数；运行时沿 `ClassScope.parent` 精确走该深度后直接比较目标作用域，不再遍历整条作用域链。字节码格式版本升至 23。
  - 常量池在加载期一次性分类 `__bvP*` 私有 mangled 键，常量键属性读取热路径改用 O(1) 标志表查询取代每次 `startsWith`；动态键保留原运行时判定，与同形字符串键行为保持一致。

- d9842d7: 精简字节码指令集：移除编译器不再发射的 17 个 opcode

  - 移除 `NOP` (0)：编译器从不发射，无实际用途
  - 移除累加器 (Acc) 指令系列 (263–278)：`LOAD_CONST_TO_ACC`、`LOAD_LOCAL_TO_ACC`、`STORE_ACC_TO_LOCAL`、`ADD_TO_ACC_*`、`MUL_TO_ACC_*`、`DIV_TO_ACC_*`、`MOD_TO_ACC_*`、`PUSH_ACC`、`POP_TO_ACC`、`RETURN_ACC`。编译器已改用 `*LocalToAccAndStore` / `*ConstToAccAndStore` 超级指令，这些基础指令为死代码。

  已移除的 opcode 编号保留为 `LAYOUT_INVALID` 占位符，避免牵连后续 opcode 编号。对用户不可见，无破坏性变更。

- 0ea5105: 打通已存在但编译器从不发射的返回 / 局部常量算术融合指令，并让它们兼容平坦帧

  - 编译期在同一基本块内把 `PUSH_CONST; RETURN` / `LOAD_LOCAL; RETURN` 收敛为 `RETURN_CONST` / `RETURN_LOCAL`，把 `LOAD_LOCAL; <OP>_CONST` 收敛为 `LOAD_LOCAL_*_CONST`，省去一次压栈与分发
  - `RETURN_CONST` / `RETURN_LOCAL` / `LOAD_LOCAL_*_CONST` 可直接用于平坦帧函数：`RETURN_LOCAL` 与五个局部常量算术指令按环境类型读取槽位（裸值数组或 Cell），这些函数的平坦帧资格不再被专用指令挡住
  - 类构造器（含派生类）不参与返回融合，构造器返回替换与抛错语义保持不变

- 4309516: 回滚 b6f72cd（perf(core): 内联高频 CONSTRUCT 与 THROW 处理器）引入的性能回退：

  - 从 step() 主循环中移除 CONSTRUCT（case 105）和 THROW（case 78）的内联逻辑
  - 删除 constructValue() 辅助函数
  - 恢复 OP_HANDLERS[78] 和 OP_HANDLERS[105] 定义

  影响：

  - VM 执行时间从基线 6670.7ms 恶化至约 6948ms（+4.1%，在噪声容差内）
  - 消除了最大单一回退源 b6f72cd（原带来约 +518ms，即 -7.6% 慢down）
  - V8 仍成功优化 step() 到 MAGLEV → TURBOFAN_JS，无 "Too Big"/deopt 信号
  - 保留了安全提交 3417368、5227058、0667565（无显著回退）

- 5f5998b: 回滚三处引入性能回退的优化，保留安全提交

  - 回滚 cee81a3（无闭包逃逸函数使用扁平槽位环境）：移除扁平槽位环境与每条指令上的
    `flatEnvironment` 分支，恢复 Cell 环境路径
  - 回滚 b6f72cd（内联高频 CONSTRUCT 与 THROW 处理器）：从解释器主循环移除 case 105/78
    的内联逻辑，恢复 OP_HANDLERS[78] 与 OP_HANDLERS[105] 调度
  - 回滚 3d6d9a4（预解码为 Uint16Array 指令字流）：恢复按字节读取的指令字流实现
  - 保留 3417368（方法创建时写入最终名称）、5227058（单属性计算键方法对象字面量改用超指令）
    与 0667565（保守循环不变量外提）

  影响：VM 执行总时间从 7164.2ms 降至约 6811.8ms（-4.9%），消除扁平环境与内联构造导致的
  单场景回退，所有单场景回退均控制在噪声容差内。

- eb2b09d: 继续降低解释器热路径开销

  - 对象字面量中的计算键、方法、匿名函数值统一走紧凑建对象路径，不再逐属性调用属性定义慢路径
  - ToPropertyKey 改为直接按规范求原始值，去掉临时对象与属性定义反射；修复返回函数时的类型转换边界
  - 全局变量读取、数组迭代器打开、数组展开追加与 using 资源释放跳过多余的反射和包装器调用
  - 内联更多高频核心 opcode，并让特性处理器只在真正挂起时写回执行状态

- 93bb8dd: 继续降低解释器热路径开销并修正类型转换边界

  - 计算键方法与类访问器创建时直接写入最终名称，省掉创建后再改名的指令
  - 数组与参数展开改用原生展开指令，单段展开不再经过裸数组与原型恢复，多段展开去掉逐元素字节码循环
  - 核心与特性 Opcode 合并为单一分发表，降低特性指令的通用分发开销
  - 修正 Symbol.toPrimitive 不可调用时的 TypeError 语义，并保持自定义 globals Proxy 的完整陷阱行为

- a38f5ac: 局部对象 / 数组字面量非逃逸时标量替换

  - 同一基本块内构造后仅以常量键读取、不逃逸的对象 / 数组字面量直接标量替换：去掉分配与属性读取，改为临时槽读写；数组展开以 `RESOLVE_ARRAY_SPREAD` 守卫保留迭代器篡改语义
  - 新增 IR 阶段 `scalarizeLocalAggregates`，位于常量传播与指令融合之前；对象 / 数组字面量被返回、写入字段、动态键访问、方法读取、作为迭代源或跨分支读取时保持原语义
  - 字节码格式版本升至 31，新增 `RESOLVE_ARRAY_SPREAD` 指令；差分测试覆盖标量化与回退场景

- 8cb9066: 入口函数自递归调用专化（`CALL_SELF`）

  - 编译期识别函数体内以入口函数名为被调用者的调用，保留 `LOAD_ENTRY_FUNC` 的求值顺序与词法遮蔽 / TDZ 语义，仅将调用点发射为 `CALL_SELF`
  - 运行时栈上被调用者确为入口函数句柄时直接按模块第 0 个函数的元数据建帧，省去通用 `CALL` 的句柄判定与调用标志解码；被遮蔽或其它值自动回退到与 `CALL` 一致的慢路径
  - 新增 `CALL_SELF` 指令（平坦帧安全）；`recursive-fib` 微基准 626.8ms → 569.7ms（-9.1%），`deep-recursion` 113.1ms → 105.4ms（-6.8%）；新增差分测试覆盖递归求值、嵌套闭包、全局词法遮蔽与 TDZ 边界

- 887144f: 追加更多超级指令，进一步减少指令分发开销

  - 新增 8 条超级指令（290-297）：`RETURN_CONST`、`RETURN_LOCAL`、`LOAD_LOCAL_{ADD,SUB,MUL,DIV,MOD}_CONST`、`COPY_LOCAL_TO_ACC_AND_STORE`
  - `RETURN_CONST`/`RETURN_LOCAL`：函数返回时，若前一条指令是 `PUSH_CONST` 或 `LOAD_LOCAL`，合并为单条超级指令，省一次分发
  - `LOAD_LOCAL_*_CONST`：`LOAD_LOCAL slot` + `*_CONST k` 合并，用于 `x + 1` 等局部变量与常量的二元运算，结果直接压栈
  - `COPY_LOCAL_TO_ACC_AND_STORE`：`LOAD_LOCAL a` + `STORE_LOCAL b` 合并，用于 `a = b` 赋值形态
  - 窥孔优化在基本块边界重置，避免跨基本块误合并
  - Test262 全量 17006 用例无语义回退

- 6107827: 引入超级指令（Super-instructions / Macro-opcodes），进一步减少指令分发开销

  - 编译器端窥孔优化：将高频指令序列合并为单条超级指令，省去中间状态保存与额外的 `switch` 分发
  - 新增 11 条超级指令（279-289）：`LOAD_CONST_TO_ACC_AND_STORE`、`*_LOCAL_TO_ACC_AND_STORE`、`*_CONST_TO_ACC_AND_STORE` 等，分别对应 `store-const-local`、`accum-local`、`accum-const-local` 的固定序列
  - 字节长度与原序列一致，不增加产物体积（arithmetic-sum 输出从 252 降至 244 字节）
  - 算术求和场景 VM 执行耗时降低约 20-30%，Test262 全量用例无语义回退

- 3417368: 方法 / 访问器创建时直接写入最终名称

  - 对象字面量与类的静态键方法、访问器不再在创建后额外改名，创建句柄时即带最终 `name`
  - 计算键方法与私有方法继续在创建时一次成型，减少热路径上的 `Object.defineProperty` 调用

- 5227058: 单属性计算键方法对象字面量改用超指令

  - 新增 `MAKE_OBJECT_METHOD`，一次完成计算键转换、方法命名创建与对象拼装
  - 对象字面量的计算键求值顺序、方法名、Symbol 键与 `__proto__` 语义保持不变

- 3d6d9a4: 预解码为对齐的 Uint16Array 指令字流

  - 加载期把短跳转升格为绝对跳转，并把操作数展开为 u16，使每条指令长度对齐
  - 解释器读取器直接按 Uint16Array 指令字取 opcode 与操作数，省去逐字节拼装
  - 解析器校验跳转目标时修正目标操作数位置换算

- cee81a3: 无闭包逃逸函数使用扁平槽位环境

  - 预解码按白名单标记可扁平化的函数，帧环境直接保存原始值与未初始化哨兵，省去每槽 Cell 分配
  - 保留 TDZ 检查与初始化语义，带嵌套函数、异常表、闭包或复杂局部指令的函数继续使用 Cell 环境

- b6f72cd: 内联高频 CONSTRUCT 与 THROW 处理器

  - 类实例构造热路径直接在解释器主循环内压入构造帧，省去分发表间接调用与上下文写回
  - THROW 内联为主循环单条指令；冷路径（异步构造、默认派生类、原生构造）保留辅助函数

- 0667565: 保守循环不变量外提

  - 将循环内已初始化且未改写槽位的 `nullish-select`、`typeof` / 逻辑非与严格相等纯表达式提升到前置块
  - 不提升属性读取、全局读取、可能触发 ToPrimitive 的运算与可能抛错的指令，保持异常与副作用顺序

- 42deed6: 增加一元常量折叠并在指令融合后再做一轮常量传播

  - 编译期折叠 `!`、`typeof`、`void`、一元 `+`、`-`、`~` 作用于常量字面量或已知常量绑定的表达式；对象常量只折叠不触发用户转换的运算符，`+1n` 等运行期抛错形体保持运行期求值
  - 常量传播替换已知常量绑定的 `load-local` 时，若紧接可折叠的一元运算或结果落槽，会替换为字面量并直接折掉该运算
  - 编译器流水线固定执行两轮「常量传播 → 指令融合 / 精简」，让第一轮融合产生的新常量邻接继续收敛；经差分测试与 Test262 验证

- 1002c3c: 空 dispose 且未引用绑定的 using 声明编译期折叠

  - 同步 `using x = { [Symbol.dispose]() {} }`（含箭头形式、单个未引用非捕获绑定）编译为运行时守卫加空操作：全局 Symbol 与 `Symbol.dispose` 未被改写时跳过资源对象构造、方法创建与释放调用
  - 守卫不满足（全局 Symbol 被改写、词法遮蔽、自定义全局对象等）时走原 using 路径，释放语义与异常保持一致；非空 dispose、引用绑定与 await using 保持原路径
  - 新增 `IS_INTRINSIC_SYMBOL_DISPOSE` 指令，`using-resource` 场景微基准从 1065ms 降至 144ms

- 3340b8b: 收敛 VM 运行时中重复的异常抛点，减小内嵌产物体积

  - TDZ、常量赋值、操作数栈下溢与非法全局名索引四类高频错误改为统一出口，异常类型与消息文本保持不变，语义与兼容性不受影响
  - 内嵌运行时 min 产物从 137355 字节降至 114336 字节（gzip 从 24179 降至 23176 字节）

- c29f9d7: 读取内建 Symbol well-known 符号专化为单条指令

  - `load-global "Symbol"` 紧跟常量键属性读取（如 `Symbol.dispose`、`Symbol.iterator`）在 optimizer 融合为 `load-well-known-symbol`
  - 运行时新增 `LOAD_WELL_KNOWN_SYMBOL`：默认全局环境下直接返回内建 Symbol 的不可变 well-known 属性；全局 Symbol 被改写、自定义全局对象、词法遮蔽或 `nameToFunc` 占用时回退完整全局查找与属性读取语义
  - `using` 资源释放的 `[Symbol.dispose]` 查找由全局查找 + 属性读取缩减为单条指令；差分测试覆盖改写、自定义全局与遮蔽场景

## 0.6.0

### Minor Changes

- 076ff24: 新增指令融合：槽位与常量比较 + 条件跳转（`<` / `<=`）

  - 将 `if (n <= 1)` 这类「局部变量 vs 常量阈值」的读槽 + 压常量 + 比较 + 条件跳转四条分发融合为 `CMP_LESS_THAN_LOCAL_CONST(_SHORT)` / `CMP_LESS_EQUAL_LOCAL_CONST(_SHORT)`（opcode 259-262）
  - 保持展开语义与抛错顺序：读槽 TDZ 检查在前，比较可触发用户 `valueOf`，为假才跳转
  - 新增 `LAYOUT_SLOT_CONST_TARGET(_I8)` 布局，常量池重排按常量操作数位置回填
  - 字节码格式版本提升至 16（新增逻辑 opcode 259-262），旧版本产物不再被新解码器接受（破坏点）

- e27f963: 字节码改用按并集 remap 的单字节 Opcode 编码，缩小产物体积

  - 序列化时只收集模块实际使用的 Opcode，连续映射到单字节物理编号；典型函数只用 10–30 个 Opcode，代码段长度约减半
  - 映射表随载荷写入容器，种子决定映射顺序，解码后仍还原为逻辑编号，运行时与工具链行为不变
  - 新增格式版本 15，旧版本字节码不再被解码器接受（破坏点）
  - 显式指定 `opcodeWidth: 2` 仍可走旧的 u16 + 种子映射编码

- 43f930b: 混淆模式下顶层函数声明也参与改名，宿主桥接不再输出 `\\uXXXX` 转义

  - 被虚拟化函数引用、但自身未虚拟化的函数声明改名为 `_$xxxx` 不透明标识符
  - 桥接键与读写回调均为普通 ASCII，产物更短、可读性更好
  - 通过 `Object.defineProperty` 恢复 `.name`，保持 `Function.prototype.name` 的可观察语义
  - `export function` 保持原名，避免改变对外的导出契约

- 7ef1050: 新增产物 Opcode 并集与精简运行时支持，并压缩递归函数的宿主桥接

  - `obfuscate()` 现在返回 `usedOpcodes`（本次产物实际使用的逻辑 Opcode 并集），
    供构建期按模块生成精简运行时；`createRuntime()` 新增可选 `supportedOpcodes`
    白名单，在创建期拒绝白名单外的字节码，而不是等执行到中途才失败。默认运行时
    行为不变。
  - 自引用函数名（递归）的宿主桥接改为只读的 getter-only 形态，省去完整 accessor
    样板；这类产物体积实测减少约 53%，同时保持 `delete name` 返回 false 的原生语义。
  - 编译期把「不支持语法」与「动态代码」两次 AST 遍历合并为一次；源码补丁改为
    升序一次 join，避免大量编辑时的重复前缀拷贝。
  - 新增构建期原型 `scripts/generate-runtime.mjs`：按 Opcode 并集生成精简运行时，
    实测 113 KB → 46 KB（gzip 20.7 KB → 12.9 KB），递归产物可据此运行在自包含文件中。

- 725404d: 字节码 Opcode 固定为 2 字节编码，移除 1 字节 opcode 兼容路径

  - Opcode 自身固定占 2 字节（小端），不再通过 `opcodeWidth` 字段或 widthFlags bit 2 可配置
  - 容器头部移除 `opcodeWidth` 字段，宽度标志位仅保留 bit 0（跳转宽度）与 bit 1（操作数宽度）
  - 编码器、解码器、反汇编器、常量池重排与运行时解释器均按固定 2 字节读写 Opcode
  - `FORMAT_VERSION` 提升至 13，旧版本产物（含 1 字节 opcode 产物）不再被新解码器接受

- 7d49340: 移除三个无消费者的遗留导出，并优化编译期函数引用检查

  - 删除公开类型 `RuntimeFeatures`、公开函数 `toUint8ArrayLiteral`：`RuntimeFeatures` 是早期「按需裁剪运行时」设计残留，特性系统早已改为另一套实现，该接口从未被使用；`toUint8ArrayLiteral` 自 base64 方案启用后无调用者。两者均未被文档推荐，若有外部代码引用需自行改成本地实现（破坏点）
  - 删除 `@byteveil/core/advanced` 里 `IRBuilder.emitReadGlobal`：早期读全局的辅助方法，现由 IR 直接发射，无调用者
  - `compileSwitch` 构造 case 列表时直接携带原下标，消除逐次线性查找
  - 判断函数声明是否被引用时按绑定建索引，把对每个声明全树扫描的 O(F×R) 降为建表一次加按绑定查表

- dd9f1fd: 新增指令融合：`push-const k; store-local a` → `STORE_CONST_LOCAL a k`

  - 将局部变量常量赋值（`x = 1`、`x = 5`）的 PUSH_CONST + STORE_LOCAL 两条指令融合为一条 STORE_CONST_LOCAL（opcode 256）
  - 每处节省 2 字节与 1 次指令分发，提升 VM 运行时性能

  新增指令融合：`get-property-const k; store-local a` → `GET_PROPERTY_CONST_LOCAL a k`

  - 将对象常量键属性读取 + 写入局部变量（`x = obj.prop`）的 GET_PROPERTY_CONST + STORE_LOCAL 两条指令融合为一条 GET_PROPERTY_CONST_LOCAL（opcode 257）
  - 每处节省 3 字节与 1 次指令分发

  新增指令融合：`load-local obj; get-property-const k; store-local a` → `GET_PROPERTY_LOCAL_CONST_STORE a obj k`

  - 将局部对象的常量键属性读取 + 写入局部变量（`x = obj.prop` 的局部接收者形状）的 LOAD_LOCAL + GET_PROPERTY_CONST + STORE_LOCAL 三条指令融合为一条 GET_PROPERTY_LOCAL_CONST_STORE（opcode 258）
  - 每处节省 4 字节与 2 次指令分发

  - 字节码格式版本提升至 14（新增逻辑 opcode 256-258），旧版本产物不再被新解码器接受
  - 修复常量池扰动未回填混合布局指令中常量索引的问题

### Patch Changes

- 15f49c7: 修复块级作用域 TDZ 重置、负零常量池去重等差分语义问题

  - 块级 let / const / using / class 在每次进入块（循环体、switch CaseBlock）时重新进入未初始化状态，修复第二轮迭代读到上一轮残留值而不抛 ReferenceError
  - for-of / for-in / switch 内被闭包捕获的块级声明每轮换新单元，闭包正确捕获各自那轮的值
  - 常量池去重区分 `-0` 与 `+0`，修复 `'-2' * 0` 等折叠结果丢失负零符号
  - 槽位复用与常量传播补齐累加、自增比较与属性累加指令的读写集合，避免临时槽活跃性误判
  - 修复 try / using 作用域异常处理器把 try 之前的指令纳入捕获范围的问题

- 2d1b1dd: 优化编译器流水线，降低大型项目逐文件处理开销

  - 复用 probe 阶段的 AST 与作用域分析，不再对同一份源码重复解析
  - 缓存 inline 运行时校验结果与 opcode 映射，避免每个文件重复解析上百 KB 运行时
  - 将指令注释查找与宿主绑定收集从线性扫描改为二分定位
  - 常量传播热路径改用 switch 与局部变量，减少临时对象分配
  - 不改变产物语义与对外行为；万文件基准下 seed 模式编译时间下降约 37%，inline 模式下降约 99%，常量传播微优化再降约 8%

- b3f26e4: 优化构建插件 transform 性能与核心编译分析阶段，并新增 `runtimeMode` 选项

  **plugin（`@byteveil/plugin`、`byteveil`）：**

  - `transformSource` 新增按「源码 + 模块路径 + 生效选项」内容哈希的结果缓存，命中时直接复用上次 transform 结果，跳过 acorn 解析与 `obfuscate()` 编译。对 watch / HMR / 重复构建下同一文件的反复 transform 有显著收益；缓存命中后平均耗时从 ~12.5 ms 降至 ~0.007 ms（约 1890×）。
  - 合并对源码的多次全文线性扫描为一次组合正则遍历（`scanCodeMarkers`），一次同时识别产物标记、运行时标记、`@virtualize-file`、`@virtualize` 四个标记，对超大文件扫描开销降低约 75%（4 次扫描 → 1 次）。
  - 超过 64 KB 且判定为无需编译的大文件，不再计算缓存 key、不写入缓存，直接返回 `null`，避免对一次性大文件做无效的 md5 哈希。300 个不同 50 KB 大文件（缓存永不命中）的平均 transform 耗时约 0.25 ms/次。
  - 已含产物标记或运行时标记的文件不再进入缓存，每次只需一次快速标记扫描，避免缓存被永远-null 的条目污染。
  - `transformSource` 在最早期即按默认 `exclude`（含 `/node_modules/`）拦截路径：`node_modules` 下的文件不扫描标记、不计算缓存 key、不进缓存，直接返回 `null`。500 个不同 `node_modules` 文件的平均 transform 耗时约 **0.0004 ms/次**，确保插件不作用于 `node_modules` 下的任何文件。
  - 新增 `runtimeMode` 选项（`"import"` 默认 / `"inline"`），用于切换运行时输出方式。当前 `"inline"` 尚未内置已 bundle 的运行时源码，选用会抛出引导性错误，建议暂使用默认的 `"import"` 模式，或直接调用 `@byteveil/core` 的 `obfuscate()` 并自行传入运行时源码。
  - 修复 `ByteveilPluginOptions` 重复定义与未解决的合并冲突，移除未使用导入，代码可正常类型检查与编译。

  **core（`@byteveil/core`）：**

  - `obfuscate()` 中 probe 阶段已 parse 过源码时，若 `mangleModuleBindings` 未修改 source（即无顶层绑定需改名），复用 probe 的 AST 与 comments，跳过重复的 acorn 解析；仅在 source 确实被改写时才重新 parse。
  - `obfuscate()` 在 `candidates` 为空（无可虚拟化目标）时提前返回，直接推送 `BYV102` 并返回原始源码，避免无谓的宿主作用域分析与编译。在 `selection: "annotated"` 模式下且无 `@virtualize` 标注时，从 ~0.57 ms 降至 ~0.037 ms/次（约 15.6×）。
  - 字节码序列化器 `ByteWriter` 用 `Uint8Array` 动态扩容替代 `number[]` + `push()`，避免频繁 push 与 `toUint8Array` 时的二次遍历复制；`encodeCode` 直接分配 `Uint8Array` 替代临时数组。
  - IR 优化器 `simplifyBlock` 使用 ping-pong 两个数组交替复用，避免每轮 while 循环都分配新的 `IRInstruction[]`，对大函数的多轮指令融合有收益。
  - `obfuscate()` 中 `analyzeHostScopes` 在单次 AST 遍历内同时收集全部函数节点与宿主作用域信息，无需再单独调用 `collectFunctions` 遍历 AST，省掉一次完整的源码树遍历。
  - `ScopeAnalyzer.analyze` 中 `assertSupportedAst` 与 `assertNoDynamicCode` 合并为一次 AST 遍历（`assertSupportedAndNoDynamicCode`），避免对同一函数子树重复走访两次。
  - 不改变产物语义与对外行为；缓存与 AST 复用仅影响构建速度，不影响虚拟化结果。

- 3dab8a0: 优化运行时两个热路径，降低属性比较与剩余解构的开销

  - 属性比较 + 跳转指令改用数值分派操作符，并为普通字符串键加上键控读取快路径，避免每次调用未被 V8 内联的辅助函数
  - `COPY_DATA_PROPERTIES_EXCLUDED` 在排除名较多时改用 Set 判定，消除每个键线性扫描全部排除名的 O(K×E) 开销
  - 语义不变；微基准下排除名从 4 增到 128 的调用耗时下降约 28%

## 0.5.1

### Patch Changes

- 98f6ce9: 优化宿主绑定桥接 `__bv_bridge` 的生成模板，降低访问器每次读写的运行时开销：

  - 没有 TDZ 的绑定改为生成精简版 accessor：getter 直接返回 `read()` 结果，setter 只调用一次合并了可达性读取与写入的 `write` 回调，不再先 `read()` 再 `write()` 调用两次回调。
  - ESM 严格输出下 setter 直接赋值，省去多余的预读；`iife` / `script` 等非严格输出仍用 `void` 预读，保持“产物被搬出声明作用域时不会静默创建全局属性”的语义。
  - 有 TDZ 的模块体虚拟化路径保持原有哨兵检查与 const 写入抛错行为不变。
  - 简化 `seed` 非 0 时的键名解码：单层 `for` + `parseInt` 取代手写十六进制内层循环，掩码基数预计算为 `seed & 255`；所有绑定名均为不透明标识符时省略整个解码分支。

- 4f495f7: 常量池字符串默认按种子异或编码，避免产物中出现明文变量名、字符串字面量与函数名。

  启用 `obfuscation` 选项后，字节码常量池中的字符串会按种子异或编码（seed 与 opcode 随机化共享同一份，容器头部已下发）。解码在运行时 `decode` 端自动完成，对调用方透明。未启用 `obfuscation` 时产物不变，与既有行为向后兼容。

  同时移除产物中的 `@virtualize` / `@virtualize-file` 指令注释，避免泄露哪些函数/模块被选中虚拟化。

- 18c06c0: 优化 IR 中端对死代码的消除，减少不可达分支进入字节码与常量池：

  - 修复 `null` 作为原始值参与比较时被误判为对象而无法折叠的问题（如 `1 == null`、`x ?? y`）。
  - 常量传播阶段基于块入口事实折叠常量条件分支，删除不会再执行的分支及其副作用字节码。
  - 构建阶段对字面量条件（逻辑运算 / 三元表达式）只编译被选中的分支。
  - 只保留从目标函数沿闭包引用可达的嵌套函数进入函数表，并跳过无引用的函数声明闭包创建。
  - 修复短跳转升格可能改写相邻指令字节、以及同目标分支化简后未消费条件值的栈平衡问题。

- 9a0d9ab: 修复 `for` 循环回边融合中属性上界比较的操作数读取顺序错误

  - 当循环条件形如 `i > box.limit`、`i >= box.limit`、`i === box.limit` 等时，融合后的 `INC_CMP_*_LOCAL_PROP` 指令按 `[slot][对象槽][键下标]` 正确读取操作数，不再误把槽位当常量下标或抛出 TDZ `ReferenceError`。
  - 补充融合指令、`yield*` 委托状态机、特性处理器与运行时边界的单元测试，覆盖率门禁提升至 85%。

- adb56c8: 修复产物中全局读写与 sloppy 函数 this 的 receiver 语义。

  产物以 `Object.create(globalThis)` 作为 VM 全局对象：桥接绑定是它的自有属性，其它全局名沿原型链落到真正的全局对象。此前只修复了全局读取，写入与 sloppy 函数的 this 仍拿派生对象当 receiver。浏览器里 `location = ...` 等原生 setter 会抛 `Illegal invocation`；脚本模式下 sloppy 函数的 `this === globalThis` 也为假。现在读取、写入与 this 绑定统一按属性所有者选择 receiver：自有属性用 globals 本身（读写自洽，不污染 globalThis），原型链属性（如 `window` / `location`）用真正的全局对象，行为与原生一致。

- 0687e4f: 开启 `obfuscation`（或提供 `seed`）时对宿主绑定与桥接做不可静态还原的保护：

  - 新增模块作用域树分析，把候选虚拟化函数实际引用到的模块顶层绑定替换为不透明标识符，引用同步改写，让产物源码中不再出现被保护函数用到的原始私有变量名；未被目标引用的全局变量与未编译函数保持原名；导出/导入的公开契约通过 `export { 不透明名 as 原名 }`、`import { 原名 as 不透明名 }` 保留。
  - 桥接键名：已重命名的 `_$xxxx` 不透明绑定直接用作键名（最短且非原始名）；其余绑定名使用与常量池相同的种子异或掩码，编码为可打印 ASCII 的紧凑十六进制（ASCII 每码元 2 位，Unicode 每码元 4 位）并在辅助函数内解码，不再出现长串或 `\uXXXX` 转义；错误消息不拼接明文键名。
  - 绑定仍是活访问器，读写、TDZ、const 写入与导出命名语义不变；`seed` 为 0 时保持原有明文输出。
  - 整模块虚拟化生成的内部辅助名（`__bv_init`、`__bv_tdz` 等）在非 0 `seed` 下同样改用不透明标识符，桥接行不再出现 `\uXXXX` 转义串。

## 0.5.0

### Minor Changes

- 77f392c: 编译器新增上值累加融合：闭包内对捕获变量的 `+=` 从四条指令压到一条。

  - `local += x`（上值 + 局部）融合为 `ADD_ACCUMULATE_UPVALUE_LOCAL`。
  - `total += local`（同深度的两个上值）融合为 `ADD_ACCUMULATE_UPVALUE_UPVALUE`。

  运行时按展开形态逐项保留求值顺序（先读旧值，再算右值可能触发 `valueOf`，最后做写保护检查），差分测试覆盖多闭包隔离、嵌套闭包与副作用顺序。closure-capture 基准 vm 耗时不回退并略有改善。

- a9f5011: 编译器新增位运算常量累加融合：局部变量的 `x <<= 1` 等（右操作数为编译期常量）的位运算复合赋值，从三条指令压到一条。

  - 新增 `BIT_*_CONST_ACCUMULATE_LOCAL` 族指令（`&= |= ^= <<= >>= >>>=`）。
  - 位运算没有独立的 `BINARY_CONST` 形态，融合规则直接识别 `load-local; push-const; binary; store-local` 四元组。
  - 运行时逐项保留展开语义（读旧值 → 取常量 → 位运算，数字 / BigInt 交给 JS 原生 → 写保护检查 → 写回），差分测试覆盖移位、位运算、循环与 BigInt。

- 0986164: 编译器新增位运算复合赋值融合：闭包外局部变量的 `&= |= ^= <<= >>= >>>=`（右操作数为局部）从三条指令压到一条。

  - 语句位置的 `x &= b` 等融合为 `BIT_*_ACCUMULATE_LOCAL` 族指令。
  - 运行时逐项保留展开语义（读旧值 → 位运算，数字 / BigInt 交给 JS 原生 → 写保护检查 → 写回），差分测试覆盖三种位运算、移位与 BigInt。

- 94a97c3: 新增模块体虚拟化模式：保留 ESM 的 `import` / `export` 声明，把其余顶层语句整体编译进 VM

  - `obfuscate()` 新增 `moduleBody: true`，适合希望保护整个模块逻辑、同时让打包器正常处理模块依赖的场景；顶层变量、函数、类与导出声明（含默认导出）统一进入虚拟机，仅保留 `import` / 导出子句，宿主与 VM 通过活绑定桥接共享同一份绑定
  - 顶层 `let` / `const` / `class` 使用哨兵值保留 TDZ：声明前读取或写入抛与宿主一致的 `ReferenceError`，声明后写入 `const` 抛 `TypeError`；声明之后的静态 `const` 写入在构建期拒绝，初始化器中的闭包继续捕获宿主活绑定
  - `@byteveil/core` 同时导出纯文本预处理器 `rewriteModuleBody()`，可独立使用
  - 支持解构声明、导出别名、`export { x }` 子句导出与 `export { a as b } from "m"` 等完整模块语法
  - 顶层 `await` / `arguments` / `yield` 与声明之后可静态识别的 `const` 写入（正确排除函数、块、类静态块与 `switch` 的同名遮蔽）会在构建期以 `BYVM001` 明确拒绝而不是静默改写
  - 顶层块 / 循环里的 `var`、非导出类声明与函数声明自绑定按模块绑定语义提升；`@byteveil/plugin` 透传 `moduleBody`，CLI `build` 新增 `--module-body`
  - 修正解构赋值目标未登记为未解析引用，导致宿主绑定桥接缺失的问题；同时修正宿主桥接 setter 参数与被桥接绑定同名导致写入丢失的问题

### Patch Changes

- 2ed2c17: 合并宿主绑定桥接的重复生成代码：把错误包装、TDZ 检查和 const 写入检查收敛到一个 `__bv_bridge` 辅助函数，每个绑定只保留简短的 getter/setter 回调，减小虚拟化产物体积；运行时行为与错误信息不变，并继续避让同名用户标识符。
- 40d4df9: 模块体虚拟化中的顶层 `const` 写入改为运行期抛 `TypeError`，与原生模块语义一致。

  此前声明之后可静态识别的 `const` 写入会在构建期以 `BYVM001` 拒绝，即使该写入位于从未调用的函数里。现在不再做这项构建期拦截：导出绑定经宿主桥接 setter、非导出绑定作为 VM 常量槽，都在真正执行写入时抛 `TypeError`；未走到的分支不再让构建失败。

- 2a3babf: 修复浏览器中使用 `window` 等全局对象属性时抛 `TypeError: Illegal invocation` 的问题。

  产物把 VM 的全局对象建成 `Object.create(globalThis)`，此前 VM 读取全局绑定时直接用这个派生对象作 receiver；浏览器的 `window` / `document` / `location` 等属性是全局对象上的原生 accessor，拿派生对象当 `this` 会触发非法调用。现在沿原型链识别真正的全局对象并把它作为读取 receiver，虚拟化函数读取浏览器全局的行为与原生一致。

- d4c9ded: 修复导出函数在虚拟化产物中丢失原生命名的问题。

  匿名函数 / 类赋值给未解析引用（宿主全局与模块体导出的桥接绑定）时，此前漏做 NamedEvaluation，导致 `export function f` 等导出函数的 `name` 变成空串。现在这类赋值与已绑定标识符走同一条命名求值路径，导出函数的 `name` 与原生模块一致。

- 95f810f: 模块体虚拟化只把导出绑定提升到宿主层，非导出的顶层变量、函数与类留在虚拟函数内部作为 VM 局部绑定，不再生成对应的宿主声明与桥接代码，减少内部名称与实现细节暴露；导出绑定的活绑定、TDZ 与错误语义保持不变。
- 5a7d3ef: 压缩模块体虚拟化的生成代码：`__bv_init` 从逐绑定 `if` 改为 `switch`，顶层解构声明的属性 setter 提取为共享的 `__bv_pattern` 辅助函数，减少重复代码和产物体积；运行行为保持不变。
- 94a97c3: 构建插件移除 `selection` 与 `test` 选项，并新增文件级 `@virtualize-file` 整文件虚拟化

  - **破坏性变更**：`@byteveil/plugin` 移除 `selection` 和 `test` 选项，只保留 `include` / `exclude` 选择文件；不再默认匹配所有 `.js` / `.mjs`，没有标注且未命中 `include` 的文件不处理
  - 命中显式 `include` 的文件直接整文件虚拟化，不要求注释
  - 新增文件级 `/* @virtualize-file */` 标注：默认候选 `.js` / `.mjs`（仍排除 `node_modules`）带该标注时整文件虚拟化
  - 未命中文件时仍支持函数级 `/* @virtualize */`：只虚拟化被标注的函数，其余保持原生
  - 修正 `@virtualize-file` 被函数级指令解析误认为 `@virtualize` 的问题

- b731fad: 修复 VM 中几处与原生语义不一致的行为：

  - `AsyncFromSyncIterator`（`for await` 遇到同步可迭代对象）先同步读取 `done`（按 ToBoolean）再读取 `value`；`return` / `throw` 在调用时取方法，缺少 `throw` 时先关闭同步迭代器。
  - `using` 的 `dispose` 方法以完整句柄调用，私有字段与 `super` 可用。
  - 非严格函数在字节码 `CALL` 与入口调用时补齐 `this` 绑定（原始值装箱、null/undefined 换全局对象）；严格函数显式传入 `globalThis` 不再被改写成 `undefined`。
  - 对原始值属性赋值的严格模式按规范抛 `TypeError`，非严格模式静默忽略。
  - 数组展开追加元素改用 `CreateDataProperty`，不再触发 `Array.prototype` 上的索引 setter。

## 0.4.0

### Minor Changes

- d6882a6: 破坏性变更：主入口收窄，实现构件移到 `@byteveil/core/advanced`

  主入口只保留稳定 API：`obfuscate`、`compile`、`createRuntime`、诊断、字节码容器与反汇编、产物拼装、宿主绑定标记。

  - 移到 `@byteveil/core/advanced`：`IRBuilder`、`BytecodeBuilder`、`IR` 节点类型、`compileIR`、`verifyFunctionIR`、`fuseConstantBinary`、`relocateFunctionGroups`、`createOpcodeMap`、`permuteConstantPool`、`collectUsedOpcodes`、`applyEdits`、`ScopeAnalyzer` 与绑定类型、`execute` / `executeFunction` / `createExecutor` / `makeVMFunction`、AST 断言与 `as*` 辅助、`resolveDirective`、`checkEligibility`
  - 迁移：把这些名字的导入改成 `from "@byteveil/core/advanced"`（`byteveil` 主包不再导出）
  - 移除 `version` 常量（值停在 `0.1.0`）；`byteveil --version` 改读包自己的 `package.json`

- ac0c6fa: 虚拟化函数现在可以读写宿主作用域里的模块顶层绑定

  - 新增 `hostBindings` 选项（默认 `"bridge"`）：为被引用到的模块顶层 `const` / `let` / `var` / `function` / `class` / `import` 生成 getter / setter，读写直达原绑定；`const` 与 `import` 的写入仍抛 `TypeError`，TDZ 语义不变
  - 行为变化：这些名字此前在运行期抛 `ReferenceError`；`import` 绑定此前是取值快照，虚拟化函数内的写入会静默写进桥接对象而不同步到模块
  - 新增诊断：`BYV106`（已桥接的宿主绑定）、`BYV107`（源码里有同名声明但没有桥接）、`BYV108`（引用了外层函数作用域内的绑定，无法桥接）
  - 外层函数作用域里的参数与局部变量无法桥接（每次调用都有自己的绑定），现在在构建期被拒绝，而不是等到运行期抛 `ReferenceError`；`fallback: "native"` 只回退该目标
  - `hostBindings: "off"` 保留旧行为；`"error"` 在检测到宿主绑定引用时中断构建
  - CLI 新增 `--host-bindings <mode>`（`bridge` / `off` / `error`）
  - 修复：裸标识符 `delete name` 在指向宿主绑定时原本返回 `true`，现在与原生一致返回 `false`，绑定保留
  - 修复：产物辅助变量（`__bv_globals` / `__bv_opts` / `__bv_bridge_error`）现在按源码已有顶层名避让，不再与用户声明撞名导致整份产物语法错误；源码里引用到但没声明的全局名也计入避让集合，产物不再遮蔽用户本来读的全局变量；只引用（未声明）`createRuntime` 时仍注入运行时 import 与 `__byteveil` 初始化，但导入改用别名（`import { createRuntime as createRuntime1 }`），不再遮蔽源码读的那个全局
  - 修复：`inlineRuntime` 内嵌运行时的包装变量（`__bv_createRuntime`）也参与避让，不再遮蔽源码中同名的全局引用；`inlineRuntimeRange()` 仍能定位避让后的运行时段
  - 产物必须与这些声明留在同一模块作用域，打包器拆 chunk 或提升声明会让桥接失效；此时读取或写入会抛带绑定名的 `ReferenceError`（`host binding "名字" is unreachable from the bridge`），不再是一句无法定位的 `name is not defined`，也不会静默创建全局属性

- 28bef75: 新增 `inlineRuntimeRange(code)`：定位产物里内嵌运行时段（含 `__bv_createRuntime`
  包装），未内嵌时返回 `null`。

  配套导出 `INLINE_RUNTIME_OPEN` / `INLINE_RUNTIME_CLOSE` 两个边界常量，`obfuscate()`
  拼装内嵌前缀时也改用它们——产者与消费者共用一份形状，压缩后的运行时只剩那两处
  固定换行可锚定，各自写一份正则必然漂。

  用途是展示层：文档站 Playground 现在把这段约 87 KB 的机器代码折叠成一段占位说明，
  只显示虚拟化后的业务代码（复制 / 下载仍取完整产物）。

- 402c05e: 指令集元数据拆成「数值层 / 语义层」，运行时不再携带任何 opcode 名字字符串。

  原先 `isa.ts` 是一张 197 条的 `{ name, operand, owner }` 表：名字与 `OP` 的键重复
  一遍，操作数形状是 `"slots2-const-target-short"` 这样的字符串标签，解码器每解释一条
  指令都要做两次字符串比较。运行时只需要「指令多长、跳转目标在哪」，却因此把整表
  拖进运行时包（打包后约 17.5 KB）。

  现在分成两层：

  - `opcodes.ts`（运行时引用，**零字符串**）：`LAYOUT_*` 数字枚举、
    `OPCODE_LAYOUT`（下标 = 逻辑编号，值 = 形状）、`instructionSize` / `targetOffset` /
    `isShortTarget` / `operandCount`。
  - `isa.ts`（编译器 / 工具）：`OP` 编号表（名字只写在这里）、`opcodeName` 与
    `layoutLabel`。

  操作数形状改用具名数字常量，人读标签改由 `layoutLabel()` 现算，写法从缩写换成
  操作数序列（`slot,slot,const,target:i8`），一眼能看出编码形状；`isa-format` 的
  格式快照同步更新，编号 / 宽度契约不变。

  破坏性变更：移除 `OPCODE_INFO` 与 `OpcodeInfo` / `OperandKind` 类型。需要按编号查
  元数据的调用方改用 `opcodeName` / `opcodeLayout` / `layoutLabel`；运行时侧改用
  `opcodes.ts` 的 `instructionSize` 等函数。

  新增门禁：`pnpm run check:runtime`（也在 `pnpm test` 里跑）打包运行时入口，断言
  `isa.ts` 不在打包图里、产物中没有任何 opcode 名字或形状标签；`compiled-output`
  用例再断言编译产物本身也不携带这些名字。

  体积：运行时入口打包（`runtime-entry` → ESM）未压缩 217.9 → 200.3 KB（−17.5 KB），
  min 后 104.0 → 88.8 KB（**−15.2 KB，−14.6%**）。冷启动（解码 + 校验 +
  `createRuntime`，7 µs 量级）与热执行 A/B 均在噪声内——这条改动买的是体积与
  可读性，不是速度。

  验证：vitest 951/951（129 文件）、Test262 17006/17006（mismatch=0）、
  check-dispatch 197 逻辑指令 / 88 内联、typecheck / lint / prettier 全绿。

- a66c621: 循环回边融合：`for (let i = 0; i < n; i++)` 的回边从「inc-local + jump + cmp」压成
  一条 `inc-cmp-*` 指令。

  新增 8 条 opcode（行为完全等价，只是减少一次分发）：

  - `INC_CMP_LT_LOCAL_PROP_SHORT/LONG`、`INC_CMP_LE_LOCAL_PROP_SHORT/LONG`：
    `slot += 1` 后与 `second[key]` 比较（`i < arr.length`）。
  - `INC_CMP_LT_LOCALS_SHORT/LONG`、`INC_CMP_LE_LOCALS_SHORT/LONG`：
    `slot += 1` 后与另一个槽位比较（`i < n`）。

  自增部分与 `INC_LOCAL` 逐字一致（TDZ / 常量 / NFE 名称绑定检查），比较部分与
  `CMP_*` 一致；两者之间没有可观察点，因此不改变任何读取次数（`arr.length` 仍然
  每轮重读，循环上界仍随循环体内的改写变化），不同于把属性提到循环外的 LICM。

  实测（独立进程、每场景 7 轮取 min、新旧 dist 交替）：`arithmetic-sum` −11%、
  `nested-loop` −5%、`array-sum` −7%。

- 3892eb4: 破坏性变更：`OP` 常量键改为语义化的完整英文名，反汇编输出随之更易读。

  原先不少指令名依赖缩写，读到字符串也猜不出语义：`USHR`、`CMP_SEQ_LOCALS_SHORT`、
  `MARK_TDZ`、`LOAD_UP`、`ADD_ACCUM_LOCAL` 等。这次统一展开：

  - 位运算与比较：`USHR` → `SHIFT_RIGHT_UNSIGNED`，`SHL/SHR` → `SHIFT_LEFT/SHIFT_RIGHT`，
    `BIT_NOT` → `BITWISE_NOT`，`NEG` → `NEGATE`；`STRICT_EQ` → `EQUAL_STRICT`，
    `EQ/NEQ` → `EQUAL_LOOSE/NOT_EQUAL_LOOSE`，`CMP_SEQ_*` → `CMP_STRICT_EQUAL_*`，
    `CMP_SNE_*` → `CMP_STRICT_NOT_EQUAL_*`。
  - 其余缩写：`GET_PROP` → `GET_PROPERTY`，`LOAD_UP` → `LOAD_UPVALUE`，
    `LOAD_LOCAL2` → `LOAD_LOCAL_PAIR`，`MARK_TDZ` → `MARK_TEMPORAL_DEAD_ZONE`，
    `ACCUM` → `ACCUMULATE`，`PRIV` → `PRIVATE` 等。

  每条指令同时补上中文注释，说明栈效应与容易踩坑的边界。`OP` 表按语义分组重排
  （栈 / 局部变量 / 绑定 / 全局 / 属性 / 算术 / 比较跳转 / 类 / 迭代器 / 融合指令等），
  **编号随之按分组顺序重新连续分配**（0–196，无空洞），不再是历史上追加形成的编号。
  名字只存在于编译与工具侧、不进产物，因此不必为体积牺牲可读性。

  破坏性变更（格式层）：字节码的逻辑 Opcode 编号已改，**此前发布的裸字节码产物不再
  兼容**，需要用本版本重新编译。操作数形状与运行时语义未变；分发表、布局表、特性
  处理器、快照与文档中的编号引用已全部同步更新，Test262 门禁无回退。

  迁移方式：使用 `OP.<旧名>` 的代码换成对应新键；依赖 `opcodeName()` 返回字符串或
  硬编码逻辑编号做判断的代码需同步更新。

- cafaf0d: 破坏性变更：运行时不再树摇 / 按需裁剪，只提供完整的运行时。

  此前编译器按产物用到的 Opcode 推断「可选特性集合」，插件再据此从
  `runtime/core` 与各 `runtime/features/*` 模块组合出一个定制入口。这套契约要由
  编译器、插件、CLI 和文档共同维护，漏登记一项新语法就会让产物在用户机器上因
  invalid opcode 失败。现在运行时启动时一次性装配全部特性，产物只需一个入口。

  移除的 API 与入口：

  - `@byteveil/core/runtime/core`、`byteveil/runtime/core`
    （`createCoreRuntime`）、`byteveil/runtime/features/*`。
  - `features.ts` 及其导出的 `RuntimeFeatureSet`、`RuntimeFeatureKey`、
    `RuntimeFeatureDef`、`RUNTIME_FEATURES`、`collectRuntimeFeatures`、
    `emptyRuntimeFeatures`。
  - 指令表的 `OptionalFeature`、`OpcodeOwner`、`FEATURE_OWNERS`、`opcodeOwner()`、
    `featureOpcodes()`；`CreateRuntimeOptions.features`。
  - `obfuscate()` 返回值中的 `runtimeFeatures` 字段。

  `obfuscate()` 与构建插件统一引用 `byteveil/runtime`；需要自定义运行时模块时
  仍可用 `runtimeSpecifier`。代价是产物体积不再享受特性裁剪带来的约 11% 缩减，
  换来的是「产物一定能跑」的单一契约：不再有按特性组合出的入口漂移。

- 3da61d6: 破坏性变更：运行时输出改用单个 `runtime` 选项

  `emitRuntimeImport`、`inlineRuntime`、`runtimeSource`、`runtimeSpecifier` 四个字段组合出多种状态，非法组合只能在运行期报错。现在合并成一处判别联合：

  - `runtime: { mode: "none" }`（默认）：不写入运行时，使用方自行提供 `createRuntime`
  - `runtime: { mode: "import", specifier? }`：产物头部写入 `import`，仅 `format: "module"` 可用
  - `runtime: { mode: "inline", source }`：前置打包好的运行时，产物自包含

  迁移：`emitRuntimeImport: true` → `runtime: { mode: "import" }`；`inlineRuntime: true, runtimeSource: xs` → `runtime: { mode: "inline", source: xs }`。

  `runtime.source` 必须是可以直接前置的脚本（不能带 `export`）：以前按行剥离 `export` 语句，遇到字符串或注释里的同形内容会误伤，现在直接报错并提示用 `format: "iife"` 打包。

  插件配置新增显式的 `runtimeSpecifier`（原先经 `ObfuscateOptions` 透传），插件固定以 `import` 方式写入运行时。

### Patch Changes

- 51a20b4: 新增编译期「环境逃逸」分析位：`FunctionIR.hasNestedFunction`（函数表 flags 位 128）
  与 `FunctionIR.capturesOuter`。

  `hasNestedFunction` 表示本函数体内创建了任何函数对象（嵌套函数 / 箭头 / 类方法与
  访问器 / 构造器 / 静态块 / 默认参数里的函数），是「本帧环境可能被闭包持有」的保守
  判定，供后续帧表示改造选择更扁平的环境表示使用。为此把子函数登记从各调用点集中到
  `analyzeFunction`，类成员与静态块此前漏登记。`capturesOuter` 表示本函数读 / 写祖先
  函数的绑定（含参数初始化里的外层赋值），只暴露在 IR 层。

- 368b4fb: 环境记录与槽位数组合并为一个对象：每帧少一次分配，局部变量读取少一次字段加载。

  原先每个函数帧有「环境记录对象 `{ parent, cells }` + 内部 cells 数组」两个对象。
  现在环境记录**本身就是**槽位数组（`EnvironmentRecord extends BareArray<Cell>`），
  词法外层存在末尾多出来的那一格元素里，由 `envParent()` 读回：`frame.environment[i]`
  直接取绑定，`REFRESH_BINDING` 换整个数组、父指针随整段复制带走，帧字段一个不加。

  父指针刻意**不做命名属性**：数组实例挂命名属性要单独分配一份 PropertyArray，
  3e6 次分配的微基准里命名属性版 29.0 ms、纯数组版 22.6 ms——正好吃掉「少一次对象
  分配」省下的那 ~2 ns/帧；「裸数组 + 事后挂 parent」的工厂形态更差（48.8 ms，每次
  挂属性都走一次数组 map transition）。

  实测（独立进程、每轮 7 采样、新旧 dist 交替、四块时间窗）：`array-sum`
  23.4–24.4 → 23.0–23.7 ms、`nested-loop` 663–670 → 657–661 ms、`deep-recursion`
  130–133 → 126–130 ms；`recursive-fib` / `closure-capture` / 短函数调用在噪声带内。
  六场景中位数合计 1339 → 1306 ms（−2.5%）。收益来自「每次绑定读取少一次字段加载」
  而不是分配——分配成本与旧实现打平，这也解释了循环密集场景一致变快、调用密集场景
  打平。

  顺带把裸数组（`BareArray` / `createBareArray`）从 `vm/helpers.ts` 提到
  `runtime/bare-array.ts`，供环境记录与操作数栈共用同一份定义。

  验证：vitest 948/948（127 文件）、Test262 17006/17006（mismatch=0）、
  check-dispatch 197 逻辑指令 / 88 内联、基线已重生成。

- 407ea91: 产物头部写入稳定标记，下游不再解析生成的变量名

  - 新增导出 `PRODUCT_MARKER`（`/* byteveil:v1 */`）：改写过的产物以它开头
  - 新增导出 `MISSING_RUNTIME_MARKER`：源码自带 `createRuntime` 绑定、产物没有初始化行时写入
  - 构建插件改用这两个标记判断「已处理」与「缺少运行时」，不再正则匹配 `__byteveil` 与 `createRuntime`
  - `inlineRuntimeRange()` 改用标记确认运行时段，去掉对包装变量名的形状校验
  - 新增导出 `RUNTIME_MARKER`：运行时入口文件自带 `/* byteveil:runtime */`，构建插件据此跳过运行时自身，不再用 `import.meta.resolve` 与 realpath 推断安装目录

## 0.3.0

### Minor Changes

- bf385ab: 新增 `ADD/SUB/MUL/DIV/MOD_CONST_ACCUM_LOCAL`（ISA 161–165）：把右操作数为编译期
  常量的算术赋值 `s += "x"` 的 `LOAD_LOCAL; *_CONST; STORE_LOCAL`（9 字节、三次
  分发）融合成一条 5 字节读改写指令。

  - 优化器把块内 `load-local a; binary-const op k; store-local a` 融合为
    `accum-const-local`；右值是另一个槽位时仍走 `accum-local`。
  - 运行时逐项照搬展开形态的顺序：读槽（TDZ）→ 计算（可能触发 `valueOf`）→
    constant / fnNameBinding / tdz 检查 → 写回。
  - IR 各 pass 与字节码后端同步登记；新增 `accum-const-local-fusion.test.ts`
    覆盖五种运算符、不融合形态、const/TDZ/valueOf 顺序。

  基准（Node 26、新口径）：`string-concat` vmMs 54.3→40.5ms、输出 221→217 B；
  其余场景无回退。

- 8387f7c: 新增 `ADD/SUB/MUL/DIV/MOD_ACCUM_LOCAL`（ISA 156–160）：把算术赋值 `s += i` 的
  `*_LOCALS a b; STORE_LOCAL a`（8 字节、两次分发）融合成一条 5 字节读改写指令，
  结果不再经过操作数栈。

  - 优化器把块内 `*-locals a b` + `store-local a`（同槽）融合为 `accum-local`；
    右操作数是编译期常量时走 `binary-const`，不产生该指令。
  - 运行时逐项照搬展开形态的顺序：读两个槽（TDZ 检查）→ 计算（可能调用用户
    `valueOf`）→ 检查目标槽的 constant / fnNameBinding / tdz → 写回。`const c; c += b`
    的 TypeError 必须在 `valueOf` 之后抛，因此不在优化器里按 protected 绑定排除。
  - IR 各 pass（verifier / slots / relocate / constant-prop）与 builder / compiler /
    disassembler / decoder 同步登记；新增 `accum-local-fusion.test.ts` 覆盖五种
    运算符、不融合形态、const/TDZ/valueOf 顺序与闭包捕获。

  基准（Node 26、`bench-suite` 5000 轮）：`arithmetic-sum` 减速比 155.97× →
  115–125×，`sum` 载荷 206 B → 202 B；其余 11 个场景无回退。Test262 17006/17006。

- 48e2154: 新增 `ADD/SUB/MUL/DIV/MOD_ACCUM_LOCAL_INDEX`（ISA 167–171）：把索引元素累加
  `s += arr[i]` 的 `LOAD_LOCAL2; LOAD_LOCAL; GET_PROP; BINARY; STORE_LOCAL`
  （5 条、13 字节）融合成一条 7 字节指令，中间值不再入操作数栈。

  - 新增 `slots3` 操作数形态（目标 / 接收者 / 索引三个 u16 槽位），反汇编与
    解码同步支持。
  - 运行时逐项照搬展开形态的顺序：读三槽（TDZ）→ 属性读取（含 null 检查、
    私有 mangled 成员校验、getter）→ 算术（可能触发 valueOf）→ 目标槽的
    constant / fnNameBinding / tdz 检查 → 写回。
  - IR 各 pass 同步登记；新增 `accum-local-index-local.test.ts` 覆盖五种
    运算符、不融合形态、getter、ToString、异常顺序与 const/TDZ。

  基准（Node 26、新口径）：`array-sum` vmMs 97.7→64.0ms、输出 235→223 B；
  其余场景无回退。

- e540ca5: 新增 `aggregate: "module"`：同一文件的多个虚拟化目标合并成一个模块与一份运行时

  - 新增 `ir/relocate.ts`：把各目标（含嵌套闭包）的函数 id、用户绑定 id、临时绑定 id 与私有名 id 搬到互不重叠的编号空间，函数 id 连续且与函数表下标一致
  - 新增 `compileFunctionNodes()`：多目标一次编译，共享常量池与函数表；返回每个目标在函数表中的下标，包装器据此调用
  - `obfuscate` 新增 `aggregate` 选项（默认 `"function"`，行为不变）。设为 `"module"` 时 `createRuntime()` 只调用一次，产物里不再出现 N 份运行时实例与 N 次载荷解码
  - 聚合失败自动退回逐个编译，保证 `fallback: "native"` 仍按函数粒度回退，失败者的 `BYV101` 诊断也不会丢

- 8db9ef4: 新增 `CMP_*_LOCALS(_SHORT)`：把「两个槽位比较 + 为假跳转」融合成一条指令

  `for (…; i < n; …)` 与 `if (a === b)` 的条件原本编成三条指令、三次分发：

  ```
  LOAD_LOCAL2 a b      3 字节
  LT                   1 字节
  JUMP_IF_FALSE_SHORT  2 字节
  ```

  优化器现在把「块尾 `load-local2` + `binary <比较>` + `branch` 终结符」融合成一条
  `CMP_LT_LOCALS a b target`（4 字节、一次分发）。比较结果不再经过操作数栈，终结符
  退化为「比较为真」那一半的 `jump`；`then` 块紧随其后时连这条 `jump` 也省掉。

  - 8 个比较运算符（`< > <= >= === !== == !=`）各配短偏移与绝对跳转两种形态；
    短偏移越界时由 `build()` 的松弛逻辑升格，`Fixup` 因此新增 `opcodePos`——带前置
    操作数的指令不能再假设「opcode 就在操作数前一个字节」
  - 求值顺序逐项照搬：两侧槽位的 TDZ 检查在前，比较可能调用用户 `valueOf`，最后
    才按布尔结果跳转；`NaN` / 字符串比较 / 抛错时机与三段展开完全一致
  - `cmp-branch` 是一条**带出边**的指令，基本块后继不再只由终结符决定。后继统一由
    `ir/successors.ts` 给出，活跃性分析、不可达块消除、栈深度传播、未初始化读分析
    共用一份，避免某处漏掉这条出边而误删仍可达的块
  - 基准：`vmMs` 220 → ~185（相比本轮起点 489 累计 2.64×），`sum` 的循环体
    10 条指令 / 15 字节 → 5 条 / 13 字节；test262 全量与本机此前逐条一致

- 33b6513: 新增 `CMP_*_LOCAL_PROP_CONST(_SHORT)`（ISA 172–187）：把
  `for (let i = 0; i < arr.length; i++)` 的条件
  `LOAD_LOCAL2; GET_PROP_CONST; BINARY; branch`（4 次分发）融合成一条带出边的
  比较跳转指令，八个关系运算符各含短 / 长跳转形态。

  - 新增 `slots2-const-target-short` / `slots2-const-target` 操作数形态，反汇编与
    解码同步支持短跳升格。
  - 指令级出边统一登记到 `ir/successors.ts`，活跃性、不可达块消除、验证器共用
    同一定义，避免漏边导致仍可达的块被删。
  - 运行时照搬展开顺序：读两槽（TDZ）→ 属性读取（含 getter / 私有校验）→
    原生比较 → 为假跳转。新增 `cmp-local-prop-const.test.ts` 覆盖八运算符、
    不融合形态、getter / 字符串 / NaN / TDZ / 抛错时机。

  四条融合合计基准（Node 26、新口径 `createExecutor`、5000 轮）：
  `array-sum` 97.7→61.1ms、`string-concat` 54.3→40.3ms、
  `object-property-access` 17.5→16.3ms、`array-iteration` 230.6→223.7ms；
  其余场景无回退。Test262 17006/17006。

- f5ae983: 编译器自有 AST：语法支持范围有了唯一真源，不支持的语法在解析边界就报错

  - `frontend/ast/nodes.ts` 新增 CompilerAst 判别联合：字段名与 ESTree 一致，`type` 收窄为字面量，语句 / 表达式分派因此获得真类型收窄与 `default: assertNever` 穷尽检查（新增语法若忘了处理会先编译失败，而不是运行时抛 `unsupported expression`）
  - `frontend/ast/check.ts` 新增支持集合校验：`SUPPORTED_NODE_TYPES` 由联合类型穷尽推导，编译入口在解析器边界校验目标函数子树，命中不受支持的节点类型时抛出携带 `BYV105` 诊断的 `ByteveilError`，区间指向该节点，可用 `formatDiagnostics` 渲染出插入符
  - 行为变化：原先只在 IR builder 深处抛出的 `unsupported statement/expression`，现在提前到编译入口并带准确位置；`fallback: "native"` 下仍按 `BYV101` 回退原生
  - 新增对外导出：`SUPPORTED_NODE_TYPES`、`assertSupportedAst`、`findUnsupportedNode`、`asStatement` / `asExpression` / `asPattern` / `asFunction` 与主要节点类型
  - 不重建节点对象，按解析结果的引用校验，因此以节点为键的作用域分析查找不受影响

- bf12805: 新增 `for…of` 专用指令 `ITERATOR_OPEN` / `ITERATOR_NEXT`（ISA 188 / 189）：把
  循环头从「CALL next + IteratorResult 对象检查 + 读 done + 分支 + 读 value」
  十余条指令压到一条读两槽的 `ITERATOR_NEXT`。

  - `ITERATOR_OPEN`：完整实现 GetIterator 的三个抛错点（迭代器方法缺失 / 不可
    调用 / 返回值非对象），内建数组且 `Symbol.iterator` 未被篡改时压入内部快速
    迭代器，跳过迭代器对象分配与逐元素 `Reflect.apply`。
  - `ITERATOR_NEXT`：直接读循环前置块缓存的迭代器与 `next`（`next` 仍只读取一次，
    不会每轮触发 getter），按「先 value、后 done」压栈；`done` 为真时不读 `value`，
    与规范的求值顺序一致。
  - `IteratorClose` 语义不变：`break` / 异常仍走原有的 close 处理器；`next()`
    自身抛错与「结果非对象」不关闭迭代器。
  - 新增 `slots2` 操作数形态（两条 u16 槽位），反汇编与解码同步支持。
  - 新增 `for-of-iterator.test.ts`：数组 / 字符串 / Map / Set、迭代中改变长度、
    `next` getter 只触发一次、`done` 与 `value` 求值顺序、非对象结果、不可迭代值、
    `break` 触发 `return()`、篡改 `Array.prototype[Symbol.iterator]` 回退、
    稀疏数组、嵌套循环与闭包捕获。

  基准（Node 26、`createExecutor` 复用执行器、5000 轮）：`array-iteration`
  227.4 → 68.1ms（**3.3×**），产物 449 → 265 B；其余十一个场景无回退
  （最大波动 1.03×，均在容差内）。Test262 17006/17006，mismatch=0。

- 2f9b333: 新增 `PAUSE` 指令（逻辑编号 190）：生成器 body 起点改为显式指令，去掉帧上的 `pauseAt` 偏移。

  原实现靠帧上的 `pauseAt` 字段实现「创建生成器对象时只执行 prologue」：`pushFrame`
  之后由外部赋 `frames[0].pauseAt = codeOffset + bodyOffset`，主循环**每一轮**都要
  比较 `frame.pauseAt !== undefined && r.pos === frame.pauseAt`。它有两个问题：同步
  函数每步都白付一次字段加载 + 比较；帧对象出现两种 shape（普通帧没有该字段，生成器
  首帧由外部追加）。

  现在编译器在 `prologue-end`（生成器 body 起点）发射一条 `PAUSE`，运行时在该 case
  直接挂起，`bodyOffset` 改为指向 `PAUSE` 之后；`VMFrame.pauseAt`、两处外部赋值、
  主循环的比较全部删除。

  性能：**未测出稳定差异**（独立进程、新旧 dist 交替各 3 轮：`nested-loop` 759.9 →
  709.0 ms、`recursive-fib` 700.8 → 684.0 ms、`closure-capture` 262.0 → 260.5 ms，
  均在抖动内）。保留理由是结构：暂停语义由指令表达，帧少一个可选字段，生成器创建
  路径少两次外部赋值。

  同时记录三条证伪（DESIGN §11.2.9）：

  - `stPush` / `stPop` / `readU8` 早已被 Maglev 内联（`--trace-turbo-inlining` 可见），
    它们的占比是写入与边界检查本身，手工展开调用点没有收益。
  - 给帧加 `cells` 字段（`frame.cells[slot]` 取代 `frame.environment.cells[slot]`，
    113 处）在噪声内：省一次属性加载 ≈ 多一个帧字段。
  - Cell 单态化（`pushFrame` 与 `REFRESH_BINDING` 用同一套 5 字段字面量）是负收益：
    每槽多 3 次字段写的代价高于多态访问，调用密集场景一致偏慢 1–3%。

  以及一条测量教训：同进程 import 两份 dist 交替跑会互相干扰 IC 与优化预算（`matMul`
  上给出过 −18% 的假象，独立进程复测只剩 −7%）；小幅改动只能用「独立进程 + 每轮多
  采样 + min + 多轮看方向」判断。

- 11b8c2b: 新增 `GET_PROP_LOCAL_CONST`（ISA 166）：把 `obj.a` 的 `LOAD_LOCAL obj;
GET_PROP_CONST a`（6 字节、两次分发）融合成一条 5 字节指令，接收者不再绕
  操作数栈。

  - 优化器把块内 `load-local a; get-property-const key` 融合为
    `get-property-local-const`。
  - 运行时逐项照搬展开形态的顺序：读槽（TDZ）→ null/undefined 检查 → 私有
    mangled 成员校验 → `Reflect.get(obj, key, obj)`（receiver 保留原始值）。
  - IR 各 pass 与字节码后端同步登记；新增 `get-prop-local-const.test.ts` 覆盖
    不融合形态、getter、原始值、原型链、私有字段与 TDZ。

  基准（Node 26、新口径）：`object-property-access` 输出 212→208 B，
  vmMs 17.5→16.3ms；其余场景无回退。

- 4e6daeb: feat(core)：新增 INC_LOCAL / DEC_LOCAL，融合结果被丢弃的 `x++` / `x--`

  `for (let i = 0; i < n; i++)` 的更新表达式原先编成四条指令
  （`LOAD_LOCAL; TO_NUMERIC; INC_NUMERIC; STORE_LOCAL`，8 字节、四次分发），
  而这条链的值本来就被语句丢掉了。优化器现在把
  `load-local b; to-numeric; update-numeric d; store-local b`（同槽）融合成一条
  `INC_LOCAL` / `DEC_LOCAL`（2 字节、一次分发）。

  - 语义逐项照搬原四条指令：读时 TDZ 检查在前，`ToNumeric` 可能抛错，落槽时的
    常量 / NFE 检查在后。检查顺序换了就会改变抛错时机，例如常量被赋值的
    `TypeError` 必须在 `ToNumeric` 之后才抛。
  - 只融合**值被丢弃**的形态：`const y = x++`、`return [x++, x]` 里 `dup` 还在栈上，
    不匹配该模式，因此不会融合。
  - 因 `CSE` 结论一致，`inc-local` 也进入了 `slots.ts` 的读写集合（读改写同槽），
    避免槽位复用把仍被读取的临时槽回收。

  实测（`benchmarks/bench.mjs`，`sum(1000)` × 2000 次）：`vmMs` 298 → 220，
  `sum` 的载荷 214 B → 206 B。连同上一版的循环绑定刷新优化，本轮的累计效果是
  `vmMs` 489 → 220（**2.22×**）、载荷 218 B → 206 B。

  - 新增 `update-local-fusion.test.ts`：IR 层验证「语句位置融合、值被使用时不合」，
    并用差分测试覆盖 ToNumeric（字符串 / NaN / BigInt / 用户 `valueOf`）、
    常量赋值抛 `TypeError`、TDZ、闭包捕获与自增混用、`while (n--)`
  - ISA 编号在末尾追加（136 / 137），`isa-format` 快照随之更新；分发不变量、
    Test262 `statements/for` 2188、`for-of` 659、`for-in` 62、`block-scope` 45、
    `postfix-/prefix-increment/decrement` 全部 mismatch=0

### Patch Changes

- 40ca7ac: 内部数组不再用 `setPrototypeOf([], null)` 切断原型链，改用截断原型链的 `Array` 子类。

  操作数栈、槽位数组（cells）、帧数组原先都是零原型数组，目的是让下标写入不沿原型链
  撞上用户装在 `Array.prototype` 上的只读数字属性（Test262 有这类用例）。但 V8 在把数组
  原型改成非 `Array.prototype` 时会**把元素规范化成字典模式**，此后每次下标读写都走哈希
  表（实测 2 ns → 17 ns）——而这些数组恰好是每帧新建、每次压栈/填参都写的对象，
  代价直接落在每次函数调用上。

  现在用 `class BareArray extends Array` 并把 `BareArray.prototype` 的原型设为 `null`：
  实例元素保持快速模式，原型链上同样没有任何数字属性，也不继承数组方法（调用点只用
  下标与 `length`）。另外给它一个指向 `Array` 的 `Symbol.species`，避免 `slice` 之类的
  派生数组操作产出没有数组方法的裸数组。

  - 覆盖操作数栈、`pushFrame` 的 cells、`REFRESH_BINDING` / `arguments` 映射的复制、
    `stTakeTop` 的大参数分支、以及三处帧数组创建。

  基准（Node 26、`createExecutor` 复用执行器、5000 轮）：`recursive-fib`
  1687 → 673 ms（**2.5×**）、`deep-recursion` 300 → 128 ms（2.3×）、`closure-capture`
  496 → 343 ms、`conditional-branch` 7.7 → 4.2 ms、`logical-ops` 10.3 → 5.2 ms；
  基准总计 `slowdown` 10.87× → **6.77×**。Test262 17006/17006，mismatch=0。

- 23200c9: 调用路径微优化：实参数组改用数组字面量取值，闭包环境记录只在入口函数上写入。

  `stTakeTop` 原先对每次 `CALL` 的 `argv` 都做 `new Array(n)` + `setPrototypeOf(null)`

  - 逐槽写入（HOLEY 元素 + 改原型）。参数个数 ≤ 4 时改为按个数写数组字面量：字面量的
    索引由引擎按 `CreateDataProperty` 安装，不经过 `[[Set]]`，因此既不需要零原型来躲开
    `Array.prototype` 上的数字 setter（Test262 有这类用例），又能保持 PACKED 元素。

  > 4 个参数维持原路径。

  `MAKE_CLOSURE` 里的 `funcEnvByFid[fid] = frame.environment` 原先每个闭包创建都写一次
  数字键，而这张表只服务模块入口函数（`fid 0`）按名字的全局解析（`nameToFunc` 只注册
  入口函数），改为只对 `fid === 0` 写。

  - 已证伪：`CALL` 惰性拷贝实参（`栈 + 起始下标` 交给帧，真读 `arguments` 时才落成
    数组）。给 dist 打补丁跳过整个 `argv` 构造只再快约 1%（噪声内），说明小数组分配
    已接近免费，不值得为此增加两个帧字段与取值辅助函数，见 DESIGN §11.2.3。
  - 新增 `arguments` 测试覆盖 4 / 5 个实参的两条取值路径与 rest 参数。

  基准（Node 26、`createExecutor` 复用执行器、5000 轮）：`closure-capture`
  622 → 503 ms（**−19%**，其中字面量取值 −15%、环境写入收敛 −5%）；
  `recursive-fib` 2021 → 1670 ms，其余场景在噪声内。Test262 17006/17006，mismatch=0。

- 8f4efb9: `CALL` / `RETURN` 内联进主循环，属性读取改用键控读取（去掉 `Reflect.get` 包装）。

  `OP_HANDLERS` 的兜底分支是 `handler(vm)`——一个调用点服务一百来个处理器，对 V8 是
  完全多态的间接调用，无法内联，且每次都要写回 `vm.frame` / `vm.r` / `vm.frames` /
  `vm.returnValue`。`CALL` 与 `RETURN` 在递归场景里占指令数的一半以上，把这两个 case
  搬进主 switch 并从处理器表删除（`scripts/check-dispatch.mjs` 守护不重复登记）：

  - `recursive-fib` fib(12)×3000：318–334 → 298–316 ms
  - `deep-recursion` countdown(80)×8000：164–184 → 149–168 ms
  - 其余场景在噪声内（`matMul` 219–224 → 220–223 ms）

  `GET_PROP` / `GET_PROP_CONST` / `GET_PROP_LOCAL_CONST` 原先用
  `Reflect.get(Object(base), key, base)` 取属性。语义上没错（非对象基对象先 ToObject、
  以原始值为 receiver），但 `Reflect.get` 是通用内建调用，V8 优化不出单态键控读取；
  而 `base[key]` 的语义与之逐位等价：

  - `array-sum`（`s += arr[i]`）20000 轮：209–215 → **125–137 ms（−38%）**
  - `object-property-access` 30 万轮：428–430 → 386–416 ms
  - `closure-capture` 8000 轮：479–538 → 434–452 ms

  `SET_PROP` 不改：`Reflect.set` 的布尔返回用于严格模式判定，赋值表达式在不可写属性上
  直接抛 TypeError，两者语义不同。

  顺带记录三个证伪结论（DESIGN §11.2.7）：把操作数解码摊进主循环（两百多个 call site
  的局部 `pos` + 边界写回，只换整体 ~3%）、`readOperand` 直读（变慢）、操作数栈预分配
  容量（变慢 ~8%）。

- 083ee29: fix(core)：常量传播在前向不动点里把「未算出」当成空集，循环体内的常量永远传不进去

  循环头的输入是预头块与回边输出的交集。首轮里回边还没算过，把它的输出当空集
  参与交集，循环头就永远收敛到「什么都不知道」——`for (…) { s += K * K }` 里的
  `K` 折不掉。

  - 未算出的前驱输出改为不参与合并（`undefined`），不动点因此能跨过回边
  - 折叠下沉到数据流内部：`A * B + A + B` 这类折叠链的中间结果必须在本 pass 内
    变成「已知常量」，否则后续读取不会被替换，链子只能停在第一层
  - 替换改成「能省字节才换」：`load-local` 与 `push-const` 同为 2 字节，
    单边常量替换会让 `add-locals`（3 字节）退化成 `load-local` + `add-const`（4 字节）
  - 折叠实现独立到 `ir/fold.ts`，窥孔融合与数据流共用一份，避免语义漂移

- 3adcbe5: 中端常量传播：编译期已知取值直接折进指令，并清掉没人读的临时存储

  - IR 定型后做一次前向数据流分析，跨基本块把「编译期可确定」的绑定折成常量；被闭包捕获、可被 `store-up` 改写的绑定不参与，`mark-const` 与函数名绑定也排除在外
  - 顺带删除从未被读取的临时 `store-local` / `copy-local`，减少无用压栈
  - 例：`function f(a){ const A=7,B=11; return a*A+B*B+A*B; }` 指令 13 → 12，代码 28 → 25 字节，并融合出 `binary-const`
  - 只影响 IR 与生成的字节码，容器格式与运行时无变化；Test262 全量 17006/17006 保持通过

- 4edf49a: 新增可重复调用的执行器入口，并补齐候选处理的诊断

  - `createExecutor(module, options)`：模块只序列化、只解码一次，之后复用同一个运行时实例，适合基准测试与批量求值；`executeFunction` 行为不变（每次调用都是干净状态，避免 VM 全局词法绑定在调用间残留）
  - 基准脚本改用执行器，测的是 VM 执行成本而不是「序列化 + 建运行时」
  - 候选函数嵌套在另一个已虚拟化的函数体内时不再静默跳过，改为给出 `BYV104` 诊断，说明它已随外层一并受保护
  - `info()` 诊断支持可选的位置范围，与前两个级别保持一致

- 040227d: 修复 `if` 分支体内再开基本块时后续语句被截断的问题

  - `if (cond) { const { x } = obj; ... }`、分支体内嵌套 `if`、循环或 `try` 之后，分支体末尾的块现在会正常接回汇合块，不再悬空在 `unreachable` 上
  - 此前分支体内部一旦开新块（解构声明、嵌套条件、循环），分支体剩余语句与 `if` 之后的代码都不会执行，函数直接返回 `undefined`

- f3f5a03: 函数句柄构造改为「创建即正确」：不再用 `Object.defineProperty` 写 `name` / `length`。

  `length` 与 `name` 都是**不可写**的自有属性，重定义会走 V8 的慢路径，并把函数对象
  的 map 推成字典模式——之后每个字段写入与读取都变贵。现在包装器用「计算键」定义属性，
  由引擎在属性定义时按属性名做 `SetFunctionName`、按形参个数写 `length`；方法简写还
  天然没有 `[[Construct]]` 与自有 `prototype`。形参个数 0–4 直接查工厂表，>4 时只补
  一次 `length`。

  - 包装器的形参表只为 `length` 服务：实参始终整包 `arguments` 转发，多传的参数不丢。
  - 描述符与原生逐位一致（`writable: false`、`enumerable: false`、`configurable: true`），
    新增 `function-handle-shape.test.ts` 对十种形态做严格/原生差分（6 参回落、计算键名、
    空名、生成器自有 `prototype`、`bind` 后 `length` 递减、`caller` / `arguments` 无自有属性）。
  - 顺带把四个 flags 标记改为一次读取后按位判断（原来每个分支都重新查 `module.functions`
    并调用 `isGenerator` / `isAsync`），并删除两个从未被读取的重复字段
    （`__functionId` / `__environment`）。

  基准（Node 26、`createExecutor` 复用执行器、5000 轮）：`closure-capture`
  770 → 614 ms（**−20%**）；`object-property-access` 14.9 → 9.0 ms、
  `conditional-branch` 10.9 → 8.0 ms、`recursive-fib` 2179 → 2021 ms，
  其余场景无回退。Test262 17006/17006，mismatch=0。

- 024ba37: 指令表成为「某个 opcode 的实现在哪」的唯一真源，分发一致性改由脚本守护

  - `OpcodeInfo` 新增 `owner` 标注（`core` / `resources` / `delegation` / `classes` / `iterators` / `methods`），`features.ts` 的特性 opcode 清单改由 `featureOpcodes()` 派生，删掉三处并列维护的硬编码列表
  - `using` / `yield*` 的处理器虽在独立特性模块里，但属于语言控制流、任何运行时都必须带上，现在显式标注为 `resources` / `delegation`，不再混在「可选特性」里
  - `scripts/check-dispatch.mjs` 从「内联与表驱动不相交」扩展为四项不变量：两者互斥、并集覆盖全部指令、内联编号必须是合法 opcode、处理器实际所在位置必须与归属标注一致（含特性目录）
  - 新增 `isa-format` 快照测试，把「编号 → 名称 / 操作数种类 / 归属」钉成字节码格式契约，改号会在评审里显式暴露

- 762b2a4: perf(core)：不为未被闭包捕获的循环变量发射 REFRESH_BINDING

  `for (let i …)` / `for (const x of …)` 每轮迭代都会换一枚新 Cell，唯一的目的是让
  **此前创建的闭包**各自捕获本轮的值。没有嵌套函数引用该绑定时，槽位身份不可观察，
  这次刷新纯属浪费——而它的运行时实现要复制整张 cells 数组再新建一枚 Cell，是循环
  热路径上最贵的一条指令。

  实测（`benchmarks/bench.mjs`，`sum(1000)` × 2000 次）：该指令占执行时间的约 25%，
  删掉后 VM 相对原生的耗时比从 **376× 降到 186×**（约 2×），`sum` 的字节码同时
  从 218 B 减到 214 B。

  - 编译器按 `binding.captured` 过滤：被捕获的绑定仍然逐轮刷新，语义不变
  - 新增 `loop-binding-refresh.test.ts`：同时守住「该省的要省」（未捕获时不发射）
    与「该留的必须留」（捕获时按迭代取值，含解构目标、循环体内改写、嵌套循环）
  - Test262 `statements/for` 2188 例、`statements/for-of` 659 例、`statements/for-in`
    62 例全部通过

  顺带记录两条**否定结论**（DESIGN §8.5 / §11.4、ROADMAP §8.3）：

  - 把 27 个热门表驱动 opcode 搬进主循环 `switch` 实测**慢 5–8%**，`switch` 变大后
    指令缓存与跳转表密度反而变差；「内联越多越快」不成立。
  - 局部值编号（CSE/GVN）在本 ISA 上恒为负收益：栈式编码下暂存一个值要付
    `dup` + `store-local`（3 字节），而重算一条 `mul-locals` 只有 3 字节，
    少于 4 次复用不可能省字节。SSA 化之后也一样，所以不以 CSE 为理由做 SSA。

- 0f3e737: 修复循环体块内 let/const 被闭包捕获时的语义错误

  - `for` / `while` / `do-while` 循环体内用 `let` / `const` 声明并被闭包捕获的变量，此前所有迭代共享同一个 Cell，闭包拿到的都是最后一轮的值
  - 现在每次进入循环体块时为这些绑定换一枚新 Cell，闭包按 ECMAScript 块作用域语义捕获各自那一轮的值
  - 未被闭包捕获的绑定不受影响，不增加额外的运行时开销

- 77db231: 新增 DIV_LOCALS 与 MOD_LOCALS 局部融合指令，减少除法与取模热路径的解释开销。

  - IR 优化器可把 `load-local a; load-local b; binary /` 与 `%` 融合为单条指令
  - 解释器与编译器同步支持新指令
  - 保持所有差分测试与 Test262 基线通过

- 946ec34: 临时槽位复用：大函数不再因槽位膨胀触发字节码位宽升级

  - IR 定型后做一次活跃变量分析，把不会同时活跃的临时绑定折叠到同一个本地槽位；用户绑定（含闭包可访问的外层绑定）槽位保持不变
  - 实测 63 条 `const t = [...a, b]` 语句：本地槽位 258 → 72，操作数宽度保持 1 字节，容器体积 4724 → 3397 字节（约 -28%）；语句更多时收益同比例保持
  - 仅收缩 `locals` 数组并改写槽位操作数，字节码格式与运行时均无变化

- 6bf604f: refactor(core)：按 AST 类别拆分 IR builder 与作用域分析

  两个单体文件（`ir/builder.ts` 4973 行、`analysis/scope.ts` 2230 行）按职责切分到
  子目录，入口文件只保留构造函数 / 入口方法与对外类型视图。

  - 各层用继承链串起来，跨层的「向上调用」在基类末尾声明成 `abstract`
  - 契约清单只收录真正被上层调用的方法（builder 9 个、scope 5 个），
    实现层漏写或签名漂移在编译期报错
  - 纯机械搬运，行为不变：test262 与拆分前逐条一致

- a38f59b: 降低每次顶层调用的固定开销：实参复制走数组字面量、顶层 callee 句柄复用、特性上下文惰性创建。

  按场景单独剖析（而不是看全场景聚合）后，一条只有 3 条指令的函数每次 `call` 要花
  1.7 µs，其中 `step` 只占 6.8%：GC 26.4%、`createExecState` 16.6%、
  `CTOR_WRAPPERS` 11.2%、`pushFrame` 6.1%。三处改动：

  - `copyArgs` 对 ≤4 个实参改用数组字面量。原先一律 `Object.defineProperty` 逐槽
    建索引（为了不被 `Object.prototype` 上的数字 setter 拦截），单次复制约 150 ns；
    数组字面量的索引由引擎按 CreateDataProperty 安装，同样不经 `[[Set]]`。
  - 顶层 callee 句柄按 fid 缓存（`Runtime.getTopHandle`），不再每次 `makeFunction`
    建一个带闭包 + 6 次属性写的函数对象。顶层句柄没有环境 / home / brand，缓存也让
    `arguments.callee` 的对象身份跨调用稳定（与原生一致）。
  - `ExecState.featureCtx`（含 `suspend` 闭包与一对访问器）改为首次分发到特性 Opcode
    或恢复钩子时才创建；热路径写成 `vm.featureCtx ?? createFeatureCtx(vm)`——把
    「是否已建」判断关进函数里调用会让 `for-of` 场景稳定慢 15%。

  顺带删掉 `Runtime.funcEnvByFid`：上一轮把写入限制成只对 fid 0 写，而唯一读取点只对
  非 0 fid 读，它已是纯死状态（`fid 0` 本来就取 `undefined`），行为不变。

  微基准（复用执行器、20 万轮、ns/次）：`object-property-access` 1607 → 527、
  `conditional-branch` 1827 → 552、`logical-ops` 1813 → 385、`closure-capture`
  3391 → 1309、`deep-recursion` 7065 → 4821、`recursive-fib` 143206 → 106303。

  `bench-suite`（min-of-5、新旧 dist 交替）：`string-concat` 238–243 → 170–198 ms、
  `recursive-fib` 724–799 → 584–587 ms、`closure-capture` 154–155 → 115–117 ms、
  `array-sum` 28.7–30.6 → 24.7–24.8 ms、`countdown(80)` 27.6–28.2 → 24.9–25.0 ms；
  `nested-loop` / `array-iteration` 在噪声内。详见 DESIGN §11.2.8。

  新增 `test/top-level-call.test.ts`：实参复制不触发 `Object.prototype` 上的数字
  setter（这条用例当场抓到缓存容器必须用裸数组），以及 `arguments.callee` 上的用户
  标记跨调用可见。

## 0.2.0

### Minor Changes

- 171308e: 不再支持 `eval` 与 `Function` 构造器（不兼容变更）

  - 引用 `eval`（直接或间接）或调用 / 构造 `Function` 的函数不再虚拟化：默认直接报错，`fallback: "native"` 时保留原生实现并给出 `BYV101` 诊断
  - 编译期新增 `DynamicCodeError`（`BYV103`）并对外导出，携带触发拒绝的源码偏移，便于集成方区分「不支持的动态代码」与其它编译失败
  - `findVirtualizationCandidates` 的候选报告同样把这类函数标为不可虚拟化，不必等到编译才暴露原因
  - 运行期动态取得的 `eval` / `Function`（如 `globalThis["ev" + "al"]`）由 VM 调用守卫抛 `EvalError`；`Reflect.apply`、`Function.prototype.call` 这类绕过身份检查的反射路径不在保证内
  - 删除字符串字面量直接 eval 的编译期内联，以及随之失去意义的字节码指令 `EVAL_ENTER` / `DECLARE_EVAL_GLOBAL_VAR` 与运行时状态（eval 作用域编号、模板缓存按执行实例隔离、eval 引入的全局 var 名表、严格 eval 的独立变量环境）
  - 删除仅供内联 eval 使用的 `ParseOptions.checkPrivateFields`

  原因：完整的 `eval` 需要运行时可变环境记录（调用时新增绑定，并被此前创建的闭包动态看到），与「扁平 Cell 数组 + 静态绑定解析」的编译模型冲突。此前只内联参数为字符串字面量的直接 eval，其余形态交给宿主后既看不到 VM 局部变量（语义错误），又让代码以原生方式运行（绕过保护）。现在整体拒绝，边界更可预测。

### Patch Changes

- e2ad667: fix(core): 简单成员赋值的属性键转换推迟到 PutValue

  `base[expr] = value` 此前在求值 LHS 时就做 base 空值检查与 ToPropertyKey，
  导致 `base = null` 或键对象 `toString` 抛错时，RHS 尚未求值就报错，与规范
  （AssignmentExpression → PutValue 才执行 ToObject / ToPropertyKey）不符。
  简单赋值改为只求值键表达式并保留原始值，由 set-property 在 RHS 求值后
  完成转换；复合赋值 / 逻辑赋值 / 更新表达式仍复用 prepare-ref-key。

- 03f5919: `for await...of` 遇到只有 `Symbol.iterator` 的对象时，改为按规范包装 AsyncFromSyncIterator：
  `next()` 返回 Promise，并在包装层解包 `IteratorResult.value`，使 constructor 读取与微任务节拍与原生一致。
- d81a999: 异步任务泵改为「一个泵一个 Promise」，await 的微任务与 Promise 观察次数与原生一致

  - 旧实现每轮唤醒都新建一个 idle promise 再用 `await` 等待，收尾再用 `.finally`：
    `await` 会走 PromiseResolve、`.finally` 会走 SpeciesConstructor，两者都读
    `constructor`。用户改写 `Promise.prototype.constructor`（或在 await 前后统计
    微任务）时，能观察到原生没有的额外读取与额外一个微任务
  - 现在泵在启动时建一个 promise，全部任务结束时一次性 resolve，不再有每轮唤醒的
    promise 分配，也不再需要 `.finally` 收尾
  - 修复后 `await 42`、`await {…}`、`await somePromise` 的 constructor 读取次数与
    then 调用次数与原生完全一致（此前分别多 3 / 3 / 4 次读取，且会原地调用一次
    then 走 thenable 路径）
  - Test262：for-await-of 的 ticks/constructor 用例 3 例中 2 例转为通过，
    pass 17067 → 17069，无新增失败

- 9c4b088: 修公共实例字段初始化的语义：字段声明改用 `CreateDataPropertyOrThrow`（DefineField）定义自有属性，不再走 `[[Set]]`。父类原型上的同名 setter 不会被触发，`__proto__` 字段也建成普通自有属性而不再改写实例原型。
- 3f3acad: refactor(core): yield* 委托状态机拆为独立 delegation 特性

  委托状态机从解释器根目录迁入 features/delegation/，作为自包含的
  RuntimeFeature：op 74 由特性 handler 处理，恢复钩子经 resumeSites 查表调用，
  通过统一的 ctx.suspend / ctx.resumeState 挂起协议与核心交互。核心解释器
  不再认识 yield* 的续点与委托槽位。

- 393ccab: 修复 `delete super[expr]` 在 this 未初始化时的求值顺序

  派生构造器里 `super()` 之前执行 `delete super[expr]` 时，规范要求先取 this
  绑定并抛 `ReferenceError`，不再求值键表达式。此前先求值键表达式，会触发本应
  被跳过的副作用（例如 `super()` 调用）。

- ffc101b: 修复复合赋值与自增自减对计算属性键重复做 ToPropertyKey 的问题

  - `base[prop] += value`、`base[prop] &&= value`、`base[prop]++` 等读写同一引用的场景，现在先按规范顺序检查 base 是否为空，再把键转成 property key 并缓存，读取与写回复用同一个键，带 `toString` 副作用的键只转换一次
  - 新增 PREPARE_REF_KEY 指令承载上述检查与转换，避免把类型转换提前到 base 检查之前而改变抛错顺序
  - test262 语法层中相关用例全部通过；宿主 Node 尚未实现该规范语义时，VM 的正确行为不再被原生失败掩盖

- 15e520d: 修复 test262 暴露的异步生成器与 for 循环 let 绑定语义缺口

  - 异步生成器的 yield* 优先使用 Symbol.asyncIterator 协议，缺失时才回退到 Symbol.iterator，修复多条 async-gen-method 用例失败
  - 同步入口 spawn 的 async 任务自动启动任务调度泵，避免 for-await-of 用例因 async test timed out 失败
  - for (let/const i = ...) 的循环变量每轮迭代生成独立绑定，闭包捕获本轮值而非共享变量
  - 异步生成器完整实现 yield* 委托协议：AsyncFromSyncIterator（值先 await、done 先于 value 读取）、async 迭代器的 await 与 throw/return 委托、AsyncIteratorClose，以及 next/return/throw 请求串行队列
  - 异步生成器的 yield 值按 AsyncGeneratorYield 语义先 await；`.return(v)` 的值先 await（AsyncGeneratorAwaitReturn）；async 函数的 `return expr` 隐含 Await
  - `arguments = v` 与解构赋值中的 arguments 目标解析到隐藏 @arguments 绑定（此前被当作隐式全局写入而静默丢弃）
  - for await-of 不再对异步迭代器交出的 value 重复 await（只有同步回退路径按 AsyncFromSyncIterator 语义补一次），每轮迭代少一个 microtask，tick 顺序与原生一致
  - Await 改用内建路径：不读取可被改写的 `then`（实例自有或原型），并保留一次 PromiseResolve 的 constructor 查找；constructor / species getter 抛错按规范同步转入 async 函数体内的 catch
  - 异步生成器的请求队列在 settle 的同一个微任务里继续推进（AsyncGeneratorResumeNext），挂起期间到达的 next/return 不再晚一个 tick
  - async 生成器 yield* 在内层没有 return 方法时先把收到的 return 值 await 一次
  - IsConstructor 改用「代理目标 + construct 陷阱」判定，不再读取 `prototype`（`class X extends Base` 不再多余触发 prototype getter）
  - 生成器函数句柄改用「方法简写」创建，天然没有 [[Construct]]：`class X extends genFn {}`、`genFn.bind() {}` 之后再用作构造目标都按原生抛 TypeError
  - 静态私有字段的接收者必须是声明类本身：经 Proxy（外部 handler 下 CLASS_META 查不到）访问时不再放行
  - 命名类的内部类名绑定在整段类定义求值期间处于 TDZ：heritage 中的同名标识符解析到该绑定（`class x extends x {}` 抛 ReferenceError），heritage 里创建的闭包也在初始化后读到类句柄
  - 函数句柄标记改为自有属性判定（`Object.hasOwn`）：以句柄为原型的普通对象不再被误判为 VM 句柄，`new F()` 且 `F.prototype = 函数` 的实例调用时按原生抛 TypeError
  - 全局代码的 var / 函数绑定读取改走全局对象属性（与写入保持同一存储）：`this.x = 1; var x;` 之后标识符不再读到环境 Cell 里的 undefined；严格模式下 `x = (delete globalThis.x, 1)` 在 PutValue 阶段重新检查存在性并抛 ReferenceError
  - DECLARE_GLOBAL_VAR 不再抹掉已存在的属性值：对 contextified 宿主全局做部分 defineProperty 会把 `eval` 之类内建定义成 undefined，现在按原描述符完整重建，缺失时按宿主词法环境播种
  - super 的基对象与构造器改为每次现算（GetSuperBase / GetSuperConstructor）：`Object.setPrototypeOf(C, X)` 之后 `super()` 与 `super.x` 立刻跟随新原型，对象字面量方法仍按接收者取原型（品牌不是所属对象时退回 home）
  - `super.x = v` 在基对象为 null/undefined 时按 ToObject 语义抛 TypeError
  - 二次 `super()` 改为父构造器确实执行、再抛 ReferenceError（BindThisValue 在构造之后失败），错误可被派生构造器体内的 try/catch 捕获；派生构造器与捕获其环境的箭头闭包共享 [[thisBindingStatus]] 盒子，箭头逃逸后调用 `super()` 也能正确判定 this 是否已绑定
  - 只有 super() 压入的父构造器帧返回时才标记 this 已绑定：派生构造器体内任意函数（如 for-of 的 next()）返回不再把 this 误判为已绑定
  - 异常展开到处理器入口时清空操作数栈：表达式求值中途抛错残留的操作数不再被后续 return 当成返回值（严格模式下 `try { f(1, boom()) } catch {}` 曾让函数返回 `1`）
  - NamedEvaluation 为匿名类表达式推断的名字提前到类定义阶段：静态字段 / 静态块求值时 `this.name` 已经是推断名（`var C = class { static f = this.name }`）
  - 括号包裹的赋值目标不做命名推断：`(fn) = function(){}` 的函数名为空串（括号覆盖语法不是 IdentifierReference）
  - 对象字面量的方法 / 访问器标记为拥有 home 对象：方法体里的箭头闭包可以合法使用 `super.x`（基对象按接收者原型动态解析）
  - 对象 rest 改为真正的 CopyDataProperties：先 [[OwnPropertyKeys]] 再按顺序只对未被排除的键取 [[GetOwnProperty]]（被排除键不再触发 Proxy 的 gopd / Get，顺序也不再被排除集打乱）

- 1c7488c: fix(core): 修正 using / await using 的释放时机与 realm 内建

  - `await using` 的 Dispose 对 async-dispose 提示即使资源为空也要执行
    `Await(undefined)`，此前直接跳过导致后续语句仍留在同一 microtask；
  - `for (using x of ...)` 现在每轮迭代创建独立绑定并单独释放，不再共用一个槽位、
    也不会拖到循环结束才释放；
  - 补齐独立 realm 缺失的 `Symbol.dispose` / `Symbol.asyncDispose` 与
    `SuppressedError`，`using` 的释放协议在 `vm.createContext` 等新 realm 中可用；
  - 只有 `default`（或空）的 `switch` 补上入口跳转，此前整段 switch 及其后续
    语句会被判为不可达而丢失；
  - 严格模式对未声明标识符赋值按规范在 LHS 求值时就确定可解析性：未解析引用
    即使右值创建了同名属性也必须抛 ReferenceError。

- 218f847: 修复编译代码对 realm 全局词法绑定（宿主脚本声明的顶层 `let` / `const`）的写入

  - 严格模式下给这类绑定赋值不再误报 `ReferenceError`
  - 赋值写入 realm 的全局词法绑定，不再新建同名全局属性
  - 常量绑定赋值按规范抛 `TypeError`

- 393ccab: 修复全局 `var` 声明被原型链同名属性拦截的问题

  全局 var 绑定此前用 `in` 判断属性是否存在，`Object.prototype` 上继承来的
  `__proto__`、`toString` 等名字会被误判为已存在，导致不创建自有属性。现在按
  规范用自有属性判断（`HasOwnProperty`），`var __proto__ = 2` 等声明会正常
  创建全局数据属性。

- a4cdf2f: 修复严格入口的 `this` 绑定与 for 头部 var 提升

  - 生成调用包装器时，若目标函数是严格代码，包装器函数体也加 `"use strict"`，
    避免 `this` 在进入运行时前被替换成全局对象（`.call(undefined)` 现在保持
    undefined，符合模块顶层语义）。
  - 分析器把 `for` / `for-in` / `for-of` 头部的 `var` 也提升到函数作用域。
    此前循环前的同名引用会被当作未声明标识符，`globalCode: false` 时直接抛
    ReferenceError。

- 5080575: refactor(core): 运行时特性改为自包含模块，恢复逻辑按 site 查表分派

  每个可选特性（classes / iterators / methods）现在是一个 RuntimeFeature：
  opcode 处理器与可选的挂起恢复钩子同处一个目录，核心解释器只按表分派，
  不再认识具体特性的恢复语义。私有成员实现（private.ts / class.ts）迁入
  classes/，AsyncFromSyncIterator 迁入 iterators/，ASYNC_FROM_SYNC 处理器
  归位到 iterators 特性。旧的子路径导出保持兼容门面。

- 4fb5c3f: 修复私有成员的两个不可扩展边界

  - 新增 `init-priv-static` 指令：类定义时安装静态私有字段，显式把类对象压栈。
    静态字段初始化器里 `Object.preventExtensions(类)` 之后再写私有字段，现在按
    PrivateFieldAdd 抛 TypeError（此前运行帧拿不到类对象，检查被跳过）。
  - 私有方法 / 访问器的品牌安装（`addBrand`）在对象不可扩展时抛 TypeError，
    覆盖实例与静态两侧（结果按品牌对象缓存，避免每次构造枚举键）。
  - 派生类构造器返回外部对象（return override）时，实例可能不在声明类原型链上。
    读取私有方法 / 访问器改为回退到帧品牌定位声明位置，仍要求接收者持有该品牌。

- 1c868f7: 精简解释器实现，受保护产物的内嵌运行时更小（未压缩文本约 −10 KB）

  - 执行循环合并为单一实现：`run` / `runSync` 曾各自维护一份逐字重复的 Opcode
    分发代码，靠脚本改写源码维持同步；现在挂起语义只表达一次，同步入口复用同一
    份循环体，两份实现漂移的可能性消失
  - `yield*` 的跨挂起状态机独立成模块，解释器只保留分发与帧管理
  - 删除 21 个运行时不执行的 Opcode 处理器（被主循环遮蔽的死代码），并新增守护
    检查防止再次出现
  - 生成产物更小：内嵌运行时未压缩文本由 142,030 B 降至 131,800 B，minified 约
    −1.7 KB；gzip 后基本持平
  - 执行行为与性能不变：Test262 通过数 16,798 未变，差分用例逐例一致

- 6520679: 全局代码顶层的 `let` / `const` / `class` 按规范登记到 realm 的全局词法环境：

  - 不作为全局对象属性，同一 realm 的后续脚本 / 间接 eval 能读到已有绑定；
  - 跨脚本重复声明、或与 `var` / 不可配置全局属性冲突时抛 `SyntaxError`；
  - 初始化前读取（含 `typeof`）按 TDZ 抛 `ReferenceError`。

- 8f39f00: refactor(core): using / await using 拆为独立 resources 特性

  USING(70)、DISPOSE(71)、CHECK_DISPOSE_ERROR(102) 三个处理器与异步释放的
  恢复钩子迁入 features/resources/，核心解释器不再内联 DISPOSE 分支。
  yield* 与 using 属于语言控制流，由 createCoreRuntime 默认注入；折叠释放
  异常的逻辑收敛到 helpers.ts 单一实现。

- 7182738: test(core): 固化运行时模块边界契约

  新增架构测试：核心解释器不得 import 特性实现细节；每个可选特性的 handler
  键与编译侧 opcode 契约必须一致；yield* / using 作为控制流特性由核心运行时
  默认提供。顺带补齐 CHECK_CONSTRUCTOR 与 SUPER_CHECK_THIS 两个 opcode 在
  特性契约中的遗漏（此前检测会漏判这两条语法）。

- 0a08bde: 私有成员运行时收敛到独立模块 `private.ts`，私有名身份改为按类求值区分

  - 新增 `runtime/vm/private.ts`：私有名作用域（ClassScope）、私有字段槽、品牌
    校验的判定逻辑集中到一处；`features/class.ts` 的 5 个处理器只剩栈操作
  - 私有名字符串身份从「源码位置（privId）」改为「哪一次类求值声明」：品牌对象
    （实例侧原型 / 静态侧类句柄）映射到 ClassScope，字段槽记录安装它的 ClassScope，
    读写时要求它在访问点的作用域链上，ClassScope.parent 即词法外层类
  - 修复同一类体求值两次（工厂返回 class 等）时实例互相“认亲”的问题：
    `c1.f.call(c2)`、`#x in c2` 现在按规范抛 TypeError / 返回 false
  - Test262：`privatefieldget-typeerror-4`、`privatefieldset-typeerror-4` 转为通过，
    pass 17069 → 17071，mismatch 8 → 6，无新增失败
  - 顺带去掉 `GET_PRIV` / `SET_PRIV` 里访问器记录的读写分支（私有访问器早已改走
    mangled 属性键，这两支不可达）
  - 异常处理器索引改用下标遍历：该表在用户代码执行中首次构建，用户删掉
    `Array.prototype[Symbol.iterator]` 时 `for...of` 会用宿主错误替换用户异常
  - `runtime/core` 不含类特性，`private.ts` 被摇树剔除（min 56,422 B）

- b07ad06: 修复 `super[计算键] = 值` 的属性键转换时机

  `super[expr] = value` 此前在求值右值之前就把键转成 property key，且基对象为
  `null` 的检查也提前到了右值之前。现在按规范顺序执行：先求值键表达式，再求值
  右值，最后由 PutValue 做 base 空值检查与 ToPropertyKey。复合赋值路径不变，
  键仍复用已转换的结果。

## 0.1.1

### Patch Changes

- 1ec17b7: 修复 Test262 暴露的语义缺口并加固构建插件

  - `core`：修复异步生成器 `yield*` 代理、`super` 属性访问与调用，以及 `for` 循环 `let` 每轮绑定与异步任务调度顺序，恢复后不再错用上一轮的绑定槽位。
  - `plugin`：默认只虚拟化 `@virtualize` 标注的函数，未标注的模块原样透传，不再因箭头函数等不可编译构造中断构建。
  - `plugin`：匹配模块前剥离查询串，`?raw` / `?url` / `?worker` 等资源查询直接跳过；运行时目录在 `node_modules/byteveil` 与 `@byteveil/*` 下也能识别，避免把运行时自身再虚拟化一次。
  - `plugin`：注入运行时 import 时保留 `#!` 首行，重复转换幂等；只接受 `module` 输出格式；诊断转为打包器警告，编译失败的错误信息带上模块路径。
  - `plugin`：loader 改为在其他 loader 之后执行并声明 `cacheable`，JSX / TS 源文件可先用前置 loader 转成 ESM 再虚拟化。
  - `plugin`：配置类型收窄为 `Omit<ObfuscateOptions, …>`，`emitRuntimeImport`、`inlineRuntime`、`runtimeSource`、`bytecode`、`functionId`、`globalCode` 传入即类型错误，不再静默失效。

## 0.1.0

### Minor Changes

- 2bcdebb: 首个公开版本 0.1.0。发布编译器流水线、基于栈的 VM 运行时、CLI 与构建插件，支持选择性字节码虚拟化，内嵌运行时可在无 byteveil 环境下独立运行。

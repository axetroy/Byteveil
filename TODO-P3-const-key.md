# TODO P3：私有键前缀判定静态化

> 来源：编译期优化评估（P3）。
> 目标：把运行期每次属性读取都在做的 `typeof key === "string" && key.startsWith("__bvP")` 前缀判断，改为编译期对常量池键的一次性分类；动态键仍保留原运行时判断。

## 现状证据

- 私有成员键统一形如 `__bvP<id>`，由 `packages/core/src/ir/builder/classes.ts` 约 50–52 行
  `privMethodKey(privId)` 生成；这是编译器层隐私，不是语言级 `#private` 语义强制。
- 运行时在热路径反复做字符串前缀判断（恒定成本挂钩在每次属性访问上）：
  - `packages/core/src/runtime/vm/interpreter.ts` 约 230 行 `readIndexValue`（`GET_PROPERTY` 语义及索引累加融合指令复用）；
  - 同文件约 288 行 `compareLocalProp`；
  - 同文件约 2644、2686 行（`GET_PROPERTY_CONST` 一族的处理器内联副本）；
  - 同文件约 4604、4655 行（另外两个常量键属性读取处理器）；
  - `packages/core/src/runtime/vm/helpers.ts` 约 675 行 `brandHasPrivateElements`（遍历 brand 自有键判定，属冷路径但同样可复用分类工具）。
- `array-sum` 的每轮 `i < arr.length`、`s += arr[i]` 中，常量键读取命中上述多处。
- 常量池中的字符串键是编译期常量：`GET_PROPERTY_CONST` / `GET_PROPERTY_CONST_LOCAL` /
  `SET_PROPERTY` 常量键形态等使用常量索引的指令，可以在编译/序列化阶段确定该键是否以
  `__bvP` 开头。

## 设计选项

推荐 **A（序列化期分类，运行期表查或直接位）**，不改变任何可观察语义：

- 分类规则严格照抄运行时判定：`typeof key === "string" && key.startsWith("__bvP")`。
  不要把「编译器生成的私有键」与「用户常量里恰好以 `__bvP` 开头的字符串」区分——当前实现
  对两者同等对待，静态化必须保持这一点。
- 常量池条目增加 1 bit 元数据（如 `isPrivateKey`）；或序列化时把所有私有键常量排到常量池前段 /
  记录位图。运行时按常量索引 O(1) 取得，不需要每次做 `startsWith`（PolyV8 中还会分配子串或
  触发内联优化失败）。

备选 B（不推荐作为首选）：为公开键常量直接发射专用 opcode，私有键走旧 opcode；指令面积翻倍，
收益与 A 相同。

## 实施步骤

1. **元数据落地**
   - 常量池定义与序列化：`packages/core/src/bytecode/container.ts`、序列化/反序列化、
     预解码（`runtime/predecode.ts`）、反汇编器同步；若改动容器格式则 bump `FORMAT_VERSION`。
   - 在 `bytecode/` 层提供唯一判定函数，避免序列化端与校验端规则漂移。
2. **读取点改造**
   - 对每条「常量索引 + 属性读取」指令（`GET_PROPERTY_CONST`、`GET_PROPERTY_CONST_LOCAL`、
     `GET_PROPERTY_CONST_LOCAL_LOCAL`、`SET_PROPERTY` 的常量键、`CALL_METHOD_CONST` 等，
     以 `bytecode/opcodes.ts` 实际清单为准逐个排查）：
     运行时拿常量索引 → 取 `isPrivateKey` 布尔 → 走对应分支，逻辑与现在完全一致；
     动态键指令（key 在栈上/寄存器）保留原有的字符串前缀判断。
   - `readIndexValue` / `compareLocalProp` 这类被多个处理器复用的辅助函数：新增「已知是否私有键」
     的参数重载，热路径传静态位；纯动态调用点传 `undefined` 走旧判断。避免为了省分支把
     `key` 再包一层对象。
   - `helpers.ts` `brandHasPrivateElements` 可复用同一个 `isPrivateKeyString` 函数，收益小但统一口径。
3. **私有键与 brand 校验**
   - 确认 `readPrivateElementFromBrand` 等 brand 路径只在「键被判定为私有」时可达；静态位为 false
     时必须跳过整段 brand 查找（与现状等价）。
   - 用测试锁定：用户代码 `obj["__bvP1"]`（与内部生成键同形）必须仍走原私有分支；用户代码
     `obj["__bvP"]`（仅前缀无 id）行为同样要与当前一致。
4. **验证**
   - 差分测试：私有方法/访问器/字段、继承、跨类嵌套、删除/反射 `Reflect.get(obj, "__bvP1")`、
     `Object.defineProperty` 注入同形字符串键、含 `__bvP` 前缀的普通字符串键；
   - 反汇编与快照测试：常量池格式变化会改 `packages/core/test/__snapshots__`（如涉及），需说明原因；
   - 基准：`array-sum`、对象属性循环等读键密集场景，独立进程 min-of-N 复测。

## 风险与注意

- 内嵌运行时（`scripts/runtime-bundle.mjs`）体积与字符串门禁：`__bvP` 字面量仍需保留，供动态键判断与私有键生成路径使用；
- 新字段进入函数/模块元数据会影响旧产物兼容：bump `FORMAT_VERSION` 并在 changeset 注明；
- 不要把「跳过字符串判断」扩大成「跳过 brand 检查」——无 brand 但键形如 `__bvP1` 的自有属性
  在现有语义下是正常可读的（来自 `hasOwnProperty` 扫描），必须继续允许；
- 常量池去重后同一个字符串字面量可能同时被私有键与用户字符串复用：分类按「键值本身」而非
  「使用点」计算，避免同一条目两种判定互相污染。若实现按使用点分类，则需拆分条目或按使用点
  查表，二者选一并在注释说明。

## 验收标准

- [x] `interpreter.ts` / `helpers.ts` 中常量键属性读取热路径不再出现 `startsWith("__bvP")`
      （动态键路径与 `brandHasPrivateElements` 除外，后者可保留但注明理由）。
- [x] 差分与 Test262 无回归；含上述同形字符串键的用例与当前行为逐项一致。
- [x] 基准显示属性读密集场景有一致改善或不退化；`check:runtime` 通过。
- [x] 涉及 `packages/core/src/**` → 附带 changeset。

## 实施结果（已采纳）

- 采用「模块级缓存」而不是修改常量池容器格式：`helpers.ts` 的 `getPrivateKeyFlags(module)`
  用 `WeakMap<BytecodeModule, Uint8Array>` 按常量索引一次性分类（规则仍为
  `typeof key === "string" && key.startsWith("__bvP")`），热处理器直接查
  `privateKeyFlags[keyIndex]`；动态键保留运行时判断。
- 未改序列化与 `FORMAT_VERSION`；`class-private`、`private-brand` 及 Test262 基线无回归。

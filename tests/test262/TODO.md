# Test262 剩余 mismatch 待修清单

初始基线：`pass=17094 / mismatch=24 / unsupported=2 / native-fail=147`（`tests/test262/baseline.json`）。
当前基线：`pass=17113 / mismatch=5 / unsupported=2 / native-fail=147`。

`mismatch` 表示原生通过、VM 失败，是语义缺陷；`native-fail` 是本机 Node 22 也跑不过的用例（`using` / `await using`、TCO、`generator-created-after-decl-inst` 等），属环境差异，不在本清单范围。

分组按**根因**而非目录，共 8 组 24 条。

| 组 | 根因 | 条数 | 优先级 | 状态 |
|---|---|---|---|---|
| A | 函数句柄标记可被原型链继承，任意「原型是函数」的对象被误判为 VM 句柄 | 1 | P0 | 已修 |
| B | `super` 语义：调用基动态取值、二次 `super()` 的错误类型、属性读写基为空 | 6 | P0 | 已修 |
| C | 私有名按源码位置而非按类求值分配，跨求值共享 pid | 2 | P1 | **未修**（需私有名环境，设计级改动） |
| D | 全局 `var` 绑定与全局对象属性割裂（`x` 与 `this.x` 不同步） | 2 | P1 | 已修 |
| E | `eval` 语义：直接性判定、严格性继承、`super` 绑定、模板对象缓存、字面量内联 | 6 | P2 | 4 条已修，E1 两条**未修**（需运行期编译） |
| F | 全局脚本（Script Evaluation）声明冲突检测 | 4 | P2 | 3 条已修，`script-decl-lex-lex` **未修**（宿主脚本看不见 VM 全局词法绑定） |
| G | NamedEvaluation：匿名类名设置时机、赋值目标用空名 | 2 | P2 | 已修 |
| H | 对象 rest 解构对 Proxy 的 `[[OwnPropertyKeys]]` / gopd 顺序 | 1 | P3 | 已修 |

修复按组分别提交：A `7e054a3`、D `c839e25`、B `899c199`、G `6875bd8`、
E2/F3 `7da62b7`、E3 `808409d`、H `35a7165`、E4/F2 `2f268bc`。

## 仍剩余的 5 条（本轮未修，附结论）

| 用例 | 结论 |
|---|---|
| `statements/class/elements/privatefieldget-typeerror-4.js`、`privatefieldset-typeerror-4.js` | 私有名 `pid` 按**源码位置**分配，同一 `class` 字面量两次求值共用同一个 pid（同一个 WeakMap），于是 C1 的方法在 C2 实例上能读到 C2 用同一 pid 写下的槽位。正确修法是「每次 ClassDefinitionEvaluation 新建一批私有名」：类求值时分配 运行时 pid 表（带父链，供嵌套类访问外层私有名），方法句柄携带该表，`GET_PRIV`/`SET_PRIV`/`INIT_PRIV`/`BRAND_CHECK`/`DEFINE_FIELD` 以及私有方法键 `__bvP<pid>` 全部改成运行期解析。涉及 10 个以上指令与私有方法键的字符串生成，属设计级改动，单独一轮做。 |
| `expressions/call/eval-spread-empty-leading.js`、`expressions/optional-chaining/eval-optional-call.js` | 两条都要求「运行期拿到字符串源码后在正确的词法环境里执行」：前者是直接 eval（展开实参后首个实参才是源码，需在调用方作用域里执行），后者是间接 eval（需在全局作用域里执行，且要能看到 VM 的全局词法绑定）。当前 VM 只能内联**字面量**直接 eval，其余一律交给宿主 `eval`，而宿主 eval 看不到 VM 的环境。需要给 Runtime 增加「运行期编译 + 指定环境执行」的能力，属新特性。 |
| `global-code/script-decl-lex-lex.js` | 用例通过 `$262.evalScript`（宿主 `vm.runInContext`）执行脚本，要求脚本实例化阶段检测到与已有全局 `let`/`const`/`class` 的冲突。VM 的全局词法绑定存在于 VM 自己的环境中，宿主脚本实例化看不见；反过来把全局 `let` 实体化成全局对象属性又会让 `'x' in globalThis` 等语义出错。除非所有全局脚本都改由 VM 实例化，否则无法修复。 |

---

## A. 函数句柄标记被原型链继承（1 条，P0）

**用例**：`statements/function/S13.2.2_A2.js`

**症状**：`__FACTORY.prototype = __PROTO; new __FACTORY()` 得到的普通对象被调用时不抛 TypeError，静默返回 `undefined`。

**根因**：`isHandle()` 用属性读取判断句柄：

```ts
// packages/core/src/runtime/vm/helpers.ts:428
(v as { __byteveilVM?: unknown }).__byteveilVM === true
```

`__byteveilVM` 是句柄的**自有**属性（`runtime.ts:420`），但属性读取会沿原型链查找：任何以 VM 函数句柄为原型的对象都会继承该标记，于是 `isHandle()` 为真。`OP_HANDLERS[20]`（`interpreter.ts:592`）走句柄分支后读到继承来的 `functionId`，直接按那个函数执行——**调用了一个完全不相干的函数**并返回 `undefined`。

**修复**：改为自有属性判定 `Object.hasOwn(v, "__byteveilVM")`，或用 `WeakSet<object>` 登记句柄。同源的继承风险还要一并检查：

- `__byteveilNonConstructor`（`runtime.ts` / `features/class.ts:isConstructor`）
- `__byteveilDynamicHome`（`interpreter.ts:1862`）
- `backend/execute.ts:42` 的同类判定

**验证**：

```bash
node tests/test262/runner.mjs --filter statements/function/S13.2.2
```

---

## B. `super` 语义（6 条，P0）

### B1. 二次 `super()` 应抛 ReferenceError，且参数与父构造器仍被求值/调用（3 条）

`statements/class/definition/this-check-ordering.js`、`expressions/class/elements/fields-run-once-on-double-super.js`、`expressions/arrow-function/lexical-super-call-from-within-constructor.js`

规范顺序：求值实参 → `GetSuperConstructor()` → `Construct()`（父构造器**确实被调用**）→ `BindThisValue()`，因 `[[thisBindingStatus]]` 已是 `initialized` 抛 **ReferenceError**，`this` 保持原值。VM 在更早的位置抛 TypeError（或干脆不抛），导致 `fCalled` / `baseCalled` 计数与错误类型都不对。

`interpreter.ts` 的 CALL 派生构造分支（`superCallPending` / `constructResult` 一带）需要把「构造」与「绑定 this」拆成两步，绑定失败抛 ReferenceError。

### B2. `super()` 的构造器必须动态取 `[[Prototype]]`（1 条）

`expressions/super/call-proto-not-ctor.js`

`class C extends Object` 之后 `Object.setPrototypeOf(C, parseInt)`，`super()` 应因 `parseInt` 不是构造器抛 TypeError。VM 显然沿用了类定义时记下的 `Object`，改动 `[[Prototype]]` 不被观察到。规范是 `GetSuperConstructor() = GetPrototypeOf(activeFunction)`，即每次 `super()` 现算。顺带：`this` 未初始化时的完成还要抛 ReferenceError。

### B3. `super.x` 读写时基为 `null`/`undefined` 应抛 TypeError（2 条）

`expressions/assignment/target-super-identifier-reference-null.js`、`expressions/assignment/target-super-computed-reference-null.js`

`Object.setPrototypeOf(C, null)` 后 `super.x = v` 当前静默成功（表达式右侧已求值，但写入被丢弃）。`MakeSuperPropertyReference` 对 `actualThis`/基做 `RequireObjectCoercible` 后取 `ToObject`，`null` 必须抛 TypeError。读取路径大概率同样缺校验。

**验证**：

```bash
node tests/test262/runner.mjs --filter expressions/super
node tests/test262/runner.mjs --filter statements/class/definition
```

---

## C. 私有名按类求值分配（2 条，P1）

`statements/class/elements/privatefieldget-typeerror-4.js`、`statements/class/elements/privatefieldset-typeerror-4.js`

**症状**：`classfactory()` 两次调用得到 C1、C2，`c1.f.call(c2)` 不抛 TypeError。

**根因**：mangled 键 `__bvP<privId>` 的 `privId` 按**源码位置**分配，同一 `class` 字面量两次求值共用同一个 pid，于是 C1 的方法在 C2 实例上能命中 C2 字段用同名键写下的槽位。规范要求 Private Names 每次 `ClassDefinitionEvaluation` 新建一批（brand 检查按名字身份而非字符串）。

**修复方向**：类求值时生成「私有名环境」（pid → 本次求值的实际名字对象），方法/访问器闭包捕获该环境；`BRAND_CHECK` / `GET_PRIV` / `SET_PRIV` 用捕获到的名字查 `brands`。属设计级改动，需与静态私有字段接收者校验（已修）合并考虑。

---

## D. 全局 `var` 绑定与全局对象属性割裂（2 条，P1）

### D1. `statements/variable/S12.2_A11.js`

脚本先 `this['__declared_var'] = "baloon"`，之后 `var __declared_var;` 不应重置——全局 var 绑定**就是**那个属性（`CreateGlobalVarBinding` 属性已存在时不动它）。VM 里标识符解析到独立的 Cell（初值 `undefined`），实测 `x` 读到 `undefined` 而 `globalThis.x` 仍是 `"baloon"`。

`DECLARE_GLOBAL_VAR`（`interpreter.ts:174`）本身写属性是对的，问题在**读取路径**走了 Cell。修复：全局代码的 var 绑定读写直连全局对象属性（GetGlobalVarBinding），或声明时把现有属性值同步进 Cell 并保持双向同步。

### D2. `expressions/assignment/assignment-operator-calls-putvalue-lref--rval--1.js`

严格模式下对「已解析但已被删除」的全局属性赋值（`x = (delete global.x, 2)`）应抛 ReferenceError。VM 静默重建属性并成功。与 D1 同源：引用解析与属性存在性脱钩。

---

## E. `eval` 语义（6 条，P2）

### E1. 直接 eval 的判定（2 条）

- `expressions/call/eval-spread-empty-leading.js`：`eval(...iter, "x = 0;")` 展开后有效实参只有 1 个字符串，仍是**直接** eval（且迭代器 `next` 只调用一次）。VM 判成间接 eval，`x` 停在 `"local"`。
- `expressions/optional-chaining/eval-optional-call.js`：`eval?.('a')` 是**间接** eval（可选调用不构成 direct eval）。VM 按直接 eval 处理，读不到全局 `a` → `a is not defined`。

判定点应在按「调用表达式是否形如 `eval(...)`」而非「最终实参个数/形状」。

### E2. 直接 eval 内的 `super`（2 条）

`expressions/super/prop-dot-obj-val-from-eval.js`、`expressions/super/prop-expr-obj-val-from-eval.js`

eval 代码在方法体内，`super.x` 应继承调用方的 `[[HomeObject]]` 与 `this`。VM 报 `'super' keyword outside a method`——eval 编译时没有把调用方的 home/super 绑定带进去。

### E3. eval 内模板对象缓存（1 条）

`expressions/tagged-template/cache-eval-inner-function.js`

每次 eval 实例化必须有独立的模板对象缓存；VM 跨实例共用，`objs[1] === objs[2]`。

### E4. 字面量 eval 的 `var` 提升（1 条，附带异常流向问题）

`statements/variable/S12.2_A5.js`

`eval("var x")` 被编译期**内联**（`literalEvalBody`），`var x` 被提升到外层脚本作用域，于是 eval **之前**的 `x=x` 不再抛 ReferenceError，CHECK#1 失败。另外实测：在 CHECK#1 之后插入探针，探针从不执行，异常却出现在 CHECK#2 的 `catch` 里 —— 疑似内联块的异常表范围算错，需单独复现确认。

**建议**：内联仅当 eval 体内无 `var`/函数声明（或把它们保留在 eval 自己的 var 环境）时启用。

---

## F. 全局脚本声明冲突（4 条，P2）

- `global-code/script-decl-lex-lex.js`：同一脚本内 `var x; let test262Let;` 与已有的全局 `let`/`const`/`class` 冲突，应整体 SyntaxError 且不产生任何绑定。VM 未检测（既不抛，也把绑定建了出来）。
- `global-code/script-decl-lex-var-declared-via-eval.js`：eval 创建的全局 var 绑定是**可配置**的，后续脚本的 `let test262Var = 1` 不算冲突（应新建全局词法绑定）。VM 报 `Identifier 'test262Var' has already been declared`。
- `statements/variable/12.2.1-10-s.js`、`12.2.1-21-s.js`：间接 eval 的严格性**不继承**调用方，`eval = 42;` / `arguments = 42;` 在严格调用方的间接 eval 里合法。VM 按调用方 strict 解析，抛 `Invalid or unexpected token`。

需要把「脚本级词法声明与全局属性/var 绑定的冲突检查」做成实例化阶段的一步，并区分冲突绑定的可配置性；eval 代码的严格性只看源码自身 directive（`PerformEval` 的 `strictCaller` 仅直接 eval 为真）。

---

## G. NamedEvaluation（2 条，P2）

- `expressions/class/elements/class-name-static-initializer-anonymous.js`：`var C = class { static f = this.name }` 中 `this.name` 应为 `"C"`。VM 里 `C.name` 最终是 `"C"`，但静态字段求值时还是 `""` —— 名字在静态元素求值**之后**才设置。`SetFunctionName` 必须在字段/静态块求值之前完成。
- `expressions/assignment/fn-name-lhs-cover.js`：`(fn) = function(){}` 的匿名函数名应为 `""`（赋值目标的 NamedEvaluation 用空名），VM 给了 `"fn"`。解析括号覆盖语法（CoverParenthesizedExpression）时保留「这是 IdentifierReference」信息，但别把标识符名传进 NamedEvaluation。

---

## H. 对象 rest 解构对 Proxy 的顺序（1 条，P3）

`expressions/object/dstr/object-rest-proxy-gopd-not-called-on-excluded-keys.js`

`CopyDataProperties` 应先 `[[OwnPropertyKeys]]`，再按顺序对**未被排除**的键取 `[[GetOwnProperty]]`。VM 对全部键都调用了 gopd，且顺序是 `[excludedSymbol, excludedString, "0", includedSymbol, includedString, "1"]`——把排除键排在了前面，说明它先遍历排除集再遍历 ownKeys。改成单次 ownKeys 遍历 + 排除集合查表。

---

## 附：两处测试基础设施问题

1. `runner.mjs` 的 `unsupportedPath` 里 `\bwith\b` 会误伤**文件名**含 `with` 的用例（如 `ticks-with-async-iter-resolved-promise-and-constructor-lookup.js` 整批被当 unsupported 跳过）。改成路径分段匹配（如 `(^|/)with([/.]|$)`）后会暴露一批 tick 用例，建议单独一轮处理。
2. `expressions/call/eval-spread-empty-trailing.js`、`eval-strictness-inherit-non-strict.js` 当前被标 `unsupported`，而 `eval-spread-empty-leading.js` 是 `mismatch`——同族用例归类不一致，修 E1 时一并核对。

## 建议的修复顺序

1. **A**（1 条，改动最小、静默错误最严重）→ 顺手清掉同类「标记可被继承」的隐患。
2. **D**（2 条）+ **B1/B3**（5 条）：都是「引用/绑定/写入路径缺一次规范检查」，可以合成一批提交。
3. **B2** + **G**（3 条）：`super` 动态取值与命名时机，各自独立。
4. **F** + **E2/E3**（6 条）：声明冲突与 eval 上下文继承。
5. **E1/E4**（3 条）：直接 eval 判定与内联条件。
6. **C**（2 条）：设计级改动，单独一轮。
7. **H**（1 条）：独立小修。

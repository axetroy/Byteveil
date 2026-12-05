# Byteveil 语法支持矩阵（完整版，按 ECMAScript 版本）

本文列出 Byteveil 当前实现的 JavaScript 语法支持情况，按 ECMAScript 版本分类，并在末尾给出**明确不支持清单**与**限制汇总**，便于用户判断边界。

> **核心区分：Parser 能解析 ≠ VM 能执行。**
> Byteveil 使用 Acorn（`ecmaVersion: latest`）解析标准 ECMAScript，但只有本文标记为 ✅ 的语法会被编译为字节码并在 VM 中运行。目标函数若使用 🟡/❌ 语法会被资格分析拒绝（构建报错）。

**图例**

- ✅ 完全支持：语义完整，有单测/差分测试保障（无备注）
- 🟡 部分支持：可用但有限制（见备注 / 「限制汇总」）
- ❌ 不支持：拒绝虚拟化（保留原生 / 报错）

---

## 0. 能力边界速查

**✅ 完全支持（可虚拟化）**

- 变量：`var` / `let` / `const`
- 字面量：数字（含分隔符 `1_000`）、字符串、布尔、`null`、`undefined`、`BigInt`、对象、数组、正则
- 运算符：算术 `+ - * / % **`、比较 `=== !== == != < > <= >=`、逻辑与/或/空值合并 `&& || ??`、位运算 `& | ^ << >> >>> ~`、一元 `- + ! typeof void delete`、`instanceof`、`in`、赋值 `= += -= *= /= %= **= &= |= ^= <<= >>= >>>= &&= ||= ??=`、`++`/`--`、逗号、可选链 `?.`
- 控制流：`if/else`、`while`、`do...while`、`for(;;)`、`for...in`、`for...of`（含解构 / `for await`）、`switch`、`break`/`continue`（含 label）、`return`、`throw`、`try/catch/finally`、`using` / `await using`（显式资源管理）、三元
- 函数：普通函数声明/表达式、箭头函数、默认参数、rest 参数、解构参数、`async/await`、生成器 `function*` / `yield` / `yield*`、异步生成器 `async function*`
- 对象/类：对象/数组字面量（含展开）、成员读写、方法调用、`this`、`class`（`constructor` + 实例/静态方法、实例类字段、静态字段、`extends`/`super`、getter/setter、私有字段 / 私有方法 / 私有访问器、计算成员名 `[k]`、`static {}` 静态块）、`new`
- 模块：静态 `import`（作为宿主全局）、`export`（保留）、`import.meta`、动态 `import()`
- 元属性：`new.target`
- 其它：可选 catch 绑定、`debugger`（空操作）、模板字符串 / 标签模板、`#!` hashbang（解析层面）、ES2023–2025 宿主方法 / 类型（`at`、`Object.hasOwn`、`Array.fromAsync`、`Promise.withResolvers`、`Promise.try`、`Iterator` 助手、`Set` 集合运算、`Float16Array`、`RegExp.escape`、`Error.isError` 等按宿主 API 调用）

**🟡 部分支持（有使用限制）**

- `arguments`：无参数别名（`arguments[i]` 与形参不联动）
- `eval` / `Function`：宿主原样调用（间接 eval，全局作用域，不访问 VM 局部；动态生成代码无法虚拟化）
- `this`（sloppy）：普通调用未归一为全局对象（strict 正确）

**❌ 不支持（会回退/报错）**

- 语句：`with`
- 顶层 `await`（VM 为函数入口模型，无模块顶层）
- 未进入标准 / 提案语法：装饰器、`import defer` / `import source` 等

---

## 1. ECMAScript 5（ES5）

| 语法                                                    | 状态 | 备注                                                                      |
| ------------------------------------------------------- | ---- | ------------------------------------------------------------------------- |
| `var` 声明                                              | ✅   |                                                                           |
| 标识符 / 字面量（number/string/boolean/null/undefined） | ✅   |                                                                           |
| 正则字面量 `/re/`                                       | ✅   |                                                                           |
| 一元 `- + ! typeof void`                                | ✅   |                                                                           |
| 一元 `~`                                                | ✅   |                                                                           |
| 一元 `delete`                                           | ✅   |                                                                           |
| 二元 `+ - * / %`                                        | ✅   |                                                                           |
| 二元 `=== !== == != < > <= >=`                          | ✅   |                                                                           |
| 位运算 `& ^ << >> >>>`                                  | ✅   |                                                                           |
| `instanceof` / `in`                                     | ✅   |                                                                           |
| 逻辑与 / 逻辑或                                         | ✅   |                                                                           |
| 赋值 `=` 与复合 `+= -= *= /= %=`                        | ✅   |                                                                           |
| 自增 / 自减 `++ --`（前缀 / 后缀）                      | ✅   |                                                                           |
| 成员 `a.b` / `a[b]`                                     | ✅   |                                                                           |
| 调用 `fn()` / `obj.method()`                            | ✅   |                                                                           |
| 三元 `?:`                                               | ✅   |                                                                           |
| 逗号运算符 `(a, b)`                                     | ✅   |                                                                           |
| `this`                                                  | 🟡   | strict 正确；sloppy 普通调用 this 未归一为全局对象                        |
| 对象 / 数组字面量                                       | ✅   |                                                                           |
| `if / else`、`while`、`for(;;)`                         | ✅   |                                                                           |
| `do...while`                                            | ✅   |                                                                           |
| `switch`                                                | ✅   |                                                                           |
| `break` / `continue`                                    | ✅   |                                                                           |
| `return`、`throw`                                       | ✅   |                                                                           |
| `try / catch / finally`                                 | ✅   |                                                                           |
| `with`                                                  | ❌   |                                                                           |
| `debugger`                                              | ✅   |                                                                           |
| 函数声明 / 函数表达式                                   | ✅   |                                                                           |
| `new` 构造（宿主构造器）                                | ✅   |                                                                           |
| `eval` / `Function`                                     | 🟡   | 宿主原样调用（间接 eval，全局作用域，不访问 VM 局部；动态代码无法虚拟化） |
| `arguments`                                             | 🟡   | 无参数别名（`arguments[i]` 与形参不联动）                                 |

## 2. ES2015（ES6）

| 语法                                      | 状态 | 备注 |
| ----------------------------------------- | ---- | ---- |
| `let` / `const`                           | ✅   |      |
| 默认参数 `function f(a = 1)`              | ✅   |      |
| rest 参数 `function f(...xs)`             | ✅   |      |
| 解构参数 `function f({a}, [b])`           | ✅   |      |
| 解构变量声明 `const {a} = o`              | ✅   |      |
| 箭头函数 `() => {}`                       | ✅   |      |
| 模板字符串 `` `x${y}` ``                  | ✅   |      |
| 展开 / 剩余 `...x`（数组 / 调用 / `new`） | ✅   |      |
| `class` 声明 / 表达式                     | ✅   |      |
| `new` 构造 VM 类                          | ✅   |      |
| 计算属性名 `{ [k]: v }` / `obj[k]`        | ✅   |      |
| 对象方法简写 `{ m() {} }`                 | ✅   |      |
| getter / setter                           | ✅   |      |
| `static` 方法 / 字段                      | ✅   |      |
| `extends` / `super`                       | ✅   |      |
| 生成器 `function*` / `yield`              | ✅   |      |
| `for...in` / `for...of`                   | ✅   |      |
| ESM `import` / `export`                   | ✅   |      |
| 动态 `import()`                           | ✅   |      |
| `new.target`                              | ✅   |      |
| `import.meta`                             | ✅   |      |
| `Symbol`                                  | ✅   |      |

## 3. ES2016

| 语法                       | 状态 | 备注 |
| -------------------------- | ---- | ---- |
| 指数运算符 `**`            | ✅   |      |
| `Array.prototype.includes` | ✅   |      |

## 4. ES2017

| 语法                        | 状态 | 备注 |
| --------------------------- | ---- | ---- |
| `async` / `await`           | ✅   |      |
| `Object.entries` / `values` | ✅   |      |

## 5. ES2018

| 语法                                | 状态 | 备注 |
| ----------------------------------- | ---- | ---- |
| 对象 / 数组展开 `{...x}` / `[...x]` | ✅   |      |
| 异步迭代 `for await`                | ✅   |      |
| `Promise.prototype.finally`         | ✅   |      |

## 6. ES2019

| 语法                              | 状态 | 备注 |
| --------------------------------- | ---- | ---- |
| 可选 catch 绑定 `try {} catch {}` | ✅   |      |
| `Array.flat` / `flatMap`          | ✅   |      |
| `Object.fromEntries`              | ✅   |      |

## 7. ES2020

| 语法                 | 状态 | 备注 |
| -------------------- | ---- | ---- |
| 可选链 `?.`          | ✅   |      |
| 空值合并 `??`        | ✅   |      |
| `BigInt`             | ✅   |      |
| `Promise.allSettled` | ✅   |      |

## 8. ES2021

| 语法                             | 状态 | 备注 |
| -------------------------------- | ---- | ---- |
| 数字分隔符 `1_000`               | ✅   |      |
| 逻辑赋值 `&&= , \|\|= , ??=`     | ✅   |      |
| `Promise.any` / `AggregateError` | ✅   |      |

## 9. ES2022

| 语法                          | 状态 | 备注                                                     |
| ----------------------------- | ---- | -------------------------------------------------------- |
| 类字段 `class C { x = 1 }`    | ✅   |                                                          |
| 私有字段 `#x`                 | ✅   |                                                          |
| 私有方法 / 访问器 `#m()`/`#x` | ✅   |                                                          |
| 静态块 `static { ... }`       | ✅   |                                                          |
| 计算类字段名 / 方法名 `[k]`   | ✅   |                                                          |
| 顶层 `await`                  | ❌   | VM 为函数入口模型，无模块顶层（仅函数内部 `await` 支持） |
| `at()` / `Object.hasOwn`      | ✅   |                                                          |

## 10. ES2023

| 语法                                                    | 状态 | 备注 |
| ------------------------------------------------------- | ---- | ---- |
| Hashbang 注释 `#!`                                      | ✅   |      |
| 新宿主方法（`Object.groupBy` 等）                       | ✅   |      |
| `Array` / `String` 新方法（`findLast` / `toSorted` 等） | ✅   |      |

## 11. ES2024

| 语法                                             | 状态 | 备注 |
| ------------------------------------------------ | ---- | ---- |
| `Array.fromAsync`                                | ✅   |      |
| `Promise.withResolvers`                          | ✅   |      |
| `String.prototype.isWellFormed` / `toWellFormed` | ✅   |      |

## 12. ES2025

| 语法                                                                                                                   | 状态 | 备注                       |
| ---------------------------------------------------------------------------------------------------------------------- | ---- | -------------------------- |
| 显式资源管理 `using` / `await using`                                                                                   | ✅   |                            |
| `Float16Array`                                                                                                         | ✅   |                            |
| `RegExp.escape`                                                                                                        | ✅   |                            |
| `Promise.try`                                                                                                          | ✅   |                            |
| `Iterator` 助手（`map`/`filter`/`take`/`drop`/`flatMap`/`reduce`/`toArray` 等）                                        | ✅   |                            |
| `Set` 集合运算（`union`/`intersection`/`difference`/`symmetricDifference`/`isSubsetOf`/`isSupersetOf`/`isDisjointOf`） | ✅   |                            |
| `Error.isError`                                                                                                        | ✅   |                            |
| `Atomics.pause`                                                                                                        | ✅   |                            |
| `Uint8Array` 编解码（`toBase64`/`toHex`/`fromBase64`/`fromHex`）                                                       | ✅   |                            |
| 正则修饰符 `(?i:...)` / `v` flag                                                                                       | ✅   |                            |
| `import defer` / `import source`（提案）                                                                               | ❌   | 未进入标准，解析器层面拒绝 |
| 装饰器（提案）                                                                                                         | ❌   | 未进入标准，解析器层面拒绝 |

---

## 13. 明确不支持清单（边界）

以下语法**一律拒绝虚拟化**（保留原生或报错）：

- **语句**：`with`
- **顶层**：`await`（VM 为函数入口模型，无模块顶层）
- **提案 / 非标准**：装饰器、`import defer` / `import source` 等未进入 ECMAScript 标准的语法
- **说明**：`with` 已在 Test262 忽略清单中（见 `tests/test262/ignore.txt`），不纳入覆盖率。

## 14. 限制汇总（🟡 明细）

| 语法 / 特性         | 限制                                                                      |
| ------------------- | ------------------------------------------------------------------------- |
| `arguments`         | 无参数别名（`arguments[i]` 与形参不联动）                                 |
| `eval` / `Function` | 宿主原样调用（间接 eval，全局作用域，不访问 VM 局部；动态代码不可虚拟化） |
| `this`（sloppy）    | 普通调用 this 未归一为全局对象（strict 模式正确）                         |

## 15. 备注

- 本矩阵随实现更新；新增语法支持前，需先定义语义、实现编译 + Runtime、补差分测试并更新本文件。
- 未列出的语法默认视为**不支持**。
- 完整架构见 [../DESIGN.md](../DESIGN.md)。

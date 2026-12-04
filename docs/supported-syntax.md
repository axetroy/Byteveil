# Byteveil 语法支持矩阵（完整版，按 ECMAScript 版本）

本文列出 Byteveil 当前实现的 JavaScript 语法支持情况，按 ECMAScript 版本分类，并在末尾给出**明确不支持清单**与**限制汇总**，便于用户判断边界。

> **核心区分：Parser 能解析 ≠ VM 能执行。**
> Byteveil 使用 Acorn（`ecmaVersion: latest`）解析标准 ECMAScript，但只有本文标记为 ✅ 的语法会被编译为字节码并在 VM 中运行。目标函数若使用 🟡/❌ 语法，会被资格分析拒绝（构建报错）。

**图例**

- ✅ 完全支持：语义完整，有单测/差分测试保障
- 🟡 部分支持：可用但有限制（见「限制汇总」）
- ❌ 不支持：拒绝虚拟化（保留原生 / 报错）

---

## 0. 能力边界速查

**✅ 完全支持（可虚拟化）**

- 变量：`var` / `let` / `const`
- 字面量：数字（含分隔符 `1_000`）、字符串、布尔、`null`、`undefined`、`BigInt`、对象、数组、正则
- 运算符：算术 `+ - * / % **`、比较 `=== !== == != < > <= >=`、逻辑与/或/空值合并 `&& || ??`、位运算 `& | ^ << >> >>> ~`、一元 `- + ! typeof void`、`instanceof`、`in`、赋值 `= += -= *= /= %= **= &= |= ^= <<= >>= >>>= &&= ||= ??=`、逗号、可选链 `?.`
- 控制流：`if/else`、`while`、`do...while`、`for(;;)`、`for...in`、`for...of`（含解构 / `for await`）、`switch`、`break`/`continue`（含 label）、`return`、`throw`、`try/catch/finally`、`using` / `await using`（显式资源管理）、三元
- 函数：普通函数声明/表达式、箭头函数、默认参数、rest 参数、解构参数、`async/await`、生成器 `function*` / `yield` / `yield*`、异步生成器 `async function*`
- 对象/类：对象/数组字面量（含展开）、成员读写、方法调用、`this`、`class`（`constructor` + 实例/静态方法、实例类字段、静态字段、`extends`/`super`、getter/setter、**私有字段 / 私有方法 / 私有访问器**、**计算成员名 `[k]`**、`static {}` 静态块）、`new`
- 模块：静态 `import`（作为宿主全局）、`export`（保留）、`import.meta`、动态 `import()`
- 元属性：`new.target`
- 其它：可选 catch 绑定、`debugger`（空操作）、模板字符串 / 标签模板、`#!` hashbang（解析层面）、ES2023–2025 宿主方法 / 类型（`at`、`Object.hasOwn`、`Array.fromAsync`、`Promise.withResolvers`、`Promise.try`、`Iterator` 助手、`Set` 集合运算、`Float16Array`、`RegExp.escape`、`Error.isError` 等按宿主 API 调用）

**🟡 部分支持（有使用限制）**

- `let` / `const`：TDZ 已强制，但块级作用域存在泄漏（块内 `let` 在块外仍可见）
- 箭头函数：词法 `this` 为近似实现
- `arguments`：无参数别名（`arguments[0]` 与形参不联动）
- `delete`：仅支持成员目标（`delete obj.x`），不支持标识符
- `++` / `--`：仅支持标识符（不支持 `++obj.x`）
- `try/catch/finally`：`try` 内 `break`/`continue` 不会触发 `finally`
- `for await...of`：仅支持 async 可迭代对象，缺 `Symbol.iterator` 回退（同步可迭代对象会报错）
- 私有方法 / 私有访问器：不做品牌检查（仅私有字段做）
- `eval` / `Function`：宿主原样调用（间接 eval，全局作用域，不访问 VM 局部；动态生成代码无法虚拟化）

**❌ 不支持（会回退/报错）**

- 语句：`with`
- 顶层 `await`（VM 为函数入口模型，无模块顶层）
- 未进入标准 / 提案语法：装饰器、`import defer` / `import source` 等

---

## 1. ECMAScript 5（ES5）

| 语法                                                    | 状态 | 备注                                                                                       |
| ------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------ |
| `var` 声明                                              | ✅   | 函数级作用域                                                                               |
| 标识符 / 字面量（number/string/boolean/null/undefined） | ✅   |                                                                                            |
| 正则字面量 `/re/`                                       | ✅   | 常量池支持 RegExp                                                                          |
| 一元 `- + ! typeof void`                                | ✅   |                                                                                            |
| 一元 `~`                                                | ✅   | 按位取反                                                                                   |
| 一元 `delete`                                           | 🟡   | 仅成员目标（`delete obj.x`）                                                               |
| 二元 `+ - * / %`                                        | ✅   | 复用宿主 JS 语义                                                                           |
| 二元 `=== !== == != < > <= >=`                          | ✅   |                                                                                            |
| 位运算 `& ^ << >> >>>`                                  | ✅   | 复用宿主 JS 语义                                                                           |
| `instanceof` / `in`                                     | ✅   |                                                                                            |
| 逻辑与 / 逻辑或                                         | ✅   | 短路                                                                                       |
| 赋值 `=` 与复合 `+= -= *= /= %=`                        | ✅   |                                                                                            |
| 自增 / 自减 `++ --`（前缀 / 后缀）                      | 🟡   | 仅标识符                                                                                   |
| 成员 `a.b` / `a[b]`                                     | ✅   |                                                                                            |
| 调用 `fn()` / `obj.method()`                            | ✅   | 保留 this                                                                                  |
| 三元 `?:`                                               | ✅   |                                                                                            |
| 逗号运算符 `(a, b)`                                     | ✅   |                                                                                            |
| `this`                                                  | ✅   |                                                                                            |
| 对象 / 数组字面量                                       | ✅   |                                                                                            |
| `if / else`、`while`、`for(;;)`                         | ✅   |                                                                                            |
| `do...while`                                            | ✅   |                                                                                            |
| `switch`                                                | ✅   |                                                                                            |
| `break` / `continue`                                    | ✅   | 支持 break/continue label                                                                  |
| `return`、`throw`                                       | ✅   | `try`/`catch`/`finally` 内 `return` 均先执行 `finally`；`finally` 内 `return` 覆盖未决完成 |
| `try / catch / finally`                                 | 🟡   | `try` 内 `break`/`continue` 不触发 `finally`                                               |
| `with`                                                  | ❌   |                                                                                            |
| `debugger`                                              | ✅   | 空操作                                                                                     |
| 函数声明 / 函数表达式                                   | ✅   | 简单标识符参数                                                                             |
| `new` 构造（宿主构造器）                                | ✅   |                                                                                            |
| `eval` / `Function`                                     | 🟡   | 宿主原样调用（间接 eval，全局作用域）；动态生成的代码无法被虚拟化                          |
| `arguments`                                             | 🟡   | 无参数别名语义                                                                             |

## 2. ES2015（ES6）

| 语法                                      | 状态 | 备注                                                                                       |
| ----------------------------------------- | ---- | ------------------------------------------------------------------------------------------ |
| `let` / `const`                           | 🟡   | TDZ 已强制（提前访问抛 `ReferenceError`）；但块级作用域存在泄漏（块内 `let` 在块外仍可见） |
| 默认参数 `function f(a = 1)`              | ✅   |                                                                                            |
| rest 参数 `function f(...xs)`             | ✅   |                                                                                            |
| 解构参数 `function f({a}, [b])`           | ✅   | 含默认值、嵌套、rest                                                                       |
| 解构变量声明 `const {a} = o`              | ✅   | 数组 / 对象、嵌套、默认、rest                                                              |
| 箭头函数 `() => {}`                       | 🟡   | 块体与表达式体；词法 this 近似                                                             |
| 模板字符串 `` `x${y}` ``                  | ✅   | 含标签模板（`raw`）                                                                        |
| 展开 / 剩余 `...x`（数组 / 调用 / `new`） | ✅   | 走迭代协议；对象展开见 ES2018                                                              |
| `class` 声明 / 表达式                     | ✅   | `constructor` + 实例方法；类声明有 TDZ（提前访问抛 `ReferenceError`）                      |
| `new` 构造 VM 类                          | ✅   | 类为可构造函数                                                                             |
| 计算属性名 `{ [k]: v }` / `obj[k]`        | ✅   |                                                                                            |
| 对象方法简写 `{ m() {} }`                 | ✅   |                                                                                            |
| getter / setter                           | ✅   | 对象字面量与 class 访问器（经 `defineProperty` 安装，宿主可调用）                          |
| `static` 方法 / 字段                      | ✅   | 静态方法 + 静态字段（可引用类名）                                                          |
| `extends` / `super`                       | ✅   | 父构造调用 + 方法 / 静态 `super` + 默认派生构造 + 静态继承                                 |
| 生成器 `function*` / `yield`              | ✅   | yield / next / for...of / `yield*` 委托（含返回值 / 发送值）                               |
| `for...in` / `for...of`                   | ✅   | 数组/字符串/可迭代对象                                                                     |
| ESM `import` / `export`                   | ✅   | import 作为宿主全局；export 保留                                                           |
| 动态 `import()`                           | ✅   | 宿主 importFn 加载，返回模块命名空间 Promise；支持动态 specifier / options                 |
| `new.target`                              | ✅   | 构造器 / super 链中为被 new 的类；普通调用为 `undefined`                                   |
| `import.meta`                             | ✅   | 宿主提供的模块元对象（每模块一份，可含 `url` / `resolve` 等）                              |
| `Symbol`                                  | ✅   | 作为宿主值                                                                                 |

## 3. ES2016

| 语法                       | 状态 | 备注             |
| -------------------------- | ---- | ---------------- |
| 指数运算符 `**`            | ✅   | 右结合；含 `**=` |
| `Array.prototype.includes` | ✅   | 宿主方法         |

## 4. ES2017

| 语法                        | 状态 | 备注                           |
| --------------------------- | ---- | ------------------------------ |
| `async` / `await`           | ✅   | 生成器式挂起/恢复 + 任务调度器 |
| `Object.entries` / `values` | ✅   | 宿主方法                       |

## 5. ES2018

| 语法                                | 状态 | 备注                                           |
| ----------------------------------- | ---- | ---------------------------------------------- |
| 对象 / 数组展开 `{...x}` / `[...x]` | ✅   | 走迭代协议；对象展开复制自有可枚举属性         |
| 异步迭代 `for await`                | 🟡   | 仅 async 可迭代对象；缺 `Symbol.iterator` 回退 |
| `Promise.prototype.finally`         | ✅   | 宿主方法                                       |

## 6. ES2019

| 语法                              | 状态 | 备注     |
| --------------------------------- | ---- | -------- |
| 可选 catch 绑定 `try {} catch {}` | ✅   |          |
| `Array.flat` / `flatMap`          | ✅   | 宿主方法 |
| `Object.fromEntries`              | ✅   | 宿主方法 |

## 7. ES2020

| 语法                 | 状态 | 备注                                                              |
| -------------------- | ---- | ----------------------------------------------------------------- |
| 可选链 `?.`          | ✅   | 成员/计算属性/调用；保留 this                                     |
| 空值合并 `??`        | ✅   | 仅 null/undefined 走右侧                                          |
| `BigInt`             | ✅   | 字面量 + 算术 / 比较；常量池新增 bigint tag，序列化以十进制串往返 |
| `Promise.allSettled` | ✅   | 宿主方法                                                          |

## 8. ES2021

| 语法                             | 状态 | 备注     |
| -------------------------------- | ---- | -------- |
| 数字分隔符 `1_000`               | ✅   | 词法层面 |
| 逻辑赋值 `&&= /                  |      | = / ??=` | ✅  | 短路语义 |
| `Promise.any` / `AggregateError` | ✅   | 宿主能力 |

## 9. ES2022

| 语法                          | 状态 | 备注                                                      |
| ----------------------------- | ---- | --------------------------------------------------------- |
| 类字段 `class C { x = 1 }`    | ✅   | 实例字段注入构造器（派生类在 super 之后），可捕获外层变量 |
| 私有字段 `#x`                 | ✅   | 实例 + 静态；品牌检查（未实例化访问抛 `TypeError`）       |
| 私有方法 / 访问器 `#m()`/`#x` | 🟡   | 实例 + 静态；不做品牌检查（仅私有字段做）                 |
| 静态块 `static { ... }`       | ✅   | 类定义时按声明序执行，可引用类名 / 外层变量 / 静态字段    |
| 计算类字段名 / 方法名 `[k]`   | ✅   | key 在类定义作用域按声明序求值，实例字段名经构造器捕获    |
| 顶层 `await`                  | ❌   | VM 为函数入口模型，无模块顶层（仅函数内部 `await` 支持）  |
| `at()` / `Object.hasOwn`      | ✅   | 宿主方法                                                  |

## 10. ES2023

| 语法                                                    | 状态 | 备注                        |
| ------------------------------------------------------- | ---- | --------------------------- |
| Hashbang 注释 `#!`                                      | ✅   | 解析层面（`allowHashBang`） |
| 新宿主方法（`Object.groupBy` 等）                       | ✅   | 作为宿主 API 调用           |
| `Array` / `String` 新方法（`findLast` / `toSorted` 等） | ✅   | 宿主方法                    |

## 11. ES2024

| 语法                                             | 状态 | 备注     |
| ------------------------------------------------ | ---- | -------- |
| `Array.fromAsync`                                | ✅   | 宿主方法 |
| `Promise.withResolvers`                          | ✅   | 宿主方法 |
| `String.prototype.isWellFormed` / `toWellFormed` | ✅   | 宿主方法 |

## 12. ES2025

| 语法                                                                                                                   | 状态 | 备注                                                                       |
| ---------------------------------------------------------------------------------------------------------------------- | ---- | -------------------------------------------------------------------------- |
| 显式资源管理 `using` / `await using`                                                                                   | ✅   | 块级隐式 `try/finally` 释放；支持 `Symbol.dispose` / `Symbol.asyncDispose` |
| `Float16Array`                                                                                                         | ✅   | 宿主全局类型                                                               |
| `RegExp.escape`                                                                                                        | ✅   | 宿主方法                                                                   |
| `Promise.try`                                                                                                          | ✅   | 宿主方法                                                                   |
| `Iterator` 助手（`map`/`filter`/`take`/`drop`/`flatMap`/`reduce`/`toArray` 等）                                        | ✅   | 宿主方法（`Iterator.prototype` / `Iterator.from`）                         |
| `Set` 集合运算（`union`/`intersection`/`difference`/`symmetricDifference`/`isSubsetOf`/`isSupersetOf`/`isDisjointOf`） | ✅   | 宿主方法                                                                   |
| `Error.isError`                                                                                                        | ✅   | 宿主方法                                                                   |
| `Atomics.pause`                                                                                                        | ✅   | 宿主方法                                                                   |
| `Uint8Array` 编解码（`toBase64`/`toHex`/`fromBase64`/`fromHex`）                                                       | ✅   | 宿主方法                                                                   |
| 正则修饰符 `(?i:...)` / `v` flag                                                                                       | ✅   | 解析器 + 宿主 RegExp 支持                                                  |
| `import defer` / `import source`（提案）                                                                               | ❌   | 未进入标准，解析器层面拒绝                                                 |
| 装饰器（提案）                                                                                                         | ❌   | 未进入标准，解析器层面拒绝                                                 |

---

## 13. 明确不支持清单（边界）

以下语法**一律拒绝虚拟化**（保留原生或报错）：

- **语句**：`with`
- **顶层**：`await`（VM 为函数入口模型，无模块顶层）
- **提案 / 非标准**：装饰器、`import defer` / `import source` 等未进入 ECMAScript 标准的语法
- **说明**：`with` 已在 Test262 忽略清单中（见 `tests/test262/ignore.txt`），不纳入覆盖率。

## 14. 限制汇总（🟡 明细）

| 语法 / 特性         | 限制                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------ |
| `let` / `const`     | TDZ 已强制（提前访问抛 `ReferenceError`）；但块级作用域存在泄漏（块内 `let` 在块外仍可见） |
| 箭头函数            | 词法 `this` 为近似实现                                                                     |
| `arguments`         | 无参数别名（`arguments[0]` 与形参不联动）                                                  |
| `delete`            | 仅成员目标（`delete obj.x`），不支持标识符                                                 |
| `++` / `--`         | 仅标识符（不支持 `++obj.x`）                                                               |
| `try/catch/finally` | `try` 内 `break`/`continue` 不触发 `finally`                                               |
| `for await...of`    | 仅 async 可迭代对象；缺 `Symbol.iterator` 回退（同步可迭代对象会报错）                     |
| 私有方法 / 访问器   | 不做品牌检查（仅私有字段做）                                                               |
| `eval` / `Function` | 宿主原样调用（间接 eval，全局作用域，不访问 VM 局部；动态代码不可虚拟化）                  |

## 15. 备注

- 本矩阵随实现更新；新增语法支持前，需先定义语义、实现编译 + Runtime、补差分测试并更新本文件。
- 未列出的语法默认视为**不支持**。
- 完整架构见 [../DESIGN.md](../DESIGN.md)。

---
title: 性能基准
description: Byteveil VM 执行性能随提交历史的变化趋势，最近 100 次提交。
---

# 性能基准

本页展示 Byteveil VM 执行性能随每次提交的变化趋势。CI 在每次 `main` 分支提交后自动运行基准套件，结果保留最近 100 次提交。

<BenchmarkTable />

## 基准场景

| 场景                     | 说明                                                   |
| ------------------------ | ------------------------------------------------------ |
| `arithmetic-sum`         | 简单整数累加循环（`s += i`），累加器架构的核心受益场景 |
| `object-property-access` | 对象属性嵌套访问，GET_PROPERTY 内联优化的受益场景      |
| `array-sum`              | 数组下标遍历累加                                       |
| `nested-loop`            | 双重循环乘法累加（矩阵乘法形态）                       |
| `string-concat`          | 字符串循环拼接                                         |
| `recursive-fib`          | 递归斐波那契，帧创建/操作数栈开销                      |
| `conditional-branch`     | 条件分支（if-else）                                    |
| `logical-ops`            | 逻辑运算（&&,                                          |        | , !） |
| `closure-capture`        | 闭包捕获，环境链/Cell 分配                             |
| `exception-throw`        | 循环内 throw/catch/finally，异常表处理器               |
| `deep-recursion`         | 深度递归调用                                           |
| `array-iteration`        | for...of 迭代器协议                                    |
| `for-in-keys`            | for-in 枚举对象键                                      |
| `for-of-destructure`     | for-of 解构赋值                                        |
| `generator-sum`          | 生成器函数 + for...of                                  |
| `custom-iterator`        | 自定义迭代器                                           |
| `switch-dispatch`        | switch 语句分支                                        |
| `labeled-break`          | 标签 break                                             |
| `do-while-sum`           | do-while 循环                                          |
| `try-finally`            | try-finally 块                                         |
| `template-string`        | 模板字符串                                             |
| `regex-match`            | 正则表达式匹配                                         |
| `optional-chain`         | 可选链 (?.) 和空值合并 (??)                            |
| `class-basic`            | 类实例字段/方法                                        |
| `class-inherit`          | 类继承与 super                                         |
| `class-private`          | 私有字段 (#count)                                      |
| `bitwise-ops`            | 位运算 (&                                              | ^ >>>) |
| `exponentiation`         | 指数运算符 (**)                                        |
| `default-params`         | 默认参数                                               |
| `rest-params`            | rest 参数 (...args)                                    |
| `destructuring-param`    | 解构参数                                               |
| `arrow-fn`               | 箭头函数闭包                                           |
| `bigint-ops`             | BigInt 运算                                            |
| `object-spread`          | 对象展开 {...}                                         |
| `array-spread`           | 数组展开 [...]                                         |
| `using-resource`         | using 显式资源管理                                     |
| `arguments-obj`          | arguments 对象                                         |
| `nullish-coalescing`     | 空值合并 (??)                                          |

## 指标说明

- **VM Time**：虚拟机执行 5000 次迭代的总耗时（ms），越低越好。
- **Native Time**：原生 JS 执行相同逻辑的耗时（ms），作为参考基线。
- **Slowdown**：VM / Native 的减速倍数，越接近 1 越好。
- **Output Size**：虚拟化产物的输出体积（字节）。

## 数据更新

基准数据在每次 `main` 分支提交后由 GitHub Actions 自动更新，仅保留最近 100 次提交的记录。

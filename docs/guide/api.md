# 编程式 API

安装、包入口与运行时引入方式见 [API 参考（npm 包与入口）](./api-reference.md)。本文聚焦 `byteveil` 的编程式 API。

`byteveil` 重新导出了 `@byteveil/core` 的全部公共 API。

```ts
import {
  obfuscate,
  compile,
  findVirtualizationCandidates,
  disassemble,
} from "byteveil";
```

`execute()` 等编译器构件位于进阶入口 `@byteveil/core/advanced`，见下方「进阶入口」。

## obfuscate(source, options?)

把源码中的目标函数编译为字节码，生成替换后的源码与运行时初始化代码。

```ts
import { obfuscate } from "byteveil";

const { code, diagnostics } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" },
  functionName: "checksum",
  seed: 2026,
  fallback: "native",
  compression: true,
});
```

### 选项

| 选项                              | 默认值             | 说明                                                                                   |
| --------------------------------- | ------------------ | -------------------------------------------------------------------------------------- |
| `sourceType`                      | `"module"`         | `"script"` 或 `"module"`                                                               |
| `ecmaVersion`                     | `"latest"`         | 传给解析器的 ECMAScript 版本                                                           |
| `functionName`                    | —                  | 只虚拟化指定名称的函数                                                                 |
| `selection`                       | `"auto"`           | `"auto"` 有标注时只选标注函数，否则选全部函数；`"annotated"` 只选标注函数              |
| `moduleBody`                      | `false`            | 保留 `import` / `export`，把其余模块顶层语句整体虚拟化                                 |
| `hostBindings`                    | `"bridge"`         | 模块顶层绑定的桥接方式：`"bridge"` / `"off"` / `"error"`                               |
| `format`                          | `"module"`         | 输出格式：`"module"`、`"commonjs"` 或 `"iife"`                                         |
| `seed`                            | `0`                | Opcode 随机化种子；相同种子得到可复现映射                                              |
| `fallback`                        | `"error"`          | `"native"` 保留无法编译的函数；`"error"` 直接抛错                                      |
| `runtime`                         | `{ mode: "none" }` | 产物如何获得运行时：`none` / `import`（module 或 commonjs）/ `inline`（需传 `source`） |
| `bytecode`                        | —                  | 直接提供已序列化字节码，跳过源码编译（配合 `functionId`）                              |
| `functionId`                      | `0`                | 使用外部字节码时的入口函数编号                                                         |
| `compression`                     | `false`            | 对容器载荷使用 LZSS 压缩，仅在确实变小时采用                                           |
| `globalCode`                      | `false`            | 目标函数代表脚本全局代码；测试等特殊场景使用                                           |
| `aggregate`                       | `"function"`       | `"module"` 把多个目标合进同一模块，共享常量池与一份运行时实例                          |
| `obfuscation.constantPoolShuffle` | `true`             | 默认开启；配合 `seed` 扰动常量池布局，设 `false` 关闭                                  |

### 返回值

| 字段          | 说明                                                     |
| ------------- | -------------------------------------------------------- |
| `code`        | 最终源码（含运行时初始化与替换后的函数）                 |
| `diagnostics` | `Diagnostic[]`，包含 info / warning                      |
| `usedOpcodes` | 本次产物使用的逻辑 Opcode 集合，可用于生成精简运行时原型 |

::: tip 运行时与输出格式
默认输出 `module` 格式，会自动插入 `import { createRuntime } from "byteveil/runtime";`。若使用 `format: "commonjs"`，运行时改用 `require("byteveil/runtime")` 引入，源码中的 `import` / `export` 会转成 `require` / `exports`。若使用 `format: "iife"`，产物中的 `createRuntime(...)` 是自由变量，需要在使用作用域中自行提供全局运行时。
:::

## 运行时入口

运行时是完整的单一入口，核心解释器连同 class / 私有成员、迭代协议、方法 / 访问器等全部特性一起装配，不再按产物拆出精简版本：

| 入口               | 内容                      |
| ------------------ | ------------------------- |
| `byteveil/runtime` | 核心解释器 + 全部语法特性 |

`@byteveil/core/runtime` 提供等价入口。`runtime: { mode: "import", specifier }` 可替换为自定义运行时模块；`runtime: { mode: "inline", source }` 需要传入已打包好的运行时源码（包含 `createRuntime`），产物将自包含运行。

## compile(source, options?)

只做编译，返回字节码模块与 IR，不生成源码。

```ts
import { compile } from "byteveil";
import { execute } from "@byteveil/core/advanced";

const { module, name } = compile(`function add(a, b) { return a + b; }`, {
  functionName: "add",
});

const value = execute(module, { args: [1, 2] }); // 3
```

`compile()` 遇到不支持的语法会抛错；需要回退策略时使用 `obfuscate()`。

## findVirtualizationCandidates(source, options?)

解析源码并返回函数候选与资格分析。CLI 的 `list` 命令就是基于它实现的。

```ts
import { findVirtualizationCandidates } from "byteveil";

const report = findVirtualizationCandidates(source, {
  sourceType: "module",
});

for (const fn of report.functions) {
  console.log(fn.name, fn.eligible, fn.reason);
}
```

## 进阶入口 `@byteveil/core/advanced`

主入口只保留稳定 API。IR、字节码构建器、Opcode 映射、执行桥接 `execute()` 等实现构件放在 `@byteveil/core/advanced`，升级时可能变动，不承诺兼容。

## 反汇编

```ts
import { disassemble } from "byteveil";

console.log(disassemble(module));
```

适合开发期核对指令序列；发布产物仍可被逆向，反汇编只用于调试与差分测试。

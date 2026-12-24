# 编程式 API

`byteveil` 重新导出了 `@byteveil/core` 的全部公共 API。

```ts
import {
  obfuscate,
  compile,
  createRuntime,
  findVirtualizationCandidates,
  decodeRegModuleBinary,
  disassembleRegModule,
  encodeRegModuleBinary,
} from "byteveil";
```

编译产物的同步执行（`execute` / `executeFunction` / `createExecutor`）由 `@byteveil/core/advanced` 提供。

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

| 选项                              | 默认值             | 说明                                                          |
| --------------------------------- | ------------------ | ------------------------------------------------------------- |
| `sourceType`                      | `"module"`         | `"script"` 或 `"module"`                                      |
| `ecmaVersion`                     | `"latest"`         | 传给解析器的 ECMAScript 版本                                  |
| `functionName`                    | —                  | 只虚拟化指定名称的函数                                        |
| `moduleBody`                      | `false`            | 保留 `import` / `export`，把其余模块顶层语句整体虚拟化        |
| `format`                          | `"module"`         | 输出格式：`"module"` 或 `"iife"`                              |
| `seed`                            | `0`                | 常量池字符串掩码种子；相同种子产物可复现                      |
| `fallback`                        | `"error"`          | `"native"` 保留无法编译的函数；`"error"` 直接抛错             |
| `runtime`                         | `{ mode: "none" }` | 产物如何获得运行时：`none` / `import`（仅 module）/ `inline`  |
| `bytecode`                        | —                  | 直接提供 v18 寄存器容器字节码（`BVRG`），跳过源码编译         |
| `functionId`                      | `0`                | 使用外部字节码时的入口函数编号                                |
| `compression`                     | `false`            | 对容器载荷使用 LZSS 压缩，仅在确实变小时采用                  |
| `aggregate`                       | `"function"`       | `"module"` 把多个目标合进同一模块，共享常量池与一份运行时实例 |
| `obfuscation.constantPoolShuffle` | `false`            | 配合 `seed` 扰动常量池布局                                    |

### 返回值

| 字段          | 说明                                     |
| ------------- | ---------------------------------------- |
| `code`        | 最终源码（含运行时初始化与替换后的函数） |
| `diagnostics` | `Diagnostic[]`，包含 info / warning      |

::: tip 运行时与输出格式
默认输出 `module` 格式，会自动插入 `import { createRuntime } from "byteveil/runtime";`。若使用 `format: "iife"`，产物中的 `createRuntime(...)` 是自由变量，需要在使用作用域中自行提供全局运行时。
:::

## 运行时入口

运行时是完整的单一入口，寄存器 VM 解释器连同 class / 私有成员、迭代协议、方法 / 访问器等全部特性一起装配，不再按产物拆出精简版本：

| 入口               | 内容                            |
| ------------------ | ------------------------------- |
| `byteveil/runtime` | 寄存器 VM 解释器 + 全部语法特性 |

`@byteveil/core/runtime` 提供等价入口。`runtime: { mode: "import", specifier }` 可替换为自定义运行时模块。

## compile(source, options?)

只做编译，返回寄存器模块（`RegModule`）与 IR，不生成源码。

```ts
import { compile, encodeRegModuleBinary } from "byteveil";
import { execute } from "@byteveil/core/advanced";

const { module, name } = compile(`function add(a, b) { return a + b; }`, {
  functionName: "add",
});

const bytes = encodeRegModuleBinary(module);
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

## 反汇编与容器编解码

```ts
import {
  compile,
  decodeRegModuleBinary,
  disassembleRegModule,
  encodeRegModuleBinary,
} from "byteveil";

const { module } = compile(`function add(a, b) { return a + b; }`);
const bytes = encodeRegModuleBinary(module);
const restored = decodeRegModuleBinary(bytes);
console.log(disassembleRegModule(restored));
```

适合开发期检查常量池、函数表与代码段；发布产物仍可被逆向，反汇编只用于调试与差分测试。

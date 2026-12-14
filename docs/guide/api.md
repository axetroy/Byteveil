# 编程式 API

`byteveil` 重新导出了 `@byteveil/core` 的全部公共 API。

```ts
import {
  obfuscate,
  compile,
  execute,
  findVirtualizationCandidates,
  disassemble,
  version,
} from "byteveil";
```

## obfuscate(source, options?)

把源码中的目标函数编译为字节码，生成替换后的源码与运行时初始化代码。

```ts
import { obfuscate } from "byteveil";

const { code, diagnostics } = obfuscate(source, {
  format: "module",
  emitRuntimeImport: true,
  functionName: "checksum",
  seed: 2026,
  fallback: "native",
  compression: true,
});
```

### 选项

| 选项                              | 默认值               | 说明                                                          |
| --------------------------------- | -------------------- | ------------------------------------------------------------- |
| `sourceType`                      | `"module"`           | `"script"` 或 `"module"`                                      |
| `ecmaVersion`                     | `"latest"`           | 传给解析器的 ECMAScript 版本                                  |
| `functionName`                    | —                    | 只虚拟化指定名称的函数                                        |
| `format`                          | `"module"`           | 输出格式：`"module"` 或 `"iife"`                              |
| `seed`                            | `0`                  | Opcode 随机化种子；相同种子得到可复现映射                     |
| `fallback`                        | `"error"`            | `"native"` 保留无法编译的函数；`"error"` 直接抛错             |
| `runtimeSpecifier`                | `"byteveil/runtime"` | 运行时模块标识符，用于自动插入 import                         |
| `emitRuntimeImport`               | `false`              | 是否在产物中写入运行时 `import`（仅 `format: "module"` 可用） |
| `bytecode`                        | —                    | 直接提供已序列化字节码，跳过源码编译（配合 `functionId`）     |
| `functionId`                      | `0`                  | 使用外部字节码时的入口函数编号                                |
| `compression`                     | `false`              | 对容器载荷使用 LZSS 压缩，仅在确实变小时采用                  |
| `aggregate`                       | `"function"`         | `"module"` 把多个目标合进同一模块，共享常量池与一份运行时实例 |
| `obfuscation.constantPoolShuffle` | `false`              | 配合 `seed` 扰动常量池布局                                    |

### 返回值

| 字段          | 说明                                     |
| ------------- | ---------------------------------------- |
| `code`        | 最终源码（含运行时初始化与替换后的函数） |
| `diagnostics` | `Diagnostic[]`，包含 info / warning      |

::: tip 运行时与输出格式
默认输出 `module` 格式，会自动插入 `import { createRuntime } from "byteveil/runtime";`。若使用 `format: "iife"`，产物中的 `createRuntime(...)` 是自由变量，需要在使用作用域中自行提供全局运行时。
:::

## 运行时入口

运行时是完整的单一入口，核心解释器连同 class / 私有成员、迭代协议、方法 / 访问器等全部特性一起装配，不再按产物拆出精简版本：

| 入口               | 内容                      |
| ------------------ | ------------------------- |
| `byteveil/runtime` | 核心解释器 + 全部语法特性 |

`@byteveil/core/runtime` 提供等价入口。`runtimeSpecifier` 可替换为自定义运行时模块。

## compile(source, options?)

只做编译，返回字节码模块与 IR，不生成源码。

```ts
import { compile, execute } from "byteveil";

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

## 反汇编

```ts
import { disassemble } from "byteveil";

console.log(disassemble(module));
```

适合开发期核对指令序列；发布产物仍可被逆向，反汇编只用于调试与差分测试。

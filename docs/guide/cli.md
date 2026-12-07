# 命令行（CLI）

安装 `byteveil` 包后即可使用 `byteveil` 命令。不带子命令时默认执行 `list`。

## byteveil list

列出文件中的函数候选，并给出资格分析结果。

```bash
byteveil list src.js
byteveil list src.js --quiet
```

| 选项                   | 默认值   | 说明                           |
| ---------------------- | -------- | ------------------------------ |
| `--source-type <type>` | `module` | 解析模式：`script` 或 `module` |
| `--quiet`              | `false`  | 只输出函数名，适合脚本处理     |

普通输出会显示每个函数的源码区间、参数个数、`@virtualize` / `@native` 指令以及是否可虚拟化。

## byteveil build

把源码中的目标函数编译为字节码，替换为运行时调用，并写出产物。

```bash
byteveil build src.js -o protected.js
byteveil build src.js -o protected.js --format iife --seed 42
byteveil build src.js --function checksum
```

| 选项                | 默认值        | 说明                                           |
| ------------------- | ------------- | ---------------------------------------------- |
| `-o, --out <file>`  | `byteveil.js` | 输出文件                                       |
| `--format <format>` | `module`      | `module`（插入运行时 import）或 `iife`         |
| `--function <name>` | 全部候选      | 只虚拟化指定函数                               |
| `--seed <n>`        | 未设置        | 随机种子；相同种子产生可复现的物理 Opcode 映射 |

`module` 产物会带一行 `import { createRuntime } from "byteveil/runtime";`，由打包器解析。`iife` 产物不会内嵌运行时，CLI 会在 stderr 给出提示，需要在使用方全局提供 `createRuntime`。

## byteveil inspect

`inspect` 目前是占位实现：会提示字节码反汇编尚未接入 CLI，并退化为输出函数候选列表。反汇编器本身已经由 `@byteveil/core` 导出，可在编程式 API 中使用。

## 退出码与诊断

- 解析失败、目标函数无资格或编译失败时，命令以非零退出码结束。
- 警告（例如某个候选被回退为原生）会写入 stderr，不改变成功产物的写出。
- 建议在 CI 中保留 stderr，便于定位被拒绝的语法。

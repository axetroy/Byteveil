# 命令行（CLI）

安装 `byteveil` 包后即可使用 `byteveil` 命令。不带子命令时默认执行 `list`。`byteveil --version`（或 `-v`）打印版本号。

## byteveil list

列出文件中的函数候选，并给出资格分析结果。

```bash
byteveil list src.js
byteveil list src.js --quiet
```

| 选项      | 默认值  | 说明                       |
| --------- | ------- | -------------------------- |
| `--quiet` | `false` | 只输出函数名，适合脚本处理 |

解析模式自动识别：优先按 ES 模块解析，失败时回退按脚本解析。普通输出会显示每个函数的源码区间、参数个数、`@virtualize` / `@native` 指令以及是否可虚拟化。

## byteveil build

把源码中的目标函数编译为字节码，替换为运行时调用，并写出产物。

```bash
byteveil build src.js -o protected.js
byteveil build src.js -o protected.js --format module --seed 42
byteveil build src.js --function checksum
```

| 选项                         | 默认值        | 说明                                                                                          |
| ---------------------------- | ------------- | --------------------------------------------------------------------------------------------- |
| `-o, --out <file>`           | `byteveil.js` | 输出文件                                                                                      |
| `--format <format>`          | `module`      | `module`（自动插入运行时 import）、`commonjs`（require）或 `iife`（createRuntime 为自由变量） |
| `--function <name>`          | 全部候选      | 只虚拟化指定函数                                                                              |
| `--module-body`              | 关闭          | 保留 `import` / `export`，把其余模块顶层语句整体虚拟化                                        |
| `--seed <n>`                 | 未设置        | 随机种子；相同种子产生可复现的物理 Opcode 映射                                                |
| `--no-constant-pool-shuffle` | 开启          | 关闭常量池扰动（默认开启，随 `seed` 生成可复现的置换）                                        |

默认输出 `module` 格式，产物会带一行 `import { createRuntime } from "byteveil/runtime";`，由打包器解析。若使用 `--format commonjs`，运行时改用 `require("byteveil/runtime")` 引入，`import` / `export` 会转成 CommonJS。若使用 `--format iife`，产物不会内嵌运行时，其中的 `createRuntime` 是自由变量，需要在使用方全局提供。

同一文件有多个目标时默认聚合编译，共用一份运行时与字节码容器。引用模块顶层绑定时默认生成 accessor 活桥接，无需额外配置。

## byteveil inspect

先把源码编译成字节码，再打印反汇编，查看逻辑 Opcode、常量池、函数表和跳转目标。底层反汇编器由 `@byteveil/core` 的 `disassemble` 导出，也可在编程式 API 中使用。

```bash
byteveil inspect output.js
byteveil inspect output.js --function checksum
```

| 选项                    | 说明                   |
| ----------------------- | ---------------------- |
| `-f, --function <name>` | 只反汇编指定名称的函数 |

解析模式同样自动识别：优先按 ES 模块解析，失败时回退按脚本解析。

## 退出码与诊断

- 解析失败、目标函数无资格或编译失败时，命令以非零退出码结束。
- 警告（例如某个候选被回退为原生）会写入 stderr，不改变成功产物的写出。
- 建议在 CI 中保留 stderr，便于定位被拒绝的语法。

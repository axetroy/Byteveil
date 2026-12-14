---
"byteveil": patch
---

`byteveil inspect` 真正输出反汇编，不再是占位

以前它只打印候选函数并提示「反汇编尚未实现」，而 `disassemble()` 早已可用。现在先把输入编译成字节码，再打印反汇编：

- 新增 `-f, --function <name>`：只编译并反汇编指定函数
- 新增 `--source-type <script|module>`：按脚本或模块解析

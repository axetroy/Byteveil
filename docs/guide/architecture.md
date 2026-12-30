# 架构概览

Byteveil 的编译流水线分为前端、分析与 IR、后端与运行时四层。完整设计基线见仓库根目录的 [DESIGN.md](https://github.com/axetroy/Byteveil/blob/main/DESIGN.md)。

## 编译流程

```text
源码
  │  Acorn 解析（Parser 适配器）
  ▼
AST + 注释
  │  @virtualize / @native 识别、函数发现
  ▼
候选函数
  │  资格分析（Parser 能解析 ≠ VM 能执行）
  ▼
作用域 / 绑定分析
  │
  ▼
栈式 IR
  │  IR 校验、指令融合
  ▼
字节码
  │  容器序列化、可选压缩、Opcode 映射、常量池扰动
  ▼
源码补丁 + 运行时初始化
  │
  ▼
module / iife 产物
```

## 关键模块

| 层     | 目录                                 | 职责                                 |
| ------ | ------------------------------------ | ------------------------------------ |
| 前端   | `frontend/parser`, `frontend/ast`    | Parser 适配器、AST 访问、指令注释    |
| 分析   | `analysis/`                          | 作用域、绑定、资格分析               |
| IR     | `ir/`                                | 栈式中间表示、优化与验证             |
| 后端   | `backend/bytecode`, `backend/output` | 指令集、序列化、编译、源码替换与打包 |
| 运行时 | `runtime/`                           | 栈式 VM 解释器与可选特性处理器       |
| 诊断   | `diagnostics/`                       | 错误 / 警告 / 信息与格式化           |

## 运行时模型

- 函数以**扁平 Cell 数组**保存局部绑定；闭包共享同一 Cell。
- VM 使用栈式指令，操作数来自常量池、局部槽位与全局对象。
- 运行时是完整单一入口（`byteveil/runtime`），核心解释器与 class、迭代协议、方法/访问器等特性处理器一起装配。
- `async` / 生成器通过宿主挂起与恢复，运行时只负责帧与调度。
- TDZ、异常表、迭代器关闭与 `finally` 清理都在字节码层表达。

## 设计原则

1. **语义正确优先于混淆强度**：无法证明的语法应拒绝或回退。
2. **选择性虚拟化**：只处理标记的函数，避免全量改写。
3. **前端可替换**：IR 不依赖 Acorn 节点类型。
4. **运行时最小化**：产物只引用运行时入口（或显式内嵌打包好的运行时源码），虚拟化逻辑与字节码一起交付。
5. **可反汇编、可差分测试**：开发构建保留诊断，发布构建再裁剪。
6. **Parser 能解析 ≠ VM 能正确执行**：两种状态分别维护。

## 想要更深入

- [语法支持](/guide/supported-syntax)：能力边界与限制
- [编程式 API](/guide/api)：编译、执行与反汇编入口
- [DESIGN.md](https://github.com/axetroy/Byteveil/blob/main/DESIGN.md)：完整架构与协议说明

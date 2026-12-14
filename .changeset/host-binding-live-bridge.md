---
"byteveil": minor
"@byteveil/core": minor
"@byteveil/plugin": minor
---

虚拟化函数现在可以读写宿主作用域里的模块顶层绑定

- 新增 `hostBindings` 选项（默认 `"bridge"`）：为被引用到的模块顶层 `const` / `let` / `var` / `function` / `class` / `import` 生成 getter / setter，读写直达原绑定；`const` 与 `import` 的写入仍抛 `TypeError`，TDZ 语义不变
- 行为变化：这些名字此前在运行期抛 `ReferenceError`；`import` 绑定此前是取值快照，虚拟化函数内的写入会静默写进桥接对象而不同步到模块
- 新增诊断：`BYV106`（已桥接的宿主绑定）、`BYV107`（源码里有同名声明但没有桥接）、`BYV108`（引用了外层函数作用域内的绑定，无法桥接）
- 外层函数作用域里的参数与局部变量无法桥接（每次调用都有自己的绑定），现在在构建期被拒绝，而不是等到运行期抛 `ReferenceError`；`fallback: "native"` 只回退该目标
- `hostBindings: "off"` 保留旧行为；`"error"` 在检测到宿主绑定引用时中断构建
- CLI 新增 `--host-bindings <mode>`（`bridge` / `off` / `error`）
- 修复：裸标识符 `delete name` 在指向宿主绑定时原本返回 `true`，现在与原生一致返回 `false`，绑定保留
- 修复：产物辅助变量（`__bv_globals` / `__bv_opts` / `__bv_bridge_error`）现在按源码已有顶层名避让，不再与用户声明撞名导致整份产物语法错误；源码里引用到但没声明的全局名也计入避让集合，产物不再遮蔽用户本来读的全局变量；只引用（未声明）`createRuntime` 时仍注入运行时 import 与 `__byteveil` 初始化，但导入改用别名（`import { createRuntime as createRuntime1 }`），不再遮蔽源码读的那个全局
- 修复：`inlineRuntime` 内嵌运行时的包装变量（`__bv_createRuntime`）也参与避让，不再遮蔽源码中同名的全局引用；`inlineRuntimeRange()` 仍能定位避让后的运行时段
- 产物必须与这些声明留在同一模块作用域，打包器拆 chunk 或提升声明会让桥接失效；此时读取或写入会抛带绑定名的 `ReferenceError`（`host binding "名字" is unreachable from the bridge`），不再是一句无法定位的 `name is not defined`，也不会静默创建全局属性

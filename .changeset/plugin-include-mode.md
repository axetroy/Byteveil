---
"@byteveil/plugin": minor
---

新增 `includeMode` 选项，让命中 `include` 的文件可以选择虚拟化范围。默认 `"whole-file"` 保持原有行为：整文件虚拟化，不需要注释；设为 `"annotated"` 后，文件进入编译但只虚拟化带 `/* @virtualize */` 标注的函数，其余函数保持原生。

这样可以按目录或扩展名（例如 Vue / React 等框架文件的 `include: [/\.vue$/]`）圈定处理范围，再逐函数决定是否保护，而不必把整个文件都虚拟化。`@virtualize-file` 文件级标注不受影响，始终整文件虚拟化。

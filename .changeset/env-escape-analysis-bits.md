---
"@byteveil/core": patch
---

新增编译期「环境逃逸」分析位：`FunctionIR.hasNestedFunction`（函数表 flags 位 128）
与 `FunctionIR.capturesOuter`。

`hasNestedFunction` 表示本函数体内创建了任何函数对象（嵌套函数 / 箭头 / 类方法与
访问器 / 构造器 / 静态块 / 默认参数里的函数），是「本帧环境可能被闭包持有」的保守
判定，供后续帧表示改造选择更扁平的环境表示使用。为此把子函数登记从各调用点集中到
`analyzeFunction`，类成员与静态块此前漏登记。`capturesOuter` 表示本函数读 / 写祖先
函数的绑定（含参数初始化里的外层赋值），只暴露在 IR 层。

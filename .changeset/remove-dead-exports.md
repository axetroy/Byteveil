---
"@byteveil/core": minor
---

移除三个无消费者的遗留导出，并优化编译期函数引用检查

- 删除公开类型 `RuntimeFeatures`、公开函数 `toUint8ArrayLiteral`：`RuntimeFeatures` 是早期「按需裁剪运行时」设计残留，特性系统早已改为另一套实现，该接口从未被使用；`toUint8ArrayLiteral` 自 base64 方案启用后无调用者。两者均未被文档推荐，若有外部代码引用需自行改成本地实现（破坏点）
- 删除 `@byteveil/core/advanced` 里 `IRBuilder.emitReadGlobal`：早期读全局的辅助方法，现由 IR 直接发射，无调用者
- `compileSwitch` 构造 case 列表时直接携带原下标，消除逐次线性查找
- 判断函数声明是否被引用时按绑定建索引，把对每个声明全树扫描的 O(F×R) 降为建表一次加按绑定查表

---
"byteveil": patch
"@byteveil/core": patch
"@byteveil/plugin": patch
---

修正 arguments 对象的性能回退

- 对只读取 arguments 属性的函数使用轻量等价对象，避免每次调用构造完整描述符对象
- 其余场景的纯 JS 回退对象也改用定长字面量与复用描述符构造
- 不使用 `eval` / `new Function`，不依赖 Node.js 或浏览器 API；严格 CSP 下语义不变
- 无行为变化：arguments 的属性、映射、严格模式毒丸访问器与宿主桥接语义保持不变

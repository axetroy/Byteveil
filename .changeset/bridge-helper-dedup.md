---
"@byteveil/core": patch
"@byteveil/plugin": patch
"byteveil": patch
---

合并宿主绑定桥接的重复生成代码：把错误包装、TDZ 检查和 const 写入检查收敛到一个 `__bv_bridge` 辅助函数，每个绑定只保留简短的 getter/setter 回调，减小虚拟化产物体积；运行时行为与错误信息不变，并继续避让同名用户标识符。

---
"byteveil": patch
"@byteveil/core": patch
---

类成员安装改为类专用指令，减少类定义开销与输出体积

- 方法、getter/setter 与 constructor 占位不再在运行时创建描述符对象并逐字段 `SET_PROPERTY`，也不再查找和调用全局 `Object.defineProperty`；改由 `DEFINE_CLASS_METHOD` / `DEFINE_CLASS_GETTER` / `DEFINE_CLASS_SETTER` / `DEFINE_CLASS_CONSTRUCTOR` 四条类专用指令一次完成，处理器放在 classes 特性表里，不扩大解释器热 switch
- 字节码格式版本升至 21；类成员安装不再依赖可被改写或缺失的全局 Object
- 输出体积：`class-basic` 919 → 647 字节、`class-inherit` 1157 → 857 字节、`class-private` 845 → 593 字节
- 基准实测（同进程交替 A/B，自适应多轮取最小值/中位数，HEAD → 新构建）：`class-basic` 0.91× / 0.88×、`class-inherit` 0.96× / 0.94×、`class-private` 0.91× / 0.93×、循环内反复建类场景 0.66× / 0.86×；非类场景在噪声内，无回退

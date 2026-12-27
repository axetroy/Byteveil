---
"@byteveil/core": minor
---

perf(core): 连续整数 case 的 switch 编译为跳转表

编译期识别唯一且连续的安全整数 case（≥3 个），生成 `switch-int-table` IR 指令与新增的 `SWITCH_INT_TABLE` 字节码（常量池保存 `"min;t0,t1,...,default"` 目标表），运行时只做一次整数范围检查即可按下标跳转，替代线性 `EQUAL_STRICT` 比较链；其他 case 形态回退原路径。同步 IR 后继/验证/槽位重映射、预解码目标表重映射与序列化路径。字节码格式版本升至 29。

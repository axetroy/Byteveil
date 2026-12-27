---
"@byteveil/core": patch
"byteveil": patch
---

优化数组 for-of：下标访问快路径与两条超级指令

- 新增 `CHECK_ARRAY_ITERABLE`：一条指令完成数组与内建迭代器未篡改守卫，替代连续 11 条基础指令
- 新增 `ARRAY_INDEX_STEP_BRANCH`：每轮读 `arr.length` + 取值 + 索引自增 + 分支融合，减少循环 dispatch
- 守卫失败时完整回退原生迭代器协议，迭代中修改数组长度、稀疏数组、自定义迭代器等语义均与原生一致
- 修复此前快路径独立出口导致循环正常结束落入 HALT 的隐藏问题

for-of-destructure 基准提速约 20%，数组 for-of 产物体积减少约 22%，其余基准无回退。

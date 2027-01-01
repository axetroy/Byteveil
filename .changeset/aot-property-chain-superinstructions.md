---
"byteveil": patch
"@byteveil/core": patch
---

AOT 属性 / 索引链超级指令与分支融合

- 新增属性索引链读取指令（`GET_PROPERTY_LOCAL_CONST_INDEX`、`GET_PROPERTY_CONST_INDEX`、`GET_PROPERTY_LOCAL_DYNAMIC_INDEX`、`GET_PROPERTY_LOCAL_INDEX_CHAIN`）：把 `block.effects[i]`、`m[i][j]`、`a[b[i]]` 等读取融合成单条指令，省去中间值压栈与多次分发
- 新增属性累加指令（`*_ACCUMULATE_LOCAL_PROP*`、`*_ACCUMULATE_LOCAL_PROP_INDEX*`、`*_ACCUMULATE_LOCAL_DOUBLE_INDEX*`，共 30 条）：把 `s += o.x`、`s += o.arr[i]`、`s += m[i][j]` 等语句与值位置复合赋值融合成单条指令，getter / valueOf 求值顺序、TDZ 与 const 写保护保持一致
- 新增对象字段数组长度循环条件与回边指令（`CMP_*_LOCAL_PROP_CHAIN(_SHORT)`、`INC_CMP_*_LOCAL_PROP_CHAIN(_SHORT)`）及动态键比较分支指令（`CMP_STRICT_EQUAL_UNDEFINED_LOCAL_DYNAMIC(_SHORT)`、`CMP_STRICT_NOT_EQUAL_LOCAL_DYNAMIC_LOCAL(_SHORT)`），`i < block.effects.length`、`depths[target] === undefined`、`depths[target] !== depth` 单条分发完成
- 新指令同时支持 Cell 帧与平坦帧、常量池扰动、宽操作数与短跳升格后长形态；新增 `property-index-chain-fusion.test.ts` 差分回归测试
- `ir-stack-flow` 基准产物字节数 987 → 947，VM 耗时约下降 11%

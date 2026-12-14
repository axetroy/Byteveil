---
"@byteveil/core": minor
---

指令集元数据拆成「数值层 / 语义层」，运行时不再携带任何 opcode 名字字符串。

原先 `isa.ts` 是一张 197 条的 `{ name, operand, owner }` 表：名字与 `OP` 的键重复
一遍，操作数形状是 `"slots2-const-target-short"` 这样的字符串标签，解码器每解释一条
指令都要做两次字符串比较。运行时只需要「指令多长、跳转目标在哪」，却因此把整表
拖进运行时包（打包后约 17.5 KB）。

现在分成两层：

- `opcodes.ts`（运行时引用，**零字符串**）：`LAYOUT_*` 数字枚举、
  `OPCODE_LAYOUT`（下标 = 逻辑编号，值 = 形状）、`instructionSize` / `targetOffset` /
  `isShortTarget` / `operandCount`。
- `isa.ts`（编译器 / 工具）：`OP` 编号表（名字只写在这里）、`FEATURE_OWNERS`
  （只登记 33 条可选特性指令，未登记即核心）、`opcodeName` / `opcodeOwner` /
  `layoutLabel` 与 `featureOpcodes`。

操作数形状改用具名数字常量，人读标签改由 `layoutLabel()` 现算，写法从缩写换成
操作数序列（`slot,slot,const,target:i8`），一眼能看出编码形状；`isa-format` 的
格式快照同步更新，编号 / 宽度契约不变。

破坏性变更：移除 `OPCODE_INFO` 与 `OpcodeInfo` / `OperandKind` 类型。需要按编号查
元数据的调用方改用 `opcodeName` / `opcodeOwner` / `opcodeLayout` / `layoutLabel`；
运行时侧改用 `opcodes.ts` 的 `instructionSize` 等函数。

新增门禁：`pnpm run check:runtime`（也在 `pnpm test` 里跑）打包运行时入口，断言
`isa.ts` 不在打包图里、产物中没有任何 opcode 名字或形状标签；`compiled-output`
用例再断言编译产物本身也不携带这些名字。

体积：运行时入口打包（`runtime-entry` → ESM）未压缩 217.9 → 200.3 KB（−17.5 KB），
min 后 104.0 → 88.8 KB（**−15.2 KB，−14.6%**）。冷启动（解码 + 校验 +
`createRuntime`，7 µs 量级）与热执行 A/B 均在噪声内——这条改动买的是体积与
可读性，不是速度。

验证：vitest 951/951（129 文件）、Test262 17006/17006（mismatch=0）、
check-dispatch 197 逻辑指令 / 88 内联、typecheck / lint / prettier 全绿。

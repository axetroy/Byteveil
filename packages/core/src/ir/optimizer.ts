/**
 * IR 优化 / 融合。
 *
 * 在 IR 层（尚未分配代码偏移）做与语义无关的精简：
 * - `push-const k` + 算术二元运算 → `binary-const`（指令融合）
 * - 常量折叠：`push-const a; push-const b; binary op` → `push-const (a op b)`
 * - `binary-const` 折叠：`push-const a; binary-const op k` → `push-const (a op k)`
 * - 比较 + 条件跳转融合：`load-local2 a b; binary op` + `branch` → `cmp-branch`
 * - 空操作剔除：`dup; pop`、`push-const; pop`、`push-undefined; pop`
 * - 跳转线索化（jump threading）与不可达基本块消除
 *
 * 折叠仅在能安全复现 JS 语义时进行（对象比较、抛错情况一律跳过）。
 */

import type { BindingId } from "../analysis/binding.js";
import type { Constant } from "../bytecode/container.js";
import {
  TEMP_BINDING_BASE,
  type AccumOperator,
  type ArithAccumOperator,
  type BasicBlock,
  type BinaryOperator,
  type BlockId,
  type CompareOperator,
  type FunctionIR,
  type IRInstruction,
  type LoopPlanInstruction,
  type Terminator,
  type UnaryOperator,
} from "./nodes.js";
import { fnNameBindingIds } from "../analysis/binding.js";
import { stackEffect } from "./verifier.js";
import {
  NO_FOLD,
  foldConstantBinary,
  foldConstantUnary,
  isTruthyConstant,
} from "./fold.js";
import {
  blockSuccessors,
  controlSuccessors,
  instructionTargets,
} from "./successors.js";
import { slotAccess } from "./slots.js";
import {
  LOOP_PROGRAM_BREAK_TARGET,
  loopPlanWrites,
  loopProgramAccesses,
  type LoopPlanBound,
  type LoopPlanCompare,
  type LoopProgramAccumOperator,
  type LoopProgramBinaryOperator,
  type LoopProgramOp,
  type LoopProgramUnaryOperator,
} from "./loop-plan.js";

const FUSABLE = new Set<BinaryOperator>(["+", "-", "*", "/", "%"]);

/** 程序计划 switch 累加分派允许的运算符（与 applyMiniBinary 支持的编号一致）。 */
const PROGRAM_ACCUM_OPERATORS: ReadonlySet<string> = new Set([
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "<<",
  ">>",
  ">>>",
]);

/** 内建 Symbol 上规范固定的 well-known 符号名称。 */
const WELL_KNOWN_SYMBOL_NAMES = new Set([
  "asyncDispose",
  "asyncIterator",
  "dispose",
  "hasInstance",
  "isConcatSpreadable",
  "iterator",
  "match",
  "matchAll",
  "replace",
  "search",
  "species",
  "split",
  "toPrimitive",
  "toStringTag",
  "unscopables",
]);

/** 可融合进 `accum-local` 的位运算符（无独立 `*-locals` 节点，需单独识别）。 */
const BIT_ACCUM = new Set<BinaryOperator>(["&", "|", "^", "<<", ">>", ">>>"]);

/** `*-locals` → `accum-local` 的运算符映射。 */
const ACCUM_OPERATOR: Record<
  "add-locals" | "sub-locals" | "mul-locals" | "div-locals" | "mod-locals",
  AccumOperator
> = {
  "add-locals": "+",
  "sub-locals": "-",
  "mul-locals": "*",
  "div-locals": "/",
  "mod-locals": "%",
};

/** 能融进条件跳转的比较运算符（结果恒为布尔值）。 */
const COMPARABLE: ReadonlySet<string> = new Set([
  "<",
  ">",
  "<=",
  ">=",
  "===",
  "!==",
  "==",
  "!=",
] satisfies CompareOperator[]);

function isCompareOperator(
  operator: BinaryOperator,
): operator is CompareOperator {
  return COMPARABLE.has(operator);
}

/** 单块内的指令级精简（可能多轮）。使用 ping-pong 两个数组交替复用，
 * 避免每轮 while 循环都分配新的 `IRInstruction[]`。 */
function simplifyBlock(
  block: BasicBlock,
  protectedBindings: ReadonlySet<number>,
  tempUses: ReadonlyMap<BindingId, number>,
): BasicBlock {
  let input = block.instructions;
  let output: IRInstruction[] = [];
  let changed = true;
  while (changed) {
    changed = false;
    output.length = 0;
    // 同一基本块内重复的 mark-tdz 去重：入口 prologue 已把函数级词法绑定
    // 标记过，函数体块/循环体入口会再标记一次；只要中间没有任何可能写槽的
    // 指令，后一次标记就是多余的。遇到其它指令即清空集合，保证不跨写指令。
    const recentTdz = new Set<number>();
    for (let i = 0; i < input.length; i++) {
      const current = input[i]!;
      const next = input[i + 1];
      const third = input[i + 2];
      const fourth = input[i + 3];
      const fifth = input[i + 4];
      if (current.op === "mark-tdz") {
        if (recentTdz.has(current.binding)) {
          changed = true;
          continue;
        }
        recentTdz.add(current.binding);
      } else if (current.op !== "mark-const") {
        recentTdz.clear();
      }

      // `load-global "Symbol"; push-const "dispose"; get-property`
      //   → `load-well-known-symbol "dispose"`
      // 全局 Symbol 未被遮蔽 / 改写时走单条快路径，读取内建 well-known 符号；
      // 否则处理器按 LOAD_GLOBAL + 属性读取的完整语义回退。
      if (
        current.op === "load-global" &&
        current.name === "Symbol" &&
        ((next?.op === "push-const" &&
          typeof next.value === "string" &&
          WELL_KNOWN_SYMBOL_NAMES.has(next.value) &&
          third?.op === "get-property") ||
          (next?.op === "get-property-const" &&
            typeof next.key === "string" &&
            WELL_KNOWN_SYMBOL_NAMES.has(next.key)))
      ) {
        if (next.op === "push-const") {
          output.push({
            op: "load-well-known-symbol",
            name: next.value as string,
          });
          i += 2;
        } else {
          output.push({
            op: "load-well-known-symbol",
            name: next.key as string,
          });
          i += 1;
        }
        changed = true;
        continue;
      }

      // 声明初始化融合：`push-const/load-local/push-undefined; init-binding`
      // 合并成不经过操作数栈的初始化指令，减少一次分发。
      if (next?.op === "init-binding") {
        if (current.op === "push-const" && current.value !== undefined) {
          output.push({
            op: "init-const-binding",
            binding: next.binding,
            value: current.value,
          });
          i += 1;
          changed = true;
          continue;
        }
        if (current.op === "push-undefined") {
          output.push({
            op: "init-undefined-binding",
            binding: next.binding,
          });
          i += 1;
          changed = true;
          continue;
        }
        if (current.op === "load-local") {
          output.push({
            op: "init-local-binding",
            target: next.binding,
            source: current.binding,
          });
          i += 1;
          changed = true;
          continue;
        }
      }

      // `push-const a; push-const b; binary op` → `push-const (a op b)`
      if (
        current.op === "push-const" &&
        next?.op === "push-const" &&
        third?.op === "binary"
      ) {
        const folded = foldConstantBinary(
          third.operator,
          current.value,
          next.value,
        );
        if (folded !== undefined) {
          output.push({ op: "push-const", value: folded });
          i += 2;
          changed = true;
          continue;
        }
      }

      // `push-const a; binary-const op k` → `push-const (a op k)`
      if (current.op === "push-const" && next?.op === "binary-const") {
        const folded = foldConstantBinary(
          next.operator,
          current.value,
          next.value,
        );
        if (folded !== undefined) {
          output.push({ op: "push-const", value: folded });
          i += 1;
          changed = true;
          continue;
        }
      }

      // `push-const / push-undefined v; unary op` → `push-const (op v)`
      // （结果恰为 undefined 时保持 push-undefined 的 IR 约定）。
      if (
        (current.op === "push-const" || current.op === "push-undefined") &&
        next?.op === "unary"
      ) {
        const operandValue =
          current.op === "push-const" ? current.value : undefined;
        const folded = foldConstantUnary(next.operator, operandValue);
        if (folded !== NO_FOLD) {
          output.push(
            folded === undefined
              ? { op: "push-undefined" }
              : { op: "push-const", value: folded },
          );
          i += 1;
          changed = true;
          continue;
        }
      }

      // `push-const k` + 算术 → `binary-const`（指令融合）
      // 位运算的常量形态没有对应 BINARY_CONST opcode，留给 accum-const 规则直接融合。
      // 位运算同样有栈顶-常量形态（BITWISE_*_CONST），可省去 PUSH_CONST 一次分发。
      if (
        current.op === "push-const" &&
        next?.op === "binary" &&
        (FUSABLE.has(next.operator) || BIT_ACCUM.has(next.operator)) &&
        // 位运算常量形态要求常量池支持该值（undefined 不进常量池）。
        current.value !== undefined
      ) {
        output.push({
          op: "binary-const",
          operator: next.operator,
          value: current.value,
        });
        i += 1;
        changed = true;
        continue;
      }

      // 临时槽位自拷贝（`copy-local t t`）没有可观察效果，直接删除。
      // 典型来源：`?.` / `??` 的临时量回写自身；正式绑定仍保留拷贝的写检查语义。
      if (
        current.op === "copy-local" &&
        current.source === current.target &&
        current.source >= TEMP_BINDING_BASE
      ) {
        i += 1;
        changed = true;
        continue;
      }

      // 空操作剔除：`dup; pop`、`push-const; pop`、`push-undefined; pop`
      if (
        (current.op === "dup" ||
          current.op === "push-const" ||
          current.op === "push-undefined") &&
        next?.op === "pop"
      ) {
        i += 1;
        changed = true;
        continue;
      }

      // 临时槽读取后立即丢弃：`load-local temp; pop`。
      // 成员赋值语句末尾会发射 `load-local value; pop` 把表达式结果丢弃；
      // 临时槽由编译器保证读取前已写入（无 TDZ / 保护语义），读本身无副作用。
      // 正式绑定仍保留：读取处于 TDZ 的 let/const 会抛 ReferenceError。
      if (
        current.op === "load-local" &&
        next?.op === "pop" &&
        current.binding !== undefined &&
        current.binding >= TEMP_BINDING_BASE
      ) {
        i += 1;
        changed = true;
        continue;
      }

      // `push-const k; store-local a` → `store-const-local a k`
      //
      // 局部变量常量初始化 / 赋值（`let x = 1`、`x = 5`）的固定形状：
      // PUSH_CONST(3B) + STORE_LOCAL(3B) = 6B 两次分发，融合后 4B 一次分发。
      // 运行时顺序与展开一致：读常量池 → 检查 slot 的 constant / fnNameBinding /
      // tdz → 写回。const / 命名函数表达式绑定再赋值会抛 TypeError。
      if (
        current.op === "push-const" &&
        next?.op === "store-local" &&
        current.value !== undefined &&
        next.binding !== undefined
      ) {
        output.push({
          op: "store-const-local",
          binding: next.binding,
          value: current.value,
        });
        i += 1;
        changed = true;
        continue;
      }

      // `load-local obj; get-property-const k; store-local target` → `get-property-local-const-store target obj k`
      //
      // `const x = obj.prop` 的局部接收者形状：读对象槽、读常量键属性、写回局部槽，三条指令
      // （LOAD_LOCAL 3B + GET_PROPERTY_CONST 4B + STORE_LOCAL 3B = 10B，三次分发）融合为
      // 一条 6B 指令，少两次分发。对象从源槽位读取，不经过操作数栈。
      // 运行时顺序与展开一致：读源槽（TDZ）→ 读常量键 → 属性读取 → 检查目标槽的
      // constant / fnNameBinding / tdz → 写回。
      if (
        current.op === "load-local" &&
        next?.op === "get-property-const" &&
        third?.op === "store-local" &&
        current.binding !== undefined &&
        third.binding !== undefined
      ) {
        output.push({
          op: "get-property-local-const-store",
          target: third.binding,
          source: current.binding,
          key: next.key,
        });
        i += 2;
        changed = true;
        continue;
      }

      // `get-property-const k; store-local a` → `get-property-const-local a k`
      //
      // 对象来自操作数栈顶（由前面的指令压入），写入局部槽。展开形态是
      // GET_PROPERTY_CONST(4B) + STORE_LOCAL(3B) = 7B 两次分发，融合后 4B 一次分发。
      // 栈效应：从栈顶弹出对象，不向栈压入任何值，净效应 -1。
      if (
        current.op === "get-property-const" &&
        next?.op === "store-local" &&
        next.binding !== undefined
      ) {
        output.push({
          op: "get-property-const-local",
          binding: next.binding,
          key: current.key,
        });
        i += 1;
        changed = true;
        continue;
      }

      // `push-const k; get-property` → `get-property-const k`
      if (current.op === "push-const" && next?.op === "get-property") {
        output.push({ op: "get-property-const", key: current.value });
        i += 1;
        changed = true;
        continue;
      }

      // `load-local a; get-property-const k` → `get-property-local-const a k`
      //
      // `obj.a` 的固定形状：两次分发（LOAD_LOCAL + GET_PROPERTY_CONST）合成一条，
      // 接收者不再绕操作数栈。读槽的 TDZ 检查与属性读取的私有成员校验都留在
      // 运行时，顺序与展开完全一致。
      if (current.op === "load-local" && next?.op === "get-property-const") {
        output.push({
          op: "get-property-local-const",
          binding: current.binding,
          key: next.key,
        });
        i += 1;
        changed = true;
        continue;
      }

      // `load-local obj; load-local key; get-property` → `get-property-local-dynamic obj key`
      //
      // `obj[key]` 的固定形状：读对象槽与键槽后直接键控读取，不经操作数栈，
      // 三次分发合一次。两个绑定都必须在本函数的槽位表里（shareLocalSlots
      // 已把临时槽并入 locals，编译器按参数 + 局部槽分配槽位）。
      if (
        current.op === "load-local" &&
        next?.op === "load-local" &&
        third?.op === "get-property" &&
        current.binding !== undefined &&
        next.binding !== undefined
      ) {
        output.push({
          op: "get-property-local-dynamic",
          target: current.binding,
          key: next.binding,
        });
        i += 2;
        changed = true;
        continue;
      }

      // `get-property-local-dynamic obj key; load-local source; binary op;
      // store-local result; set-property-local obj key result`
      // → `prop-accum-local obj key source result op`
      //
      // `o.x op= v` 的固定形状：属性读取 + 局部值运算 + 回写，原本 5 条指令
      // （GET_PROPERTY_LOCAL_DYNAMIC + LOAD_LOCAL + BINARY + STORE_LOCAL +
      // SET_PROPERTY_LOCAL）合成一条，少四次分发且中间值不入栈。
      // 运行时逐项保留展开顺序（属性读取的 getter → 读 source → 运算可能
      // valueOf → result 槽写保护检查 → 重读槽后按 SET_PROPERTY 语义写回）。
      if (
        current.op === "get-property-local-dynamic" &&
        next?.op === "load-local" &&
        third?.op === "binary" &&
        FUSABLE.has(third.operator) &&
        fourth?.op === "store-local" &&
        fifth?.op === "set-property-local" &&
        fifth.obj === current.target &&
        fifth.key === current.key &&
        fifth.value === fourth.binding
      ) {
        output.push({
          op: "prop-accum-local",
          obj: current.target,
          key: current.key,
          source: next.binding,
          result: fourth.binding,
          operator: third.operator as "+" | "-" | "*" | "/" | "%",
        });
        i += 4;
        changed = true;
        continue;
      }

      // `get-property-local-dynamic obj key; binary-const op rhs;
      // store-local result; set-property-local obj key result`
      // → `prop-accum-const-local obj key result op rhs`
      //
      // `o.x op= 1` 的常量右操作数形态，语义与 prop-accum-local 相同。
      if (
        current.op === "get-property-local-dynamic" &&
        next?.op === "binary-const" &&
        FUSABLE.has(next.operator) &&
        third?.op === "store-local" &&
        fourth?.op === "set-property-local" &&
        fourth.obj === current.target &&
        fourth.key === current.key &&
        fourth.value === third.binding
      ) {
        output.push({
          op: "prop-accum-const-local",
          obj: current.target,
          key: current.key,
          result: third.binding,
          operator: next.operator as "+" | "-" | "*" | "/" | "%",
          rhs: next.value,
        });
        i += 3;
        changed = true;
        continue;
      }

      // `load-local2 obj key; load-local value; set-property`
      // → `set-property-local obj key value`
      //
      // 成员赋值回填阶段的固定形状：三槽直接传入 `SET_PROPERTY` 语义写回，
      // 不经过操作数栈，少两次分发。运行时顺序与展开一致：读三槽（TDZ）→
      // 空值检查 / 私有键校验 → Reflect.set / 严格模式抛错。
      if (
        current.op === "load-local2" &&
        next?.op === "load-local" &&
        third?.op === "set-property"
      ) {
        output.push({
          op: "set-property-local",
          obj: current.first,
          key: current.second,
          value: next.binding,
        });
        i += 2;
        changed = true;
        continue;
      }

      // `store-const-local key; copy-local value; set-property-local obj keySlot valueSlot`
      // → `set-property-local-const obj value key`（值槽只用这一次时同时吃掉 copy）
      //
      // `this.x = x` / `o.a = v` 的固定形状：键常量直接随指令编码，省掉键槽
      // 写入；值临时槽若除了这次写入外没有任何读取，copy-local 也一并融合，
      // 分发从三次降为一次。若值槽还有别的读取（如赋值表达式的结果继续参与
      // 运算），保留 copy-local 并把新指令指向值槽，避免破坏后续读取。
      if (
        current.op === "store-const-local" &&
        next?.op === "copy-local" &&
        third?.op === "set-property-local" &&
        third.key === current.binding &&
        third.value === next.target &&
        third.obj !== current.binding &&
        third.obj !== next.target &&
        next.source !== current.binding &&
        current.binding >= TEMP_BINDING_BASE &&
        next.target >= TEMP_BINDING_BASE &&
        (typeof current.value === "string" ||
          typeof current.value === "number") &&
        (tempUses.get(current.binding) ?? 0) === 1
      ) {
        if ((tempUses.get(next.target) ?? 0) === 1) {
          output.push({
            op: "set-property-local-const",
            obj: third.obj,
            value: next.source,
            key: current.value,
          });
          i += 2;
        } else {
          output.push(next);
          output.push({
            op: "set-property-local-const",
            obj: third.obj,
            value: next.target,
            key: current.value,
          });
          i += 2;
        }
        changed = true;
        continue;
      }

      // `store-const-local key; store-const-local value; set-property-local obj keySlot valueSlot`
      // → `set-property-const-local obj key value`
      //
      // `this.label = "sq"` / `o.n = 0` 的固定形状：键与值都是编译期常量，
      // 直接随指令编码，省掉两次常量槽写入与一次分发。两个临时槽必须只被
      // 这次写入读取，否则保留原指令序列。
      if (
        current.op === "store-const-local" &&
        next?.op === "store-const-local" &&
        third?.op === "set-property-local" &&
        third.key === current.binding &&
        third.value === next.binding &&
        third.obj !== current.binding &&
        third.obj !== next.binding &&
        current.binding >= TEMP_BINDING_BASE &&
        next.binding >= TEMP_BINDING_BASE &&
        (typeof current.value === "string" ||
          typeof current.value === "number") &&
        isProgramConstant(next.value) &&
        (tempUses.get(current.binding) ?? 0) === 1 &&
        (tempUses.get(next.binding) ?? 0) === 1
      ) {
        output.push({
          op: "set-property-const-local",
          obj: third.obj,
          key: current.value,
          value: next.value,
        });
        i += 2;
        changed = true;
        continue;
      }

      // `copy-local source -> valueSlot; set-property-local-const obj valueSlot key`
      // → `set-property-local-const obj value key`（valueSlot 只被这次写入读取）。
      if (
        current.op === "copy-local" &&
        next?.op === "set-property-local-const" &&
        next.value === current.target &&
        current.target >= TEMP_BINDING_BASE &&
        (tempUses.get(current.target) ?? 0) === 1
      ) {
        output.push({
          op: "set-property-local-const",
          obj: next.obj,
          value: current.source,
          key: next.key,
        });
        i += 1;
        changed = true;
        continue;
      }

      // `copy-local source -> tmp; set-property-local obj key value`
      // → 把 tmp 替换回 source 并删除这次搬运（tmp 只被这次写入读取）。
      //
      // 动态键赋值 `a[i] = v` / `depths[target] = depth` 的固定形状是三条
      // copy-local 把对象 / 键 / 值搬到临时槽再写入；逐条折叠后四次分发降为
      // 一次。COPY_LOCAL 与 SET_PROPERTY_LOCAL 都在读源槽时做 TDZ 检查，替换
      // 后读槽顺序（obj → key → value）不变，语义逐项一致。
      if (
        current.op === "copy-local" &&
        next?.op === "set-property-local" &&
        current.target >= TEMP_BINDING_BASE &&
        (next.obj === current.target ||
          next.key === current.target ||
          next.value === current.target) &&
        Number(next.obj === current.target) +
          Number(next.key === current.target) +
          Number(next.value === current.target) ===
          1 &&
        (tempUses.get(current.target) ?? 0) === 1
      ) {
        output.push({
          op: "set-property-local",
          obj: next.obj === current.target ? current.source : next.obj,
          key: next.key === current.target ? current.source : next.key,
          value: next.value === current.target ? current.source : next.value,
        });
        i += 1;
        changed = true;
        continue;
      }

      // `load-local a; store-local b` → `copy-local a b`
      // 不可变/受保护绑定（const / using / TDZ / NFE 名称）不可折叠：
      // COPY_LOCAL 是裸写，绕过 STORE_LOCAL 对 constant/TDZ/fnNameBinding 的
      // 运行时检查。保留 store-local 才能让赋值正确抛 TypeError。
      if (
        current.op === "load-local" &&
        next?.op === "store-local" &&
        current.binding !== undefined &&
        next.binding !== undefined &&
        !protectedBindings.has(next.binding)
      ) {
        output.push({
          op: "copy-local",
          source: current.binding,
          target: next.binding,
        });
        i += 1;
        changed = true;
        continue;
      }

      // `load-local a; load-local b; binary *` → `mul-locals a b`
      if (
        current.op === "load-local" &&
        next?.op === "load-local" &&
        third?.op === "binary" &&
        third.operator === "*" &&
        current.binding !== undefined &&
        next.binding !== undefined
      ) {
        output.push({
          op: "mul-locals",
          first: current.binding,
          second: next.binding,
        });
        i += 2;
        changed = true;
        continue;
      }

      // `load-local a; load-local b; binary /` → `div-locals a b`
      if (
        current.op === "load-local" &&
        next?.op === "load-local" &&
        third?.op === "binary" &&
        third.operator === "/" &&
        current.binding !== undefined &&
        next.binding !== undefined
      ) {
        output.push({
          op: "div-locals",
          first: current.binding,
          second: next.binding,
        });
        i += 2;
        changed = true;
        continue;
      }

      // `load-local a; load-local b; binary %` → `mod-locals a b`
      if (
        current.op === "load-local" &&
        next?.op === "load-local" &&
        third?.op === "binary" &&
        third.operator === "%" &&
        current.binding !== undefined &&
        next.binding !== undefined
      ) {
        output.push({
          op: "mod-locals",
          first: current.binding,
          second: next.binding,
        });
        i += 2;
        changed = true;
        continue;
      }

      // `load-local a; load-local b; binary -` → `sub-locals a b`
      if (
        current.op === "load-local" &&
        next?.op === "load-local" &&
        third?.op === "binary" &&
        third.operator === "-" &&
        current.binding !== undefined &&
        next.binding !== undefined
      ) {
        output.push({
          op: "sub-locals",
          first: current.binding,
          second: next.binding,
        });
        i += 2;
        changed = true;
        continue;
      }

      // `load-local a; load-local b; binary +` → `add-locals a b`
      if (
        current.op === "load-local" &&
        next?.op === "load-local" &&
        third?.op === "binary" &&
        third.operator === "+" &&
        current.binding !== undefined &&
        next.binding !== undefined
      ) {
        output.push({
          op: "add-locals",
          first: current.binding,
          second: next.binding,
        });
        i += 2;
        changed = true;
        continue;
      }

      // `*-locals a b; store-local a` → `accum-local a b op`
      //
      // `s += i` 这类算术赋值的固定形状：结果直接写回左操作数。展开形态是
      // ADD_LOCALS(5B) + STORE_LOCAL(3B) 两次分发，融合后一条 5B 指令。
      //
      // 不在此处按 protectedBindings 排除：accum-local 在运行时完整保留
      // STORE_LOCAL 的 constant / fnNameBinding / tdz 检查，语义与展开一致。
      // 若把 const 排除掉，`const c = 1; c += 2` 的抛错时机反而要另写逻辑。
      // `load-local a; push-const k; binary <bitop>; store-local a`
      //   → `accum-const-local a <bitop> k`
      // 位运算没有 BINARY_CONST 形态，直接从原始三指令融合。语句位置才生效
      // （值位置的 dup 阻断规则）。
      if (
        current.op === "load-local" &&
        next?.op === "push-const" &&
        third?.op === "binary" &&
        BIT_ACCUM.has(third.operator) &&
        fourth?.op === "store-local" &&
        fourth.binding === current.binding
      ) {
        output.push({
          op: "accum-const-local",
          binding: current.binding,
          operator: third.operator as AccumOperator,
          value: next.value,
        });
        i += 3;
        changed = true;
        continue;
      }

      // `load-local a; binary-const op k; store-local a` → `accum-const-local`
      //
      // 右操作数是编译期常量时（`s += "x"`、`s -= 1`），展开形态是
      // LOAD_LOCAL(3B) + *_CONST(3B) + STORE_LOCAL(3B) 三次分发；融合后 5B。
      // 与 accum-local 一样不按 protectedBindings 排除：运行时逐项保留
      // STORE_LOCAL 的检查顺序，const 赋值的抛错时机由运行时保证。
      if (
        current.op === "load-local" &&
        next?.op === "binary-const" &&
        (FUSABLE.has(next.operator) || BIT_ACCUM.has(next.operator)) &&
        third?.op === "store-local" &&
        third.binding === current.binding
      ) {
        output.push({
          op: "accum-const-local",
          binding: current.binding,
          operator: next.operator as AccumOperator,
          value: next.value,
        });
        i += 2;
        changed = true;
        continue;
      }

      // `load-local2 s arr; load-local i; get-property; binary op; store-local s`
      // → `accum-local-index-local s arr i op`
      //
      // `s += arr[i]` 的固定形状：属性读取 + 算术 + 回写，原本 5 条指令
      // （LOAD_LOCAL_PAIR 5B + LOAD_LOCAL 3B + GET_PROPERTY 1B + BINARY 1B +
      // STORE_LOCAL 3B）合成一条 7B 指令，少三次分发且中间值不入栈。
      // 运行时照搬展开顺序：读三槽 TDZ → 属性读取（含 getter / 私有校验）→
      // 算术（可能 valueOf）→ 目标槽检查 → 写回。
      if (
        current.op === "load-local2" &&
        next?.op === "load-local" &&
        third?.op === "get-property" &&
        fourth?.op === "binary" &&
        FUSABLE.has(fourth.operator) &&
        fifth?.op === "store-local" &&
        fifth.binding === current.first
      ) {
        output.push({
          op: "accum-local-index-local",
          target: current.first,
          base: current.second,
          index: next.binding,
          operator: fourth.operator as ArithAccumOperator,
        });
        i += 4;
        changed = true;
        continue;
      }

      // `load-local2 target first; load-local second; binary *; binary +;
      // store-local target` → `accum-local-mul target first second`
      //
      // `s += i * j` 的固定形状：两个乘法操作数 + 一次加法 + 回写，原本 5 条
      // 指令（LOAD_LOCAL_PAIR 5B + LOAD_LOCAL 3B + BINARY 1B + BINARY 1B +
      // STORE_LOCAL 3B = 13B，五次分发）合成一条 7B 指令，少四次分发且
      // 中间值不入栈。运行时顺序照搬展开：读三槽 TDZ → 乘法（可能 valueOf）→
      // 加法 → target 槽检查 → 写回。
      if (
        current.op === "load-local2" &&
        next?.op === "load-local" &&
        third?.op === "binary" &&
        third.operator === "*" &&
        fourth?.op === "binary" &&
        fourth.operator === "+" &&
        fifth?.op === "store-local" &&
        fifth.binding === current.first
      ) {
        output.push({
          op: "accum-local-mul",
          target: current.first,
          first: current.second,
          second: next.binding,
        });
        i += 4;
        changed = true;
        continue;
      }

      // `load-local2 target first; binary-const * k; binary +; store-local target`
      // → `accum-local-mul-const target first k`
      //
      // `s += i * 2` 这类「变量乘常量再累加」的固定形状：原本 4 条指令
      // （LOAD_LOCAL_PAIR + MUL_CONST + ADD + STORE_LOCAL）四次分发，合成一条。
      // 运行时顺序照搬展开：读两槽 TDZ → 乘法 → 加法 → target 槽检查 → 写回。
      if (
        current.op === "load-local2" &&
        next?.op === "binary-const" &&
        next.operator === "*" &&
        third?.op === "binary" &&
        third.operator === "+" &&
        fourth?.op === "store-local" &&
        fourth.binding === current.first
      ) {
        output.push({
          op: "accum-local-mul-const",
          target: current.first,
          first: current.second,
          value: next.value,
        });
        i += 3;
        changed = true;
        continue;
      }

      // `load-local2 first second; binary <bitop>; store-local first`
      //   → `accum-local first second <bitop>`
      // 位运算没有独立的 `*-locals` IR 节点，直接从原始二元形态融合。
      // 只在语句位置生效（值位置的 dup 阻断规则，与算术 accum 一致）。
      if (
        current.op === "load-local2" &&
        next?.op === "binary" &&
        BIT_ACCUM.has(next.operator) &&
        third?.op === "store-local" &&
        third.binding === current.first
      ) {
        output.push({
          op: "accum-local",
          first: current.first,
          second: current.second,
          operator: next.operator as AccumOperator,
        });
        i += 2;
        changed = true;
        continue;
      }

      if (
        (current.op === "add-locals" ||
          current.op === "sub-locals" ||
          current.op === "mul-locals" ||
          current.op === "div-locals" ||
          current.op === "mod-locals") &&
        next?.op === "store-local" &&
        next.binding === current.first
      ) {
        output.push({
          op: "accum-local",
          first: current.first,
          second: current.second,
          operator: ACCUM_OPERATOR[current.op],
        });
        i += 1;
        changed = true;
        continue;
      }

      // `load-local b; to-numeric; update-numeric d; store-local b` → `inc-local b d`
      //
      // 这是结果被丢弃的 `b++` / `++b`（语句位置）的固定形状：先读、ToNumeric、
      // ±1、写回同一个槽。四条指令 8 字节、四次分发合成为一条 2 字节指令，是
      // `for (let i = 0; …; i++)` 里最值钱的一条融合。
      //
      // 语义必须逐项照搬：读时的 TDZ 检查在前，ToNumeric 可能抛错，落槽时的
      // 常量 / NFE 检查在后——顺序换了就会改变抛错时机。
      if (
        current.op === "load-local" &&
        next?.op === "to-numeric" &&
        third?.op === "update-numeric" &&
        fourth?.op === "store-local" &&
        fourth.binding === current.binding
      ) {
        output.push({
          op: "inc-local",
          binding: current.binding,
          delta: third.delta,
        });
        i += 3;
        changed = true;
        continue;
      }

      // `load-local a; load-local b` → `load-local2 a b`
      if (
        current.op === "load-local" &&
        next?.op === "load-local" &&
        current.binding !== undefined &&
        next.binding !== undefined
      ) {
        output.push({
          op: "load-local2",
          first: current.binding,
          second: next.binding,
        });
        i += 1;
        changed = true;
        continue;
      }

      // `load-local2 a b; binary +` → `add-locals a b`
      if (
        current.op === "load-local2" &&
        next?.op === "binary" &&
        next.operator === "+"
      ) {
        output.push({
          op: "add-locals",
          first: current.first,
          second: current.second,
        });
        i += 1;
        changed = true;
        continue;
      }

      // `load-local2 a b; binary *` → `mul-locals a b`
      if (
        current.op === "load-local2" &&
        next?.op === "binary" &&
        next.operator === "*"
      ) {
        output.push({
          op: "mul-locals",
          first: current.first,
          second: current.second,
        });
        i += 1;
        changed = true;
        continue;
      }

      // `load-local2 a b; binary /` → `div-locals a b`
      if (
        current.op === "load-local2" &&
        next?.op === "binary" &&
        next.operator === "/"
      ) {
        output.push({
          op: "div-locals",
          first: current.first,
          second: current.second,
        });
        i += 1;
        changed = true;
        continue;
      }

      // `load-local2 a b; binary %` → `mod-locals a b`
      if (
        current.op === "load-local2" &&
        next?.op === "binary" &&
        next.operator === "%"
      ) {
        output.push({
          op: "mod-locals",
          first: current.first,
          second: current.second,
        });
        i += 1;
        changed = true;
        continue;
      }

      // `load-local2 a b; binary -` → `sub-locals a b`
      if (
        current.op === "load-local2" &&
        next?.op === "binary" &&
        next.operator === "-"
      ) {
        output.push({
          op: "sub-locals",
          first: current.first,
          second: current.second,
        });
        i += 1;
        changed = true;
        continue;
      }

      // `dup …（净栈效应 0）… store-local/up … pop` → 去掉 dup 与 pop。
      // 典型来源：作为语句被丢弃的 ++/-- 更新（dup 保留旧值供 pop 丢弃）。
      if (current.op === "dup") {
        let effect = 0;
        let storeIndex = -1;
        for (let j = i + 1; j < input.length; j++) {
          const candidate = input[j]!;
          if (candidate.op === "pop") break;
          if (candidate.op === "store-local" || candidate.op === "store-up") {
            // 抵达 store 前净栈效应为 0，store 弹出的正是 dup 的额外副本。
            if (effect === 0) storeIndex = j;
            break;
          }
          effect += stackEffect(candidate);
          if (effect < 0) break;
        }
        if (storeIndex >= 0 && input[storeIndex + 1]?.op === "pop") {
          for (let k = i + 1; k <= storeIndex; k++) {
            output.push(input[k]!);
          }
          i = storeIndex + 1; // 跳过紧随其后的 pop
          changed = true;
          continue;
        }
      }

      // `dup; store-local b; pop` → `store-local b`（丢弃的表达式语句 / 复合赋值）
      if (
        current.op === "dup" &&
        next?.op === "store-local" &&
        third?.op === "pop"
      ) {
        output.push(next);
        i += 2;
        changed = true;
        continue;
      }

      // `dup; store-up d b; pop` → `store-up d b`
      if (
        current.op === "dup" &&
        next?.op === "store-up" &&
        third?.op === "pop"
      ) {
        output.push(next);
        i += 2;
        changed = true;
        continue;
      }

      // `load-up d b; load-local v; binary op; store-up d b`
      //   → `accum-up-local d b v <op>`
      // 闭包内 `local op= x`（x 为本函数局部 / 参数）经 DUP 消除后的固定形状。
      // 4 条指令合成一条 7B 指令。运行时顺序照搬展开：读上值 / 局部槽（TDZ）
      // → 二元运算（可能 valueOf）→ 上值写保护检查 → 写回。
      // 只在语句位置生效（值被 pop）：值位置仍保留 dup 走原路径。
      if (
        current.op === "load-up" &&
        next?.op === "load-local" &&
        third?.op === "binary" &&
        FUSABLE.has(third.operator) &&
        fourth?.op === "store-up" &&
        fourth.depth === current.depth &&
        fourth.binding === current.binding
      ) {
        output.push({
          op: "accum-up-local",
          depth: current.depth,
          binding: current.binding,
          source: next.binding,
          operator: third.operator as "+" | "-" | "*" | "/" | "%",
        });
        i += 3;
        changed = true;
        continue;
      }

      // `load-up d b; load-up d s; binary op; store-up d b` → `accum-up-up d b s <op>`
      // 同上值复合赋值，但右操作数也是上值。只在两者深度相同时融合。
      if (
        current.op === "load-up" &&
        next?.op === "load-up" &&
        next.depth === current.depth &&
        third?.op === "binary" &&
        FUSABLE.has(third.operator) &&
        fourth?.op === "store-up" &&
        fourth.depth === current.depth &&
        fourth.binding === current.binding
      ) {
        output.push({
          op: "accum-up-up",
          depth: current.depth,
          binding: current.binding,
          source: next.binding,
          operator: third.operator as "+" | "-" | "*" | "/" | "%",
        });
        i += 3;
        changed = true;
        continue;
      }

      // `store-local b; load-local b` → `dup; store-local b`
      if (
        current.op === "store-local" &&
        next?.op === "load-local" &&
        current.binding === next.binding &&
        !fnNameBindingIds.has(current.binding)
      ) {
        output.push({ op: "dup" }, current);
        i += 1;
        changed = true;
        continue;
      }

      // `store-up d b; load-up d b` → `dup; store-up d b`
      if (
        current.op === "store-up" &&
        next?.op === "load-up" &&
        current.depth === next.depth &&
        current.binding === next.binding
      ) {
        output.push({ op: "dup" }, current);
        i += 1;
        changed = true;
        continue;
      }

      output.push(current);
    }
    // 交换 input 与 output：下一轮复用 output 数组（已 length=0 清空），
    // 避免每轮 while 循环都分配新的 IRInstruction[]。
    const temp = input;
    input = output;
    output = temp;
  }
  // 只有在发生过优化（input 已换成输出数组）时才返回新 block。
  if (input !== block.instructions) {
    return { ...block, instructions: input };
  }
  return block;
}

/** 终止符化简：相同分支目标 → 无条件跳转；常量条件 → 直接跳转。 */
function simplifyTerminators(blocks: BasicBlock[]): BasicBlock[] {
  return blocks.map((b) => {
    const t = b.terminator;
    if (t.op !== "branch") return b;
    if (t.then === t.else) {
      // `branch` 会弹出条件值，改成 `jump` 后必须把该值消费掉，否则循环回边
      // 每轮净增一个栈槽，最终触发验证器的栈深上限。
      const last = b.instructions[b.instructions.length - 1];
      if (last && last.op === "push-const") {
        return {
          ...b,
          instructions: b.instructions.slice(0, -1),
          terminator: { op: "jump", target: t.then },
        };
      }
      return {
        ...b,
        instructions: [...b.instructions, { op: "pop" }],
        terminator: { op: "jump", target: t.then },
      };
    }
    const last = b.instructions[b.instructions.length - 1];
    if (last && last.op === "push-const") {
      const target = isTruthyConstant(last.value) ? t.then : t.else;
      return {
        ...b,
        instructions: b.instructions.slice(0, -1),
        terminator: { op: "jump", target },
      };
    }
    return b;
  });
}

/** `load-local2 a b; binary op` + `branch` → `cmp-branch a b` + `jump then`。 */
function fuseCompareBranch(blocks: BasicBlock[]): BasicBlock[] {
  return blocks.map((block) => {
    const term = block.terminator;
    if (term.op !== "branch") return block;
    const count = block.instructions.length;
    const compare = block.instructions[count - 1];
    const loads = block.instructions[count - 2];
    if (compare?.op !== "binary" || !isCompareOperator(compare.operator)) {
      return block;
    }
    if (loads?.op !== "load-local2") return block;
    // 比较的两个操作数就是这两次装载：`binary` 只弹出栈顶两个值，块内更早压入
    // 的中间值不会被它摸到，因此无需假设块入口栈为空。
    return {
      ...block,
      instructions: [
        ...block.instructions.slice(0, count - 2),
        {
          op: "cmp-branch",
          operator: compare.operator,
          first: loads.first,
          second: loads.second,
          target: term.else,
        },
      ],
      terminator: { op: "jump", target: term.then },
    };
  });
}

type ConstCompareOperator =
  "<" | "<=" | ">" | ">=" | "===" | "!==" | "==" | "!=";

/** 可融合进 `cmp-local-const` 的大部分比较运算符（相等族与有序族）。 */
function isConstCompare(
  operator: BinaryOperator,
): operator is ConstCompareOperator {
  return (
    operator === "<" ||
    operator === "<=" ||
    operator === ">" ||
    operator === ">=" ||
    operator === "===" ||
    operator === "!==" ||
    operator === "==" ||
    operator === "!="
  );
}

/**
 * 常量在左时交换成「槽位在左」的等价方向：
 * 有序比较方向翻转（`c < x` ≡ `x > c` 等）；相等族对称，方向不变。
 */
const SWAP_COMPARE: Record<ConstCompareOperator, ConstCompareOperator> = {
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
  "===": "===",
  "!==": "!==",
  "==": "==",
  "!=": "!=",
};

/**
 * `load-local a; push-const k; binary op` + `branch`
 * （或常量在左的 `push-const k; load-local a; binary op`）
 * → `cmp-local-const a k` + `jump then`。
 *
 * 这是 `cmp-branch` 的常量版：`if (n <= 1)` 这类「槽位 vs 常量」的条件原本是
 * 「读槽 + 压常量 + 比较 + 条件跳转」四次分发，覆盖有序比较与相等比较
 * （`?.` / `??` 的 null 判空是 `temp == null` 的固定形状）。
 * 常量在左时交换成等价方向（仅限原始常量：对象常量可能与局部值发生可观察的
 * ToPrimitive 顺序差异，保守跳过）。比较本身不在 `FUSABLE` 里，所以
 * `push-const; binary` 不会被提前融成 `binary-const`，到这里仍是原始三条指令。
 */
function fuseCompareConstBranch(blocks: BasicBlock[]): BasicBlock[] {
  return blocks.map((block) => {
    const term = block.terminator;
    if (term.op !== "branch") return block;
    const count = block.instructions.length;
    const compare = block.instructions[count - 1];
    if (
      compare?.op !== "binary" ||
      !isConstCompare(compare.operator) ||
      count < 3
    ) {
      return block;
    }
    const second = block.instructions[count - 2];
    const first = block.instructions[count - 3];
    // 短路求值形状：`dup; store-local t; push-const k; binary op` + `branch`。
    // 栈顶值与保存到临时槽的值相同，写成 `store-local t; cmp-local-const t k`
    // 既保留临时值又消掉重复装载与条件跳转（`?.` 判空的固定形状）。
    if (
      count >= 4 &&
      first?.op === "store-local" &&
      second?.op === "push-const"
    ) {
      const dup = block.instructions[count - 4];
      if (dup?.op === "dup" && first.binding >= TEMP_BINDING_BASE) {
        return {
          ...block,
          instructions: [
            ...block.instructions.slice(0, count - 4),
            first,
            {
              op: "cmp-local-const",
              operator: compare.operator,
              first: first.binding,
              value: second.value,
              target: term.else,
            },
          ],
          terminator: { op: "jump", target: term.then },
        };
      }
    }
    let load: Extract<IRInstruction, { op: "load-local" }>;
    let constant: Constant;
    let operator: ConstCompareOperator;
    if (first?.op === "load-local" && second?.op === "push-const") {
      load = first;
      constant = second.value;
      operator = compare.operator;
    } else if (first?.op === "push-const" && second?.op === "load-local") {
      // 常量是 RegExp 等对象时，交换左右会改变两侧 ToPrimitive 的可观察顺序。
      if (typeof first.value === "object" && first.value !== null) return block;
      load = second;
      constant = first.value;
      operator = SWAP_COMPARE[compare.operator];
    } else {
      return block;
    }
    return {
      ...block,
      instructions: [
        ...block.instructions.slice(0, count - 3),
        {
          op: "cmp-local-const",
          operator,
          first: load.binding,
          value: constant,
          target: term.else,
        },
      ],
      terminator: { op: "jump", target: term.then },
    };
  });
}

/**
 * `load-local2 a b; get-property-const key; binary op` + `branch`
 * → `cmp-local-prop-const a b key` + `jump then`。
 *
 * 这是 `cmp-branch` 的属性版：`for (let i = 0; i < arr.length; i++)` 的条件
 * 从「装载两个槽 + 读属性 + 比较 + 条件跳转」五次分发压到一条。属性读取仍
 * 在运行时完成（可能是 getter），比较也照搬原生运算符语义。
 */
function fuseComparePropertyBranch(blocks: BasicBlock[]): BasicBlock[] {
  return blocks.map((block) => {
    const term = block.terminator;
    if (term.op !== "branch") return block;
    const count = block.instructions.length;
    const compare = block.instructions[count - 1];
    const prop = block.instructions[count - 2];
    const loads = block.instructions[count - 3];
    if (
      compare?.op !== "binary" ||
      !isCompareOperator(compare.operator) ||
      prop?.op !== "get-property-const" ||
      loads?.op !== "load-local2"
    ) {
      return block;
    }
    // 栈序：load-local2 压 [first, second]，get-property-const 弹出 second、
    // 压入 second[key]，binary 弹出 [属性值, first] 比较 first op 属性值。
    return {
      ...block,
      instructions: [
        ...block.instructions.slice(0, count - 3),
        {
          op: "cmp-local-prop-const",
          operator: compare.operator,
          first: loads.first,
          second: loads.second,
          key: prop.key,
          target: term.else,
        },
      ],
      terminator: { op: "jump", target: term.then },
    };
  });
}

/**
 * `load-local2 a b; get-property-const k1; get-property-const k2; binary < / <=`
 * + `branch` → `cmp-local-prop-chain-const` + `jump then`。
 *
 * `i < o.arr.length` 这类对象字段数组循环条件：读两级属性（可能触发 getter）
 * 后按原生比较语义与局部槽比较，为假跳转。求值顺序与展开逐项一致。
 */
function fuseComparePropertyChainBranch(blocks: BasicBlock[]): BasicBlock[] {
  return blocks.map((block) => {
    const term = block.terminator;
    if (term.op !== "branch") return block;
    const count = block.instructions.length;
    if (count < 4) return block;
    const compare = block.instructions[count - 1];
    const secondProp = block.instructions[count - 2];
    const firstProp = block.instructions[count - 3];
    const loads = block.instructions[count - 4];
    if (
      compare?.op !== "binary" ||
      (compare.operator !== "<" && compare.operator !== "<=") ||
      secondProp?.op !== "get-property-const" ||
      firstProp?.op !== "get-property-const" ||
      loads?.op !== "load-local2"
    ) {
      return block;
    }
    return {
      ...block,
      instructions: [
        ...block.instructions.slice(0, count - 4),
        {
          op: "cmp-local-prop-chain-const",
          operator: compare.operator,
          first: loads.first,
          second: loads.second,
          firstKey: firstProp.key,
          secondKey: secondProp.key,
          target: term.else,
        },
      ],
      terminator: { op: "jump", target: term.then },
    };
  });
}

/**
 * 回边融合：`inc-local` + 紧接块内单条属性比较 → 一条 inc-cmp 指令。
 *
 * `for (let i = 0; i < arr.length; i++)` 的 IR 是「块 A: inc-local; jump B」
 * 加「块 B: cmp-local-prop-const; jump 体」。回边每轮要走两次分发，而自增与
 * 比较之间没有任何可观察点，可以合并成一条指令（先自增，再读属性比较），
 * 语义逐字一致。B 若还有其他前驱（首次进入循环）则保留，融合后的块直接跳到
 * B 的「条件为真」目标，B 不被引用时由不可达块消除回收。
 */
function fuseLoopBackEdge(blocks: BasicBlock[]): BasicBlock[] {
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of blocks) byId.set(b.id, b);
  return blocks.map((block) => {
    const term = block.terminator;
    if (term.op !== "jump") return block;
    const cond = byId.get(term.target);
    if (!cond || cond.instructions.length !== 1) return block;
    const cmp = cond.instructions[0]!;
    if (
      cmp.op !== "cmp-local-prop-const" &&
      cmp.op !== "cmp-local-prop-chain-const"
    ) {
      return block;
    }
    if (
      cmp.operator !== "<" &&
      cmp.operator !== "<=" &&
      cmp.operator !== ">" &&
      cmp.operator !== ">=" &&
      cmp.operator !== "===" &&
      cmp.operator !== "!==" &&
      cmp.operator !== "==" &&
      cmp.operator !== "!="
    )
      return block;
    if (cond.terminator.op !== "jump") return block;
    const last = block.instructions[block.instructions.length - 1];
    if (last?.op !== "inc-local" || last.delta !== 1) return block;
    if (last.binding !== cmp.first) return block;
    // 回边指令自带「比较为真则跳转」：目标直接指向循环体（继续下一轮），
    // 终结符跳向循环出口。这样热循环里不再跟一条无条件回跳。
    if (cmp.op === "cmp-local-prop-chain-const") {
      return {
        ...block,
        instructions: [
          ...block.instructions.slice(0, -1),
          {
            op: "inc-cmp-local-prop-chain-const",
            operator: cmp.operator,
            first: cmp.first,
            second: cmp.second,
            firstKey: cmp.firstKey,
            secondKey: cmp.secondKey,
            target: cond.terminator.target,
          },
        ],
        terminator: { op: "jump", target: cmp.target },
      };
    }
    return {
      ...block,
      instructions: [
        ...block.instructions.slice(0, -1),
        {
          op: "inc-cmp-local-prop-const",
          operator: cmp.operator,
          first: cmp.first,
          second: cmp.second,
          key: cmp.key,
          target: cond.terminator.target,
        },
      ],
      terminator: { op: "jump", target: cmp.target },
    };
  });
}

/**
 * 循环步融合：`accum-local-index-local` + 回边 `inc-cmp-local-prop-const` → 一条。
 *
 * `for (let i = 0; i < arr.length; i++) s += arr[i]` 每轮原本要走
 * 「累加 + 跳转 + 自增比较判断」两次分发；两指令之间没有可观察点，且自增
 * 比较块只有一个前驱（循环体），可以合并成单条循环步超级指令。保留每条原
 * 指令的读写与异常顺序，最后一次条件为真直接跳回循环体。
 */
function fuseIndexLoopStep(blocks: BasicBlock[]): BasicBlock[] {
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of blocks) byId.set(b.id, b);
  const predCounts = new Map<BlockId, number>();
  for (const b of blocks) {
    for (const next of blockSuccessors(b)) {
      predCounts.set(next, (predCounts.get(next) ?? 0) + 1);
    }
  }
  return blocks.map((block) => {
    if (block.handler !== undefined || block.finallyHandler !== undefined) {
      return block;
    }
    const term = block.terminator;
    if (term.op !== "jump") return block;
    const last = block.instructions[block.instructions.length - 1];
    if (last?.op !== "accum-local-index-local" || last.operator !== "+") {
      return block;
    }
    const latch = byId.get(term.target);
    if (
      !latch ||
      latch.instructions.length !== 1 ||
      latch.handler !== undefined ||
      latch.finallyHandler !== undefined ||
      latch.terminator.op !== "jump"
    ) {
      return block;
    }
    if ((predCounts.get(latch.id) ?? 0) !== 1) return block;
    const cmp = latch.instructions[0]!;
    if (
      cmp.op !== "inc-cmp-local-prop-const" ||
      cmp.operator !== "<" ||
      cmp.first !== last.index ||
      cmp.second !== last.base ||
      cmp.target !== block.id
    ) {
      return block;
    }
    return {
      ...block,
      instructions: [
        ...block.instructions.slice(0, -1),
        {
          op: "accum-index-loop-step",
          target: last.target,
          base: last.base,
          index: last.index,
          key: cmp.key,
          loop: cmp.target,
        },
      ],
      terminator: latch.terminator,
    };
  });
}

/**
 * 本地循环步融合：`accum-local` / `accum-local-mul` + 回边 `inc-cmp-local` → 一条。
 *
 * `for (let i = 0; i < n; i++) s += i` 与 `s += i * j` 的内循环每轮原本要走
 * 「累加 + 跳转 + 自增比较」两次分发，且自增与比较之间没有任何可观察点。
 * 兼容两种 CFG 形状：循环体单指令 + 独立 latch 块（for/while），以及同块内
 * `accum; inc-cmp-local` 加自回跳（do-while）。融合后 `loop` 指向循环体入口，
 * 终结符跳向比较为假的出口，检查顺序与展开形态逐项相同。
 */
function fuseLocalLoopStep(blocks: BasicBlock[]): BasicBlock[] {
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of blocks) byId.set(b.id, b);
  const predCounts = new Map<BlockId, number>();
  for (const b of blocks) {
    for (const next of blockSuccessors(b)) {
      predCounts.set(next, (predCounts.get(next) ?? 0) + 1);
    }
  }
  return blocks.map((block) => {
    if (block.handler !== undefined || block.finallyHandler !== undefined) {
      return block;
    }
    const term = block.terminator;
    if (term.op !== "jump") return block;
    const count = block.instructions.length;
    const last = block.instructions[count - 1];
    let accum: IRInstruction | undefined;
    let cmp: Extract<IRInstruction, { op: "inc-cmp-local" }> | undefined;
    let exitTarget: BlockId | undefined;
    if (
      count === 2 &&
      last?.op === "inc-cmp-local" &&
      last.target === block.id &&
      term.target !== block.id
    ) {
      accum = block.instructions[0];
      cmp = last;
      exitTarget = term.target;
    } else if (count === 1 && last !== undefined) {
      const latch = byId.get(term.target);
      if (
        latch &&
        latch.id !== block.id &&
        latch.instructions.length === 1 &&
        latch.handler === undefined &&
        latch.finallyHandler === undefined &&
        latch.terminator.op === "jump" &&
        (predCounts.get(latch.id) ?? 0) === 1
      ) {
        const candidate = latch.instructions[0];
        if (
          candidate?.op === "inc-cmp-local" &&
          candidate.operator === "<" &&
          candidate.target === block.id
        ) {
          accum = last;
          cmp = candidate;
          exitTarget = latch.terminator.target;
        }
      }
    }
    if (!accum || !cmp || cmp.operator !== "<" || exitTarget === undefined) {
      return block;
    }
    const index = cmp.first;
    const bound = cmp.second;
    const prefix = block.instructions.slice(0, count - (cmp === last ? 2 : 1));
    // 常量累加循环步：`s += "x"` / `s *= 2` 等算术复合赋值。
    if (
      accum.op === "accum-const-local" &&
      (accum.operator === "+" ||
        accum.operator === "-" ||
        accum.operator === "*" ||
        accum.operator === "/" ||
        accum.operator === "%")
    ) {
      return {
        ...block,
        instructions: [
          ...prefix,
          {
            op: "accum-const-loop-step",
            operator: accum.operator,
            target: accum.binding,
            index,
            value: accum.value,
            bound,
            loop: block.id,
          },
        ],
        terminator: { op: "jump", target: exitTarget },
      };
    }
    // 常量乘法累加循环步：`s += i * 2`，索引与乘数槽位相同才能省掉一个槽位。
    if (accum.op === "accum-local-mul-const" && accum.first === index) {
      return {
        ...block,
        instructions: [
          ...prefix,
          {
            op: "accum-local-mul-const-loop-step",
            target: accum.target,
            index,
            value: accum.value,
            bound,
            loop: block.id,
          },
        ],
        terminator: { op: "jump", target: exitTarget },
      };
    }
    // 本地算术循环步：`s -= i` / `s *= i` 等，运算符直接写进指令变体。
    if (
      accum.op === "accum-local" &&
      accum.operator !== "+" &&
      (accum.operator === "-" ||
        accum.operator === "*" ||
        accum.operator === "/" ||
        accum.operator === "%")
    ) {
      return {
        ...block,
        instructions: [
          ...prefix,
          {
            op: "accum-local-arith-loop-step",
            operator: accum.operator,
            target: accum.first,
            first: accum.second,
            index,
            bound,
            loop: block.id,
          },
        ],
        terminator: { op: "jump", target: exitTarget },
      };
    }
    let operator: "+" | "*";
    let target: BindingId;
    let first: BindingId;
    if (accum.op === "accum-local" && accum.operator === "+") {
      operator = "+";
      // accum-local 固定把结果写回 accum.first，故加法右操作数恒为 accum.second。
      target = accum.first;
      first = accum.second;
    } else if (accum.op === "accum-local-mul" && accum.second === index) {
      operator = "*";
      target = accum.target;
      first = accum.first;
    } else {
      return block;
    }
    return {
      ...block,
      instructions: [
        ...prefix,
        {
          op: "accum-local-loop-step",
          operator,
          target,
          first,
          index,
          bound: cmp.second,
          loop: block.id,
        },
      ],
      terminator: { op: "jump", target: exitTarget },
    };
  });
}

/**
 * 常量上界循环步融合：三块固定形状 `accum-local` + `inc-local` +
 * `cmp-local-const`（`<`）→ 一条 `accum-local-const-loop-step`。
 *
 * `for (let i = 0; i < 100; i++) s += expr` 的条件是常量而非槽位，上一条
 * `fuseLocalLoopStep` 不匹配；这里把整个循环步压成一次分发。要求循环体 /
 * 自增块 / 条件块各只有单条指令且无异常处理器，保证跳过它们的跳转不会漏掉
 * 任何可观察点。比较为假时走 `cmp.target`（循环出口），为真跳回循环体。
 */
function fuseConstBoundLoopStep(blocks: BasicBlock[]): BasicBlock[] {
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of blocks) byId.set(b.id, b);
  const predCounts = new Map<BlockId, number>();
  for (const b of blocks) {
    for (const next of blockSuccessors(b)) {
      predCounts.set(next, (predCounts.get(next) ?? 0) + 1);
    }
  }
  const single = (b: BasicBlock | undefined): b is BasicBlock =>
    b !== undefined &&
    b.instructions.length === 1 &&
    b.handler === undefined &&
    b.finallyHandler === undefined &&
    b.terminator.op === "jump";
  return blocks.map((block) => {
    if (!single(block) || block.terminator.op !== "jump") return block;
    const accum = block.instructions[0]!;
    if (accum.op !== "accum-local" || accum.operator !== "+") return block;
    const latch = byId.get(block.terminator.target);
    if (
      !single(latch) ||
      latch.id === block.id ||
      (predCounts.get(latch.id) ?? 0) !== 1 ||
      latch.terminator.op !== "jump"
    ) {
      return block;
    }
    const inc = latch.instructions[0]!;
    if (inc.op !== "inc-local" || inc.delta !== 1) return block;
    const header = byId.get(latch.terminator.target);
    if (
      !single(header) ||
      header.id === block.id ||
      header.terminator.op !== "jump" ||
      header.terminator.target !== block.id
    ) {
      return block;
    }
    const cmp = header.instructions[0]!;
    if (
      cmp.op !== "cmp-local-const" ||
      cmp.operator !== "<" ||
      cmp.first !== inc.binding
    ) {
      return block;
    }
    return {
      ...block,
      instructions: [
        {
          op: "accum-local-const-loop-step",
          target: accum.first,
          first: accum.second,
          index: inc.binding,
          value: cmp.value,
          loop: block.id,
        },
      ],
      terminator: { op: "jump", target: cmp.target },
    };
  });
}

/**
 * 数组 for-of 快路径循环步融合：
 * `array-index-step-branch` + 循环体 `init-binding; accum-local(+)` → 一条。
 *
 * `for (const x of arr) s += x` 的数组快路径每轮原本要走
 * 「迭代步 → 初始化绑定 → 累加 → 回跳」四次分发。循环头块只有单条
 * `array-index-step-branch`、循环体只被它到达且恰好是「初始化绑定 + 加法
 * 累加」并跳回循环头时，合并为 `array-index-accum-loop-step`：条件成立时
 * 直接完成取值 / 自增 / 初始化 / 累加并跳回自身；条件不成立时压入占位并
 * 沿原终结符落空到循环出口，栈深度与展开形态一致。
 */
function fuseArrayIterLoopStep(blocks: BasicBlock[]): BasicBlock[] {
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of blocks) byId.set(b.id, b);
  const predCounts = new Map<BlockId, number>();
  for (const b of blocks) {
    for (const next of blockSuccessors(b)) {
      predCounts.set(next, (predCounts.get(next) ?? 0) + 1);
    }
  }
  return blocks.map((block) => {
    if (block.handler !== undefined || block.finallyHandler !== undefined) {
      return block;
    }
    if (block.instructions.length !== 1) return block;
    const step = block.instructions[0]!;
    if (step.op !== "array-index-step-branch") return block;
    if (block.terminator.op !== "jump") return block;
    const body = byId.get(step.target);
    if (
      !body ||
      body.id === block.id ||
      body.handler !== undefined ||
      body.finallyHandler !== undefined ||
      body.instructions.length !== 2 ||
      body.terminator.op !== "jump" ||
      body.terminator.target !== block.id ||
      (predCounts.get(body.id) ?? 0) !== 1
    ) {
      return block;
    }
    const init = body.instructions[0]!;
    const accum = body.instructions[1]!;
    if (
      init.op !== "init-binding" ||
      accum.op !== "accum-local" ||
      accum.operator !== "+" ||
      accum.second !== init.binding
    ) {
      return block;
    }
    return {
      ...block,
      instructions: [
        {
          op: "array-index-accum-loop-step",
          arr: step.arr,
          index: step.index,
          binding: init.binding,
          target: accum.first,
          loop: block.id,
        },
      ],
    };
  });
}

/** 两个循环计划常量是否等价（仅原始字面量；对象常量不参与计划融合）。 */
function sameLoopPlanConstant(a: Constant, b: Constant): boolean {
  if (typeof a === "object" || typeof b === "object") return false;
  return Object.is(a, b);
}

/** 两个循环计划上界是否等价（按来源与键值逐项比较）。 */
function sameLoopPlanBound(a: LoopPlanBound, b: LoopPlanBound): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "local" && b.kind === "local") return a.slot === b.slot;
  if (a.kind === "const" && b.kind === "const") {
    return sameLoopPlanConstant(a.value, b.value);
  }
  if (a.kind === "prop" && b.kind === "prop") {
    return a.base === b.base && sameLoopPlanConstant(a.key, b.key);
  }
  if (a.kind === "prop-chain" && b.kind === "prop-chain") {
    return (
      a.base === b.base &&
      sameLoopPlanConstant(a.firstKey, b.firstKey) &&
      sameLoopPlanConstant(a.secondKey, b.secondKey)
    );
  }
  return false;
}

/** 把单条循环步指令转成循环计划（precheck 表示是否带循环头前置条件检查）。 */
function loopStepToPlan(
  step: IRInstruction,
  precheck: boolean,
): LoopPlanInstruction | undefined {
  switch (step.op) {
    case "accum-local-loop-step":
      if (
        step.target === step.index ||
        step.target === step.bound ||
        step.index === step.bound
      ) {
        return undefined;
      }
      return {
        op: "loop-plan",
        kind: "accum-local",
        precheck,
        target: step.target,
        first: step.first,
        index: step.index,
        bound: step.bound,
        operator: step.operator,
      };
    case "accum-local-const-loop-step":
      if (step.target === step.index) return undefined;
      if (typeof step.value === "object" && step.value !== null) {
        return undefined;
      }
      return {
        op: "loop-plan",
        kind: "accum-local-const",
        precheck,
        target: step.target,
        first: step.first,
        index: step.index,
        value: step.value,
      };
    case "accum-const-loop-step":
      if (
        step.target === step.index ||
        step.target === step.bound ||
        step.index === step.bound
      ) {
        return undefined;
      }
      if (typeof step.value === "object" && step.value !== null) {
        return undefined;
      }
      return {
        op: "loop-plan",
        kind: "accum-const",
        precheck,
        target: step.target,
        index: step.index,
        bound: step.bound,
        value: step.value,
        operator: step.operator,
      };
    case "accum-local-arith-loop-step":
      if (
        step.target === step.index ||
        step.target === step.bound ||
        step.index === step.bound
      ) {
        return undefined;
      }
      return {
        op: "loop-plan",
        kind: "accum-local-arith",
        precheck,
        target: step.target,
        first: step.first,
        index: step.index,
        bound: step.bound,
        operator: step.operator,
      };
    case "accum-local-mul-const-loop-step":
      if (
        step.target === step.index ||
        step.target === step.bound ||
        step.index === step.bound
      ) {
        return undefined;
      }
      if (typeof step.value === "object" && step.value !== null) {
        return undefined;
      }
      return {
        op: "loop-plan",
        kind: "accum-local-mul-const",
        precheck,
        target: step.target,
        index: step.index,
        bound: step.bound,
        value: step.value,
      };
    case "accum-index-loop-step":
      if (
        step.target === step.index ||
        step.target === step.base ||
        step.index === step.base
      ) {
        return undefined;
      }
      if (typeof step.key === "object" && step.key !== null) {
        return undefined;
      }
      return {
        op: "loop-plan",
        kind: "accum-index",
        precheck,
        target: step.target,
        base: step.base,
        index: step.index,
        key: step.key,
      };
    case "array-index-accum-loop-step":
      if (
        step.arr === step.index ||
        step.arr === step.binding ||
        step.arr === step.target ||
        step.index === step.binding ||
        step.index === step.target ||
        step.binding === step.target
      ) {
        return undefined;
      }
      return {
        op: "loop-plan",
        kind: "array-for-of",
        precheck: false,
        arr: step.arr,
        index: step.index,
        binding: step.binding,
        target: step.target,
      };
    default:
      return undefined;
  }
}

/** 匹配 for-of 简单数组解构循环的固定块形状，并返回解构绑定与循环体入口。 */
interface ForOfPatternMatch {
  readonly bindings: readonly BindingId[];
  readonly patternBlocks: readonly BlockId[];
  readonly bodyId: BlockId;
  readonly closeId: BlockId;
  readonly innerIterator: BindingId;
  readonly innerDone: BindingId;
}

/**
 * 识别 `for (const [a, b, ...] of iterable) body` 简单数组解构生成的块：
 * `iterator-init` → 每项 `iterator-step-value + init-binding` → 可选关闭检查，
 * 以及内层迭代器的 IteratorClose(throw) 处理链。复杂模式（默认值 / rest /
 * 嵌套 / 非声明目标）不匹配，保持展开路径。
 */
function matchForOfArrayPattern(
  initId: BlockId,
  byId: ReadonlyMap<BlockId, BasicBlock>,
  controlPreds: ReadonlyMap<BlockId, BlockId[]>,
  expectedInitPred: BlockId,
  outerHandler: number | undefined,
  outerSlots: readonly BindingId[],
  valueTemp: BindingId | undefined,
): ForOfPatternMatch | undefined {
  const pInit = byId.get(initId);
  if (
    !pInit ||
    pInit.handler !== outerHandler ||
    pInit.finallyHandler !== undefined ||
    pInit.terminator.op !== "jump" ||
    !(controlPreds.get(initId) ?? []).every((p) => p === expectedInitPred)
  ) {
    return undefined;
  }
  let initInstr: IRInstruction | undefined;
  if (pInit.instructions.length === 1) {
    initInstr = pInit.instructions[0]!;
  } else if (
    pInit.instructions.length === 2 &&
    valueTemp !== undefined &&
    pInit.instructions[0]!.op === "load-local" &&
    pInit.instructions[0]!.binding === valueTemp
  ) {
    initInstr = pInit.instructions[1]!;
  }
  if (initInstr === undefined || initInstr.op !== "iterator-init") {
    return undefined;
  }
  const innerIterator = initInstr.iterator;
  const innerDone = initInstr.done;
  if (innerIterator === innerDone) return undefined;

  const stepsId = pInit.terminator.target;
  const steps = byId.get(stepsId);
  if (
    !steps ||
    steps.id === initId ||
    steps.handler === undefined ||
    steps.finallyHandler !== undefined ||
    steps.terminator.op !== "jump" ||
    steps.instructions.length < 2 ||
    steps.instructions.length % 2 !== 0 ||
    !(controlPreds.get(stepsId) ?? []).every((p) => p === initId)
  ) {
    return undefined;
  }
  const bindings: BindingId[] = [];
  for (let i = 0; i < steps.instructions.length; i += 2) {
    const step = steps.instructions[i]!;
    const init = steps.instructions[i + 1]!;
    if (
      step.op !== "iterator-step-value" ||
      step.iterator !== innerIterator ||
      step.done !== innerDone ||
      init.op !== "init-binding"
    ) {
      return undefined;
    }
    bindings.push(init.binding);
  }
  if (bindings.length === 0 || bindings.length > 16) return undefined;
  const reserved = new Set<BindingId>([
    innerIterator,
    innerDone,
    ...outerSlots,
    ...(valueTemp === undefined ? [] : [valueTemp]),
  ]);
  for (const b of bindings) {
    if (reserved.has(b)) return undefined;
    reserved.add(b);
  }

  const closeId = steps.terminator.target;
  const close = byId.get(closeId);
  if (
    !close ||
    close.id === stepsId ||
    close.id === initId ||
    close.handler !== outerHandler ||
    close.finallyHandler !== undefined ||
    close.instructions.length !== 1 ||
    close.instructions[0]!.op !== "iterator-close-if-not-done" ||
    close.instructions[0]!.iterator !== innerIterator ||
    close.instructions[0]!.done !== innerDone ||
    close.terminator.op !== "jump" ||
    !(controlPreds.get(closeId) ?? []).every((p) => p === stepsId)
  ) {
    return undefined;
  }
  const innerCloseId = steps.handler;
  if (innerCloseId === stepsId || innerCloseId === closeId) return undefined;
  const innerClose = byId.get(innerCloseId);
  if (
    !innerClose ||
    innerClose.handler !== outerHandler ||
    innerClose.finallyHandler !== undefined ||
    innerClose.instructions.length !== 1 ||
    innerClose.instructions[0]!.op !== "load-local" ||
    innerClose.instructions[0]!.binding !== innerDone ||
    innerClose.terminator.op !== "branch"
  ) {
    return undefined;
  }
  const rethrow = byId.get(innerClose.terminator.then);
  const closeThrow = byId.get(innerClose.terminator.else);
  if (
    !rethrow ||
    !closeThrow ||
    rethrow.instructions.length !== 0 ||
    rethrow.terminator.op !== "throw" ||
    closeThrow.instructions.length !== 2 ||
    closeThrow.instructions[0]!.op !== "load-local" ||
    closeThrow.instructions[0]!.binding !== innerIterator ||
    closeThrow.instructions[1]!.op !== "iterator-close-throw" ||
    closeThrow.terminator.op !== "throw"
  ) {
    return undefined;
  }
  const bodyId = close.terminator.target;
  if (
    bodyId === closeId ||
    bodyId === stepsId ||
    bodyId === initId ||
    (controlPreds.get(bodyId) ?? []).length === 0 ||
    !(controlPreds.get(bodyId) ?? []).every((p) => p === closeId)
  ) {
    return undefined;
  }
  return {
    bindings,
    patternBlocks: [
      initId,
      stepsId,
      closeId,
      innerCloseId,
      rethrow.id,
      closeThrow.id,
    ],
    bodyId,
    closeId,
    innerIterator,
    innerDone,
  };
}

/**
 * for-of / 迭代器解构程序计划融合：把数组快路径与迭代器慢路径中
 * 「取值 → 简单数组模式解构 → 循环体回边」整段编成计划，解构仍按协议执行。
 */
function fuseForOfDestructurePlans(
  blocks: BasicBlock[],
  byId: ReadonlyMap<BlockId, BasicBlock>,
  consumed: Set<BlockId>,
  replacements: Map<
    BlockId,
    { instructions: IRInstruction[]; terminator: Terminator }
  >,
  options: ProgramCompactOptions,
): void {
  const controlPreds = new Map<BlockId, BlockId[]>();
  for (const b of blocks) {
    for (const next of controlSuccessors(b)) {
      const list = controlPreds.get(next);
      if (list) list.push(b.id);
      else controlPreds.set(next, [b.id]);
    }
  }
  const handlerTargets = new Set<BlockId>();
  for (const b of blocks) {
    if (b.handler !== undefined) handlerTargets.add(b.handler);
    if (b.finallyHandler !== undefined) handlerTargets.add(b.finallyHandler);
  }

  const layoutBody = (
    bodyId: BlockId,
    entryPred: BlockId,
    headId: BlockId,
    patternBlocks: ReadonlySet<BlockId>,
    bodyHandler: number | undefined,
    reserved: ReadonlySet<BindingId>,
  ):
    | {
        program: LoopProgramOp[];
        region: ReadonlyMap<BlockId, LoopProgramBodyInfo>;
      }
    | undefined => {
    const region = new Map<BlockId, LoopProgramBodyInfo>();
    const pending: BlockId[] = [bodyId];
    let ok = true;
    while (pending.length > 0 && ok) {
      const id = pending.pop()!;
      if (id === headId) continue;
      if (patternBlocks.has(id)) {
        ok = false;
        break;
      }
      if (region.has(id)) continue;
      if (consumed.has(id) || replacements.has(id) || handlerTargets.has(id)) {
        ok = false;
        break;
      }
      const block = byId.get(id);
      if (
        !block ||
        block.handler !== bodyHandler ||
        block.finallyHandler !== undefined
      ) {
        ok = false;
        break;
      }
      const info = classifyLoopProgramBodyBlock(block, options);
      if (!info) {
        ok = false;
        break;
      }
      region.set(id, info);
      if (info.kind === "linear") pending.push(info.nextId!);
      else pending.push(info.thenId!, info.elseId!);
    }
    if (!ok || !region.has(bodyId)) return undefined;
    // 区域内的边只能回到循环头或在区域内部，不允许跳出循环。
    for (const [id, info] of region) {
      const succ =
        info.kind === "linear" ? [info.nextId!] : [info.thenId!, info.elseId!];
      for (const target of succ) {
        if (target !== headId && !region.has(target)) return undefined;
      }
      const preds = controlPreds.get(id) ?? [];
      if (id === bodyId) {
        if (!preds.every((p) => p === entryPred)) return undefined;
      } else if (!preds.every((p) => region.has(p) || p === headId)) {
        return undefined;
      }
    }
    // 区域内部不能成环（内层未融合循环无法线性化）。
    const marks = new Map<BlockId, number>();
    let hasCycle = false;
    const visit = (id: BlockId): void => {
      if (!region.has(id)) return;
      const mark = marks.get(id) ?? 0;
      if (mark === 1) {
        hasCycle = true;
        return;
      }
      if (mark === 2) return;
      marks.set(id, 1);
      const info = region.get(id)!;
      if (info.kind === "linear") visit(info.nextId!);
      else {
        visit(info.thenId!);
        visit(info.elseId!);
      }
      marks.set(id, 2);
    };
    visit(bodyId);
    if (hasCycle) return undefined;
    const program = layoutLoopProgramBody(region, bodyId, headId, undefined);
    if (!program) return undefined;
    const accesses = loopProgramAccesses(program);
    for (const binding of accesses.reads) {
      if (reserved.has(binding)) return undefined;
    }
    for (const binding of accesses.writes) {
      if (reserved.has(binding)) return undefined;
    }
    return { program, region };
  };

  for (const head of blocks) {
    if (consumed.has(head.id) || replacements.has(head.id)) continue;
    if (head.instructions.length !== 1 || head.terminator.op !== "jump") {
      continue;
    }
    const step = head.instructions[0]!;
    let mode: "array" | "slow" | "iterator-fast" | "for-in";
    let match: ForOfPatternMatch | undefined;
    let valueTemp: BindingId | undefined;
    let patternInitId: BlockId;
    let patternBlocksExtra: BlockId[] = [];
    let outerBodyHandler: number | undefined;
    let arr: BindingId | undefined;
    let index: BindingId | undefined;
    let iterator: BindingId | undefined;
    let next: BindingId | undefined;
    let obj: BindingId | undefined;
    let keys: BindingId | undefined;
    let key: BindingId | undefined;
    let simple:
      | {
          readonly binding: BindingId;
          readonly bodyId: BlockId;
          readonly bodyBlock: BasicBlock;
          readonly patternBlocks: readonly BlockId[];
        }
      | undefined;

    if (step.op === "array-index-step-branch") {
      mode = "array";
      arr = step.arr;
      index = step.index;
      patternInitId = step.target;
      outerBodyHandler = head.handler;
      match = matchForOfArrayPattern(
        patternInitId,
        byId,
        controlPreds,
        head.id,
        head.handler,
        [arr, index],
        undefined,
      );
    } else if (
      step.op === "iterator-next-slow-branch" ||
      step.op === "iterator-next-fast-branch"
    ) {
      const slow = step.op === "iterator-next-slow-branch";
      mode = slow ? "slow" : "iterator-fast";
      iterator = step.iterator;
      if (slow) next = step.next;
      const storeId = step.target;
      const store = byId.get(storeId);
      if (
        !store ||
        consumed.has(storeId) ||
        replacements.has(storeId) ||
        handlerTargets.has(storeId) ||
        store.handler !== head.handler ||
        store.finallyHandler !== undefined ||
        store.instructions.length !== 1 ||
        store.instructions[0]!.op !== "store-local" ||
        store.terminator.op !== "jump" ||
        !(controlPreds.get(storeId) ?? []).every((p) => p === head.id)
      ) {
        continue;
      }
      valueTemp = store.instructions[0]!.binding;
      patternInitId = store.terminator.target;
      const closeHandlerId = byId.get(patternInitId)?.handler;
      const closeHandler =
        closeHandlerId === undefined ? undefined : byId.get(closeHandlerId);
      if (
        !closeHandler ||
        closeHandler.instructions.length !== 2 ||
        closeHandler.instructions[0]!.op !== "load-local" ||
        closeHandler.instructions[0]!.binding !== iterator ||
        closeHandler.instructions[1]!.op !== "iterator-close-throw" ||
        closeHandler.terminator.op !== "throw" ||
        closeHandler.handler !== head.handler ||
        closeHandler.finallyHandler !== undefined
      ) {
        continue;
      }
      outerBodyHandler = closeHandlerId;
      patternBlocksExtra = [storeId, closeHandlerId!];
      match = matchForOfArrayPattern(
        patternInitId,
        byId,
        controlPreds,
        storeId,
        closeHandlerId,
        slow ? [iterator, next!, valueTemp] : [iterator, valueTemp],
        valueTemp,
      );
    } else if (step.op === "for-in-step") {
      mode = "for-in";
      obj = step.obj;
      keys = step.keys;
      index = step.index;
      key = step.key;
      const assignId = step.target;
      const assign = byId.get(assignId);
      if (
        !assign ||
        consumed.has(assignId) ||
        replacements.has(assignId) ||
        handlerTargets.has(assignId) ||
        assign.handler !== head.handler ||
        assign.finallyHandler !== undefined ||
        !(controlPreds.get(assignId) ?? []).every((p) => p === head.id)
      ) {
        continue;
      }
      patternInitId = assignId;
      outerBodyHandler = head.handler;
      const firstIns = assign.instructions[0];
      if (firstIns?.op === "init-local-binding") {
        key = firstIns.target;
        (byId as Map<BlockId, BasicBlock>).set(assignId, {
          ...assign,
          instructions: assign.instructions.slice(1),
        });
      } else {
        key = step.key;
      }
      match = undefined;
    } else {
      continue;
    }
    // 非解构的简单循环变量：循环体首条为 `init-binding`（数组快路径）或
    // `init-local-binding`（迭代器路径，值来自临时槽）。剥离该条后把剩余
    // 指令/块布局成 mini 程序，循环变量由执行器每轮写入。
    if (mode !== "for-in" && match === undefined) {
      const bodyId = mode === "array" ? step.target : patternInitId;
      const block = byId.get(bodyId);
      const first = block?.instructions[0];
      const entryPred = mode === "array" ? head.id : step.target;
      if (
        block &&
        bodyId !== head.id &&
        bodyId !== entryPred &&
        !consumed.has(bodyId) &&
        !replacements.has(bodyId) &&
        block.handler === outerBodyHandler &&
        block.finallyHandler === undefined &&
        block.terminator.op === "jump" &&
        (mode !== "array" || block.terminator.target === head.id) &&
        (controlPreds.get(bodyId) ?? []).every((p) => p === entryPred) &&
        ((mode === "array" && first?.op === "init-binding") ||
          (mode !== "array" &&
            first?.op === "init-local-binding" &&
            first.source === valueTemp))
      ) {
        const simpleFirst = first!;
        const binding =
          simpleFirst.op === "init-binding"
            ? simpleFirst.binding
            : simpleFirst.target;
        const rest = block.instructions.slice(1);
        // 保留既有 `s += x` 累加特化计划（更紧凑的执行器），只把其余表达式体
        // 交给通用 mini 程序。
        const legacyAccum =
          rest.length === 1 &&
          rest[0]!.op === "accum-local" &&
          rest[0]!.operator === "+" &&
          rest[0]!.second === binding;
        if (!legacyAccum) {
          simple = {
            binding,
            bodyId,
            bodyBlock: { ...block, instructions: rest },
            // 只消费迭代步临时槽块；异常关闭处理器块可能被快/慢两条路径共享，
            // 留给后续可达性分析统一回收，避免慢路径因共享块被提前消费而失配。
            patternBlocks: mode === "array" ? [] : [step.target],
          };
        }
      }
    }
    if (mode !== "for-in" && !match && !simple) continue;
    const patternBlockSet =
      mode === "for-in"
        ? new Set<BlockId>()
        : match
          ? new Set<BlockId>([...match.patternBlocks, ...patternBlocksExtra])
          : new Set<BlockId>(simple!.patternBlocks);
    let conflict = false;
    for (const id of patternBlockSet) {
      if (consumed.has(id) || replacements.has(id)) {
        conflict = true;
        break;
      }
    }
    if (conflict) continue;
    const reserved =
      mode === "for-in"
        ? new Set<BindingId>([
            ...(keys === undefined ? [] : [keys]),
            ...(index === undefined ? [] : [index]),
          ])
        : new Set<BindingId>([
            ...(arr === undefined ? [] : [arr]),
            ...(index === undefined ? [] : [index]),
            ...(iterator === undefined ? [] : [iterator]),
            ...(next === undefined ? [] : [next]),
            ...(match ? [match.innerIterator, match.innerDone] : []),
            ...(valueTemp === undefined ? [] : [valueTemp]),
          ]);
    let originalSimpleBlock: BasicBlock | undefined;
    if (simple) {
      originalSimpleBlock = byId.get(simple.bodyId);
      (byId as Map<BlockId, BasicBlock>).set(simple.bodyId, simple.bodyBlock);
    }
    const laid = layoutBody(
      mode === "for-in" ? patternInitId : match ? match.bodyId : simple!.bodyId,
      mode === "for-in"
        ? head.id
        : match
          ? match.closeId
          : mode === "array"
            ? head.id
            : step.target,
      head.id,
      patternBlockSet,
      outerBodyHandler,
      reserved,
    );
    if (!laid) {
      if (simple && originalSimpleBlock) {
        (byId as Map<BlockId, BasicBlock>).set(
          simple.bodyId,
          originalSimpleBlock,
        );
      }
      continue;
    }
    const program = laid.program;
    const plan: LoopPlanInstruction = simple
      ? mode === "array"
        ? {
            op: "loop-plan",
            kind: "array-for-of-program",
            precheck: false,
            arr: arr!,
            index: index!,
            binding: simple.binding,
            program: program,
          }
        : mode === "slow"
          ? {
              op: "loop-plan",
              kind: "iterator-for-of-program",
              precheck: false,
              iterator: iterator!,
              next: next!,
              binding: simple.binding,
              program: program,
            }
          : {
              op: "loop-plan",
              kind: "iterator-fast-for-of-program",
              precheck: false,
              iterator: iterator!,
              binding: simple.binding,
              program: program,
            }
      : mode === "for-in"
        ? {
            op: "loop-plan",
            kind: "for-in",
            precheck: false,
            obj: obj!,
            keys: keys!,
            index: index!,
            key: key!,
            program: program,
          }
        : mode === "array"
          ? {
              op: "loop-plan",
              kind: "array-for-of-destructure",
              precheck: false,
              arr: arr!,
              index: index!,
              bindings: match!.bindings,
              program: program,
            }
          : mode === "slow"
            ? {
                op: "loop-plan",
                kind: "iterator-for-of-destructure",
                precheck: false,
                iterator: iterator!,
                next: next!,
                bindings: match!.bindings,
                program: program,
              }
            : {
                op: "loop-plan",
                kind: "iterator-fast-for-of-destructure",
                precheck: false,
                iterator: iterator!,
                bindings: match!.bindings,
                program: program,
              };
    for (const id of patternBlockSet) consumed.add(id);
    for (const id of laid.region.keys()) consumed.add(id);
    replacements.set(head.id, {
      instructions: [plan],
      terminator: head.terminator,
    });
  }
}

/**
 * 循环计划融合：把整段简单计数循环压成一条 `loop-plan`。
 *
 * 两种固定形状：
 * - 「循环头条件块 + 单指令循环步块」：头块只有一条 `<` 比较分支、体块只有
 *   一条自环循环步且以头块的目标为出口，合并成带前置检查的计划；
 * - 单个自环循环步块（`do…while` / 数组 for-of 快路径）：直接替换为无前置
 *   检查的计划。
 *
 * 计划执行器一次分发内跑完全部迭代，语义与逐轮执行原循环步完全等价；只
 * 对槽位互不重叠、常量非对象的形态生效（别名由原指令逐轮重读槽位处理，
 * 计划用局部变量承接会改变语义）。
 */
function fuseLoopPlan(
  blocks: BasicBlock[],
  captured: ReadonlySet<BindingId>,
): BasicBlock[] {
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of blocks) byId.set(b.id, b);
  const preds = new Map<BlockId, BlockId[]>();
  for (const b of blocks) {
    for (const next of blockSuccessors(b)) {
      const list = preds.get(next);
      if (list) list.push(b.id);
      else preds.set(next, [b.id]);
    }
  }
  const sameHandler = (a: BasicBlock, b: BasicBlock): boolean =>
    a.handler === b.handler &&
    a.handlerKind === b.handlerKind &&
    a.finallyHandler === b.finallyHandler;
  const consumed = new Set<BlockId>();
  const replacements = new Map<
    BlockId,
    {
      instructions: IRInstruction[];
      terminator: Terminator;
      handler?: number;
      handlerKind?: "catch" | "finally";
      finallyHandler?: number;
    }
  >();

  const programOptions: ProgramCompactOptions = {
    captured,
    tempUses: collectProgramTempUses(blocks),
  };
  // 先融合 for-of 解构循环，避免被后续计数循环形状误匹配。
  fuseForOfDestructurePlans(
    blocks,
    byId,
    consumed,
    replacements,
    programOptions,
  );

  for (const block of blocks) {
    if (block.instructions.length !== 1 || block.terminator.op !== "jump") {
      continue;
    }
    const cond = block.instructions[0]!;
    if (
      (cond.op !== "cmp-branch" &&
        cond.op !== "cmp-local-const" &&
        cond.op !== "cmp-local-prop-const") ||
      cond.operator !== "<"
    ) {
      continue;
    }
    const bodyId = block.terminator.target;
    if (bodyId === block.id || consumed.has(bodyId)) continue;
    const body = byId.get(bodyId);
    if (
      !body ||
      body.instructions.length !== 1 ||
      body.terminator.op !== "jump" ||
      !(preds.get(bodyId) ?? []).every(
        (id) => id === block.id || id === body.id,
      ) ||
      !sameHandler(block, body)
    ) {
      continue;
    }
    const step = body.instructions[0]!;
    if (
      (step.op !== "accum-local-loop-step" &&
        step.op !== "accum-local-const-loop-step" &&
        step.op !== "accum-const-loop-step" &&
        step.op !== "accum-local-arith-loop-step" &&
        step.op !== "accum-local-mul-const-loop-step" &&
        step.op !== "accum-index-loop-step") ||
      step.loop !== body.id ||
      body.terminator.target !== cond.target
    ) {
      continue;
    }
    let matches = false;
    if (cond.op === "cmp-branch") {
      matches =
        step.op !== "accum-local-const-loop-step" &&
        step.op !== "accum-index-loop-step" &&
        cond.first === step.index &&
        cond.second === step.bound;
    } else if (cond.op === "cmp-local-const") {
      matches =
        step.op === "accum-local-const-loop-step" &&
        cond.first === step.index &&
        sameLoopPlanConstant(cond.value, step.value);
    } else {
      matches =
        step.op === "accum-index-loop-step" &&
        cond.first === step.index &&
        cond.second === step.base &&
        sameLoopPlanConstant(cond.key, step.key);
    }
    if (!matches) continue;
    const plan = loopStepToPlan(step, true);
    if (!plan) continue;
    consumed.add(bodyId);
    replacements.set(block.id, {
      instructions: [plan],
      terminator: { op: "jump", target: cond.target },
    });
  }

  for (const block of blocks) {
    if (
      consumed.has(block.id) ||
      replacements.has(block.id) ||
      block.instructions.length !== 1 ||
      block.terminator.op !== "jump"
    ) {
      continue;
    }
    const step = block.instructions[0]!;
    if (
      (step.op !== "accum-local-loop-step" &&
        step.op !== "accum-local-const-loop-step" &&
        step.op !== "accum-const-loop-step" &&
        step.op !== "accum-local-arith-loop-step" &&
        step.op !== "accum-local-mul-const-loop-step" &&
        step.op !== "accum-index-loop-step" &&
        step.op !== "array-index-accum-loop-step") ||
      step.loop !== block.id
    ) {
      continue;
    }
    const plan = loopStepToPlan(step, false);
    if (!plan) continue;
    replacements.set(block.id, {
      instructions: [plan],
      terminator: block.terminator,
    });
  }

  // 迭代器 for-of 慢路径：`iterator-next-slow-branch` 非结束分支 → 写循环变量
  // 临时槽 → `init-binding` + `accum-local(+)` 回边，整段循环编成迭代器累加计划。
  for (const head of blocks) {
    if (consumed.has(head.id) || replacements.has(head.id)) continue;
    if (
      head.instructions.length !== 1 ||
      head.terminator.op !== "jump" ||
      head.handler !== undefined ||
      head.finallyHandler !== undefined
    ) {
      continue;
    }
    const step = head.instructions[0]!;
    if (step.op !== "iterator-next-slow-branch") continue;
    const entryId = step.target;
    const entry = byId.get(entryId);
    if (
      !entry ||
      entry.id === head.id ||
      consumed.has(entryId) ||
      replacements.has(entryId) ||
      entry.handler !== undefined ||
      entry.finallyHandler !== undefined ||
      entry.instructions.length !== 1 ||
      entry.instructions[0]!.op !== "store-local" ||
      entry.terminator.op !== "jump"
    ) {
      continue;
    }
    const temp = entry.instructions[0]!.binding;
    const bodyId = entry.terminator.target;
    const body = byId.get(bodyId);
    if (
      !body ||
      body.id === head.id ||
      body.id === entryId ||
      consumed.has(bodyId) ||
      replacements.has(bodyId) ||
      body.finallyHandler !== undefined ||
      body.instructions.length !== 2 ||
      body.terminator.op !== "jump" ||
      body.terminator.target !== head.id
    ) {
      continue;
    }
    const init = body.instructions[0]!;
    const accum = body.instructions[1]!;
    if (
      init.op !== "init-local-binding" ||
      init.source !== temp ||
      accum.op !== "accum-local" ||
      accum.operator !== "+" ||
      accum.second !== init.target
    ) {
      continue;
    }
    if (
      !(preds.get(entryId) ?? []).every((id) => id === head.id) ||
      !(preds.get(bodyId) ?? []).every((id) => id === entryId)
    ) {
      continue;
    }
    // 循环体处理器必须是 for-of 生成的 IteratorClose(throw) 清理块：
    // `load-local iterator; iterator-close-throw; throw`。计划执行器在累加抛错时
    // 复刻同样的关闭并吞错语义。
    if (body.handler === undefined) continue;
    const closeHandler = byId.get(body.handler);
    if (
      !closeHandler ||
      closeHandler.instructions.length !== 2 ||
      closeHandler.instructions[0]!.op !== "load-local" ||
      closeHandler.instructions[0]!.binding !== step.iterator ||
      closeHandler.instructions[1]!.op !== "iterator-close-throw" ||
      closeHandler.terminator.op !== "throw"
    ) {
      continue;
    }
    const slotsUsed = new Set<BindingId>([
      step.iterator,
      step.next,
      init.target,
      accum.first,
    ]);
    if (slotsUsed.size !== 4) continue;
    consumed.add(entryId);
    consumed.add(bodyId);
    replacements.set(head.id, {
      instructions: [
        {
          op: "loop-plan",
          kind: "iterator-for-of",
          precheck: false,
          iterator: step.iterator,
          next: step.next,
          binding: init.target,
          target: accum.first,
        },
      ],
      terminator: head.terminator,
    });
  }

  if (replacements.size === 0) return blocks;
  return blocks.map((block) => {
    const replacement = replacements.get(block.id);
    if (!replacement) return block;
    return {
      ...block,
      instructions: replacement.instructions,
      terminator: replacement.terminator,
      ...(replacement.handler !== undefined
        ? { handler: replacement.handler }
        : {}),
      ...(replacement.handlerKind !== undefined
        ? { handlerKind: replacement.handlerKind }
        : {}),
      ...(replacement.finallyHandler !== undefined
        ? { finallyHandler: replacement.finallyHandler }
        : {}),
    };
  });
}

/** 程序计划允许的最大循环体指令数。 */
const PROGRAM_MAX_INSTRUCTIONS = 64;

/** 程序计划编译期压缩所需的函数级上下文。 */
interface ProgramCompactOptions {
  readonly captured: ReadonlySet<BindingId>;
  readonly tempUses: ReadonlyMap<BindingId, number>;
}

/** 程序计划可内联编码的常量：仅原始值（对象 / 正则可能带 getter / 状态）。 */
function isProgramConstant(value: Constant): boolean {
  return (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "string"
  );
}

/** 收集整函数内临时绑定的读取次数（用于判断临时槽是否只服务于当前程序）。 */
function collectProgramTempUses(
  blocks: readonly BasicBlock[],
): Map<BindingId, number> {
  const uses = new Map<BindingId, number>();
  for (const block of blocks) {
    for (const ins of block.instructions) {
      const access = slotAccess(ins);
      if (access === undefined) continue;
      for (const use of access.uses) {
        if (use >= TEMP_BINDING_BASE) {
          uses.set(use, (uses.get(use) ?? 0) + 1);
        }
      }
    }
  }
  return uses;
}

/**
 * 判断匹配窗口内临时槽的全部读取是否都落在窗口里（且绑定未被闭包捕获）。
 * 满足时，窗口内对临时槽的写入可以安全删除，后续读取改由融合指令直接计算，
 * 不影响函数其它位置读取到的槽值。
 */
function windowDropsTempWrites(
  window: readonly LoopProgramOp[],
  temps: readonly BindingId[],
  options: ProgramCompactOptions | undefined,
): boolean {
  if (options === undefined) return false;
  const reads = new Map<BindingId, number>();
  for (const id of loopProgramAccesses(window).reads) {
    if (id >= TEMP_BINDING_BASE) {
      reads.set(id, (reads.get(id) ?? 0) + 1);
    }
  }
  for (const temp of temps) {
    if (temp < TEMP_BINDING_BASE || options.captured.has(temp)) return false;
    const total = options.tempUses.get(temp) ?? 0;
    if (total === 0 || total !== (reads.get(temp) ?? 0)) return false;
  }
  return true;
}

/**
 * 把直线型循环体翻译成程序计划指令；遇到分支、调用、异常处理器等无法线性化，
 * 或副作用无法由 mini 指令等价表达的形态返回 undefined。
 */
function translateLoopProgram(
  instructions: readonly IRInstruction[],
  options?: ProgramCompactOptions,
): LoopProgramOp[] | undefined {
  if (instructions.length > PROGRAM_MAX_INSTRUCTIONS) return undefined;
  const program: LoopProgramOp[] = [];
  for (const ins of instructions) {
    switch (ins.op) {
      case "load-local":
        program.push({ op: "load", slot: ins.binding });
        break;
      case "load-local2":
        program.push({ op: "load2", first: ins.first, second: ins.second });
        break;
      case "push-const":
        if (!isProgramConstant(ins.value)) return undefined;
        program.push({ op: "push", value: ins.value });
        break;
      case "push-undefined":
        program.push({ op: "push", value: undefined });
        break;
      case "store-local":
        program.push({ op: "store", slot: ins.binding });
        break;
      case "store-const-local":
        if (!isProgramConstant(ins.value)) return undefined;
        program.push({ op: "push", value: ins.value });
        program.push({ op: "store", slot: ins.binding });
        break;
      case "copy-local":
      case "init-local-binding":
        program.push({ op: "load", slot: ins.source });
        program.push({ op: "store", slot: ins.target });
        break;
      case "binary":
        if (ins.operator === "in" || ins.operator === "instanceof") {
          return undefined;
        }
        program.push({
          op: "binary",
          operator: ins.operator as LoopProgramBinaryOperator,
        });
        break;
      case "binary-const":
        if (ins.operator === "in" || ins.operator === "instanceof") {
          return undefined;
        }
        if (!isProgramConstant(ins.value)) return undefined;
        program.push({
          op: "binary-const",
          operator: ins.operator as LoopProgramBinaryOperator,
          value: ins.value,
        });
        break;
      case "unary":
        program.push({
          op: "unary",
          operator: ins.operator as LoopProgramUnaryOperator,
        });
        break;
      case "accum-local":
        program.push({
          op: "accum-local",
          first: ins.first,
          second: ins.second,
          operator: ins.operator,
        });
        break;
      case "accum-const-local":
        if (!isProgramConstant(ins.value)) return undefined;
        program.push({
          op: "accum-const",
          slot: ins.binding,
          operator: ins.operator,
          value: ins.value,
        });
        break;
      case "accum-local-mul-const":
        if (!isProgramConstant(ins.value)) return undefined;
        program.push({
          op: "accum-mul-const",
          target: ins.target,
          first: ins.first,
          value: ins.value,
        });
        break;
      case "accum-local-mul":
        program.push({
          op: "accum-nested",
          dst: ins.target,
          a: ins.first,
          b: ins.second,
          inner: "*",
          outer: "+",
        });
        break;
      case "inc-local":
        program.push({ op: "inc", slot: ins.binding, delta: ins.delta });
        break;
      case "resolve-array-spread":
        program.push({ op: "resolve-array-spread", count: ins.count });
        break;
      case "get-property":
        program.push({ op: "get-property" });
        break;
      case "get-property-const":
        if (typeof ins.key !== "string" && typeof ins.key !== "number") {
          return undefined;
        }
        program.push({ op: "get-property-const", key: ins.key });
        break;
      case "get-property-local-const":
        if (typeof ins.key !== "string" && typeof ins.key !== "number") {
          return undefined;
        }
        program.push({
          op: "get-property-local-const",
          slot: ins.binding,
          key: ins.key,
        });
        break;
      case "get-property-local-dynamic":
        program.push({
          op: "get-property-dynamic",
          base: ins.target,
          key: ins.key,
        });
        break;
      case "accum-local-index-local":
        program.push({
          op: "accum-index-local",
          target: ins.target,
          base: ins.base,
          index: ins.index,
          operator: ins.operator as LoopProgramAccumOperator,
        });
        break;
      case "optional-get-property-const":
        if (
          !isProgramConstant(ins.key) ||
          (typeof ins.key !== "string" && typeof ins.key !== "number")
        ) {
          return undefined;
        }
        program.push({
          op: "optional-get",
          source: ins.source,
          target: ins.target,
          key: ins.key,
        });
        break;
      case "nullish-select-local":
        if (!isProgramConstant(ins.value)) return undefined;
        program.push({
          op: "nullish-select",
          slot: ins.binding,
          value: ins.value,
        });
        break;
      case "set-property-local":
        program.push({
          op: "set-property-local",
          obj: ins.obj,
          key: ins.key,
          value: ins.value,
        });
        break;
      case "set-property-local-const":
        if (typeof ins.key !== "string" && typeof ins.key !== "number") {
          return undefined;
        }
        program.push({
          op: "set-property-local-const",
          obj: ins.obj,
          value: ins.value,
          key: ins.key,
        });
        break;
      case "set-property-const-local":
        if (
          (typeof ins.key !== "string" && typeof ins.key !== "number") ||
          !isProgramConstant(ins.value)
        ) {
          return undefined;
        }
        program.push({
          op: "set-property-const-local",
          obj: ins.obj,
          key: ins.key,
          value: ins.value,
        });
        break;
      case "prop-accum-local":
        program.push({
          op: "prop-accum-local",
          obj: ins.obj,
          key: ins.key,
          source: ins.source,
          result: ins.result,
          operator: ins.operator as LoopProgramAccumOperator,
        });
        break;
      case "prop-accum-const-local":
        if (!isProgramConstant(ins.rhs)) return undefined;
        program.push({
          op: "prop-accum-const-local",
          obj: ins.obj,
          key: ins.key,
          result: ins.result,
          operator: ins.operator as LoopProgramAccumOperator,
          value: ins.rhs,
        });
        break;
      default:
        return undefined;
    }
  }
  return compactLoopProgram(fuseProgramSuperOps(program, options));
}

/**
 * 程序计划超级指令融合：在栈机展开序列上做局部形状匹配，把多条 mini 指令
 * 合成一条寄存器式 / 带常量叶的指令，减少每轮的执行器分发次数。
 *
 * 所有规则都保持读槽、运算与写槽的相对顺序：常量操作数没有副作用，临时槽
 * 仅在「整函数中的全部读取都落在当前匹配窗口内且未被闭包捕获」时才允许省略
 * 写回（运行时直接用刚算出的值继续运算）。
 */
function fuseProgramSuperOps(
  program: readonly LoopProgramOp[],
  options?: ProgramCompactOptions,
): LoopProgramOp[] {
  const out: LoopProgramOp[] = [];
  const n = program.length;
  let i = 0;
  while (i < n) {
    const o0 = program[i];
    const o1 = program[i + 1];
    const o2 = program[i + 2];
    const o3 = program[i + 3];
    const o4 = program[i + 4];
    const o5 = program[i + 5];
    const o6 = program[i + 6];
    const o7 = program[i + 7];
    const o8 = program[i + 8];
    if (o0 === undefined) break;

    // 对象展开标量累加：
    // load2 a b; binary-const p2 c; store t2; store t1;
    // load2 dst t1; load t2; binary p1; binary outer; store dst
    if (
      o8 !== undefined &&
      o0.op === "load2" &&
      o1?.op === "binary-const" &&
      o2?.op === "store" &&
      o3?.op === "store" &&
      o4?.op === "load2" &&
      o5?.op === "load" &&
      o6?.op === "binary" &&
      o7?.op === "binary" &&
      o8.op === "store" &&
      o4.second === o3.slot &&
      o5.slot === o2.slot &&
      o8.slot === o4.first &&
      o2.slot !== o3.slot &&
      o8.slot !== o2.slot &&
      o8.slot !== o3.slot &&
      isProgramConstant(o1.value)
    ) {
      const window = program.slice(i, i + 9);
      if (windowDropsTempWrites(window, [o3.slot, o2.slot], options)) {
        out.push({
          op: "accum-nested-deep",
          dst: o4.first,
          a: o0.first,
          b: o0.second,
          p1: o6.operator,
          p2: o1.operator,
          value: o1.value,
          outer: o7.operator,
        });
        i += 9;
        continue;
      }
    }

    // 常量左右叶字符串累加：
    // load dst; push c1; load a; binary p1; binary-const p2 c2; binary outer; store dst
    if (
      o6 !== undefined &&
      o0.op === "load" &&
      o1?.op === "push" &&
      o2?.op === "load" &&
      o3?.op === "binary" &&
      o4?.op === "binary-const" &&
      o5?.op === "binary" &&
      o6.op === "store" &&
      o6.slot === o0.slot &&
      isProgramConstant(o1.value) &&
      isProgramConstant(o4.value)
    ) {
      out.push({
        op: "accum-nested-left-const",
        dst: o0.slot,
        a: o2.slot,
        p1: o3.operator,
        leftValue: o1.value,
        p2: o4.operator,
        value: o4.value,
        outer: o5.operator,
      });
      i += 7;
      continue;
    }

    // 可选读取目标临时槽直通：
    // optional-get t, src, key; load t; store dst → optional-get dst, src, key
    if (
      o2 !== undefined &&
      o0.op === "optional-get" &&
      o1?.op === "load" &&
      o2.op === "store" &&
      o1.slot === o0.target &&
      o2.slot !== o0.target
    ) {
      const window = program.slice(i, i + 3);
      if (windowDropsTempWrites(window, [o0.target], options)) {
        out.push({
          op: "optional-get",
          source: o0.source,
          target: o2.slot,
          key: o0.key,
        });
        i += 3;
        continue;
      }
    }

    // 属性写入 / 复合赋值的对象临时槽直通：
    // load a; store t; set-property-*(obj=t) → set-property-*(obj=a)
    if (
      o0.op === "load" &&
      o1?.op === "store" &&
      o2 !== undefined &&
      (o2.op === "set-property-local" ||
        o2.op === "set-property-local-const" ||
        o2.op === "set-property-const-local" ||
        o2.op === "prop-accum-local" ||
        o2.op === "prop-accum-const-local") &&
      o2.obj === o1.slot
    ) {
      const aliases =
        (o2.op === "set-property-local" &&
          (o2.key === o1.slot || o2.value === o1.slot)) ||
        (o2.op === "set-property-local-const" && o2.value === o1.slot) ||
        ((o2.op === "prop-accum-local" || o2.op === "prop-accum-const-local") &&
          (o2.key === o1.slot ||
            (o2.op === "prop-accum-local" && o2.source === o1.slot) ||
            o2.result === o1.slot));
      if (!aliases) {
        const window = program.slice(i, i + 3);
        if (windowDropsTempWrites(window, [o1.slot], options)) {
          if (o2.op === "set-property-local") {
            out.push({
              op: "set-property-local",
              obj: o0.slot,
              key: o2.key,
              value: o2.value,
            });
          } else if (o2.op === "set-property-local-const") {
            out.push({
              op: "set-property-local-const",
              obj: o0.slot,
              value: o2.value,
              key: o2.key,
            });
          } else if (o2.op === "set-property-const-local") {
            out.push({
              op: "set-property-const-local",
              obj: o0.slot,
              key: o2.key,
              value: o2.value,
            });
          } else if (o2.op === "prop-accum-local") {
            out.push({
              op: "prop-accum-local",
              obj: o0.slot,
              key: o2.key,
              source: o2.source,
              result: o2.result,
              operator: o2.operator,
            });
          } else {
            out.push({
              op: "prop-accum-const-local",
              obj: o0.slot,
              key: o2.key,
              result: o2.result,
              operator: o2.operator,
              value: o2.value,
            });
          }
          i += 3;
          continue;
        }
      }
    }

    // 常量左叶槽位赋值：push c; load a; binary p; store dst
    if (
      o3 !== undefined &&
      o0.op === "push" &&
      o1 !== undefined &&
      o1.op === "load" &&
      o2?.op === "binary" &&
      o3.op === "store" &&
      isProgramConstant(o0.value)
    ) {
      out.push({
        op: "binary-const-left-local",
        dst: o3.slot,
        src: o1.slot,
        operator: o2.operator,
        value: o0.value,
      });
      i += 4;
      continue;
    }
    out.push(o0);
    i++;
  }
  return out;
}

/**
 * 程序计划窥孔压缩：把栈机展开的连续小序列合成寄存器式 mini 指令。
 *
 * 只做逐指令精确形状匹配（每条规则自身栈净效应为 0），不重排任何读槽 /
 * 运算 / 写槽顺序：TDZ 检查、valueOf 抛错时机与写保护语义与展开完全一致。
 */
function compactLoopProgram(program: LoopProgramOp[]): LoopProgramOp[] {
  const out: LoopProgramOp[] = [];
  let i = 0;
  const n = program.length;
  while (i < n) {
    const first = program[i]!;
    // 三层嵌套累加：load2 dst a; load b; p1; load c; p2; outer; store dst
    if (first.op === "load2" && i + 6 < n) {
      const second = program[i + 1]!;
      const third = program[i + 2]!;
      const fourth = program[i + 3]!;
      const fifth = program[i + 4]!;
      const sixth = program[i + 5]!;
      const seventh = program[i + 6]!;
      if (
        second.op === "load" &&
        third.op === "binary" &&
        fourth.op === "load" &&
        fifth.op === "binary" &&
        sixth.op === "binary" &&
        seventh.op === "store" &&
        seventh.slot === first.first
      ) {
        out.push({
          op: "accum-nested3",
          dst: first.first,
          a: first.second,
          b: second.slot,
          c: fourth.slot,
          p1: third.operator,
          p2: fifth.operator,
          outer: sixth.operator,
        });
        i += 7;
        continue;
      }
    }
    // 带常量右叶的嵌套累加：load2 dst a; binary-const inner c; binary outer; store dst
    if (first.op === "load2" && i + 3 < n) {
      const second = program[i + 1]!;
      const third = program[i + 2]!;
      const fourth = program[i + 3]!;
      if (
        second.op === "binary-const" &&
        third.op === "binary" &&
        fourth.op === "store" &&
        fourth.slot === first.first
      ) {
        out.push({
          op: "accum-nested-const",
          dst: first.first,
          a: first.second,
          inner: second.operator,
          value: second.value,
          outer: third.operator,
        });
        i += 4;
        continue;
      }
    }
    // 嵌套累加：load2 dst a; load b; inner; outer; store dst
    if (first.op === "load2" && i + 4 < n) {
      const second = program[i + 1]!;
      const third = program[i + 2]!;
      const fourth = program[i + 3]!;
      const fifth = program[i + 4]!;
      if (
        second.op === "load" &&
        third.op === "binary" &&
        fourth.op === "binary" &&
        fifth.op === "store" &&
        fifth.slot === first.first
      ) {
        out.push({
          op: "accum-nested",
          dst: first.first,
          a: first.second,
          b: second.slot,
          inner: third.operator,
          outer: fourth.operator,
        });
        i += 5;
        continue;
      }
    }
    if (first.op === "load" && i + 1 < n) {
      const second = program[i + 1]!;
      // `load src; store dst` → `assign dst src`
      if (second.op === "store") {
        out.push({ op: "assign", dst: second.slot, src: first.slot });
        i += 2;
        continue;
      }
      // `load a; load b; binary op; store dst` → `binary-local dst a b op`
      if (second.op === "load" && i + 3 < n) {
        const third = program[i + 2]!;
        const fourth = program[i + 3]!;
        if (third.op === "binary" && fourth.op === "store") {
          out.push({
            op: "binary-local",
            dst: fourth.slot,
            left: first.slot,
            right: second.slot,
            operator: third.operator,
          });
          i += 4;
          continue;
        }
      }
      // `load a; binary-const op c; store dst` → `binary-const-local dst a op c`
      if (second.op === "binary-const" && i + 2 < n) {
        const third = program[i + 2]!;
        if (third.op === "store") {
          out.push({
            op: "binary-const-local",
            dst: third.slot,
            src: first.slot,
            operator: second.operator,
            value: second.value,
          });
          i += 3;
          continue;
        }
      }
    }
    // `load2 a b; binary op; store dst` → `binary-local dst a b op`
    if (first.op === "load2" && i + 2 < n) {
      const second = program[i + 1]!;
      const third = program[i + 2]!;
      if (second.op === "binary" && third.op === "store") {
        out.push({
          op: "binary-local",
          dst: third.slot,
          left: first.first,
          right: first.second,
          operator: second.operator,
        });
        i += 3;
        continue;
      }
    }
    out.push(first);
    i++;
  }
  return out;
}

/** 可选中属性读取的键必须是原始属性键（字符串 / 数字）。 */
function isOptionalChainKey(value: Constant): boolean {
  return typeof value === "string" || typeof value === "number";
}

function isOptionalChainOp(instruction: IRInstruction): boolean {
  return (
    instruction.op === "optional-get-property-const" ||
    instruction.op === "nullish-select-local"
  );
}

/**
 * `?.` / `??` 判空菱形融合。
 *
 * 两个固定形状（均由 `cmp-local-const == null` 及其后继块组成）：
 * - `?.`：空值块置 undefined、非空块读取属性 → `optional-get-property-const`
 *   （`slot = slot == null ? undefined : slot[key]`）；
 * - `??` 常量回退：空值块写常量、非空直接汇合 → `nullish-select-local`
 *   （`slot = slot == null ? value : slot`）。
 *
 * 目标槽必须是临时槽；重写只改判空块本身，两个分支块保持原样（可能被其它
 * 判空路径共享，如 `a?.b?.c` 的公共空值块），不可达块随后统一回收。属性读取
 * 与分支块异常处理器不同则不融合，保证抛错上下文一致。
 */
function fuseOptionalChain(blocks: BasicBlock[]): BasicBlock[] {
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of blocks) byId.set(b.id, b);
  const rewritten = new Map<BlockId, BasicBlock>();
  const sameHandler = (a: BasicBlock, b: BasicBlock): boolean =>
    a.handler === b.handler &&
    a.handlerKind === b.handlerKind &&
    a.finallyHandler === b.finallyHandler;
  const blockOf = (id: BlockId): BasicBlock | undefined =>
    rewritten.get(id) ?? byId.get(id);
  let changed = false;
  for (let pass = 0; pass < blocks.length; pass++) {
    let passChanged = false;
    for (const original of blocks) {
      const cur = rewritten.get(original.id) ?? original;
      const count = cur.instructions.length;
      if (count === 0) continue;
      const last = cur.instructions[count - 1]!;
      if (
        last.op !== "cmp-local-const" ||
        last.operator !== "==" ||
        last.value !== null
      ) {
        continue;
      }
      if (cur.terminator.op !== "jump") continue;
      const binding = last.first;
      if (binding < TEMP_BINDING_BASE) continue;
      const trueId = cur.terminator.target;
      const falseId = last.target;
      if (trueId === cur.id || falseId === cur.id || trueId === falseId) {
        continue;
      }
      const trueBlock = blockOf(trueId);
      const falseBlock = blockOf(falseId);
      if (!trueBlock || !falseBlock) continue;
      if (!sameHandler(cur, trueBlock) || !sameHandler(cur, falseBlock)) {
        continue;
      }
      const prefix = cur.instructions.slice(0, -1);
      // 形状一：`?.` —— 空值块写 undefined 到目标临时槽，属性块读 `source[key]`
      // 写回目标临时槽（链式访问时 source 是上一环结果槽、target 是下一环槽）。
      const trueOps = trueBlock.instructions;
      if (
        trueOps.length === 2 &&
        trueOps[0]!.op === "push-undefined" &&
        trueOps[1]!.op === "store-local" &&
        trueOps[1]!.binding >= TEMP_BINDING_BASE &&
        trueBlock.terminator.op === "jump"
      ) {
        const trueTarget = trueOps[1]!.binding;
        const joinId = trueBlock.terminator.target;
        if (joinId === cur.id || joinId === trueId || joinId === falseId) {
          continue;
        }
        if (
          falseBlock.terminator.op !== "jump" ||
          falseBlock.terminator.target !== joinId
        ) {
          continue;
        }
        const falseOps = falseBlock.instructions;
        let key: Constant | undefined;
        let consumed = 0;
        let target: BindingId | undefined;
        const first = falseOps[0];
        if (
          first !== undefined &&
          first.op === "get-property-local-const-store" &&
          first.target === trueTarget &&
          first.source === binding &&
          isOptionalChainKey(first.key)
        ) {
          key = first.key;
          target = trueTarget;
          consumed = 1;
        } else if (
          first !== undefined &&
          first.op === "get-property-local-const" &&
          first.binding === binding &&
          isOptionalChainKey(first.key) &&
          falseOps[1]?.op === "store-local" &&
          (falseOps[1] as Extract<IRInstruction, { op: "store-local" }>)
            .binding >= TEMP_BINDING_BASE
        ) {
          key = first.key;
          target = (
            falseOps[1] as Extract<IRInstruction, { op: "store-local" }>
          ).binding;
          consumed = 2;
        }
        if (key === undefined || target === undefined) continue;
        // 后续只能是链上已融合出的可选读取：首环空值短路写入 target=undefined 后，
        // 后续 optional-get 若以这些槽为基值也会短路得 undefined、不触发属性访问，
        // 合入同块后链路语义与逐环跳过一致；最终还必须把 undefined 传播到真实
        // 汇合槽（trueTarget），保证 join 处读到的结果与展开一致。
        let trailingOk = true;
        const chainSlots = new Set<BindingId>([target]);
        for (let k = consumed; k < falseOps.length; k++) {
          const ins = falseOps[k]!;
          if (
            ins.op !== "optional-get-property-const" ||
            !chainSlots.has(ins.source) ||
            ins.target < TEMP_BINDING_BASE
          ) {
            trailingOk = false;
            break;
          }
          chainSlots.add(ins.target);
        }
        if (!trailingOk || !chainSlots.has(trueTarget)) continue;
        rewritten.set(cur.id, {
          ...cur,
          instructions: [
            ...prefix,
            {
              op: "optional-get-property-const",
              source: binding,
              target,
              key,
            },
            ...falseOps.slice(consumed),
          ],
          terminator: { op: "jump", target: joinId },
        });
        changed = true;
        passChanged = true;
        continue;
      }
      // 形状二：`??` 常量回退 —— 空值块单条 `store-const-local b value`，非空直接汇合。
      if (
        trueBlock.instructions.length !== 1 ||
        trueBlock.instructions[0]!.op !== "store-const-local" ||
        trueBlock.instructions[0]!.binding !== binding ||
        trueBlock.terminator.op !== "jump" ||
        trueBlock.terminator.target !== falseId
      ) {
        continue;
      }
      const value = trueBlock.instructions[0]!.value;
      rewritten.set(cur.id, {
        ...cur,
        instructions: [
          ...prefix,
          { op: "nullish-select-local", binding, value },
        ],
        terminator: { op: "jump", target: falseId },
      });
      changed = true;
      passChanged = true;
    }
    if (!passChanged) break;
  }
  if (!changed) return blocks;
  return blocks.map((b) => rewritten.get(b.id) ?? b);
}

/**
 * 可选链 / 空值合并融合后的线性块合并：把只被前一块跳入的直线后继并入前一块，
 * 让整段循环体重新成为单块（可供 `fuseLoopProgram` 编成程序计划）。
 *
 * 只在含新融合指令的块上触发；遇到回边块（`inc-cmp-*`）或异常处理器入口即停，
 * 不改变循环头 / 步进块的既有形状。
 */
function mergeOptionalChainBlocks(blocks: BasicBlock[]): BasicBlock[] {
  let current = blocks;
  for (let guard = blocks.length + 1; guard > 0; guard--) {
    const byId = new Map<BlockId, BasicBlock>();
    for (const b of current) byId.set(b.id, b);
    const preds = new Map<BlockId, BlockId[]>();
    for (const b of current) {
      for (const next of controlSuccessors(b)) {
        const list = preds.get(next);
        if (list) list.push(b.id);
        else preds.set(next, [b.id]);
      }
    }
    const handlerTargets = new Set<BlockId>();
    for (const b of current) {
      if (b.handler !== undefined) handlerTargets.add(b.handler);
      if (b.finallyHandler !== undefined) handlerTargets.add(b.finallyHandler);
    }
    const sameHandler = (a: BasicBlock, b: BasicBlock): boolean =>
      a.handler === b.handler &&
      a.handlerKind === b.handlerKind &&
      a.finallyHandler === b.finallyHandler;
    let merged = false;
    for (const a of current) {
      if (a.terminator.op !== "jump") continue;
      if (!a.instructions.some(isOptionalChainOp)) continue;
      // 末条指令自带分支（比较跳转 / 循环步）的块不能作为线性前项或后项合并：
      // 合并会把条件跳转夹进块中间，既破坏控制流也绕过后继分析。
      if (instructionTargets(a).length > 0) continue;
      const bId = a.terminator.target;
      if (bId === a.id) continue;
      const b = byId.get(bId);
      if (!b || handlerTargets.has(bId) || !sameHandler(a, b)) continue;
      if (instructionTargets(b).length > 0) continue;
      if (
        b.instructions.some(
          (ins) =>
            ins.op === "inc-local" ||
            ins.op === "inc-cmp-local" ||
            ins.op === "inc-cmp-local-prop-const" ||
            ins.op === "inc-cmp-local-prop-chain-const",
        )
      ) {
        continue;
      }
      const list = preds.get(bId) ?? [];
      if (!(list.length === 1 && list[0] === a.id)) continue;
      const mergedBlock: BasicBlock = {
        ...a,
        instructions: [...a.instructions, ...b.instructions],
        terminator: b.terminator,
      };
      current = current
        .filter((x) => x.id !== bId)
        .map((x) => (x.id === a.id ? mergedBlock : x));
      merged = true;
      break;
    }
    if (!merged) break;
  }
  return current;
}

/**
 * 循环体程序计划融合：把任意直线型循环体 + 计数循环头/步进合并为一条
 * `loop-plan(program)`。
 *
 * 覆盖四类形状：
 * - 头块条件 + 体块 + 独立回边块（`inc-cmp-*` 递增并比较，或纯程序步进块跳回头块）；
 * - 头块条件 + 体块直接跳回头块（循环变量更新在体块内，如 `while` 内 `i++`）；
 * - `do…while`：体块 + 独立 `inc-cmp-*` 回边块，或 `inc-cmp-*` 融合在体块末尾。
 *
 * 只处理体块与步进块都是纯运算序列（无分支 / 调用 / 属性访问 / 异常处理器）、
 * 且无异常处理器跳入被消费块的形态；语义由运行时按原顺序逐条执行 mini 程序
 * 保证（运算仍是原生 JS 运算符）。
 */
/** 程序计划内循环体块的分析结果。 */
interface LoopProgramBodyInfo {
  readonly kind: "linear" | "cond-cmp" | "cond-cmp-const" | "cond-stack";
  readonly prefix: readonly LoopProgramOp[];
  readonly operator?: LoopProgramBinaryOperator;
  readonly first?: BindingId;
  readonly second?: BindingId;
  readonly value?: Constant;
  readonly nextId?: BlockId;
  readonly thenId?: BlockId;
  readonly elseId?: BlockId;
}

/** 把单个循环体块分类并翻译成程序计划前缀；不支持时返回 undefined。 */
function classifyLoopProgramBodyBlock(
  block: BasicBlock,
  options?: ProgramCompactOptions,
): LoopProgramBodyInfo | undefined {
  const term = block.terminator;
  if (term.op === "jump") {
    const list = block.instructions;
    const last = list[list.length - 1];
    if (
      last !== undefined &&
      (last.op === "cmp-branch" || last.op === "cmp-local-const")
    ) {
      const prefixInstrs = list.slice(0, -1);
      let depth = 0;
      for (const ins of prefixInstrs) depth += stackEffect(ins);
      if (depth !== 0) return undefined;
      const prefix = translateLoopProgram(prefixInstrs, options);
      if (!prefix) return undefined;
      if (last.op === "cmp-branch") {
        return {
          kind: "cond-cmp",
          prefix,
          operator: last.operator as LoopProgramBinaryOperator,
          first: last.first,
          second: last.second,
          thenId: term.target,
          elseId: last.target,
        };
      }
      if (!isProgramConstant(last.value)) return undefined;
      return {
        kind: "cond-cmp-const",
        prefix,
        operator: last.operator as LoopProgramBinaryOperator,
        first: last.first,
        value: last.value,
        thenId: term.target,
        elseId: last.target,
      };
    }
    let depth = 0;
    for (const ins of list) depth += stackEffect(ins);
    if (depth !== 0) return undefined;
    const prefix = translateLoopProgram(list, options);
    if (!prefix) return undefined;
    return { kind: "linear", prefix, nextId: term.target };
  }
  if (term.op === "branch") {
    let depth = 0;
    for (const ins of block.instructions) depth += stackEffect(ins);
    if (depth !== 1) return undefined;
    const prefix = translateLoopProgram(block.instructions, options);
    if (!prefix) return undefined;
    return {
      kind: "cond-stack",
      prefix,
      thenId: term.then,
      elseId: term.else,
    };
  }
  return undefined;
}

/** 待布局的程序项：跳转目标先记块编号，布局完成后再换成 pc 下标。 */
type LoopProgramLayoutItem =
  | { readonly kind: "ops"; readonly ops: readonly LoopProgramOp[] }
  | { readonly kind: "jump"; readonly target: BlockId | null }
  | { readonly kind: "branch-if-false"; readonly target: BlockId | null }
  | {
      readonly kind: "branch-cmp";
      readonly operator: LoopProgramBinaryOperator;
      readonly first: BindingId;
      readonly second: BindingId;
      readonly target: BlockId | null;
    }
  | {
      readonly kind: "branch-cmp-const";
      readonly operator: LoopProgramBinaryOperator;
      readonly slot: BindingId;
      readonly value: Constant;
      readonly target: BlockId | null;
    };

/**
 * 把带简单条件分支的循环体 CFG 布局成线性 mini 程序。
 *
 * 每个块的前缀都是栈平衡的纯运算序列；条件块转换成比较+假跳转指令，
 * 布局时让真分支紧接条件之后（热路径不额外跳转），唯一可能多出的是路径
 * 结束处跳到程序末尾的显式跳转。循环步仍由计划外层的隐式步进与条件重查处理。
 */
function layoutLoopProgramBody(
  region: ReadonlyMap<BlockId, LoopProgramBodyInfo>,
  bodyId: BlockId,
  headId: BlockId,
  stepId: BlockId | undefined,
  exitId?: BlockId,
): LoopProgramOp[] | undefined {
  const items: LoopProgramLayoutItem[] = [];
  const visited = new Set<BlockId>();
  const labels = new Map<BlockId, number>();
  const pendingElse: BlockId[] = [];
  let invalid = false;
  const isTerminal = (id: BlockId): boolean => id === headId || id === stepId;
  const queueElse = (id: BlockId): void => {
    if (region.has(id) && !visited.has(id)) pendingElse.push(id);
  };
  const emitTrace = (start: BlockId): void => {
    let id = start;
    for (;;) {
      if (exitId !== undefined && id === exitId) {
        items.push({ kind: "jump", target: LOOP_PROGRAM_BREAK_TARGET });
        return;
      }
      if (isTerminal(id)) {
        items.push({ kind: "jump", target: null });
        return;
      }
      if (!region.has(id)) {
        invalid = true;
        return;
      }
      if (visited.has(id)) {
        items.push({ kind: "jump", target: id });
        return;
      }
      visited.add(id);
      const info = region.get(id)!;
      labels.set(id, items.length);
      if (info.prefix.length > 0) {
        items.push({ kind: "ops", ops: info.prefix });
      }
      if (info.kind === "linear") {
        id = info.nextId!;
        continue;
      }
      if (info.kind === "cond-cmp") {
        items.push({
          kind: "branch-cmp",
          operator: info.operator!,
          first: info.first!,
          second: info.second!,
          target: info.elseId!,
        });
        queueElse(info.elseId!);
        id = info.thenId!;
        continue;
      }
      if (info.kind === "cond-cmp-const") {
        items.push({
          kind: "branch-cmp-const",
          operator: info.operator!,
          slot: info.first!,
          value: info.value!,
          target: info.elseId!,
        });
        queueElse(info.elseId!);
        id = info.thenId!;
        continue;
      }
      items.push({ kind: "branch-if-false", target: info.elseId! });
      queueElse(info.elseId!);
      id = info.thenId!;
    }
  };
  emitTrace(bodyId);
  while (pendingElse.length > 0 && !invalid) {
    const id = pendingElse.pop()!;
    if (visited.has(id)) continue;
    emitTrace(id);
  }
  if (invalid) return undefined;
  // 末尾自然落到程序结束即结束本轮迭代，去掉多余的末尾跳转。
  if (items.length > 0) {
    const last = items[items.length - 1]!;
    if (
      last.kind === "jump" &&
      last.target !== LOOP_PROGRAM_BREAK_TARGET &&
      (last.target === null || isTerminal(last.target))
    ) {
      items.pop();
    }
  }
  const itemPc: number[] = new Array<number>(items.length);
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    itemPc[i] = total;
    const item = items[i]!;
    total += item.kind === "ops" ? item.ops.length : 1;
  }
  const pcOfTarget = (target: BlockId | null): number => {
    if (target === LOOP_PROGRAM_BREAK_TARGET) {
      return LOOP_PROGRAM_BREAK_TARGET;
    }
    if (target !== null && exitId !== undefined && target === exitId) {
      return LOOP_PROGRAM_BREAK_TARGET;
    }
    if (target === null || isTerminal(target)) return total;
    if (!region.has(target)) {
      invalid = true;
      return total;
    }
    const itemIndex = labels.get(target);
    if (itemIndex === undefined) {
      invalid = true;
      return total;
    }
    // 末尾多余跳转被裁掉后，指向它的标签落到程序末尾（本轮直接结束）。
    if (itemIndex >= items.length) return total;
    return itemPc[itemIndex]!;
  };
  const program: LoopProgramOp[] = [];
  for (const item of items) {
    if (item.kind === "ops") {
      for (const op of item.ops) program.push(op);
      continue;
    }
    const target = pcOfTarget(item.target);
    if (item.kind === "jump") {
      program.push({ op: "jump", target });
    } else if (item.kind === "branch-if-false") {
      program.push({ op: "branch-if-false", target });
    } else if (item.kind === "branch-cmp") {
      program.push({
        op: "branch-cmp",
        operator: item.operator,
        first: item.first,
        second: item.second,
        target,
      });
    } else {
      program.push({
        op: "branch-cmp-const",
        operator: item.operator,
        slot: item.slot,
        value: item.value,
        target,
      });
    }
  }
  if (invalid) return undefined;
  if (program.length > PROGRAM_MAX_INSTRUCTIONS) return undefined;
  return program;
}

/**
 * try-finally（Approach A）：判断一个 finally 处理器是否为「纯累加」——
 * 即处理器块为 `store-local`（保存异常）→ 跳转到 finally 体，
 * finally 体为 `accum-const-local` + `load-local`（恢复异常）→ throw。
 * 只有这种形状才允许进入程序计划。
 */
function isPureAccumulatorFinally(
  handlerId: number,
  byId: Map<BlockId, BasicBlock>,
  accumBinding?: number,
): boolean {
  const h = byId.get(handlerId as BlockId);
  if (!h || h.instructions.length !== 1) return false;
  if (h.instructions[0]!.op !== "store-local") return false;
  if (h.terminator.op !== "jump") return false;
  const finallyId = h.terminator.target;
  const f = byId.get(finallyId);
  if (!f) return false;
  if (f.instructions.length !== 2) return false;
  if (f.instructions[0]!.op !== "accum-const-local") return false;
  if (f.instructions[1]!.op !== "load-local") return false;
  if (f.terminator.op !== "throw") return false;
  // 加强：finally 累加的绑定必须与 try 体的累加器绑定一致，
  // 否则 finally 修改的是别的变量，不能折叠进程序计划。
  if (
    accumBinding !== undefined &&
    (f.instructions[0] as { binding?: number }).binding !== accumBinding
  ) {
    return false;
  }
  return true;
}

function fuseLoopProgram(
  blocks: BasicBlock[],
  captured: ReadonlySet<BindingId>,
): BasicBlock[] {
  const programOptions: ProgramCompactOptions = {
    captured,
    tempUses: collectProgramTempUses(blocks),
  };
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of blocks) byId.set(b.id, b);
  const controlPreds = new Map<BlockId, BlockId[]>();
  for (const b of blocks) {
    for (const next of controlSuccessors(b)) {
      const list = controlPreds.get(next);
      if (list) list.push(b.id);
      else controlPreds.set(next, [b.id]);
    }
  }
  const handlerTargets = new Set<BlockId>();
  for (const b of blocks) {
    if (b.handler !== undefined) handlerTargets.add(b.handler);
    if (b.finallyHandler !== undefined) handlerTargets.add(b.finallyHandler);
  }
  const sameHandler = (a: BasicBlock, b: BasicBlock): boolean =>
    a.handler === b.handler &&
    a.handlerKind === b.handlerKind &&
    a.finallyHandler === b.finallyHandler;
  const consumed = new Set<BlockId>();
  const replacements = new Map<
    BlockId,
    {
      instructions: IRInstruction[];
      terminator: Terminator;
      handler?: number;
      handlerKind?: "catch" | "finally";
      finallyHandler?: number;
    }
  >();
  const boundFromIncCmp = (
    s: Extract<
      IRInstruction,
      | { op: "inc-cmp-local" }
      | { op: "inc-cmp-local-prop-const" }
      | { op: "inc-cmp-local-prop-chain-const" }
    >,
  ): LoopPlanBound | undefined => {
    if (s.op === "inc-cmp-local") {
      return { kind: "local", slot: s.second };
    }
    if (s.op === "inc-cmp-local-prop-const") {
      if (!isProgramConstant(s.key)) return undefined;
      return { kind: "prop", base: s.second, key: s.key };
    }
    if (!isProgramConstant(s.firstKey) || !isProgramConstant(s.secondKey)) {
      return undefined;
    }
    return {
      kind: "prop-chain",
      base: s.second,
      firstKey: s.firstKey,
      secondKey: s.secondKey,
    };
  };

  // 形状一：头块条件 + 循环体 CFG（+ 可选回边块）。
  for (const head of blocks) {
    if (consumed.has(head.id) || replacements.has(head.id)) continue;
    if (head.instructions.length !== 1 || head.terminator.op !== "jump") {
      continue;
    }
    const cond = head.instructions[0]!;
    let compare: LoopPlanCompare;
    let index: BindingId;
    let bound: LoopPlanBound;
    if (cond.op === "cmp-branch") {
      compare = cond.operator;
      index = cond.first;
      bound = { kind: "local", slot: cond.second };
    } else if (cond.op === "cmp-local-const") {
      if (!isProgramConstant(cond.value)) continue;
      compare = cond.operator;
      index = cond.first;
      bound = { kind: "const", value: cond.value };
    } else if (cond.op === "cmp-local-prop-const") {
      if (!isProgramConstant(cond.key)) continue;
      compare = cond.operator;
      index = cond.first;
      bound = { kind: "prop", base: cond.second, key: cond.key };
    } else if (cond.op === "cmp-local-prop-chain-const") {
      if (
        !isProgramConstant(cond.firstKey) ||
        !isProgramConstant(cond.secondKey)
      ) {
        continue;
      }
      compare = cond.operator;
      index = cond.first;
      bound = {
        kind: "prop-chain",
        base: cond.second,
        firstKey: cond.firstKey,
        secondKey: cond.secondKey,
      };
    } else {
      continue;
    }
    const bodyId = head.terminator.target;
    const exitId = cond.target;
    if (bodyId === head.id || bodyId === exitId) continue;
    if (
      consumed.has(bodyId) ||
      replacements.has(bodyId) ||
      handlerTargets.has(bodyId)
    ) {
      continue;
    }
    // try-finally 支持（Approach A）：体入口带 finally 处理器时，仅当 finally 体是
    // 纯累加（accum-const-local + load + throw）才允许进入程序计划；其它情况回退。
    const bodyHandler = byId.get(bodyId)!.handler;
    const bodyHandlerKind = byId.get(bodyId)!.handlerKind;
    // 提取 try 体的累加器绑定，用于 finally 纯度校验。
    const bodyFirst = byId.get(bodyId)!.instructions[0];
    let accumBinding: number | undefined;
    if (bodyFirst) {
      if (
        bodyFirst.op === "accum-local" ||
        bodyFirst.op === "accum-local-mul"
      ) {
        accumBinding = (bodyFirst as { first?: number }).first;
      } else if (bodyFirst.op === "accum-const-local") {
        accumBinding = (bodyFirst as { binding?: number }).binding;
      } else if (bodyFirst.op === "accum-local-mul-const") {
        accumBinding = (bodyFirst as { first?: number }).first;
      }
    }
    // 仅当体入口受 finally 处理器保护时，才要求 finally 体为纯累加；
    // 普通 catch 处理器保持原有行为（允许融合）。
    if (
      bodyHandler !== undefined &&
      bodyHandlerKind === "finally" &&
      !isPureAccumulatorFinally(bodyHandler, byId, accumBinding)
    ) {
      continue;
    }
    const matchesStep = (id: BlockId): boolean => {
      const step = byId.get(id);
      if (!step || id === head.id || id === bodyId || id === exitId) {
        return false;
      }
      if (consumed.has(id) || replacements.has(id) || handlerTargets.has(id)) {
        return false;
      }
      // try-finally：步进块无处理器，与带 finally 处理器的体兼容。
      if (!(step.handler === bodyHandler || step.handler === undefined)) {
        return false;
      }
      if (step.instructions.length !== 1 || step.terminator.op !== "jump") {
        return false;
      }
      if (step.terminator.target !== exitId) return false;
      const s = step.instructions[0]!;
      if (
        (s.op !== "inc-cmp-local" &&
          s.op !== "inc-cmp-local-prop-const" &&
          s.op !== "inc-cmp-local-prop-chain-const") ||
        s.operator !== compare ||
        s.first !== index ||
        s.target !== bodyId
      ) {
        return false;
      }
      const stepBound = boundFromIncCmp(s);
      return stepBound !== undefined && sameLoopPlanBound(bound, stepBound);
    };

    // 探索循环体区域：从体入口出发，允许纯运算块与简单条件分支块，
    // 终止边只能回到头块（循环步在体内）或同一个 inc-cmp-* 回边块（隐式步进）。
    const region = new Map<BlockId, LoopProgramBodyInfo>();
    const pending: BlockId[] = [bodyId];
    let stepBlockId: BlockId | undefined;
    let terminalHead = false;
    let ok = true;
    while (pending.length > 0 && ok) {
      const id = pending.pop()!;
      if (id === head.id) {
        terminalHead = true;
        continue;
      }
      if (id === exitId) continue;
      if (matchesStep(id)) {
        if (stepBlockId === undefined) stepBlockId = id;
        else if (stepBlockId !== id) ok = false;
        continue;
      }
      if (region.has(id)) continue;
      if (consumed.has(id) || replacements.has(id) || handlerTargets.has(id)) {
        ok = false;
        break;
      }
      const block = byId.get(id);
      // try-finally：体块可带 finally 处理器或无处理器，与体入口兼容。
      if (
        !block ||
        !(block.handler === bodyHandler || block.handler === undefined)
      ) {
        ok = false;
        break;
      }
      const info = classifyLoopProgramBodyBlock(block, programOptions);
      if (!info) {
        ok = false;
        break;
      }
      region.set(id, info);
      if (info.kind === "linear") {
        pending.push(info.nextId!);
      } else {
        pending.push(info.thenId!, info.elseId!);
      }
    }
    if (!ok || region.size === 0 || !region.has(bodyId)) continue;
    if (stepBlockId !== undefined && terminalHead) continue;
    if (stepBlockId === undefined && !terminalHead) continue;

    // 区域内部不能成环（内层未融合的循环会让程序布局无法线性化）。
    const marks = new Map<BlockId, number>();
    let hasCycle = false;
    const visitBody = (id: BlockId): void => {
      if (!region.has(id)) return;
      const mark = marks.get(id) ?? 0;
      if (mark === 1) {
        hasCycle = true;
        return;
      }
      if (mark === 2) return;
      marks.set(id, 1);
      const info = region.get(id)!;
      if (info.kind === "linear") visitBody(info.nextId!);
      else {
        visitBody(info.thenId!);
        visitBody(info.elseId!);
      }
      marks.set(id, 2);
    };
    visitBody(bodyId);
    if (hasCycle) continue;

    // 外部控制流不能跳进区域内部（头块入口与回边步进块除外）。
    for (const id of region.keys()) {
      const preds = controlPreds.get(id) ?? [];
      if (
        !preds.every((p) => p === head.id || region.has(p) || p === stepBlockId)
      ) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (stepBlockId !== undefined) {
      const stepPreds = controlPreds.get(stepBlockId) ?? [];
      if (!stepPreds.every((p) => region.has(p))) continue;
    }

    const program = layoutLoopProgramBody(
      region,
      bodyId,
      head.id,
      stepBlockId,
      exitId,
    );
    if (!program) continue;
    const plan: LoopPlanInstruction = {
      op: "loop-plan",
      kind: "program",
      precheck: true,
      index,
      step: stepBlockId !== undefined ? 1 : 0,
      compare,
      bound,
      program,
    };
    for (const id of region.keys()) consumed.add(id);
    if (stepBlockId !== undefined) consumed.add(stepBlockId);
    replacements.set(head.id, {
      instructions: [plan],
      terminator: { op: "jump", target: exitId },
      // try-finally：让 LOOP_PLAN 块继承体入口的 finally 处理器，
      // 使函数级异常表覆盖整段循环，finally 在异常路径仍会执行。
      handler: bodyHandler,
      handlerKind: byId.get(bodyId)!.handlerKind,
    });
  }

  const resolvePlainJump = (id: BlockId): BlockId => {
    let curId = id;
    for (let hops = 0; hops < 32; hops++) {
      const cur = byId.get(curId);
      if (
        cur === undefined ||
        cur.instructions.length !== 0 ||
        cur.terminator.op !== "jump" ||
        cur.terminator.target === curId
      ) {
        return curId;
      }
      curId = cur.terminator.target;
    }
    return curId;
  };

  // 形状三：switch 累加分派循环。
  //
  // `for (...) { switch (e) { case 0: s += a; ... default: s += z } }` 的固定
  // 形状：头块条件 → 体块（纯表达式前缀 + switch-int-table）→ 步进块
  // inc-cmp-*，每个 case / default 目标块都是「accum-const-local 同一槽 op= 常量」
  // 并跳到步进块。整段编成程序计划：前缀表达式 + switch-accum mini 指令在
  // 一次分发里完成求值、整数表匹配与累加，省去每轮 switch 跳转与分发。
  for (const head of blocks) {
    if (consumed.has(head.id) || replacements.has(head.id)) continue;
    if (head.instructions.length !== 1 || head.terminator.op !== "jump") {
      continue;
    }
    const cond = head.instructions[0]!;
    let compare: LoopPlanCompare;
    let index: BindingId;
    let bound: LoopPlanBound;
    if (cond.op === "cmp-branch") {
      compare = cond.operator;
      index = cond.first;
      bound = { kind: "local", slot: cond.second };
    } else if (cond.op === "cmp-local-const") {
      if (!isProgramConstant(cond.value)) continue;
      compare = cond.operator;
      index = cond.first;
      bound = { kind: "const", value: cond.value };
    } else if (cond.op === "cmp-local-prop-const") {
      if (!isProgramConstant(cond.key)) continue;
      compare = cond.operator;
      index = cond.first;
      bound = { kind: "prop", base: cond.second, key: cond.key };
    } else if (cond.op === "cmp-local-prop-chain-const") {
      if (
        !isProgramConstant(cond.firstKey) ||
        !isProgramConstant(cond.secondKey)
      ) {
        continue;
      }
      compare = cond.operator;
      index = cond.first;
      bound = {
        kind: "prop-chain",
        base: cond.second,
        firstKey: cond.firstKey,
        secondKey: cond.secondKey,
      };
    } else {
      continue;
    }
    const bodyId = head.terminator.target;
    const exitId = cond.target;
    if (bodyId === head.id || bodyId === exitId) continue;
    const body = byId.get(bodyId);
    if (
      !body ||
      consumed.has(bodyId) ||
      replacements.has(bodyId) ||
      handlerTargets.has(bodyId)
    ) {
      continue;
    }
    if (!sameHandler(head, body)) continue;
    if (body.terminator.op !== "jump" || body.instructions.length === 0) {
      continue;
    }
    const switchInstr = body.instructions[body.instructions.length - 1]!;
    if (switchInstr.op !== "switch-int-table") continue;
    if (!Number.isSafeInteger(switchInstr.min)) continue;
    const prefixInstrs = body.instructions.slice(0, -1);
    const prefixProgram = translateLoopProgram(prefixInstrs, programOptions);
    if (!prefixProgram) continue;
    if (prefixProgram.length + 1 > PROGRAM_MAX_INSTRUCTIONS) continue;
    let prefixDepth = 0;
    for (const ins of prefixInstrs) prefixDepth += stackEffect(ins);
    if (prefixDepth !== 1) continue;

    const rawTargets = [...switchInstr.targets, switchInstr.defaultTarget];
    const pendingConsumed = new Set<BlockId>();
    const accumBlocks: BasicBlock[] = [];
    let accumSlot: BindingId | undefined;
    let accumOperator: LoopProgramAccumOperator | undefined;
    let stepId: BlockId | undefined;
    let rawOk = true;
    for (let ti = 0; ti < rawTargets.length; ti++) {
      let targetId = rawTargets[ti]!;
      const seen = new Set<BlockId>();
      for (let hops = 0; hops < 32; hops++) {
        if (seen.has(targetId)) {
          rawOk = false;
          break;
        }
        seen.add(targetId);
        const maybe = byId.get(targetId);
        if (
          maybe !== undefined &&
          maybe.instructions.length === 0 &&
          maybe.terminator.op === "jump" &&
          maybe.terminator.target !== targetId
        ) {
          pendingConsumed.add(targetId);
          targetId = maybe.terminator.target;
          continue;
        }
        break;
      }
      if (!rawOk) break;
      const caseBlock = byId.get(targetId);
      if (
        !caseBlock ||
        consumed.has(targetId) ||
        replacements.has(targetId) ||
        handlerTargets.has(targetId) ||
        !sameHandler(head, caseBlock) ||
        caseBlock.instructions.length !== 1 ||
        caseBlock.terminator.op !== "jump"
      ) {
        rawOk = false;
        break;
      }
      const accum = caseBlock.instructions[0]!;
      if (accum.op !== "accum-const-local") {
        rawOk = false;
        break;
      }
      if (!isProgramConstant(accum.value)) {
        rawOk = false;
        break;
      }
      if (!PROGRAM_ACCUM_OPERATORS.has(accum.operator)) {
        rawOk = false;
        break;
      }
      if (accumSlot === undefined) {
        accumSlot = accum.binding;
        accumOperator = accum.operator as LoopProgramAccumOperator;
      } else if (
        accum.binding !== accumSlot ||
        accum.operator !== accumOperator
      ) {
        rawOk = false;
        break;
      }
      const caseStep = resolvePlainJump(caseBlock.terminator.target);
      if (stepId === undefined) stepId = caseStep;
      else if (stepId !== caseStep) {
        rawOk = false;
        break;
      }
      pendingConsumed.add(targetId);
      accumBlocks.push(caseBlock);
    }
    if (
      !rawOk ||
      accumSlot === undefined ||
      accumOperator === undefined ||
      stepId === undefined
    ) {
      continue;
    }
    if (stepId === head.id || stepId === bodyId || stepId === exitId) continue;
    const step = byId.get(stepId);
    if (
      !step ||
      consumed.has(stepId) ||
      replacements.has(stepId) ||
      handlerTargets.has(stepId) ||
      !sameHandler(head, step)
    ) {
      continue;
    }
    if (step.instructions.length !== 1 || step.terminator.op !== "jump") {
      continue;
    }
    const s = step.instructions[0]!;
    if (
      (s.op !== "inc-cmp-local" &&
        s.op !== "inc-cmp-local-prop-const" &&
        s.op !== "inc-cmp-local-prop-chain-const") ||
      s.operator !== compare ||
      s.first !== index ||
      s.target !== bodyId ||
      step.terminator.target !== exitId
    ) {
      continue;
    }
    const stepBound = boundFromIncCmp(s);
    const boundMatches =
      stepBound !== undefined && sameLoopPlanBound(bound, stepBound);
    if (!boundMatches) continue;
    const bodyPreds = controlPreds.get(bodyId) ?? [];
    if (!bodyPreds.every((p) => p === head.id || p === stepId)) continue;
    const stepPreds = controlPreds.get(stepId) ?? [];
    if (!stepPreds.every((p) => pendingConsumed.has(p))) continue;
    let predsOk = true;
    for (const id of pendingConsumed) {
      const preds = controlPreds.get(id) ?? [];
      if (!preds.every((p) => p === bodyId || pendingConsumed.has(p))) {
        predsOk = false;
        break;
      }
    }
    if (!predsOk) continue;
    const values: Constant[] = [];
    for (let i = 0; i < accumBlocks.length - 1; i++) {
      const ins = accumBlocks[i]!.instructions[0]!;
      if (ins.op !== "accum-const-local") continue;
      values.push(ins.value);
    }
    if (values.length !== switchInstr.targets.length) continue;
    const defaultIns = accumBlocks[accumBlocks.length - 1]!.instructions[0]!;
    if (defaultIns.op !== "accum-const-local") continue;
    const program: LoopProgramOp[] = [
      ...prefixProgram,
      {
        op: "switch-accum",
        slot: accumSlot,
        operator: accumOperator,
        min: switchInstr.min,
        values,
        defaultValue: defaultIns.value,
      },
    ];
    const plan: LoopPlanInstruction = {
      op: "loop-plan",
      kind: "program",
      precheck: true,
      index,
      step: 1,
      compare,
      bound,
      program,
    };
    consumed.add(bodyId);
    consumed.add(stepId);
    for (const id of pendingConsumed) consumed.add(id);
    replacements.set(head.id, {
      instructions: [plan],
      terminator: { op: "jump", target: exitId },
    });
  }

  // 形状二：do…while。
  for (const block of blocks) {
    if (consumed.has(block.id) || replacements.has(block.id)) continue;
    if (block.instructions.length === 0) continue;
    // 回边 inc-cmp-* 已融合在体块末尾。
    const last = block.instructions[block.instructions.length - 1]!;
    if (
      (last.op === "inc-cmp-local" ||
        last.op === "inc-cmp-local-prop-const" ||
        last.op === "inc-cmp-local-prop-chain-const") &&
      last.target === block.id &&
      block.terminator.op === "jump"
    ) {
      const exitId = block.terminator.target;
      if (exitId === block.id) continue;
      const bound = boundFromIncCmp(last);
      if (!bound) continue;
      const program = translateLoopProgram(
        block.instructions.slice(0, -1),
        programOptions,
      );
      if (!program) continue;
      const plan: LoopPlanInstruction = {
        op: "loop-plan",
        kind: "program",
        precheck: false,
        index: last.first,
        step: 1,
        compare: last.operator,
        bound,
        program,
      };
      replacements.set(block.id, {
        instructions: [plan],
        terminator: { op: "jump", target: exitId },
      });
      continue;
    }
    // 体块 + 独立 inc-cmp-* 回边块。
    if (block.terminator.op !== "jump") continue;
    const stepId = block.terminator.target;
    if (stepId === block.id) continue;
    const step = byId.get(stepId);
    if (
      !step ||
      consumed.has(stepId) ||
      replacements.has(stepId) ||
      handlerTargets.has(stepId) ||
      handlerTargets.has(block.id)
    ) {
      continue;
    }
    if (!sameHandler(block, step)) continue;
    if (step.instructions.length !== 1 || step.terminator.op !== "jump") {
      continue;
    }
    const s = step.instructions[0]!;
    if (
      (s.op !== "inc-cmp-local" &&
        s.op !== "inc-cmp-local-prop-const" &&
        s.op !== "inc-cmp-local-prop-chain-const") ||
      s.target !== block.id
    ) {
      continue;
    }
    const exitId = step.terminator.target;
    if (exitId === block.id || exitId === stepId) continue;
    const stepPreds = controlPreds.get(stepId) ?? [];
    if (!(stepPreds.length === 1 && stepPreds[0] === block.id)) continue;
    const bound = boundFromIncCmp(s);
    if (!bound) continue;
    const program = translateLoopProgram(block.instructions, programOptions);
    if (!program) continue;
    const plan: LoopPlanInstruction = {
      op: "loop-plan",
      kind: "program",
      precheck: false,
      index: s.first,
      step: 1,
      compare: s.operator,
      bound,
      program,
    };
    consumed.add(stepId);
    replacements.set(block.id, {
      instructions: [plan],
      terminator: { op: "jump", target: exitId },
    });
  }

  if (replacements.size === 0) return blocks;
  return blocks.map((block) => {
    const replacement = replacements.get(block.id);
    if (!replacement) return block;
    return {
      ...block,
      instructions: replacement.instructions,
      terminator: replacement.terminator,
      ...(replacement.handler !== undefined
        ? { handler: replacement.handler }
        : {}),
      ...(replacement.handlerKind !== undefined
        ? { handlerKind: replacement.handlerKind }
        : {}),
      ...(replacement.finallyHandler !== undefined
        ? { finallyHandler: replacement.finallyHandler }
        : {}),
    };
  });
}

/**
 * 回边融合（本地比较版）：`inc-local` + 紧接块内单条 `cmp-branch`。
 *
 * `for (let i = 0; i < n; i++)` 的循环上界是参数或局部变量，形状与属性版相同，
 * 融合后回边同样少一次分发。
 */
function fuseLoopBackEdgeLocal(blocks: BasicBlock[]): BasicBlock[] {
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of blocks) byId.set(b.id, b);
  return blocks.map((block) => {
    const term = block.terminator;
    if (term.op !== "jump") return block;
    const cond = byId.get(term.target);
    if (!cond || cond.instructions.length !== 1) return block;
    const cmp = cond.instructions[0]!;
    if (cmp.op !== "cmp-branch") return block;
    if (
      cmp.operator !== "<" &&
      cmp.operator !== "<=" &&
      cmp.operator !== ">" &&
      cmp.operator !== ">=" &&
      cmp.operator !== "===" &&
      cmp.operator !== "!==" &&
      cmp.operator !== "==" &&
      cmp.operator !== "!="
    )
      return block;
    if (cond.terminator.op !== "jump") return block;
    const last = block.instructions[block.instructions.length - 1];
    if (last?.op !== "inc-local" || last.delta !== 1) return block;
    if (last.binding !== cmp.first) return block;
    return {
      ...block,
      instructions: [
        ...block.instructions.slice(0, -1),
        {
          op: "inc-cmp-local",
          operator: cmp.operator,
          first: cmp.first,
          second: cmp.second,
          // 同上：为真直接跳回循环体，为假落到终结符去的循环出口。
          target: cond.terminator.target,
        },
      ],
      terminator: { op: "jump", target: cmp.target },
    };
  });
}

/** 跳转线索化：把 `jump` 直接指向最终目标（避免中间空跳转）。 */
export function threadJumps(blocks: BasicBlock[]): BasicBlock[] {
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of blocks) byId.set(b.id, b);
  const resolve = (target: BlockId): BlockId => {
    let t = target;
    const seen = new Set<BlockId>();
    while (!seen.has(t)) {
      seen.add(t);
      const b = byId.get(t);
      // 仅可跳过“空块”（无指令且直接 jump），否则会跳过副作用。
      if (b && b.instructions.length === 0 && b.terminator.op === "jump") {
        t = b.terminator.target;
      } else {
        break;
      }
    }
    return t;
  };
  return blocks.map((b) => {
    const t: Terminator = b.terminator;
    if (t.op === "jump") {
      const target = resolve(t.target);
      return target === t.target
        ? b
        : { ...b, terminator: { op: "jump", target } };
    }
    if (t.op === "branch") {
      const then = resolve(t.then);
      const els = resolve(t.else);
      return then === t.then && els === t.else
        ? b
        : { ...b, terminator: { op: "branch", then, else: els } };
    }
    return b;
  });
}

/** 删除从入口不可达的基本块（含异常处理器可达边）。 */
export function removeUnreachableBlocks(
  blocks: BasicBlock[],
  entry: BlockId,
): BasicBlock[] {
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of blocks) byId.set(b.id, b);
  const reachable = new Set<BlockId>();
  const stack: BlockId[] = [entry];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (reachable.has(id)) continue;
    const b = byId.get(id);
    if (!b) continue;
    reachable.add(id);
    // 走统一的「后继」定义：`cmp-branch` 的出边也在这里，漏掉它会把仍被跳转
    // 到的块当成不可达删掉。
    for (const next of blockSuccessors(b)) stack.push(next);
  }
  return blocks.filter((b) => reachable.has(b.id));
}

function removeUnreachable(ir: FunctionIR): BasicBlock[] {
  return removeUnreachableBlocks(ir.blocks, ir.entry);
}

/** 指令可能写入的本地绑定（循环不变量分析用，宁可多列不能漏）。 */
function writtenBinding(instruction: IRInstruction): BindingId | undefined {
  switch (instruction.op) {
    case "store-local":
    case "store-const-local":
    case "init-binding":
    case "init-const-binding":
    case "init-undefined-binding":
    case "mark-tdz":
    case "mark-const":
    case "refresh-binding":
    case "init-fn-name":
    case "inc-local":
    case "accum-local":
    case "accum-const-local":
    case "accum-local-mul":
    case "accum-local-mul-const":
    case "inc-cmp-local":
    case "inc-cmp-local-prop-const":
    case "inc-cmp-local-prop-chain-const":
      return "binding" in instruction ? instruction.binding : instruction.first;
    case "copy-local":
      return instruction.target;
    case "init-local-binding":
    case "accum-local-index-local":
      return instruction.target;
    case "get-property-const-local":
      return instruction.binding;
    case "get-property-local-const-store":
      return instruction.target;
    case "optional-get-property-const":
      return instruction.target;
    case "nullish-select-local":
      return instruction.binding;
    case "get-property-local-dynamic":
      return instruction.target;
    case "prop-accum-local":
    case "prop-accum-const-local":
      return instruction.result;
    case "array-index-step-branch":
      return instruction.index;
    default:
      return undefined;
  }
}

/**
 * 指令可能写入的全部本地绑定。
 *
 * `writtenBinding` 只能返回一个目标；循环步超级指令同时改写累加目标和索引，
 * 分析时漏掉任何一个都会把循环内改变的槽误判为不变量。
 */
function writtenBindings(instruction: IRInstruction): readonly BindingId[] {
  if (
    instruction.op === "accum-index-loop-step" ||
    instruction.op === "accum-local-loop-step" ||
    instruction.op === "accum-local-const-loop-step" ||
    instruction.op === "accum-const-loop-step" ||
    instruction.op === "accum-local-arith-loop-step" ||
    instruction.op === "accum-local-mul-const-loop-step"
  ) {
    return [instruction.target, instruction.index];
  }
  if (instruction.op === "array-index-accum-loop-step") {
    return [instruction.index, instruction.binding, instruction.target];
  }
  if (instruction.op === "loop-plan") {
    if (
      instruction.kind === "program" ||
      instruction.kind === "array-for-of-destructure" ||
      instruction.kind === "iterator-for-of-destructure" ||
      instruction.kind === "iterator-fast-for-of-destructure" ||
      instruction.kind === "array-for-of-program" ||
      instruction.kind === "iterator-for-of-program" ||
      instruction.kind === "iterator-fast-for-of-program" ||
      instruction.kind === "for-in"
    ) {
      return loopPlanWrites(instruction);
    }
    switch (instruction.kind) {
      case "array-for-of":
        return [instruction.index, instruction.binding, instruction.target];
      case "iterator-for-of":
        return [instruction.binding, instruction.target];
      default:
        return [instruction.target, instruction.index];
    }
  }
  if (instruction.op === "for-in-step") {
    return [instruction.index, instruction.key];
  }
  if (instruction.op === "iterator-step-value") {
    return [instruction.done];
  }
  if (instruction.op === "iterator-init") {
    return [instruction.iterator, instruction.done];
  }
  const w = writtenBinding(instruction);
  return w === undefined ? [] : [w];
}

/**
 * 保守 LICM：将循环内纯且循环不变的子表达式提升到循环前置块，循环内改为读
 * 临时槽。只处理不会抛错、没有副作用且操作数都是已初始化未改写槽位的形态：
 * - `load-local a; load-local b; nullish-select`
 * - `load-local a; load-local b; binary === / !==`
 * - `load-local a; unary typeof / !`
 * 属性读取、全局读取、可能触发 ToPrimitive 的运算与可能抛错的指令一律不提升。
 */
function hoistInvariantNullish(
  ir: FunctionIR,
  captured: ReadonlySet<BindingId>,
): FunctionIR {
  let hasCandidate = false;
  let usesArguments = false;
  for (const b of ir.blocks) {
    for (const ins of b.instructions) {
      if (
        ins.op === "nullish-select" ||
        (ins.op === "unary" &&
          (ins.operator === "typeof" || ins.operator === "!")) ||
        (ins.op === "binary" &&
          (ins.operator === "===" || ins.operator === "!=="))
      ) {
        hasCandidate = true;
      } else if (ins.op === "load-arguments") {
        usesArguments = true;
      }
    }
  }
  if (!hasCandidate) return ir;
  // 映射 arguments 时形参单元格可被 arguments[i] 随时改写，本地写指令
  // 分析看不出这条路径，直接跳过提升；未创建 arguments 对象时无此别名。
  if (ir.mappedArguments && usesArguments) return ir;
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of ir.blocks) byId.set(b.id, b);
  const preds = new Map<BlockId, BlockId[]>();
  for (const b of ir.blocks) {
    for (const s of blockSuccessors(b)) {
      const list = preds.get(s);
      if (list) list.push(b.id);
      else preds.set(s, [b.id]);
    }
  }
  const prefix = TEMP_BINDING_BASE + ir.id * 0x10000;
  let nextTempIndex = 0;
  for (const id of ir.locals) {
    if (id >= prefix && id < prefix + 0x10000) {
      nextTempIndex = Math.max(nextTempIndex, id - prefix + 1);
    }
  }
  const addedLocals: BindingId[] = [];
  const allocateTemp = (): BindingId => {
    const id = prefix + nextTempIndex++;
    addedLocals.push(id);
    return id;
  };
  const replaceBlocks = new Map<BlockId, IRInstruction[]>();
  /** 各前置块末尾追加的提升指令（只存新增部分，避免与替换结果重复拼接）。 */
  const hoistedAdds = new Map<BlockId, IRInstruction[]>();

  const blocksSnapshot = [...ir.blocks];
  for (const header of blocksSnapshot) {
    const term = header.terminator;
    if (term.op !== "branch") continue;
    const bodyId = term.then;
    if (bodyId === header.id) continue;
    // 从循环体出发、不越过 header 可达的块；再筛出能回到 header 的块，
    // 得到自然循环（排除 break 后继等循环外块）。
    const reachable = new Set<BlockId>();
    const stack = [bodyId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id === header.id || reachable.has(id)) continue;
      const b = byId.get(id);
      if (!b) continue;
      reachable.add(id);
      for (const s of blockSuccessors(b)) stack.push(s);
    }
    if (reachable.size === 0) continue;
    const loop = new Set<BlockId>();
    const work: BlockId[] = [];
    for (const id of reachable) {
      const b = byId.get(id);
      if (b && blockSuccessors(b).includes(header.id)) work.push(id);
    }
    while (work.length > 0) {
      const id = work.pop()!;
      if (loop.has(id)) continue;
      loop.add(id);
      for (const pid of preds.get(id) ?? []) {
        if (pid !== header.id && reachable.has(pid) && !loop.has(pid)) {
          work.push(pid);
        }
      }
    }
    if (loop.size === 0) continue;
    // 前置块必须是 header 唯一的循环外前驱，且无条件跳入 header；
    // 循环内每个块的前驱也只能来自 header 或循环内部，确保前置块支配整个循环。
    const headerPreds = preds.get(header.id) ?? [];
    const external = headerPreds.filter(
      (pid) => pid !== header.id && !loop.has(pid),
    );
    if (external.length !== 1) continue;
    const preId = external[0]!;
    const preBlock = byId.get(preId);
    if (
      !preBlock ||
      preBlock.terminator.op !== "jump" ||
      preBlock.terminator.target !== header.id
    ) {
      continue;
    }
    let singleEntry = true;
    for (const id of loop) {
      for (const pid of preds.get(id) ?? []) {
        if (pid !== header.id && !loop.has(pid)) {
          singleEntry = false;
          break;
        }
      }
      if (!singleEntry) break;
    }
    if (!singleEntry) continue;
    // 前置块中已写入的槽位可视为已初始化（参数天然已初始化），允许作为不变量
    // 来源；未初始化 / TDZ 槽位不能提前读取，否则会把异常时机移出循环。
    const initialized = new Set<BindingId>(ir.params);
    for (const ins of preBlock.instructions) {
      for (const w of writtenBindings(ins)) initialized.add(w);
    }
    // 循环内（含 header 条件）的写入集合：用于判断候选是否不变量。
    const written = new Set<BindingId>();
    for (const id of loop) {
      const b = byId.get(id);
      if (!b) continue;
      for (const ins of b.instructions) {
        for (const w of writtenBindings(ins)) written.add(w);
      }
    }
    for (const ins of header.instructions) {
      for (const w of writtenBindings(ins)) written.add(w);
    }
    for (const loopId of loop) {
      const b = byId.get(loopId);
      if (!b) continue;
      const edits: IRInstruction[] = [];
      const original = b.instructions;
      let changedLocal = false;
      const canInvariant = (binding: BindingId): boolean =>
        initialized.has(binding) &&
        !captured.has(binding) &&
        !written.has(binding);
      for (let i = 0; i < original.length; i++) {
        const cur = original[i]!;
        const n1 = original[i + 1];
        const n2 = original[i + 2];
        let hoisted: IRInstruction[] | undefined;
        let consumed = 0;
        if (cur.op === "load-local") {
          const a = cur.binding;
          if (
            n1?.op === "load-local" &&
            n2?.op === "nullish-select" &&
            canInvariant(a) &&
            canInvariant(n1.binding)
          ) {
            hoisted = [cur, n1, n2];
            consumed = 2;
          } else if (
            n1?.op === "load-local" &&
            n2?.op === "binary" &&
            (n2.operator === "===" || n2.operator === "!==") &&
            canInvariant(a) &&
            canInvariant(n1.binding)
          ) {
            // 严格相等不会触发用户 valueOf，操作数不变时结果恒不变。
            hoisted = [cur, n1, n2];
            consumed = 2;
          } else if (
            n1?.op === "push-const" &&
            n2?.op === "binary" &&
            (n2.operator === "===" || n2.operator === "!==") &&
            canInvariant(a)
          ) {
            hoisted = [cur, n1, n2];
            consumed = 2;
          } else if (
            n1?.op === "unary" &&
            (n1.operator === "typeof" || n1.operator === "!") &&
            canInvariant(a)
          ) {
            // typeof / ToBoolean 对任意值都无副作用且不抛错。
            hoisted = [cur, n1];
            consumed = 1;
          }
        }
        if (hoisted !== undefined) {
          let hoist = hoistedAdds.get(preId);
          if (!hoist) {
            hoist = [];
            hoistedAdds.set(preId, hoist);
          }
          const tmp = allocateTemp();
          hoist.push(...hoisted, { op: "store-local", binding: tmp });
          edits.push({ op: "load-local", binding: tmp });
          i += consumed;
          changedLocal = true;
          continue;
        }
        edits.push(cur);
      }
      if (changedLocal) replaceBlocks.set(loopId, edits);
    }
  }
  if (addedLocals.length === 0) return ir;
  return {
    ...ir,
    locals: [...ir.locals, ...addedLocals],
    blocks: ir.blocks.map((b) => {
      const replaced = replaceBlocks.get(b.id);
      const additions = hoistedAdds.get(b.id);
      if (!replaced && !additions) return b;
      const base = replaced ?? b.instructions;
      return { ...b, instructions: additions ? [...base, ...additions] : base };
    }),
  };
}

/** 抽象值类型：只区分「可证明是 bigint」「可证明是其它原始值」与未知。 */
type PurityType = "bigint" | "prim" | "unknown";

/** 常量对应的抽象类型。 */
function constantPurityType(value: Constant): PurityType {
  if (typeof value === "bigint") return "bigint";
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return "prim";
  }
  return "unknown";
}

/**
 * 二元运算的抽象结果类型；返回 undefined 表示不能证明其无副作用（可能触发
 * 用户代码 / 属性访问），循环纯度证明必须放弃。
 */
function pureBinaryType(
  op: BinaryOperator,
  a: PurityType,
  b: PurityType,
): PurityType | undefined {
  if (a === "unknown" || b === "unknown") return undefined;
  if (op === "instanceof" || op === "in") return undefined;
  if (
    op === "===" ||
    op === "!==" ||
    op === "==" ||
    op === "!=" ||
    op === "<" ||
    op === "<=" ||
    op === ">" ||
    op === ">="
  ) {
    return "prim";
  }
  // 算术 / 位运算：两侧同为 bigint 或同为其它原始值时才不会触发用户代码。
  if (a !== b) return undefined;
  return a;
}

/** 一元运算的抽象结果类型；未知即放弃。 */
function pureUnaryType(
  op: UnaryOperator,
  a: PurityType,
): PurityType | undefined {
  if (a === "unknown") return undefined;
  if (op === "typeof" || op === "!" || op === "void") return "prim";
  return a === "bigint" ? "bigint" : "prim";
}

/** 不变量抽象类型的合并：只有完全一致才保留，否则退化为未知。 */
function joinPurityType(a: PurityType, b: PurityType): PurityType {
  return a === b ? a : "unknown";
}

/**
 * 线性模拟前置块的绑定类型。前置块内按顺序执行、无内部回边；未知输入一律
 * 视为 unknown（不会高估），用于得知进入循环前循环变量的静态类型。
 */
function inferPreBlockTypes(block: BasicBlock): Map<BindingId, PurityType> {
  const types = new Map<BindingId, PurityType>();
  const stack: PurityType[] = [];
  const set = (id: BindingId, t: PurityType): void => {
    if (t === "unknown") types.delete(id);
    else types.set(id, t);
  };
  const read = (id: BindingId): PurityType => types.get(id) ?? "unknown";
  for (const ins of block.instructions) {
    switch (ins.op) {
      case "push-const":
        stack.push(constantPurityType(ins.value));
        break;
      case "push-undefined":
        stack.push("prim");
        break;
      case "load-local":
        stack.push(read(ins.binding));
        break;
      case "load-this":
        stack.push("unknown");
        break;
      case "to-numeric":
      case "update-numeric": {
        const t = stack.pop() ?? "unknown";
        stack.push(t);
        break;
      }
      case "dup":
        stack.push(stack[stack.length - 1] ?? "unknown");
        break;
      case "pop":
        stack.pop();
        break;
      case "store-local":
      case "init-binding":
        set(ins.binding, stack.pop() ?? "unknown");
        break;
      case "store-const-local":
      case "init-const-binding":
        set(ins.binding, constantPurityType(ins.value));
        break;
      case "init-undefined-binding":
        set(ins.binding, "prim");
        break;
      case "copy-local":
      case "init-local-binding":
        set(ins.target, read(ins.source));
        break;
      case "inc-local": {
        const t = read(ins.binding);
        if (t !== "unknown") set(ins.binding, t);
        break;
      }
      case "accum-local": {
        const r = pureBinaryType(
          ins.operator,
          read(ins.first),
          read(ins.second),
        );
        set(ins.first, r ?? "unknown");
        break;
      }
      case "accum-const-local": {
        const r = pureBinaryType(
          ins.operator,
          read(ins.binding),
          constantPurityType(ins.value),
        );
        set(ins.binding, r ?? "unknown");
        break;
      }
      case "mark-const":
      case "refresh-binding":
      case "mark-tdz":
        set(ins.binding, "unknown");
        break;
      default: {
        // 其它指令可能消耗/产生任意栈值；清空栈并保守标记其写目标未知。
        stack.length = 0;
        for (const w of writtenBindings(ins)) set(w, "unknown");
        break;
      }
    }
  }
  return types;
}

/**
 * 验证循环内一个块只含无副作用、不会执行用户代码的纯 bigint 运算，同时用
 * 单调下降的抽象类型更新绑定类型（只收敛到更保守的 unknown）。
 */
function validatePureLoopBlock(
  instructions: readonly IRInstruction[],
  terminator: Terminator,
  types: Map<BindingId, PurityType>,
): { ok: boolean; changed: boolean } {
  const stack: PurityType[] = [];
  let changed = false;
  const read = (id: BindingId): PurityType => types.get(id) ?? "unknown";
  const joinSet = (id: BindingId, t: PurityType): void => {
    const prev = read(id);
    const next = joinPurityType(prev, t);
    if (next !== prev) {
      if (next === "unknown") types.delete(id);
      else types.set(id, next);
      changed = true;
    }
  };
  for (const ins of instructions) {
    switch (ins.op) {
      case "push-const":
        stack.push(constantPurityType(ins.value));
        break;
      case "push-undefined":
        stack.push("prim");
        break;
      case "load-this":
        stack.push("unknown");
        break;
      case "load-local":
        stack.push(read(ins.binding));
        break;
      case "load-local2":
        stack.push(read(ins.first), read(ins.second));
        break;
      case "to-numeric":
      case "update-numeric": {
        if (stack.length === 0) return { ok: false, changed };
        const t = stack.pop()!;
        if (t === "unknown") return { ok: false, changed };
        stack.push(t);
        break;
      }
      case "dup": {
        if (stack.length === 0) return { ok: false, changed };
        stack.push(stack[stack.length - 1]!);
        break;
      }
      case "pop": {
        if (stack.length === 0) return { ok: false, changed };
        stack.pop();
        break;
      }
      case "store-local":
      case "init-binding": {
        if (stack.length === 0) return { ok: false, changed };
        joinSet(ins.binding, stack.pop()!);
        break;
      }
      case "store-const-local":
      case "init-const-binding":
        joinSet(ins.binding, constantPurityType(ins.value));
        break;
      case "init-undefined-binding":
        joinSet(ins.binding, "prim");
        break;
      case "copy-local":
      case "init-local-binding":
        joinSet(ins.target, read(ins.source));
        break;
      case "inc-local": {
        const t = read(ins.binding);
        if (t === "unknown") return { ok: false, changed };
        joinSet(ins.binding, t);
        break;
      }
      case "accum-local": {
        const r = pureBinaryType(
          ins.operator,
          read(ins.first),
          read(ins.second),
        );
        if (r === undefined) return { ok: false, changed };
        joinSet(ins.first, r);
        break;
      }
      case "accum-const-local": {
        const r = pureBinaryType(
          ins.operator,
          read(ins.binding),
          constantPurityType(ins.value),
        );
        if (r === undefined) return { ok: false, changed };
        joinSet(ins.binding, r);
        break;
      }
      case "binary": {
        if (stack.length < 2) return { ok: false, changed };
        const b = stack.pop()!;
        const a = stack.pop()!;
        const r = pureBinaryType(ins.operator, a, b);
        if (r === undefined) return { ok: false, changed };
        stack.push(r);
        break;
      }
      case "binary-const": {
        if (stack.length < 1) return { ok: false, changed };
        const a = stack.pop()!;
        const r = pureBinaryType(
          ins.operator,
          a,
          constantPurityType(ins.value),
        );
        if (r === undefined) return { ok: false, changed };
        stack.push(r);
        break;
      }
      case "unary": {
        if (stack.length < 1) return { ok: false, changed };
        const a = stack.pop()!;
        const r = pureUnaryType(ins.operator, a);
        if (r === undefined) return { ok: false, changed };
        stack.push(r);
        break;
      }
      default:
        return { ok: false, changed };
    }
  }
  if (terminator.op === "jump") {
    if (stack.length !== 0) return { ok: false, changed };
  } else if (terminator.op === "branch") {
    if (stack.length !== 1) return { ok: false, changed };
  } else {
    return { ok: false, changed };
  }
  return { ok: true, changed };
}

/** 复制块时重映射指令里携带的块目标（带出边指令）。 */
function remapInstructionTargets(
  instruction: IRInstruction,
  map: ReadonlyMap<BlockId, BlockId>,
): IRInstruction {
  switch (instruction.op) {
    case "cmp-branch":
    case "cmp-local-prop-const":
    case "cmp-local-prop-chain-const":
    case "cmp-local-const":
    case "inc-cmp-local":
    case "inc-cmp-local-prop-const":
    case "inc-cmp-local-prop-chain-const": {
      const target = map.get(instruction.target);
      return target === undefined ? instruction : { ...instruction, target };
    }
    case "accum-index-loop-step":
    case "accum-local-loop-step":
    case "accum-local-const-loop-step":
    case "accum-const-loop-step":
    case "accum-local-arith-loop-step":
    case "accum-local-mul-const-loop-step":
    case "array-index-accum-loop-step": {
      const loop = map.get(instruction.loop);
      return loop === undefined ? instruction : { ...instruction, loop };
    }
    case "iterator-next-branch":
    case "iterator-next-fast-branch":
    case "iterator-next-slow-branch":
    case "array-index-step-branch":
    case "for-in-step": {
      const target = map.get(instruction.target);
      return target === undefined ? instruction : { ...instruction, target };
    }
    case "switch-int-table": {
      const targets = instruction.targets.map((t) => map.get(t) ?? t);
      const defaultTarget =
        map.get(instruction.defaultTarget) ?? instruction.defaultTarget;
      if (
        defaultTarget === instruction.defaultTarget &&
        targets.every((t, i) => t === instruction.targets[i])
      ) {
        return instruction;
      }
      return { ...instruction, targets, defaultTarget };
    }
    default:
      return instruction;
  }
}

/** 复制块时重映射终结符目标。 */
function remapTerminator(
  terminator: Terminator,
  map: ReadonlyMap<BlockId, BlockId>,
): Terminator {
  if (terminator.op === "jump") {
    const target = map.get(terminator.target);
    return target === undefined ? terminator : { op: "jump", target };
  }
  if (terminator.op === "branch") {
    const then = map.get(terminator.then) ?? terminator.then;
    const elseTarget = map.get(terminator.else) ?? terminator.else;
    if (then === terminator.then && elseTarget === terminator.else) {
      return terminator;
    }
    return { op: "branch", then, else: elseTarget };
  }
  return terminator;
}

/**
 * 通用循环不变量外提（版本化循环）：数值算术表达式。
 *
 * 对单入口自然循环中的纯数值算术表达式（如 `i < n - 1` 里的 `n - 1`）：
 * - 前置块后插入守卫链，逐个检查操作数 `typeof === "number"`；守卫只做
 *   类型判断与数值运算，不触发用户代码、不会抛错；
 * - 守卫通过则把表达式计算一次写入临时槽，快路径循环内改为读该槽位；
 * - 守卫失败（对象 / 字符串 / BigInt 等）走原始慢循环，逐轮求值的
 *   valueOf / 类型转换 / 抛错时机完全保留。
 *
 * 循环变量与上界等被改写槽位、闭包捕获绑定、循环内 mark-tdz 的绑定都不参与
 * 外提；属性读取可能触发 getter / Proxy，刻意不在本 pass 范围内。
 */
function hoistInvariantNumeric(
  ir: FunctionIR,
  captured: ReadonlySet<BindingId>,
): FunctionIR {
  let hasArithmetic = false;
  for (const b of ir.blocks) {
    for (const ins of b.instructions) {
      if (
        (ins.op === "binary" || ins.op === "binary-const") &&
        (FUSABLE.has(ins.operator) || BIT_ACCUM.has(ins.operator))
      ) {
        hasArithmetic = true;
        break;
      }
    }
    if (hasArithmetic) break;
  }
  if (!hasArithmetic) return ir;
  let usesArguments = false;
  for (const b of ir.blocks) {
    for (const ins of b.instructions) {
      if (ins.op === "load-arguments") {
        usesArguments = true;
        break;
      }
    }
    if (usesArguments) break;
  }
  if (ir.mappedArguments && usesArguments) return ir;

  const prefix = TEMP_BINDING_BASE + ir.id * 0x10000;
  let nextTempIndex = 0;
  for (const id of ir.locals) {
    if (id >= prefix && id < prefix + 0x10000) {
      nextTempIndex = Math.max(nextTempIndex, id - prefix + 1);
    }
  }
  const addedLocals: BindingId[] = [];
  const allocateTemp = (): BindingId => {
    const probeCache = prefix + nextTempIndex;
    nextTempIndex++;
    addedLocals.push(probeCache);
    return probeCache;
  };
  const isArith = (
    op: string,
  ): op is
    "+" | "-" | "*" | "/" | "%" | "&" | "|" | "^" | "<<" | ">>" | ">>>" =>
    op === "+" ||
    op === "-" ||
    op === "*" ||
    op === "/" ||
    op === "%" ||
    op === "&" ||
    op === "|" ||
    op === "^" ||
    op === "<<" ||
    op === ">>" ||
    op === ">>>";
  let blocks = ir.blocks;
  let changed = false;

  for (let guard = 0; guard <= blocks.length; guard++) {
    const byId = new Map<BlockId, BasicBlock>();
    for (const b of blocks) byId.set(b.id, b);
    const preds = new Map<BlockId, BlockId[]>();
    for (const b of blocks) {
      for (const next of blockSuccessors(b)) {
        const list = preds.get(next);
        if (list) list.push(b.id);
        else preds.set(next, [b.id]);
      }
    }
    let transformed = false;
    for (const header of blocks) {
      const term = header.terminator;
      if (term.op !== "branch") continue;
      const bodyId = term.then;
      if (bodyId === header.id) continue;
      const reachable = new Set<BlockId>();
      const stack = [bodyId];
      while (stack.length > 0) {
        const id = stack.pop()!;
        if (id === header.id || reachable.has(id)) continue;
        const b = byId.get(id);
        if (!b) continue;
        reachable.add(id);
        for (const s of blockSuccessors(b)) stack.push(s);
      }
      if (reachable.size === 0) continue;
      const loop = new Set<BlockId>();
      const work: BlockId[] = [];
      for (const id of reachable) {
        const b = byId.get(id);
        if (b && blockSuccessors(b).includes(header.id)) work.push(id);
      }
      while (work.length > 0) {
        const id = work.pop()!;
        if (loop.has(id)) continue;
        loop.add(id);
        for (const pid of preds.get(id) ?? []) {
          if (pid !== header.id && reachable.has(pid) && !loop.has(pid)) {
            work.push(pid);
          }
        }
      }
      if (loop.size === 0) continue;
      const headerPreds = preds.get(header.id) ?? [];
      const external = headerPreds.filter(
        (pid) => pid !== header.id && !loop.has(pid),
      );
      if (external.length !== 1) continue;
      const preId = external[0]!;
      const preBlock = byId.get(preId);
      if (
        !preBlock ||
        preBlock.terminator.op !== "jump" ||
        preBlock.terminator.target !== header.id
      ) {
        continue;
      }
      let singleEntry = true;
      for (const id of loop) {
        for (const pid of preds.get(id) ?? []) {
          if (pid !== header.id && !loop.has(pid)) {
            singleEntry = false;
            break;
          }
        }
        if (!singleEntry) break;
      }
      if (!singleEntry) continue;

      const initialized = new Set<BindingId>(ir.params);
      for (const ins of preBlock.instructions) {
        const writes = writtenBindings(ins);
        if (writes.length === 0) continue;
        if (ins.op === "mark-tdz") {
          for (const w of writes) initialized.delete(w);
        } else if (ins.op !== "mark-const") {
          for (const w of writes) initialized.add(w);
        }
      }
      const written = new Set<BindingId>();
      const markTdzInLoop = new Set<BindingId>();
      const loopIds = [header.id, ...loop];
      for (const id of loopIds) {
        const b = byId.get(id);
        if (!b) continue;
        for (const ins of b.instructions) {
          if (ins.op === "mark-tdz") markTdzInLoop.add(ins.binding);
          for (const w of writtenBindings(ins)) written.add(w);
        }
      }
      const canInvariant = (binding: BindingId): boolean =>
        initialized.has(binding) &&
        !captured.has(binding) &&
        !written.has(binding) &&
        !markTdzInLoop.has(binding);

      type Candidate =
        | {
            readonly blockId: BlockId;
            readonly index: number;
            readonly consumed: number;
            readonly operands: BindingId[];
            readonly kind: "local-const" | "pair-const";
            readonly first: BindingId;
            readonly second: BindingId;
            readonly operator:
              | "+"
              | "-"
              | "*"
              | "/"
              | "%"
              | "&"
              | "|"
              | "^"
              | "<<"
              | ">>"
              | ">>>";
            readonly value: Constant;
          }
        | {
            readonly blockId: BlockId;
            readonly index: number;
            readonly consumed: number;
            readonly operands: BindingId[];
            readonly kind: "pair" | "pair-local";
            readonly first: BindingId;
            readonly second: BindingId;
            readonly operator:
              | "+"
              | "-"
              | "*"
              | "/"
              | "%"
              | "&"
              | "|"
              | "^"
              | "<<"
              | ">>"
              | ">>>";
          }
        | {
            readonly blockId: BlockId;
            readonly index: number;
            readonly consumed: number;
            readonly operands: BindingId[];
            readonly kind: "unary";
            readonly first: BindingId;
            readonly operator: "-" | "+" | "~";
          };
      let candidate: Candidate | undefined;
      for (const id of loopIds) {
        if (candidate) break;
        const b = byId.get(id);
        if (!b) continue;
        const list = b.instructions;
        for (let i = 0; i < list.length; i++) {
          const cur = list[i]!;
          const next = list[i + 1];
          const third = list[i + 2];
          if (
            cur.op === "load-local" &&
            next?.op === "binary-const" &&
            isArith(next.operator) &&
            typeof next.value === "number" &&
            canInvariant(cur.binding)
          ) {
            candidate = {
              blockId: id,
              index: i,
              consumed: 2,
              operands: [cur.binding],
              kind: "local-const",
              first: cur.binding,
              second: cur.binding,
              operator: next.operator,
              value: next.value,
            };
            break;
          }
          if (
            cur.op === "load-local2" &&
            next?.op === "binary-const" &&
            isArith(next.operator) &&
            typeof next.value === "number" &&
            canInvariant(cur.second)
          ) {
            candidate = {
              blockId: id,
              index: i,
              consumed: 2,
              operands: [cur.second],
              kind: "pair-const",
              first: cur.first,
              second: cur.second,
              operator: next.operator,
              value: next.value,
            };
            break;
          }
          if (
            cur.op === "load-local2" &&
            next?.op === "binary" &&
            isArith(next.operator) &&
            canInvariant(cur.first) &&
            canInvariant(cur.second)
          ) {
            candidate = {
              blockId: id,
              index: i,
              consumed: 2,
              operands: [cur.first, cur.second],
              kind: "pair",
              first: cur.first,
              second: cur.second,
              operator: next.operator,
            };
            break;
          }
          if (
            cur.op === "load-local" &&
            next?.op === "load-local" &&
            third?.op === "binary" &&
            isArith(third.operator) &&
            canInvariant(cur.binding) &&
            canInvariant(next.binding)
          ) {
            candidate = {
              blockId: id,
              index: i,
              consumed: 3,
              operands: [cur.binding, next.binding],
              kind: "pair-local",
              first: cur.binding,
              second: next.binding,
              operator: third.operator,
            };
            break;
          }
          if (
            cur.op === "load-local" &&
            next?.op === "unary" &&
            (next.operator === "-" ||
              next.operator === "+" ||
              next.operator === "~") &&
            canInvariant(cur.binding)
          ) {
            candidate = {
              blockId: id,
              index: i,
              consumed: 2,
              operands: [cur.binding],
              kind: "unary",
              first: cur.binding,
              operator: next.operator,
            };
            break;
          }
        }
      }
      if (!candidate) continue;

      const cache = allocateTemp();
      let nextBlockId =
        blocks.reduce((max, b) => (b.id > max ? b.id : max), -1) + 1;
      const copyMap = new Map<BlockId, BlockId>();
      for (const id of loopIds) copyMap.set(id, nextBlockId++);
      const fastHeaderId = copyMap.get(header.id)!;
      const checkBlocks: BlockId[] = [];
      for (let i = 0; i < candidate.operands.length; i++) {
        checkBlocks.push(nextBlockId++);
      }
      const computeId = nextBlockId++;
      const copyHandlerFields = (b: BasicBlock) => ({
        handler:
          b.handler !== undefined
            ? (copyMap.get(b.handler) ?? b.handler)
            : undefined,
        handlerKind: b.handlerKind,
        finallyHandler:
          b.finallyHandler !== undefined
            ? (copyMap.get(b.finallyHandler) ?? b.finallyHandler)
            : undefined,
      });
      const guardHandlerFields = {
        handler: header.handler,
        handlerKind: header.handlerKind,
        finallyHandler: header.finallyHandler,
      };
      const newBlocks: BasicBlock[] = [];
      for (const id of loopIds) {
        const original = byId.get(id)!;
        let instructions = original.instructions.map((ins) =>
          remapInstructionTargets(ins, copyMap),
        );
        if (id === candidate.blockId) {
          const idx = candidate.index;
          const replaced: IRInstruction =
            candidate.kind === "pair-const"
              ? { op: "load-local2", first: candidate.first, second: cache }
              : { op: "load-local", binding: cache };
          instructions = [
            ...instructions.slice(0, idx),
            replaced,
            ...instructions.slice(idx + candidate.consumed),
          ];
        }
        newBlocks.push({
          id: copyMap.get(id)!,
          instructions,
          terminator: remapTerminator(original.terminator, copyMap),
          ...copyHandlerFields(original),
        });
      }
      const computeInstructions: IRInstruction[] = [];
      if (candidate.kind === "unary") {
        computeInstructions.push(
          { op: "load-local", binding: candidate.first },
          { op: "unary", operator: candidate.operator },
        );
      } else if (candidate.kind === "local-const") {
        computeInstructions.push(
          { op: "load-local", binding: candidate.first },
          {
            op: "binary-const",
            operator: candidate.operator,
            value: candidate.value,
          },
        );
      } else if (candidate.kind === "pair-const") {
        computeInstructions.push(
          { op: "load-local", binding: candidate.second },
          {
            op: "binary-const",
            operator: candidate.operator,
            value: candidate.value,
          },
        );
      } else if (candidate.kind === "pair") {
        computeInstructions.push(
          {
            op: "load-local2",
            first: candidate.first,
            second: candidate.second,
          },
          { op: "binary", operator: candidate.operator },
        );
      } else if (candidate.kind === "pair-local") {
        computeInstructions.push(
          { op: "load-local", binding: candidate.first },
          { op: "load-local", binding: candidate.second },
          { op: "binary", operator: candidate.operator },
        );
      }
      computeInstructions.push({ op: "store-local", binding: cache });
      newBlocks.push({
        id: computeId,
        instructions: computeInstructions,
        terminator: { op: "jump", target: fastHeaderId },
        ...guardHandlerFields,
      });
      for (let i = 0; i < candidate.operands.length; i++) {
        const checkId = checkBlocks[i]!;
        const nextTarget =
          i + 1 < candidate.operands.length ? checkBlocks[i + 1]! : computeId;
        const checkInstructions: IRInstruction[] = [];
        if (i === 0) {
          checkInstructions.push(
            { op: "push-undefined" },
            { op: "store-local", binding: cache },
          );
        }
        checkInstructions.push(
          { op: "load-local", binding: candidate.operands[i]! },
          { op: "unary", operator: "typeof" },
          { op: "push-const", value: "number" },
          { op: "binary", operator: "===" },
        );
        newBlocks.push({
          id: checkId,
          instructions: checkInstructions,
          terminator: { op: "branch", then: nextTarget, else: header.id },
          ...guardHandlerFields,
        });
      }
      preBlock.terminator = { op: "jump", target: checkBlocks[0]! };
      blocks = [...blocks, ...newBlocks];
      changed = true;
      transformed = true;
      break;
    }
    if (!transformed) break;
  }
  if (!changed) return ir;
  return { ...ir, locals: [...ir.locals, ...addedLocals], blocks };
}

/**
 * 循环不变量纯内建调用外提（循环版本化）。
 *
 * 当循环头条件含 `BigInt(x)`、参数绑定在循环内不变且已初始化，且循环体可以
 * 证明为纯 bigint 运算（不会执行任何用户代码、不会改写全局对象）时：
 * - 前置块末尾加入一次守卫 `cache-bigint-call`：确认全局 `BigInt` 仍是宿主
 *   内建构造器的数据属性且参数为原始值后，用内建 `BigInt` 计算并缓存结果；
 * - 整个循环复制一份快路径版本，循环头改用缓存槽位，循环体内不再逐轮调用
 *   与守卫；
 * - 守卫失败则走原始循环（保留逐轮调用语义：全局被改写、对象参数触发
 *   ToPrimitive、抛错等行为完全一致）。
 */
function hoistInvariantBigintCalls(
  ir: FunctionIR,
  captured: ReadonlySet<BindingId>,
): FunctionIR {
  let usesArguments = false;
  let hasBigIntGlobal = false;
  for (const b of ir.blocks) {
    for (const ins of b.instructions) {
      if (ins.op === "load-arguments") usesArguments = true;
      if (ins.op === "load-global" && ins.name === "BigInt") {
        hasBigIntGlobal = true;
      }
    }
  }
  if (!hasBigIntGlobal) return ir;
  if (ir.mappedArguments && usesArguments) return ir;
  const prefix = TEMP_BINDING_BASE + ir.id * 0x10000;
  let nextTempIndex = 0;
  for (const id of ir.locals) {
    if (id >= prefix && id < prefix + 0x10000) {
      nextTempIndex = Math.max(nextTempIndex, id - prefix + 1);
    }
  }
  const addedLocals: BindingId[] = [];
  const allocateTemp = (): BindingId => {
    const probeCache = prefix + nextTempIndex;
    nextTempIndex++;
    addedLocals.push(probeCache);
    return probeCache;
  };
  let blocks = ir.blocks;
  let changed = false;

  for (let guard = 0; guard <= blocks.length; guard++) {
    const byId = new Map<BlockId, BasicBlock>();
    for (const b of blocks) byId.set(b.id, b);
    const preds = new Map<BlockId, BlockId[]>();
    for (const b of blocks) {
      for (const s of blockSuccessors(b)) {
        const list = preds.get(s);
        if (list) list.push(b.id);
        else preds.set(s, [b.id]);
      }
    }
    let transformed = false;
    for (const header of blocks) {
      const term = header.terminator;
      if (term.op !== "branch") continue;
      const bodyId = term.then;
      if (bodyId === header.id) continue;
      // 自然循环识别：从循环体出发不越过 header 可达，且能回到 header。
      const reachable = new Set<BlockId>();
      const stack = [bodyId];
      while (stack.length > 0) {
        const id = stack.pop()!;
        if (id === header.id || reachable.has(id)) continue;
        const b = byId.get(id);
        if (!b) continue;
        reachable.add(id);
        for (const s of blockSuccessors(b)) stack.push(s);
      }
      if (reachable.size === 0) continue;
      const loop = new Set<BlockId>();
      const work: BlockId[] = [];
      for (const id of reachable) {
        const b = byId.get(id);
        if (b && blockSuccessors(b).includes(header.id)) work.push(id);
      }
      while (work.length > 0) {
        const id = work.pop()!;
        if (loop.has(id)) continue;
        loop.add(id);
        for (const pid of preds.get(id) ?? []) {
          if (pid !== header.id && reachable.has(pid) && !loop.has(pid)) {
            work.push(pid);
          }
        }
      }
      if (loop.size === 0) continue;
      const headerPreds = preds.get(header.id) ?? [];
      const external = headerPreds.filter(
        (pid) => pid !== header.id && !loop.has(pid),
      );
      if (external.length !== 1) continue;
      const preId = external[0]!;
      const preBlock = byId.get(preId);
      if (
        !preBlock ||
        preBlock.terminator.op !== "jump" ||
        preBlock.terminator.target !== header.id
      ) {
        continue;
      }
      let singleEntry = true;
      for (const id of loop) {
        for (const pid of preds.get(id) ?? []) {
          if (pid !== header.id && !loop.has(pid)) {
            singleEntry = false;
            break;
          }
        }
        if (!singleEntry) break;
      }
      if (!singleEntry) continue;

      // 定位循环头中的 `load-global "BigInt"; load-local n; call 1 undefThis`。
      let callIndex = -1;
      let argBinding: BindingId | undefined;
      for (let i = 0; i + 2 < header.instructions.length; i++) {
        const a = header.instructions[i]!;
        const b = header.instructions[i + 1]!;
        const c = header.instructions[i + 2]!;
        if (
          a.op === "load-global" &&
          a.name === "BigInt" &&
          b.op === "load-local" &&
          c.op === "call" &&
          c.argc === 1 &&
          c.undefThis === true
        ) {
          callIndex = i;
          argBinding = b.binding;
          break;
        }
      }
      if (callIndex < 0 || argBinding === undefined) continue;

      // 前置块结束后已初始化的局部（参数天然已初始化）。
      const initialized = new Set<BindingId>(ir.params);
      for (const ins of preBlock.instructions) {
        const writes = writtenBindings(ins);
        if (writes.length === 0) continue;
        if (ins.op === "mark-tdz") {
          for (const w of writes) initialized.delete(w);
        } else {
          for (const w of writes) initialized.add(w);
        }
      }
      const written = new Set<BindingId>();
      const markTdzInLoop = new Set<BindingId>();
      for (const id of loop) {
        const b = byId.get(id);
        if (!b) continue;
        for (const ins of b.instructions) {
          if (ins.op === "mark-tdz") markTdzInLoop.add(ins.binding);
          for (const w of writtenBindings(ins)) written.add(w);
        }
      }
      for (const ins of header.instructions) {
        if (ins.op === "mark-tdz") markTdzInLoop.add(ins.binding);
        for (const w of writtenBindings(ins)) written.add(w);
      }
      if (
        !initialized.has(argBinding) ||
        captured.has(argBinding) ||
        written.has(argBinding) ||
        markTdzInLoop.has(argBinding)
      ) {
        continue;
      }
      // 被提升的调用原先排在循环头前缀指令之后；只有前缀无副作用且不会抛错时，
      // 把它提前到前置块才不会改变异常时机。
      let prefixSafe = true;
      for (let i = 0; i < callIndex; i++) {
        const ins = header.instructions[i]!;
        if (
          ins.op === "push-const" ||
          ins.op === "push-undefined" ||
          ins.op === "dup" ||
          ins.op === "load-this"
        ) {
          continue;
        }
        if (ins.op === "load-local") {
          if (
            !initialized.has(ins.binding) ||
            captured.has(ins.binding) ||
            markTdzInLoop.has(ins.binding)
          ) {
            prefixSafe = false;
          }
          continue;
        }
        prefixSafe = false;
      }
      if (!prefixSafe) continue;
      // 处理器/清理处理器不能指向循环头（否则跳转重写会改变异常路由）。
      let headerIsHandler = false;
      for (const b of blocks) {
        if (b.handler === header.id || b.finallyHandler === header.id) {
          headerIsHandler = true;
          break;
        }
      }
      if (headerIsHandler) continue;

      // 循环纯度证明：循环内（含循环头虚拟替换后的指令）只能是 bigint 等原始值
      // 运算，不能执行用户代码，因此一遍守卫通过后全局与循环内状态都不会变化。
      const probeCache = prefix + nextTempIndex;
      const types = inferPreBlockTypes(preBlock);
      types.set(probeCache, "bigint");
      const loopBlockIds = [header.id, ...loop];
      const virtualHeader = [
        ...header.instructions.slice(0, callIndex),
        { op: "load-local" as const, binding: probeCache },
        ...header.instructions.slice(callIndex + 3),
      ];
      let pure = true;
      for (let round = 0; round < 8 && pure; round++) {
        let changedRounds = false;
        for (const id of loopBlockIds) {
          const b = byId.get(id);
          if (!b) {
            pure = false;
            break;
          }
          const result = validatePureLoopBlock(
            id === header.id ? virtualHeader : b.instructions,
            b.terminator,
            types,
          );
          if (!result.ok) {
            pure = false;
            break;
          }
          if (result.changed) changedRounds = true;
        }
        if (!changedRounds) break;
        if (round === 7) pure = false;
      }
      if (!pure) continue;

      const cache = allocateTemp();
      const loopIds = [header.id, ...loop];
      let nextBlockId =
        blocks.reduce((max, b) => (b.id > max ? b.id : max), -1) + 1;
      const copyMap = new Map<BlockId, BlockId>();
      for (const id of loopIds) copyMap.set(id, nextBlockId++);
      const preGuardId = nextBlockId++;
      const copyHandlerFields = (b: BasicBlock) => ({
        handler:
          b.handler !== undefined
            ? (copyMap.get(b.handler) ?? b.handler)
            : undefined,
        handlerKind: b.handlerKind,
        finallyHandler:
          b.finallyHandler !== undefined
            ? (copyMap.get(b.finallyHandler) ?? b.finallyHandler)
            : undefined,
      });
      const newBlocks: BasicBlock[] = [];
      for (const id of loopIds) {
        const original = byId.get(id)!;
        const instructions =
          id === header.id
            ? ([
                ...header.instructions.slice(0, callIndex),
                { op: "load-local", binding: cache },
                ...header.instructions.slice(callIndex + 3),
              ] as IRInstruction[])
            : original.instructions;
        newBlocks.push({
          id: copyMap.get(id)!,
          instructions: instructions.map((ins) =>
            remapInstructionTargets(ins, copyMap),
          ),
          terminator: remapTerminator(original.terminator, copyMap),
          ...copyHandlerFields(original),
        });
      }
      newBlocks.push({
        id: preGuardId,
        instructions: [
          { op: "push-undefined" },
          { op: "store-local", binding: cache },
          { op: "cache-bigint-call", binding: argBinding, target: cache },
        ],
        terminator: {
          op: "branch",
          then: copyMap.get(header.id)!,
          else: header.id,
        },
        handler: header.handler,
        handlerKind: header.handlerKind,
        finallyHandler: header.finallyHandler,
      });
      preBlock.terminator = { op: "jump", target: preGuardId };
      blocks = [...blocks, ...newBlocks];
      changed = true;
      transformed = true;
      break;
    }
    if (!transformed) break;
  }
  if (!changed) return ir;
  return {
    ...ir,
    locals: [...ir.locals, ...addedLocals],
    blocks,
  };
}

/** 对单个函数 IR 做一整套精简与融合。 */
export function optimizeFunctionIR(
  ir: FunctionIR,
  captured: ReadonlySet<BindingId> = new Set(),
): FunctionIR {
  ir = hoistInvariantNullish(ir, captured);
  ir = hoistInvariantBigintCalls(ir, captured);
  ir = hoistInvariantNumeric(ir, captured);
  // 收集不可变/受保护绑定：mark-const（const / using / 类名）与 mark-tdz
  // （let / const / using 的暂时性死区）。这些绑定作为 store-local 目标时
  // 不能折叠为 copy-local，否则会绕过运行时的写保护检查。
  const protectedBindings = new Set<number>();
  for (const block of ir.blocks) {
    for (const instr of block.instructions) {
      if (
        (instr.op === "mark-const" || instr.op === "mark-tdz") &&
        instr.binding !== undefined
      ) {
        protectedBindings.add(instr.binding);
      }
    }
  }
  // 临时槽读取次数（忽略会被 simplifyBlock 剔除的 `load-local temp; pop`）：
  // 属性写入融合据此判断值 / 键临时槽是否只服务于这次写入，决定能否连带
  // 吃掉搬运指令而不破坏后续对同一临时槽的读取。
  const tempUses = new Map<BindingId, number>();
  for (const block of ir.blocks) {
    const instrs = block.instructions;
    for (let i = 0; i < instrs.length; i++) {
      const ins = instrs[i]!;
      if (
        ins.op === "load-local" &&
        ins.binding >= TEMP_BINDING_BASE &&
        instrs[i + 1]?.op === "pop"
      ) {
        i++;
        continue;
      }
      const access = slotAccess(ins);
      if (access === undefined) continue;
      for (const use of access.uses) {
        if (use >= TEMP_BINDING_BASE) {
          tempUses.set(use, (tempUses.get(use) ?? 0) + 1);
        }
      }
    }
  }
  let blocks = ir.blocks.map((block) =>
    simplifyBlock(block, protectedBindings, tempUses),
  );
  blocks = simplifyTerminators(blocks);
  blocks = fuseCompareBranch(blocks);
  blocks = fuseCompareConstBranch(blocks);
  blocks = fuseComparePropertyBranch(blocks);
  blocks = fuseComparePropertyChainBranch(blocks);
  const optionalFused = fuseOptionalChain(blocks);
  if (optionalFused !== blocks) {
    blocks = removeUnreachableBlocks(optionalFused, ir.entry);
    blocks = mergeOptionalChainBlocks(blocks);
  }
  blocks = fuseLoopBackEdge(blocks);
  blocks = fuseLoopBackEdgeLocal(blocks);
  blocks = fuseIndexLoopStep(blocks);
  blocks = fuseLocalLoopStep(blocks);
  blocks = fuseConstBoundLoopStep(blocks);
  blocks = fuseArrayIterLoopStep(blocks);
  blocks = threadJumps(blocks);
  let optimized: FunctionIR = { ...ir, blocks };
  let reachable = removeUnreachable(optimized);
  if (reachable.length !== blocks.length) {
    optimized = { ...optimized, blocks: reachable };
  }
  // 循环计划在不可达块清理之后融合：融合前的旧回边块已不在可达图里，
  // 头块 / 体块的前驱关系才是真实控制流；融合后再清一次被替代的体块。
  const planned = fuseLoopPlan(optimized.blocks, captured);
  if (planned !== optimized.blocks) {
    optimized = { ...optimized, blocks: planned };
    reachable = removeUnreachable(optimized);
    if (reachable.length !== optimized.blocks.length) {
      optimized = { ...optimized, blocks: reachable };
    }
  }
  // 循环体程序计划：把直线型循环体与计数循环头/回边合并成一条计划指令。
  const programmed = fuseLoopProgram(optimized.blocks, captured);
  if (programmed !== optimized.blocks) {
    optimized = { ...optimized, blocks: programmed };
    reachable = removeUnreachable(optimized);
    if (reachable.length !== optimized.blocks.length) {
      optimized = { ...optimized, blocks: reachable };
    }
  }
  return optimized;
}

/** 兼容旧名：常量二元融合（现在包含在 optimizeFunctionIR 中）。 */
export const fuseConstantBinary = optimizeFunctionIR;

/**
 * IR 优化 / 融合。
 *
 * 在 IR 层（尚未分配代码偏移）做与语义无关的精简：
 * - `push-const k` + 算术二元运算 → `binary-const`（指令融合）
 * - 常量折叠：`push-const a; push-const b; binary op` → `push-const (a op b)`
 * - `binary-const` 折叠：`push-const a; binary-const op k` → `push-const (a op k)`
 * - 空操作剔除：`dup; pop`、`push-const; pop`、`push-undefined; pop`
 * - 跳转线索化（jump threading）与不可达基本块消除
 *
 * 折叠仅在能安全复现 JS 语义时进行（对象比较、抛错情况一律跳过）。
 */

import type { Constant } from "../backend/bytecode/container.js";
import type {
  BasicBlock,
  BinaryOperator,
  BlockId,
  FunctionIR,
  IRInstruction,
  Terminator,
} from "./nodes.js";
import { fnNameBindingIds } from "../analysis/binding.js";
import { stackEffect } from "./verifier.js";

const FUSABLE = new Set<BinaryOperator>(["+", "-", "*", "/", "%"]);

/** 可作为运行时原生运算直接折叠的二元运算符。 */
const FOLDABLE = new Set<BinaryOperator>([
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "&",
  "|",
  "^",
  "<<",
  ">>",
  ">>>",
  "<",
  ">",
  "<=",
  ">=",
  "==",
  "!=",
  "===",
  "!==",
]);

const NO_FOLD = Symbol("no-fold");

/** 常量的真值（用于消除常量条件分支）。 */
function isTruthyConstant(value: Constant): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value === true) return true;
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "string") return value.length > 0;
  return true; // RegExp 等对象恒为真
}

/** 在编译期计算 `a op b`；无法安全折叠时返回 NO_FOLD。 */
function foldBinary(
  operator: BinaryOperator,
  a: Constant,
  b: Constant,
): Constant | typeof NO_FOLD {
  if (!FOLDABLE.has(operator)) return NO_FOLD;
  // 对象（如 RegExp）的相等比较依赖引用，不在编译期折叠。
  if (
    (operator === "==" ||
      operator === "!=" ||
      operator === "===" ||
      operator === "!==" ||
      operator === "<" ||
      operator === ">" ||
      operator === "<=" ||
      operator === ">=") &&
    (typeof a === "object" || typeof b === "object")
  ) {
    return NO_FOLD;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const x = a as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const y = b as any;
    let result: unknown;
    switch (operator) {
      case "+":
        result = x + y;
        break;
      case "-":
        result = x - y;
        break;
      case "*":
        result = x * y;
        break;
      case "/":
        result = x / y;
        break;
      case "%":
        result = x % y;
        break;
      case "**":
        result = x ** y;
        break;
      case "&":
        result = x & y;
        break;
      case "|":
        result = x | y;
        break;
      case "^":
        result = x ^ y;
        break;
      case "<<":
        result = x << y;
        break;
      case ">>":
        result = x >> y;
        break;
      case ">>>":
        result = x >>> y;
        break;
      case "<":
        result = x < y;
        break;
      case ">":
        result = x > y;
        break;
      case "<=":
        result = x <= y;
        break;
      case ">=":
        result = x >= y;
        break;
      case "==":
        // eslint-disable-next-line eqeqeq
        result = x == y;
        break;
      case "!=":
        // eslint-disable-next-line eqeqeq
        result = x != y;
        break;
      case "===":
        result = x === y;
        break;
      case "!==":
        result = x !== y;
        break;
      default:
        return NO_FOLD;
    }
    if (typeof result === "bigint") return result;
    if (
      typeof result === "number" ||
      typeof result === "string" ||
      typeof result === "boolean"
    ) {
      return result as Constant;
    }
    return NO_FOLD;
  } catch {
    // 例如 BigInt 与 Number 混合运算抛错：保留运行时语义，不折叠。
    return NO_FOLD;
  }
}

/** 单块内的指令级精简（可能多轮）。 */
function simplifyBlock(
  block: BasicBlock,
  protectedBindings: ReadonlySet<number>,
): BasicBlock {
  let input = block.instructions;
  let changed = true;
  while (changed) {
    changed = false;
    const output: IRInstruction[] = [];
    for (let i = 0; i < input.length; i++) {
      const current = input[i]!;
      const next = input[i + 1];
      const third = input[i + 2];

      // `push-const a; push-const b; binary op` → `push-const (a op b)`
      if (
        current.op === "push-const" &&
        next?.op === "push-const" &&
        third?.op === "binary"
      ) {
        const folded = foldBinary(third.operator, current.value, next.value);
        if (folded !== NO_FOLD) {
          output.push({ op: "push-const", value: folded });
          i += 2;
          changed = true;
          continue;
        }
      }

      // `push-const a; binary-const op k` → `push-const (a op k)`
      if (current.op === "push-const" && next?.op === "binary-const") {
        const folded = foldBinary(next.operator, current.value, next.value);
        if (folded !== NO_FOLD) {
          output.push({ op: "push-const", value: folded });
          i += 1;
          changed = true;
          continue;
        }
      }

      // `push-const k` + 算术 → `binary-const`（指令融合）
      if (
        current.op === "push-const" &&
        next?.op === "binary" &&
        FUSABLE.has(next.operator)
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

      // `push-const k; get-property` → `get-property-const k`
      if (current.op === "push-const" && next?.op === "get-property") {
        output.push({ op: "get-property-const", key: current.value });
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
    input = output;
  }
  return { ...block, instructions: input };
}

/** 终止符化简：相同分支目标 → 无条件跳转；常量条件 → 直接跳转。 */
function simplifyTerminators(blocks: BasicBlock[]): BasicBlock[] {
  return blocks.map((b) => {
    const t = b.terminator;
    if (t.op !== "branch") return b;
    if (t.then === t.else) {
      return { ...b, terminator: { op: "jump", target: t.then } };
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

/** 跳转线索化：把 `jump` 直接指向最终目标（避免中间空跳转）。 */
function threadJumps(blocks: BasicBlock[]): BasicBlock[] {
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
function removeUnreachable(ir: FunctionIR): BasicBlock[] {
  const byId = new Map<BlockId, BasicBlock>();
  for (const b of ir.blocks) byId.set(b.id, b);
  const reachable = new Set<BlockId>();
  const stack: BlockId[] = [ir.entry];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (reachable.has(id)) continue;
    const b = byId.get(id);
    if (!b) continue;
    reachable.add(id);
    const t = b.terminator;
    if (t.op === "jump") stack.push(t.target);
    else if (t.op === "branch") {
      stack.push(t.then, t.else);
    }
    if (b.handler !== undefined) stack.push(b.handler);
  }
  return ir.blocks.filter((b) => reachable.has(b.id));
}

/** 对单个函数 IR 做一整套精简与融合。 */
export function optimizeFunctionIR(ir: FunctionIR): FunctionIR {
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
  let blocks = ir.blocks.map((block) =>
    simplifyBlock(block, protectedBindings),
  );
  blocks = simplifyTerminators(blocks);
  blocks = threadJumps(blocks);
  let optimized: FunctionIR = { ...ir, blocks };
  const reachable = removeUnreachable(optimized);
  if (reachable.length !== blocks.length) {
    optimized = { ...optimized, blocks: reachable };
  }
  return optimized;
}

/** 兼容旧名：常量二元融合（现在包含在 optimizeFunctionIR 中）。 */
export const fuseConstantBinary = optimizeFunctionIR;

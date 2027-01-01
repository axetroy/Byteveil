/**
 * IR 验证器。
 *
 * 在 IR → 字节码之前运行，检查：绑定 / 块 / 跳转目标 / 异常处理器合法，以及
 * 操作数栈深度自洽。由于表达式求值期间中间值可能跨基本块存活（逻辑短路 / 三元），
 * 这里采用跨块的栈深度数据流分析，而非逐块独立假设栈为空。
 */

import type { BindingId } from "../analysis/binding.js";
import type { FunctionIR, IRInstruction } from "./nodes.js";
import type { LoopProgramOp } from "./loop-plan.js";
import {
  LOOP_PROGRAM_BREAK_TARGET,
  loopPlanReads,
  loopPlanWrites,
} from "./loop-plan.js";
import { controlSuccessors } from "./successors.js";

/**
 * 栈深度数据流的上限。正常函数的操作数栈远低于此值；一旦超过，说明存在
 * 净效应为正的环（例如回边未清理临时值），继续传播会无限增长而不是报错。
 */
const MAX_STACK_DEPTH = 4096;

/** 计算单条指令对操作数栈的净影响（入栈为正，出栈为负）。 */
export function stackEffect(instruction: IRInstruction): number {
  switch (instruction.op) {
    case "push-const":
    case "push-undefined":
    case "load-local":
    case "load-global":
    case "load-well-known-symbol":
    case "is-intrinsic-symbol-dispose":
    case "cache-bigint-call":
    case "guard-self-callee":
    case "load-this":
    case "new-object":
    case "new-array":
    case "new-bare-array":
    case "load-up":
    case "make-closure":
    case "rest":
    case "dup":
    case "load-home":
      return 1;
    case "make-array":
      return 1 - instruction.count; // 弹出 count 个值，压入一个数组
    case "resolve-array-spread":
      return 0; // 弹出 count 个值并按解析后的结果压回 count 个值
    case "make-object":
      return 1 - 2 * instruction.count; // 弹出 count 对 key/value，压入一个对象
    case "make-object-keys":
      return 1 - instruction.keys.length; // 只弹出 count 个值，键随指令编码
    case "define-data-property":
      return -3; // 弹出 obj + key + value
    case "define-class-member":
      return -3; // 弹出 target + key + value
    case "define-class-constructor":
      return -1; // 弹出 target，预置 constructor 占位
    case "array-push":
      return -2; // 弹出 arr + value
    case "set-function-name":
    case "set-function-name-key":
    case "finalize-array":
      return 0; // 弹出 fn / 数组并压回同一个值，仅副作用设置属性
    case "copy-data-to":
      return -2; // 弹出 target 与 source
    case "load-local2":
      return 2;
    case "add-locals":
    case "sub-locals":
    case "mul-locals":
    case "div-locals":
    case "mod-locals":
      return 1;
    case "make-class":
      return 0;
    case "make-method":
      return 0;
    case "make-object-method":
      return -1; // 弹出 key 与 home，压入单属性对象
    case "spread-to-array":
      return 0; // 弹出可迭代对象，压入展开后的数组
    case "spread-append":
      return -2; // 弹出 [target, iterable]，追加后无栈结果
    case "make-derived-class":
      return -1;
    case "get-proto":
      return 0;
    case "get-priv":
      return 0;
    case "has-priv":
      return 0; // 弹出对象，压入布尔
    case "check-dispose-error":
      return 0; // 检查 frame.disposeError，若有值则抛出
    case "refresh-binding":
    case "mark-tdz":
    case "inc-local":
    case "accum-local":
    case "accum-const-local":
    case "accum-local-index-local":
    case "accum-index-loop-step":
    case "accum-local-loop-step":
    case "accum-local-const-loop-step":
    case "accum-const-loop-step":
    case "accum-local-arith-loop-step":
    case "accum-local-mul-const-loop-step":
    case "accum-local-mul":
    case "accum-local-mul-const":
    case "accum-up-local":
    case "accum-up-up":
    case "set-property-local":
    case "set-property-local-const":
    case "set-property-const-local":
    case "prop-accum-local":
    case "prop-accum-const-local":
      return 0; // 自增/自减/累加/属性读写整条指令不经过操作数栈
    case "switch-int-table":
      return -1; // 弹出栈顶判别值后按下标跳转
    case "cmp-branch":
    case "cmp-local-prop-const":
    case "cmp-local-prop-chain-const":
    case "cmp-local-const":
    case "inc-cmp-local-prop-const":
    case "inc-cmp-local-prop-chain-const":
    case "inc-cmp-local":
      return 0; // 直接读槽位/属性/常量比较，不经过操作数栈
    case "declare-global-var":
      return 0; // 仅在全局对象上创建/收紧属性，不影响操作数栈
    case "declare-global-lex":
      return 0; // 只登记全局词法绑定，不影响操作数栈
    case "copy-data-excluded":
      return -instruction.count; // 弹出源对象与排除键，压入结果对象
    case "set-global-var":
      return -1; // 弹出值写入全局属性
    case "resolve-global":
      return 1; // 压入绑定是否存在
    case "set-global-ref":
      return 0; // 弹出值写入后压回
    case "init-binding":
      return -1;
    case "init-const-binding":
    case "init-local-binding":
    case "init-undefined-binding":
      return 0;
    case "nullish-select":
      return -1; // 弹出 left/right，压回选中的值
    case "init-fn-name":
      return 0;
    case "check-constructor":
      return -1;
    case "for-in-keys":
      return 0; // 弹出对象，压入键数组
    case "set-priv":
      return -2;
    case "init-priv":
      return -2;
    case "get-priv-static":
      return 1;
    case "set-priv-static":
      return -1;
    case "init-priv-static":
      return -2; // 弹出类对象与值
    case "construct":
      return -instruction.argc;
    case "store-local":
    case "store-up":
    case "pop":
    case "get-property":
    case "set-construct-result":
    case "super-construct-spread":
    case "binary":
      return -1;
    case "store-const-local":
      return 0; // 从常量池读取值写入局部槽，不经过操作数栈
    case "get-property-const-local":
      return -1; // 从栈顶弹出对象，属性值写入局部槽，不压入栈
    case "get-property-local-const-store":
      return 0; // 从源槽读取对象，属性值写入目标槽，不经过操作数栈
    case "binary-const":
      return 0;
    case "get-property-const":
      return 0;
    case "get-property-local-const":
      return 1; // 从槽位读接收者，压入属性值
    case "optional-get-property-const":
    case "nullish-select-local":
      return 0; // 读槽并按条件写回同槽，不经过操作数栈
    case "get-property-local-dynamic":
      return 1; // 从两槽读接收者与键，压入属性值
    case "copy-local":
      return 0;
    case "delete":
      return -1;
    case "using":
      return 0; // 弹出资源，压入释放方法（资源为空时压入 null）
    case "dispose":
      return -2; // 弹出释放方法与资源
    case "load-arguments":
      return 1;
    case "set-property":
      return -3;
    case "unary":
      return 0;
    case "await":
    case "yield":
      return 0;
    case "call":
      // 无接收者调用少弹一个 thisArg。
      return -instruction.argc - (instruction.undefThis === true ? 0 : 1);
    case "super-call":
      return -instruction.argc - 1;
    case "load-new-target":
      return 1; // 压入当前 new.target
    case "yield-delegate":
      return 0; // 弹出可迭代对象，压入委托结束时的返回值
    case "load-import-meta":
      return 1; // 压入宿主提供的 import.meta 对象
    case "dynamic-import":
      return 1 - instruction.argc; // 弹出 argc 个参数，压入 Promise
    case "typeof-global":
      return 0; // 弹出名字字符串，压入 "undefined" 或类型字符串
    case "delete-global":
      return 1; // 压入删除结果（全局词法绑定恒为 false）
    case "to-property-key":
      return 0; // 弹出任意值，压入 ToPropertyKey 结果
    case "prepare-ref-key":
      return -1; // 弹出 [base, key]，压入转换后的 key

    case "to-numeric":
      return 0; // 弹出任意值，压入 ToNumeric 结果
    case "update-numeric":
      return 0; // 弹出数值，压入 ±1 后的数值
    case "load-template-cache":
      return 1; // 压入缓存对象或 undefined
    case "store-template-cache":
      return 0; // 弹出对象写入缓存后压回
    case "make-template-object":
      return -1; // 弹出 cooked/raw 两个数组，压入模板对象
    case "load-local-optional":
      return 1; // 读取槽位；未初始化时压入 undefined
    case "set-proto-literal":
      return -2; // 弹出 [obj, value]，不压入
    case "define-field":
      return -3; // 弹出 recv + key + value
    case "set-handle-brand":
      return -1; // 弹出品牌值，附加到栈顶函数句柄
    case "init-brand":
      return 0; // 使用当前帧 this 与 brand，无栈效应
    case "brand-check":
      return -1; // 弹出接收者并做品牌检查
    case "super-get":
      return -1; // 弹出 key + home，压入 Reflect.get(home, key, this)
    case "super-check-this":
      return 0; // 无栈效应，仅校验 this 初始化状态
    case "super-set":
      return -3; // 弹出 [home, key, value]，以 this 为 receiver 写入
    case "mark-const":
      return 0; // 仅标记单元不可变
    case "make-accessor":
      return 0; // 弹出 home，压入访问器闭包
    case "load-dynamic-home":
      return 1; // 压入动态 home 标记
    case "get-iterator":
      return 0; // 弹出值，压入迭代器
    case "iterator-step":
      return 0; // 弹出迭代器，压入 next() 结果
    case "iterator-open":
      return 0; // 弹出可迭代对象，压入迭代器
    case "iterator-is-fast":
      return 1; // 只读槽位，压入是否为内建数组快速迭代器
    case "iterator-next-branch":
    case "iterator-next-fast-branch":
    case "iterator-next-slow-branch":
      return 1; // 读槽位/调用 next；压入 value（结束时为 undefined 占位）
    case "check-array-iterable":
      return 1; // 只读槽位，压入守卫布尔值
    case "array-index-step-branch":
      return 1; // 读槽位并压入 value（结束时为 undefined 占位）
    case "array-index-accum-loop-step":
      return 1; // 落空路径压入 undefined 占位；回边路径不经过操作数栈
    case "loop-plan":
      // 数组 for-of 计划在落空路径压入 undefined 占位，其余计划不碰栈。
      return instruction.kind === "array-for-of" ||
        instruction.kind === "iterator-for-of" ||
        instruction.kind === "array-for-of-destructure" ||
        instruction.kind === "iterator-for-of-destructure" ||
        instruction.kind === "iterator-fast-for-of-destructure" ||
        instruction.kind === "array-for-of-program" ||
        instruction.kind === "iterator-for-of-program" ||
        instruction.kind === "iterator-fast-for-of-program"
        ? 1
        : 0;
    case "for-in-step":
      return 0; // 只写局部槽位并分支，不经过操作数栈
    case "iterator-step-value":
      return 1; // 读迭代器与 done 槽位，压入 value（或 undefined）
    case "iterator-init":
      return -1; // 弹出可迭代对象，写迭代器与 done 槽位
    case "iterator-close-if-not-done":
      return 0; // 读 done / iterator 槽位，必要时关闭迭代器
    case "async-from-sync":
      return 0; // 弹出同步迭代器，压入 AsyncFromSyncIterator 包装
    case "iterator-close":
      return -1; // 弹出迭代器
    case "iterator-close-throw":
      return -1; // 弹出迭代器；关闭过程中的错误被吞掉
    case "prologue-end":
      return 0; // 伪指令，无栈效应
  }
}

export function verifyFunctionIR(ir: FunctionIR): void {
  if (ir.blocks.length === 0) {
    throw new Error("IR verification failed: function has no basic blocks");
  }

  const validBindings = new Set<BindingId>([...ir.params, ...ir.locals]);
  const blockIds = new Set(ir.blocks.map((block) => block.id));
  const blocks = new Map(ir.blocks.map((block) => [block.id, block]));

  // 异常处理器块进入时栈顶带有异常值。
  const handlerIds = new Set<number>();
  for (const block of ir.blocks) {
    if (block.handler !== undefined) handlerIds.add(block.handler);
  }

  const assertBinding = (binding: BindingId, where: string): void => {
    if (!validBindings.has(binding)) {
      throw new Error(
        `IR verification failed: ${where} references unknown binding ${binding}`,
      );
    }
  };
  const requireBlock = (target: number, where: string): void => {
    if (!blockIds.has(target)) {
      throw new Error(
        `IR verification failed: ${where} target block ${target} does not exist`,
      );
    }
  };

  // 结构检查：绑定、跳转 / 处理器目标。
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) {
      if (
        instruction.op === "load-local" ||
        instruction.op === "store-local" ||
        instruction.op === "store-const-local" ||
        instruction.op === "get-property-const-local"
      ) {
        assertBinding(instruction.binding, `块 ${block.id}`);
      }
      if (instruction.op === "get-property-local-const-store") {
        assertBinding(instruction.target, `块 ${block.id}`);
        assertBinding(instruction.source, `块 ${block.id}`);
      }
      if (
        instruction.op === "init-const-binding" ||
        instruction.op === "init-undefined-binding"
      ) {
        assertBinding(instruction.binding, `块 ${block.id}`);
      }
      if (instruction.op === "init-local-binding") {
        assertBinding(instruction.target, `块 ${block.id}`);
        assertBinding(instruction.source, `块 ${block.id}`);
      }
      if (instruction.op === "set-function-name-key") {
        assertBinding(instruction.key, `块 ${block.id}`);
      }
      if (
        instruction.op === "make-method" &&
        instruction.nameKey !== undefined
      ) {
        assertBinding(instruction.nameKey, `块 ${block.id}`);
      }
      if (instruction.op === "inc-local") {
        assertBinding(instruction.binding, `块 ${block.id}`);
      }
      if (instruction.op === "accum-local") {
        assertBinding(instruction.first, `块 ${block.id}`);
        assertBinding(instruction.second, `块 ${block.id}`);
      }
      if (instruction.op === "accum-const-local") {
        assertBinding(instruction.binding, `块 ${block.id}`);
      }
      if (instruction.op === "get-property-local-const") {
        assertBinding(instruction.binding, `块 ${block.id}`);
      }
      if (instruction.op === "nullish-select-local") {
        assertBinding(instruction.binding, `块 ${block.id}`);
      }
      if (instruction.op === "optional-get-property-const") {
        assertBinding(instruction.source, `块 ${block.id}`);
        assertBinding(instruction.target, `块 ${block.id}`);
      }
      if (instruction.op === "accum-local-index-local") {
        assertBinding(instruction.target, `块 ${block.id}`);
        assertBinding(instruction.base, `块 ${block.id}`);
        assertBinding(instruction.index, `块 ${block.id}`);
      }
      if (instruction.op === "accum-index-loop-step") {
        assertBinding(instruction.target, `块 ${block.id}`);
        assertBinding(instruction.base, `块 ${block.id}`);
        assertBinding(instruction.index, `块 ${block.id}`);
        requireBlock(instruction.loop, `块 ${block.id} 的循环步跳转`);
      }
      if (instruction.op === "loop-plan") {
        for (const binding of loopPlanReads(instruction)) {
          assertBinding(binding, `块 ${block.id}`);
        }
        for (const binding of loopPlanWrites(instruction)) {
          assertBinding(binding, `块 ${block.id}`);
        }
      }
      if (instruction.op === "accum-local-loop-step") {
        for (const binding of [
          instruction.target,
          instruction.first,
          instruction.index,
          instruction.bound,
        ]) {
          assertBinding(binding, `块 ${block.id}`);
        }
        requireBlock(instruction.loop, `块 ${block.id} 的循环步跳转`);
      }
      if (instruction.op === "accum-local-const-loop-step") {
        for (const binding of [
          instruction.target,
          instruction.first,
          instruction.index,
        ]) {
          assertBinding(binding, `块 ${block.id}`);
        }
        requireBlock(instruction.loop, `块 ${block.id} 的循环步跳转`);
      }
      if (instruction.op === "accum-const-loop-step") {
        for (const binding of [
          instruction.target,
          instruction.index,
          instruction.bound,
        ]) {
          assertBinding(binding, `块 ${block.id}`);
        }
        requireBlock(instruction.loop, `块 ${block.id} 的循环步跳转`);
      }
      if (instruction.op === "accum-local-arith-loop-step") {
        for (const binding of [
          instruction.target,
          instruction.first,
          instruction.index,
          instruction.bound,
        ]) {
          assertBinding(binding, `块 ${block.id}`);
        }
        requireBlock(instruction.loop, `块 ${block.id} 的循环步跳转`);
      }
      if (instruction.op === "accum-local-mul-const-loop-step") {
        for (const binding of [
          instruction.target,
          instruction.index,
          instruction.bound,
        ]) {
          assertBinding(binding, `块 ${block.id}`);
        }
        requireBlock(instruction.loop, `块 ${block.id} 的循环步跳转`);
      }
      if (instruction.op === "accum-local-mul-const") {
        assertBinding(instruction.target, `块 ${block.id}`);
        assertBinding(instruction.first, `块 ${block.id}`);
      }
      if (instruction.op === "set-property-local") {
        assertBinding(instruction.obj, `块 ${block.id}`);
        assertBinding(instruction.key, `块 ${block.id}`);
        assertBinding(instruction.value, `块 ${block.id}`);
      }
      if (instruction.op === "set-property-local-const") {
        assertBinding(instruction.obj, `块 ${block.id}`);
        assertBinding(instruction.value, `块 ${block.id}`);
      }
      if (instruction.op === "set-property-const-local") {
        assertBinding(instruction.obj, `块 ${block.id}`);
      }
      if (instruction.op === "prop-accum-local") {
        assertBinding(instruction.obj, `块 ${block.id}`);
        assertBinding(instruction.key, `块 ${block.id}`);
        assertBinding(instruction.source, `块 ${block.id}`);
        assertBinding(instruction.result, `块 ${block.id}`);
      }
      if (instruction.op === "prop-accum-const-local") {
        assertBinding(instruction.obj, `块 ${block.id}`);
        assertBinding(instruction.key, `块 ${block.id}`);
        assertBinding(instruction.result, `块 ${block.id}`);
      }
      if (instruction.op === "accum-up-local") {
        // binding 是父函数的上值，不在本函数局部绑定集合中，不校验；
        // source 是本函数的局部绑定，需校验。
        assertBinding(instruction.source, `块 ${block.id}`);
      }
      // accum-up-up 的两个操作数都是父函数上值，无需校验。
      if (instruction.op === "cmp-local-prop-const") {
        assertBinding(instruction.first, `块 ${block.id}`);
        assertBinding(instruction.second, `块 ${block.id}`);
        requireBlock(instruction.target, `块 ${block.id} 的属性条件跳转`);
      }
      if (
        instruction.op === "cmp-local-prop-chain-const" ||
        instruction.op === "inc-cmp-local-prop-chain-const"
      ) {
        assertBinding(instruction.first, `块 ${block.id}`);
        assertBinding(instruction.second, `块 ${block.id}`);
        requireBlock(instruction.target, `块 ${block.id} 的属性链条件跳转`);
      }
      if (instruction.op === "cmp-local-const") {
        assertBinding(instruction.first, `块 ${block.id}`);
        requireBlock(instruction.target, `块 ${block.id} 的常量条件跳转`);
      }
      if (instruction.op === "mark-const") {
        assertBinding(instruction.binding, `块 ${block.id}`);
      }
      if (instruction.op === "copy-local") {
        assertBinding(instruction.source, `块 ${block.id}`);
        assertBinding(instruction.target, `块 ${block.id}`);
      }
      if (instruction.op === "load-local2") {
        assertBinding(instruction.first, `块 ${block.id}`);
        assertBinding(instruction.second, `块 ${block.id}`);
      }
      if (
        instruction.op === "iterator-next-branch" ||
        instruction.op === "iterator-next-slow-branch"
      ) {
        assertBinding(instruction.iterator, `块 ${block.id}`);
        assertBinding(instruction.next, `块 ${block.id}`);
        requireBlock(instruction.target, `块 ${block.id} 的迭代器分支`);
      }
      if (
        instruction.op === "iterator-is-fast" ||
        instruction.op === "iterator-next-fast-branch"
      ) {
        assertBinding(instruction.iterator, `块 ${block.id}`);
        if (instruction.op === "iterator-next-fast-branch") {
          requireBlock(instruction.target, `块 ${block.id} 的迭代器分支`);
        }
      }
      if (instruction.op === "check-array-iterable") {
        assertBinding(instruction.arr, `块 ${block.id}`);
      }
      if (instruction.op === "array-index-step-branch") {
        assertBinding(instruction.arr, `块 ${block.id}`);
        assertBinding(instruction.index, `块 ${block.id}`);
        requireBlock(instruction.target, `块 ${block.id} 的数组分支`);
      }
      if (instruction.op === "array-index-accum-loop-step") {
        assertBinding(instruction.arr, `块 ${block.id}`);
        assertBinding(instruction.index, `块 ${block.id}`);
        assertBinding(instruction.binding, `块 ${block.id}`);
        assertBinding(instruction.target, `块 ${block.id}`);
        requireBlock(instruction.loop, `块 ${block.id} 的循环步跳转`);
      }
      if (instruction.op === "for-in-step") {
        assertBinding(instruction.obj, `块 ${block.id}`);
        assertBinding(instruction.keys, `块 ${block.id}`);
        assertBinding(instruction.index, `块 ${block.id}`);
        assertBinding(instruction.key, `块 ${block.id}`);
        requireBlock(instruction.target, `块 ${block.id} 的 for-in 步进`);
      }
      if (instruction.op === "iterator-step-value") {
        assertBinding(instruction.iterator, `块 ${block.id}`);
        assertBinding(instruction.done, `块 ${block.id}`);
      }
      if (
        instruction.op === "iterator-init" ||
        instruction.op === "iterator-close-if-not-done"
      ) {
        assertBinding(instruction.iterator, `块 ${block.id}`);
        assertBinding(instruction.done, `块 ${block.id}`);
      }
      if (instruction.op === "add-locals") {
        assertBinding(instruction.first, `块 ${block.id}`);
        assertBinding(instruction.second, `块 ${block.id}`);
      }
      if (instruction.op === "sub-locals") {
        assertBinding(instruction.first, `块 ${block.id}`);
        assertBinding(instruction.second, `块 ${block.id}`);
      }
      if (instruction.op === "mul-locals") {
        assertBinding(instruction.first, `块 ${block.id}`);
        assertBinding(instruction.second, `块 ${block.id}`);
      }
      if (instruction.op === "div-locals") {
        assertBinding(instruction.first, `块 ${block.id}`);
        assertBinding(instruction.second, `块 ${block.id}`);
      }
      if (instruction.op === "mod-locals") {
        assertBinding(instruction.first, `块 ${block.id}`);
        assertBinding(instruction.second, `块 ${block.id}`);
      }
      if (instruction.op === "cmp-branch") {
        assertBinding(instruction.first, `块 ${block.id}`);
        assertBinding(instruction.second, `块 ${block.id}`);
        requireBlock(instruction.target, `块 ${block.id} 的条件跳转`);
      }
      if (instruction.op === "switch-int-table") {
        for (const t of instruction.targets) {
          requireBlock(t, `块 ${block.id} 的跳转表项`);
        }
        requireBlock(
          instruction.defaultTarget,
          `块 ${block.id} 的跳转表默认项`,
        );
      }
    }
    if (block.handler !== undefined) {
      requireBlock(block.handler, `块 ${block.id} 的处理器`);
    }
    const term = block.terminator;
    if (term.op === "jump") requireBlock(term.target, `块 ${block.id}`);
    if (term.op === "branch") {
      requireBlock(term.then, `块 ${block.id}`);
      requireBlock(term.else, `块 ${block.id}`);
    }
  }

  // 栈深度数据流：entry 深度，handler 块初始为 1，其余由前驱传播。
  const entryDepth = new Map<number, number>();
  entryDepth.set(ir.entry, 0);
  for (const id of handlerIds) {
    entryDepth.set(id, Math.max(entryDepth.get(id) ?? 0, 1));
  }

  const queue: number[] = [...entryDepth.keys()];
  const queued = new Set(queue);

  const propagate = (target: number, depth: number): void => {
    const current = entryDepth.get(target);
    if (current === undefined || depth > current) {
      entryDepth.set(target, depth);
      if (!queued.has(target)) {
        queued.add(target);
        queue.push(target);
      }
    }
  };

  while (queue.length > 0) {
    const id = queue.shift()!;
    queued.delete(id);
    const block = blocks.get(id);
    if (!block) continue;

    let depth = entryDepth.get(id)!;
    for (const instruction of block.instructions) {
      depth += stackEffect(instruction);
      if (depth < 0) {
        throw new Error(
          `IR verification failed: block ${id} operand stack underflow`,
        );
      }
      if (depth > MAX_STACK_DEPTH) {
        throw new Error(
          `IR verification failed: block ${id} operand stack depth ${depth} exceeds ${MAX_STACK_DEPTH} (unbalanced back edge?)`,
        );
      }
    }

    const term = block.terminator;
    // 指令级条件跳转的出边：比较为假时跳到指令自己记的目标。
    const last = block.instructions[block.instructions.length - 1];
    if (
      last !== undefined &&
      (last.op === "cmp-branch" ||
        last.op === "cmp-local-prop-const" ||
        last.op === "cmp-local-prop-chain-const" ||
        last.op === "cmp-local-const")
    ) {
      propagate(last.target, depth);
    }
    if (last?.op === "switch-int-table") {
      for (const t of last.targets) propagate(t, depth);
      propagate(last.defaultTarget, depth);
    }
    if (
      last !== undefined &&
      (last.op === "iterator-next-branch" ||
        last.op === "iterator-next-fast-branch" ||
        last.op === "iterator-next-slow-branch" ||
        last.op === "array-index-step-branch" ||
        last.op === "for-in-step")
    ) {
      propagate(last.target, depth);
    }
    if (last?.op === "array-index-accum-loop-step") {
      // 回边直接跳回循环头，不经过压入占位的落空路径，栈深度回到指令执行前。
      propagate(last.loop, depth - 1);
    } else if (
      last?.op === "accum-index-loop-step" ||
      last?.op === "accum-local-loop-step" ||
      last?.op === "accum-local-const-loop-step" ||
      last?.op === "accum-const-loop-step" ||
      last?.op === "accum-local-arith-loop-step" ||
      last?.op === "accum-local-mul-const-loop-step"
    ) {
      propagate(last.loop, depth);
    }
    switch (term.op) {
      case "jump":
        propagate(term.target, depth);
        break;
      case "branch":
        if (depth < 1) {
          throw new Error(
            `IR verification failed: block ${id} branch missing condition value`,
          );
        }
        propagate(term.then, depth - 1);
        propagate(term.else, depth - 1);
        break;
      case "return":
        // 允许空栈返回 undefined（函数自然结束）。
        break;
      case "throw":
        if (depth < 1) {
          throw new Error(
            `IR verification failed: block ${id} throw missing stack value`,
          );
        }
        break;
      case "unreachable":
        break;
    }
  }
}

/** 编译期诊断项：读取了一个在当前路径上尚未初始化的局部绑定。 */
export interface UninitializedRead {
  readonly block: number;
  readonly binding: BindingId;
}

/**
 * 收集“读取未初始化绑定”的诊断（不做为门禁）。
 *
 * let/const/class 的提前读取本身是合法 TDZ 代码（运行时抛 ReferenceError），
 * 因此不能让验证器拒绝它。该函数把结果交给测试 / 开发诊断，用于定位真正的
 * 初始化顺序缺陷（例如派生构造器字段注入读到尚未初始化的参数槽）。
 */
export function collectUninitializedReads(ir: FunctionIR): UninitializedRead[] {
  const valid = new Set<BindingId>([...ir.params, ...ir.locals]);
  const handlers = new Set<number>();
  for (const b of ir.blocks)
    if (b.handler !== undefined) handlers.add(b.handler);

  const preds = new Map<number, number[]>();
  for (const b of ir.blocks) {
    for (const next of controlSuccessors(b)) {
      const list = preds.get(next) ?? [];
      list.push(b.id);
      preds.set(next, list);
    }
  }

  const entryInit = new Set<BindingId>(ir.params);
  const all = new Set<BindingId>(valid);
  const state = new Map<number, Set<BindingId>>();
  for (const b of ir.blocks) {
    state.set(b.id, b.id === ir.entry ? new Set(entryInit) : new Set(all));
  }

  const issues: UninitializedRead[] = [];
  const checkProgram = (
    blockId: number,
    program: readonly LoopProgramOp[],
    start: ReadonlySet<BindingId>,
  ): void => {
    const defined = new Set<BindingId>(start);
    const require = (binding: BindingId): void => {
      if (!defined.has(binding)) issues.push({ block: blockId, binding });
    };
    const requireTarget = (target: number): void => {
      if (
        target !== LOOP_PROGRAM_BREAK_TARGET &&
        (!Number.isInteger(target) || target < 0 || target > program.length)
      ) {
        throw new Error(
          `IR verification failed: block ${blockId} loop program target ${String(target)} is invalid`,
        );
      }
    };
    for (const op of program) {
      if (
        op.op === "jump" ||
        op.op === "branch-if-false" ||
        op.op === "branch-cmp" ||
        op.op === "branch-cmp-const"
      ) {
        requireTarget(op.target);
      }
      switch (op.op) {
        case "load":
          require(op.slot);
          break;
        case "load2":
          require(op.first);
          require(op.second);
          break;
        case "store":
          defined.add(op.slot);
          break;
        case "accum-local":
          require(op.first);
          require(op.second);
          defined.add(op.first);
          break;
        case "accum-const":
          require(op.slot);
          defined.add(op.slot);
          break;
        case "accum-mul-const":
          require(op.target);
          require(op.first);
          defined.add(op.target);
          break;
        case "inc":
          require(op.slot);
          defined.add(op.slot);
          break;
        case "switch-accum":
          require(op.slot);
          defined.add(op.slot);
          break;
        case "optional-get":
          require(op.source);
          defined.add(op.target);
          break;
        case "nullish-select":
          require(op.slot);
          defined.add(op.slot);
          break;
        case "get-property":
          break;
        case "assign":
          require(op.src);
          defined.add(op.dst);
          break;
        case "binary-local":
          require(op.left);
          require(op.right);
          defined.add(op.dst);
          break;
        case "binary-const-local":
          require(op.src);
          defined.add(op.dst);
          break;
        case "accum-nested":
          require(op.dst);
          require(op.a);
          require(op.b);
          defined.add(op.dst);
          break;
        case "accum-nested-const":
          require(op.dst);
          require(op.a);
          defined.add(op.dst);
          break;
        case "accum-nested3":
          require(op.dst);
          require(op.a);
          require(op.b);
          require(op.c);
          defined.add(op.dst);
          break;
        case "branch-cmp":
          require(op.first);
          require(op.second);
          break;
        case "branch-cmp-const":
        case "get-property-local-const":
          require(op.slot);
          break;
        case "get-property-dynamic":
          require(op.base);
          require(op.key);
          break;
        case "accum-index-local":
          require(op.target);
          require(op.base);
          require(op.index);
          defined.add(op.target);
          break;
        case "binary-const-left-local":
          require(op.src);
          defined.add(op.dst);
          break;
        case "accum-nested-deep":
          require(op.dst);
          require(op.a);
          require(op.b);
          defined.add(op.dst);
          break;
        case "accum-nested-left-const":
          require(op.dst);
          require(op.a);
          defined.add(op.dst);
          break;
        case "set-property-local":
          require(op.obj);
          require(op.key);
          require(op.value);
          break;
        case "set-property-local-const":
          require(op.obj);
          require(op.value);
          break;
        case "set-property-const-local":
          require(op.obj);
          break;
        case "prop-accum-local":
          require(op.obj);
          require(op.key);
          require(op.source);
          require(op.result);
          defined.add(op.result);
          break;
        case "prop-accum-const-local":
          require(op.obj);
          require(op.key);
          require(op.result);
          defined.add(op.result);
          break;
        default:
          break;
      }
    }
  };
  let changed = true;
  let rounds = 0;
  while (changed && rounds++ < 100) {
    changed = false;
    for (const b of ir.blocks) {
      let incoming: Set<BindingId>;
      if (b.id === ir.entry) {
        incoming = new Set(entryInit);
      } else if (handlers.has(b.id) || (preds.get(b.id) ?? []).length === 0) {
        incoming = new Set(all);
      } else {
        const list = preds.get(b.id)!;
        incoming = new Set(state.get(list[0]!) ?? []);
        for (let i = 1; i < list.length; i++) {
          const s = state.get(list[i]!) ?? new Set<BindingId>();
          for (const id of [...incoming]) if (!s.has(id)) incoming.delete(id);
        }
      }
      const current = new Set(incoming);
      for (const ins of b.instructions) {
        switch (ins.op) {
          case "load-local":
          case "get-property-local-const":
            if (!current.has(ins.binding)) {
              issues.push({ block: b.id, binding: ins.binding });
            }
            break;
          case "optional-get-property-const":
            if (!current.has(ins.source)) {
              issues.push({ block: b.id, binding: ins.source });
            }
            current.add(ins.target);
            break;
          case "nullish-select-local":
            if (!current.has(ins.binding)) {
              issues.push({ block: b.id, binding: ins.binding });
            }
            current.add(ins.binding);
            break;
          case "cache-bigint-call":
            // 读取参数槽，并读取目标槽旧值判断是否已有缓存；两者都需已定义。
            for (const binding of [ins.binding, ins.target]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.target);
            break;
          case "get-property-local-dynamic":
            // target 是对象槽（只读），key 是键槽（只读），都需检查已定义
            for (const binding of [ins.target, ins.key]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            break;
          case "set-property-local":
            // 三槽只读，写的是对象属性而不是槽位。
            for (const binding of [ins.obj, ins.key, ins.value]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            break;
          case "set-property-local-const":
            for (const binding of [ins.obj, ins.value]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            break;
          case "set-property-const-local":
            if (!current.has(ins.obj)) {
              issues.push({ block: b.id, binding: ins.obj });
            }
            break;
          case "prop-accum-local":
            // obj / key / source 只读；result 写入后再被重读（写回属性）。
            for (const binding of [ins.obj, ins.key, ins.source]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.result);
            break;
          case "prop-accum-const-local":
            for (const binding of [ins.obj, ins.key]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.result);
            break;
          case "set-function-name-key":
            if (!current.has(ins.key)) {
              issues.push({ block: b.id, binding: ins.key });
            }
            break;
          case "make-method":
            if (ins.nameKey !== undefined && !current.has(ins.nameKey)) {
              issues.push({ block: b.id, binding: ins.nameKey });
            }
            break;
          case "load-local2":
            for (const binding of [ins.first, ins.second]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            break;
          case "iterator-next-branch":
          case "iterator-next-slow-branch":
            // 两个槽位都只读：迭代器与循环前置块缓存下来的 next。
            for (const binding of [ins.iterator, ins.next]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            break;
          case "iterator-is-fast":
          case "iterator-next-fast-branch":
            if (!current.has(ins.iterator))
              issues.push({ block: b.id, binding: ins.iterator });
            break;
          case "check-array-iterable":
            if (!current.has(ins.arr))
              issues.push({ block: b.id, binding: ins.arr });
            break;
          case "array-index-step-branch":
            // arr 与 index 均由循环前置块定值；index 由此指令原地自增。
            for (const binding of [ins.arr, ins.index]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.index);
            break;
          case "array-index-accum-loop-step":
            // arr / index 由循环前置块定值；binding 先被初始化再读取，
            // target 在初始化之后参与累加。
            for (const binding of [ins.arr, ins.index]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.binding);
            if (!current.has(ins.target)) {
              issues.push({ block: b.id, binding: ins.target });
            }
            current.add(ins.index);
            current.add(ins.target);
            break;
          case "for-in-step":
            // obj / keys / index 只读后自增写，key 写入命中键。
            for (const binding of [ins.obj, ins.keys, ins.index]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.index);
            current.add(ins.key);
            break;
          case "iterator-step-value":
            // iterator 只读，done 写入缓存值。
            if (!current.has(ins.iterator)) {
              issues.push({ block: b.id, binding: ins.iterator });
            }
            current.add(ins.done);
            break;
          case "iterator-init":
            // 写迭代器槽与 done 槽，不读取已有槽位。
            current.add(ins.iterator);
            current.add(ins.done);
            break;
          case "iterator-close-if-not-done":
            // 先读 done，未完成时读迭代器槽。
            if (!current.has(ins.done)) {
              issues.push({ block: b.id, binding: ins.done });
            }
            if (!current.has(ins.iterator)) {
              issues.push({ block: b.id, binding: ins.iterator });
            }
            break;
          case "add-locals":
          case "sub-locals":
          case "mul-locals":
          case "div-locals":
          case "mod-locals":
            for (const binding of [ins.first, ins.second]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            break;
          case "cmp-branch":
          case "cmp-local-prop-const":
          case "cmp-local-prop-chain-const":
            // 条件跳转同样是一次读取：两侧槽位都必须已定义。
            for (const binding of [ins.first, ins.second]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            break;
          case "cmp-local-const":
            // 槽位-常量条件跳转读取单个槽位。
            if (!current.has(ins.first)) {
              issues.push({ block: b.id, binding: ins.first });
            }
            break;
          case "inc-cmp-local-prop-const":
          case "inc-cmp-local-prop-chain-const":
          case "inc-cmp-local":
            // 自增槽位既读又写，比较基准只读。
            for (const binding of [ins.first, ins.second]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.first);
            break;
          case "copy-local":
            if (!current.has(ins.source)) {
              issues.push({ block: b.id, binding: ins.source });
            }
            current.add(ins.target);
            break;
          case "inc-local":
            // 读改写同一个槽：既要检查「读之前已定义」，也要把槽位标为已定义。
            if (!current.has(ins.binding)) {
              issues.push({ block: b.id, binding: ins.binding });
            }
            current.add(ins.binding);
            break;
          case "accum-local":
            // first 既读又写，second 只读：两侧都必须已定义，再标记 first。
            for (const binding of [ins.first, ins.second]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.first);
            break;
          case "accum-const-local":
            if (!current.has(ins.binding)) {
              issues.push({ block: b.id, binding: ins.binding });
            }
            current.add(ins.binding);
            break;
          case "accum-local-index-local":
            for (const binding of [ins.target, ins.base, ins.index]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.target);
            break;
          case "accum-index-loop-step":
            // target 累加写、index 先读后自增写、base 只读。
            for (const binding of [ins.target, ins.base, ins.index]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.target);
            current.add(ins.index);
            break;
          case "accum-local-loop-step":
            // target 累加写、index 先读后自增写、first / bound 只读。
            for (const binding of [
              ins.target,
              ins.first,
              ins.index,
              ins.bound,
            ]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.target);
            current.add(ins.index);
            break;
          case "accum-local-const-loop-step":
            // target 累加写、index 先读后自增写、first 只读。
            for (const binding of [ins.target, ins.first, ins.index]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.target);
            current.add(ins.index);
            break;
          case "accum-const-loop-step":
          case "accum-local-mul-const-loop-step":
            // target 累加写、index 先读后自增写、bound 只读。
            for (const binding of [ins.target, ins.index, ins.bound]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.target);
            current.add(ins.index);
            break;
          case "loop-plan": {
            if (ins.kind === "program") {
              // 进入计划前必须已定义：索引槽、上界槽（局部 / 基对象）。
              if (!current.has(ins.index)) {
                issues.push({ block: b.id, binding: ins.index });
              }
              if (ins.bound.kind === "local" && !current.has(ins.bound.slot)) {
                issues.push({ block: b.id, binding: ins.bound.slot });
              }
              if (
                (ins.bound.kind === "prop" ||
                  ins.bound.kind === "prop-chain") &&
                !current.has(ins.bound.base)
              ) {
                issues.push({ block: b.id, binding: ins.bound.base });
              }
              checkProgram(b.id, ins.program, current);
              for (const binding of loopPlanWrites(ins)) current.add(binding);
            } else if (ins.kind === "array-for-of-destructure") {
              for (const binding of [ins.arr, ins.index]) {
                if (!current.has(binding))
                  issues.push({ block: b.id, binding });
              }
              const started = new Set<BindingId>(current);
              for (const binding of ins.bindings) started.add(binding);
              checkProgram(b.id, ins.program, started);
              for (const binding of loopPlanWrites(ins)) current.add(binding);
            } else if (ins.kind === "iterator-for-of-destructure") {
              for (const binding of [ins.iterator, ins.next]) {
                if (!current.has(binding))
                  issues.push({ block: b.id, binding });
              }
              const started = new Set<BindingId>(current);
              for (const binding of ins.bindings) started.add(binding);
              checkProgram(b.id, ins.program, started);
              for (const binding of loopPlanWrites(ins)) current.add(binding);
            } else if (ins.kind === "iterator-fast-for-of-destructure") {
              if (!current.has(ins.iterator)) {
                issues.push({ block: b.id, binding: ins.iterator });
              }
              const started = new Set<BindingId>(current);
              for (const binding of ins.bindings) started.add(binding);
              checkProgram(b.id, ins.program, started);
              for (const binding of loopPlanWrites(ins)) current.add(binding);
            } else if (ins.kind === "array-for-of-program") {
              for (const binding of [ins.arr, ins.index]) {
                if (!current.has(binding)) {
                  issues.push({ block: b.id, binding });
                }
              }
              const started = new Set<BindingId>(current);
              started.add(ins.binding);
              checkProgram(b.id, ins.program, started);
              for (const binding of loopPlanWrites(ins)) current.add(binding);
            } else if (ins.kind === "iterator-for-of-program") {
              for (const binding of [ins.iterator, ins.next]) {
                if (!current.has(binding)) {
                  issues.push({ block: b.id, binding });
                }
              }
              const started = new Set<BindingId>(current);
              started.add(ins.binding);
              checkProgram(b.id, ins.program, started);
              for (const binding of loopPlanWrites(ins)) current.add(binding);
            } else if (ins.kind === "iterator-fast-for-of-program") {
              if (!current.has(ins.iterator)) {
                issues.push({ block: b.id, binding: ins.iterator });
              }
              const started = new Set<BindingId>(current);
              started.add(ins.binding);
              checkProgram(b.id, ins.program, started);
              for (const binding of loopPlanWrites(ins)) current.add(binding);
            } else if (ins.kind === "for-in") {
              for (const binding of [ins.obj, ins.keys, ins.index]) {
                if (!current.has(binding))
                  issues.push({ block: b.id, binding });
              }
              const started = new Set<BindingId>(current);
              started.add(ins.key);
              checkProgram(b.id, ins.program, started);
              for (const binding of loopPlanWrites(ins)) current.add(binding);
            } else if (ins.kind === "array-for-of") {
              for (const binding of [ins.arr, ins.index]) {
                if (!current.has(binding))
                  issues.push({ block: b.id, binding });
              }
              current.add(ins.binding);
              if (!current.has(ins.target)) {
                issues.push({ block: b.id, binding: ins.target });
              }
              current.add(ins.index);
              current.add(ins.target);
            } else if (ins.kind === "iterator-for-of") {
              for (const binding of [ins.iterator, ins.next, ins.target]) {
                if (!current.has(binding)) {
                  issues.push({ block: b.id, binding });
                }
              }
              current.add(ins.binding);
              current.add(ins.target);
            } else {
              for (const binding of loopPlanReads(ins)) {
                if (!current.has(binding)) {
                  issues.push({ block: b.id, binding });
                }
              }
              for (const binding of loopPlanWrites(ins)) current.add(binding);
            }
            break;
          }
          case "accum-local-arith-loop-step":
            // target 累加写、index 先读后自增写、first / bound 只读。
            for (const binding of [
              ins.target,
              ins.first,
              ins.index,
              ins.bound,
            ]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.target);
            current.add(ins.index);
            break;
          case "accum-local-mul-const":
            for (const binding of [ins.target, ins.first]) {
              if (!current.has(binding)) issues.push({ block: b.id, binding });
            }
            current.add(ins.target);
            break;
          case "accum-up-local":
            // 上值绑定在闭包创建时已初始化，只有 source（局部）需要检查已定义。
            if (!current.has(ins.source)) {
              issues.push({ block: b.id, binding: ins.source });
            }
            break;
          case "store-local":
          case "store-const-local":
          case "get-property-const-local":
            current.add(ins.binding);
            break;
          case "get-property-local-const-store":
            if (!current.has(ins.source)) {
              issues.push({ block: b.id, binding: ins.source });
            }
            current.add(ins.target);
            break;
          case "init-local-binding":
            // 源槽只读（TDZ 检查），目标槽写入并标为已定义。
            if (!current.has(ins.source)) {
              issues.push({ block: b.id, binding: ins.source });
            }
            current.add(ins.target);
            break;
          case "init-binding":
          case "init-const-binding":
          case "init-undefined-binding":
          case "init-fn-name":
          case "mark-const":
            current.add(ins.binding);
            break;
        }
      }
      const prev = state.get(b.id)!;
      if (
        prev.size !== current.size ||
        [...current].some((id) => !prev.has(id))
      ) {
        state.set(b.id, current);
        changed = true;
      }
    }
  }
  return issues;
}

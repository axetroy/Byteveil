/**
 * IR builder 基类：基本块、指令发射、临时槽与绑定读写的底层原语。
 *
 * 语句 / 表达式 / 类 / 参数模式的降级分别在 statements.ts、expressions.ts、
 * classes.ts、patterns.ts 里实现，按继承链串起来。层次之间是双向的（语句里要
 * 编表达式，表达式里要编嵌套函数体），所以「向上调用」的方法在类末尾声明成
 * abstract：实现层漏写或签名漂移会在编译期报错，而不是运行期 undefined。
 */

import type {
  AnalyzedFunction,
  ClassInfo,
  ParamPattern,
} from "../../analysis/scope.js";
import type { Binding, BindingId } from "../../analysis/binding.js";
import {
  type FunctionLikeNode,
  type Node,
} from "../../frontend/parser/ast-types.js";
import {
  TEMP_BINDING_BASE,
  type BasicBlock,
  type BlockId,
  type IRInstruction,
  type Terminator,
} from "../nodes.js";
import type { PreparedMemberRef, UsingResource } from "./types.js";

export abstract class BuilderBase {
  protected readonly blocks: BasicBlock[] = [];
  protected readonly closed = new Set<BlockId>();
  protected readonly tempBindings: Binding[] = [];
  protected readonly handlerStack: (BlockId | undefined)[] = [];
  /** 处理器块的类型；用于区分 catch 与 finally / 迭代器关闭处理器。 */
  protected readonly handlerKinds = new Map<BlockId, "catch" | "finally">();
  protected readonly breakStack: BlockId[] = [];
  protected readonly continueStack: BlockId[] = [];
  /** 从内到外的 using 作用域（各块直接 containing 的 using 资源）。 */
  protected readonly usingScopeStack: UsingResource[][] = [];
  protected current: BasicBlock;
  protected nextSlot: number;
  protected tempCount = 0;
  /** 从内到外的 finally 块（用于 return/break/continue 时依次执行）。 */
  protected readonly finallyStack: {
    thunk: () => void;
    breakDepth: number;
    continueDepth: number;
    /** finally 体内异常应去往的外层处理器。 */
    handler?: BlockId;
  }[] = [];
  /** 当前正在内联的 finally 体（其中 return 只执行外层 finally，避免无限递归）。 */
  protected currentFinally: (() => void) | undefined;
  /** 标签目标栈：标签名 → { break, continue? }。 */
  protected readonly labelStack: {
    name: string;
    break: BlockId;
    continue?: BlockId;
  }[] = [];

  protected prologueInstructionCount = 0;
  /**
   * NamedEvaluation 为下一个匿名类表达式推断出的名字。
   *
   * 匿名类的 name 必须在静态字段 / 静态块求值之前就位（规范在 MakeClassConstructor
   * 之后、静态元素之前 SetFunctionName），而赋值 / 声明处的命名发生在类求值之后，
   * 因此把推断名提前带给 compileClass。
   */
  protected classNameInfer?: string;
  /**
   * 绑定 → 引用节点列表的惰性索引，范围覆盖当前 analyzed 函数及其所有嵌套函数。
   * 判断函数声明是否被引用时，原本每个声明都要全树扫一遍 references（O(F×R)）；
   * 这里一次建索引，之后每次只查该绑定自己的引用列表。
   */
  private referenceIndex?: Map<BindingId, Node[]>;

  protected getReferenceIndex(): Map<BindingId, Node[]> {
    if (this.referenceIndex) return this.referenceIndex;
    const index = new Map<BindingId, Node[]>();
    const stack: AnalyzedFunction[] = [this.analyzed];
    while (stack.length > 0) {
      const analyzed = stack.pop()!;
      for (const [refNode, resolved] of analyzed.references) {
        if (resolved === null) continue;
        const list = index.get(resolved.binding);
        if (list) list.push(refNode);
        else index.set(resolved.binding, [refNode]);
      }
      for (const child of analyzed.children) stack.push(child);
    }
    this.referenceIndex = index;
    return index;
  }

  /** 数组解构元素提前求值的成员引用：pattern → 已求值的 obj / key / value 槽。 */
  protected readonly preparedMemberRefs = new Map<
    ParamPattern,
    PreparedMemberRef
  >();

  constructor(
    protected readonly analyzed: AnalyzedFunction,
    protected readonly fn: FunctionLikeNode,
    /**
     * 目标函数树之外、但同属宿主作用域的声明名（模块顶层绑定）。
     *
     * 只用于还原「裸标识符 delete」的返回值：原生会解析到那个绑定，[[Delete]]
     * 返回 false；而这些名字在 VM 侧并不存在于 globalThis 上，按属性删除会得到
     * 相反的 true。
     */
    protected readonly hostBindings?: ReadonlySet<string>,
  ) {
    this.nextSlot = analyzed.params.length + analyzed.locals.length;
    this.current = this.newBlock();
  }

  // —— 基本块管理 ——
  newBlock(): BasicBlock {
    // 继承当前块的处理器：受保护区域（如解构的 IteratorClose）内新建的
    // 块都应归属同一处理器；未显式设置时沿用异常处理器栈顶。
    const inherited = this.current
      ? this.current.handler
      : this.currentHandler();
    const block: BasicBlock = {
      id: this.blocks.length,
      instructions: [],
      terminator: { op: "unreachable" },
      handler: inherited,
      handlerKind:
        inherited === undefined
          ? undefined
          : (this.handlerKinds.get(inherited) ?? "catch"),
      // 完成信号（生成器 return）要沿块边界继续寻找 finally 清理处理器，
      // 因此受保护区域内新建的块继承当前 finallyHandler。
      finallyHandler: this.current?.finallyHandler,
    };
    this.blocks.push(block);
    return block;
  }

  currentHandler(): BlockId | undefined {
    return this.handlerStack[this.handlerStack.length - 1];
  }

  /** 把块标记为清理处理器（finally / 迭代器关闭），完成信号也会进入它。 */
  markFinallyHandler(id: BlockId): void {
    this.handlerKinds.set(id, "finally");
  }

  /**
   * 开启异常受保护区域。
   *
   * 当前块可能已经含有受保护语句之前的指令：直接给它挂 handler 会把这些
   * 指令也纳入捕获范围（例如 `try` 之前未声明全局的读取会被 catch 吞掉）。
   * 因此块内已有指令时先切到新块，保证 handler 只覆盖受保护部分。
   */
  beginProtectedBlock(handlerId: BlockId): void {
    if (this.current.instructions.length > 0) {
      const protectedBlock = this.newBlock();
      this.terminate({ op: "jump", target: protectedBlock.id });
      this.start(protectedBlock.id);
    }
    // 内层 try 覆盖当前块的异常处理器时，若外层处理器是 finally 清理块，
    // 必须保留为 finallyHandler：普通异常仍走内层 catch，完成信号则跳过
    // catch 直达外层 finally。
    const previous = this.current.handler;
    if (
      previous !== undefined &&
      this.current.finallyHandler === undefined &&
      (this.handlerKinds.get(previous) ?? "catch") === "finally"
    ) {
      this.current.finallyHandler = previous;
    }
    this.setHandler(this.current, handlerId);
  }

  /** 设置块的异常处理器，并同步记录处理器类型。 */
  setHandler(block: BasicBlock, handler: BlockId | undefined): void {
    block.handler = handler;
    block.handlerKind =
      handler === undefined
        ? undefined
        : (this.handlerKinds.get(handler) ?? "catch");
  }

  findLabel(
    name: string,
  ): { name: string; break: BlockId; continue?: BlockId } | undefined {
    for (let i = this.labelStack.length - 1; i >= 0; i--) {
      if (this.labelStack[i]!.name === name) return this.labelStack[i];
    }
    return undefined;
  }

  start(id: BlockId): void {
    this.current = this.blocks[id]!;
  }

  emit(instruction: IRInstruction): void {
    if (this.closed.has(this.current.id)) {
      throw new Error(
        "IR build error: appending instruction to a terminated block",
      );
    }
    this.current.instructions.push(instruction);
  }

  terminate(terminator: Terminator): void {
    if (this.closed.has(this.current.id)) {
      throw new Error("IR build error: block terminated twice");
    }
    this.current.terminator = terminator;
    this.closed.add(this.current.id);
  }

  isClosed(id: BlockId): boolean {
    return this.closed.has(id);
  }

  newTemp(): BindingId {
    // 临时绑定 ID 需跨函数唯一（全局 slot 映射按 BindingId 归并）。
    const id =
      TEMP_BINDING_BASE + this.analyzed.id * 0x10000 + this.tempCount++;
    this.tempBindings.push({
      id,
      name: `@tmp${this.tempCount}`,
      kind: "let",
      scopeId: -1,
      functionId: this.analyzed.id,
      slot: this.nextSlot++,
      captured: false,
      referenced: false,
    });
    return id;
  }

  /** 全局代码模式下，该绑定对应的全局属性名；普通绑定返回 undefined。 */
  globalSyncName(binding: BindingId): string | undefined {
    return this.analyzed.globalBindings.get(binding);
  }

  // —— 绑定读写（按深度选择本/祖先环境）——
  loadBinding(binding: BindingId, depth: number): void {
    // 全局代码模式的 var / 函数绑定就是全局对象属性本身：读取必须走属性，
    // 否则 `this.x = 1; var x; ` 之后标识符会读到环境 Cell 里的 undefined。
    const globalName = this.globalSyncName(binding);
    if (globalName !== undefined) {
      this.emit({ op: "load-global", name: globalName });
      return;
    }
    if (depth === 0) this.emit({ op: "load-local", binding });
    else this.emit({ op: "load-up", depth, binding });
  }

  storeBinding(binding: BindingId, depth: number, isDeclaration = false): void {
    // 全局代码模式的 var / 函数绑定：每次写入都同步到全局对象属性。
    // 写入前复制一份值，供同步写入使用（store-local 会消费栈顶）。
    const globalName = this.globalSyncName(binding);
    if (globalName !== undefined) this.emit({ op: "dup" });
    if (isDeclaration && depth === 0) {
      // 声明初始化：清除 TDZ，即使绑定处于未初始化状态也允许写入。
      this.emit({ op: "init-binding", binding });
      if (globalName === undefined) return;
      this.emit({ op: "set-global-var", name: globalName });
      return;
    }
    // 全局代码模式的绑定在嵌套函数中通过全局词法通道读写，
    // 不经由 upvalue 环境（顶层 env 无父），避免 depth 越界。
    if (globalName !== undefined && depth > 0) {
      this.emit({ op: "set-global-var", name: globalName });
      return;
    }
    if (depth === 0) this.emit({ op: "store-local", binding });
    else this.emit({ op: "store-up", depth, binding });
    if (globalName !== undefined) {
      this.emit({ op: "set-global-var", name: globalName });
    }
  }

  /**
   * 依次内联执行 finally 栈（从内到外，跳过当前正在内联的 finally），
   * 返回是否已终止（finally 内 throw/return）。
   */
  runFinallyStack(): boolean {
    const stack = this.finallyStack;
    const curIdx =
      this.currentFinally !== undefined
        ? stack.findIndex((f) => f.thunk === this.currentFinally)
        : -1;
    const start = curIdx >= 0 ? curIdx - 1 : stack.length - 1;
    for (let i = start; i >= 0; i--) {
      this.inlineFinally(stack[i]!.thunk);
      if (this.isClosed(this.current.id)) return true;
    }
    return false;
  }

  /**
   * 执行外层 finally 后跳转（break / continue 用）。
   * 仅执行被本次 break/continue 退出的 finally（目标在该 finally 之外）。
   */
  compileJump(target: BlockId, isBreak: boolean): void {
    const stack = this.finallyStack;
    const curIdx =
      this.currentFinally !== undefined
        ? stack.findIndex((f) => f.thunk === this.currentFinally)
        : -1;
    // depth 必须是“跳转目标”在循环栈中的索引，而不是当前栈长度：
    // 标签跳转到外层循环（如 continue L）时，目标索引更小，应触发内层 finally。
    const targetStack = isBreak ? this.breakStack : this.continueStack;
    const depth = targetStack.indexOf(target);
    for (let i = stack.length - 1; i >= 0; i--) {
      if (i === curIdx) continue; // 跳过当前正在内联的 finally
      const f = stack[i]!;
      const limit = isBreak ? f.breakDepth : f.continueDepth;
      // -1 表示目标不在栈中（非循环标签 / 外层），需执行所有 finally。
      if (depth >= limit) continue; // 目标在该 finally 内部，不触发
      this.inlineFinally(f.thunk);
      if (this.isClosed(this.current.id)) return;
    }
    if (!this.isClosed(this.current.id)) {
      // break / continue 退出 using 作用域时，释放阶段积累的异常必须在跳转前抛出。
      this.emit({ op: "check-dispose-error" });
      if (!this.isClosed(this.current.id))
        this.terminate({ op: "jump", target });
    }
  }

  /** 内联执行 finally 体（其中 return 覆盖未决完成，throw 允许）。 */
  inlineFinally(thunk: () => void, handler?: BlockId | null): void {
    const prev = this.currentFinally;
    this.currentFinally = thunk;
    // finally 体内的 throw 不能回到本 try 的 rethrow 处理器（否则 finally
    // 会被执行两次）。把 finally 体放进独立块，并使用外层处理器。
    // 显式传 null 表示“外层没有处理器”，不能回退到当前 try 的处理器。
    const entry = this.finallyStack.find((f) => f.thunk === thunk);
    const cleanupBlock = this.newBlock();
    const effective =
      handler !== undefined
        ? handler
        : entry !== undefined
          ? entry.handler
          : this.current.handler;
    this.setHandler(cleanupBlock, effective ?? undefined);
    this.terminate({ op: "jump", target: cleanupBlock.id });
    this.start(cleanupBlock.id);
    thunk();
    this.currentFinally = prev;
  }

  // —— 跨层契约：实现在继承链上层 ——

  abstract compileExpression(node: Node | undefined): void;
  abstract compileNamedExpression(node: Node, name: string | undefined): void;
  abstract emitThrowExpression(message: string, errorName?: string): void;
  abstract emitWriteGlobal(name: string): void;
  abstract compileClass(node: Node, binding?: BindingId, depth?: number): void;
  abstract emitPrivateBrandCheck(
    isStatic: boolean | undefined,
    fromOuter?: boolean,
  ): void;
  abstract privMethodKey(privId: number): string;
  abstract resolvePriv(name: string): ClassInfo["privates"][number];
  abstract compileFunctionExpression(node: Node): number;
}

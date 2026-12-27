/**
 * 语句降级：块、声明、控制流、异常、循环、using 释放。
 *
 * 控制流的每条边都要显式接线（jump / branch / handler），块的闭合由
 * isClosed 判定；历史缺陷大多是「新开块后忘了把当前块接回汇合点」。
 */

import { asNode, field, type Node } from "../../frontend/parser/ast-types.js";
import { asStatement, assertNever } from "../../frontend/ast/nodes.js";
import { type BasicBlock, type BlockId } from "../nodes.js";
import { ClassBuilder } from "./classes.js";
import type { UsingResource } from "./types.js";
import { isAnonymousFunctionLike } from "./helpers.js";

/** 取 switch case 的安全整数字面量（其他形态回退线性比较链）。 */
function switchIntLiteral(test: Node | undefined): number | undefined {
  if (!test || test.type !== "Literal") return undefined;
  if (field(test, "regex") !== undefined) return undefined;
  const v = field(test, "value");
  return typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
}

/** 连续唯一整数 case 编译为跳转表；否则返回 undefined 走线性比较。 */
function switchIntTable(
  testCases: readonly {
    readonly caseIndex: number;
    readonly test: Node | undefined;
  }[],
  caseBlocks: readonly BasicBlock[],
  defaultTarget: BlockId,
): { min: number; targets: BlockId[]; defaultTarget: BlockId } | undefined {
  if (testCases.length < 3 || testCases.length > 256) return undefined;
  const values: number[] = [];
  for (const tc of testCases) {
    const v = switchIntLiteral(tc.test);
    if (v === undefined) return undefined;
    values.push(v);
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  // max - min === length - 1 同时保证连续且无重复（每个值占据唯一槽位）。
  if (max - min !== values.length - 1) return undefined;
  const targets = new Array<BlockId>(values.length);
  for (let i = 0; i < values.length; i++) {
    targets[values[i]! - min] = caseBlocks[testCases[i]!.caseIndex]!.id;
  }
  return { min, targets, defaultTarget };
}

export abstract class StatementBuilder extends ClassBuilder {
  /** 判断节点是否为 using / await using 声明。 */
  isUsingDeclaration(node: Node): boolean {
    if (node.type !== "VariableDeclaration") return false;
    const kind = String(field(node, "kind"));
    return kind === "using" || kind === "await using";
  }

  /**
   * 编译一个块：若块内直接包含 using 声明，则建立隐式 try/finally 作用域，
   * 在块正常结束 / 异常 / return 时逆序释放资源；否则按普通语句序列编译。
   */
  compileBlock(statements: unknown): void {
    if (!Array.isArray(statements)) return;
    // 每次进入块都会创建新的词法环境：块内直接声明的 let / const / using /
    // class 重新回到未初始化状态（循环体下一轮读取旧值必须抛 ReferenceError）。
    this.emitBlockTdz(statements);
    const hasUsing = statements.some((statement) => {
      const node = asNode(statement);
      return node !== undefined && this.isUsingDeclaration(node);
    });
    if (hasUsing) this.compileUsingScope(statements);
    else this.compileStatements(statements);
  }

  /** 以隐式 try/finally 编译 using 作用域（释放逻辑放在 finally 路径）。 */
  compileUsingScope(statements: unknown[]): void {
    this.compileUsingScopeBody(() => this.compileStatements(statements));
  }

  /** 用隐式 try/finally 包裹任意语句体，供块与 for 头部 using 复用。 */
  compileUsingScopeBody(bodyThunk: () => void): void {
    const rethrowBlock = this.newBlock();
    this.markFinallyHandler(rethrowBlock.id);
    const endBlock = this.newBlock();
    const resources: UsingResource[] = [];
    this.usingScopeStack.push(resources);

    const disposeThunk = () => this.compileDisposals(resources);

    // try 体：异常处理器指向 rethrow 块（释放后重抛）。
    this.beginProtectedBlock(rethrowBlock.id);
    this.handlerStack.push(rethrowBlock.id);
    this.finallyStack.push({
      thunk: disposeThunk,
      breakDepth: this.breakStack.length,
      continueDepth: this.continueStack.length,
      handler: rethrowBlock.handler,
    });
    bodyThunk();
    this.finallyStack.pop();
    this.handlerStack.pop();
    this.usingScopeStack.pop();

    // 正常完成：逆序释放后跳到 end。
    if (!this.isClosed(this.current.id)) {
      this.inlineFinally(disposeThunk, rethrowBlock.handler ?? null);
      // 释放阶段若捕获到异常（保存在 frame.disposeError），此处抛出，
      // 由外层 catch 处理器合并为 SuppressedError 或原样重抛。
      this.emit({ op: "check-dispose-error" });
      if (!this.isClosed(this.current.id))
        this.terminate({ op: "jump", target: endBlock.id });
    }

    // 异常路径：暂存异常值，释放后重新抛出。
    this.start(rethrowBlock.id);
    if (!this.isClosed(this.current.id)) {
      const tmp = this.newTemp();
      this.emit({ op: "store-local", binding: tmp });
      this.inlineFinally(disposeThunk, rethrowBlock.handler ?? null);
      if (!this.isClosed(this.current.id))
        this.emit({ op: "load-local", binding: tmp });
    }
    if (!this.isClosed(this.current.id)) this.terminate({ op: "throw" });

    this.start(endBlock.id);
  }

  /** 逆序释放当前 using 作用域内的资源。 */
  compileDisposals(resources: UsingResource[]): void {
    for (let i = resources.length - 1; i >= 0; i--) {
      const resource = resources[i]!;
      // 栈序 [resource, method]：DISPOSE 先弹 method 再弹 resource。
      // 初始化失败的资源尚未记录释放方法，用可选读取避免清理阶段抛 ReferenceError。
      this.emit({ op: "load-local-optional", binding: resource.resource });
      this.emit({ op: "load-local-optional", binding: resource.method });
      this.emit({ op: "dispose", isAsync: resource.isAsync });
    }
  }

  compileStatements(statements: unknown): void {
    if (!Array.isArray(statements)) return;
    // 提升函数声明：先生成闭包并绑定，保证声明前可调用。
    for (const statement of statements) {
      const node = asNode(statement);
      if (node?.type === "FunctionDeclaration")
        this.compileFunctionDeclaration(node);
    }
    for (const statement of statements) {
      // 块已终结（如 break/return/throw）后，后续语句不可达，停止编译。
      if (this.isClosed(this.current.id)) break;
      const node = asNode(statement);
      if (node?.type === "FunctionDeclaration") continue; // 已提升
      if (node) this.compileStatement(node);
    }
  }

  /**
   * 函数体顶层的函数声明若从未被引用（读取、赋值、typeof、闭包捕获都算引用），
   * 闭包创建与名称绑定都不可观察，可跳过创建以剪掉整棵死函数树。
   *
   * 全局代码模式下声明是全局对象属性，块级函数声明（let 绑定）涉及 TDZ /
   * Annex B 语义，均保守保留。
   */
  private isUnreferencedFunctionDeclaration(node: Node): boolean {
    const idNode = asNode(field(node, "id"));
    if (!idNode) return false;
    const ref = this.analyzed.references.get(idNode);
    if (!ref) return false;
    const binding = this.analyzed.bindings.get(ref.binding);
    if (!binding) return false;
    if (
      binding.kind !== "function" ||
      binding.globalCode === true ||
      binding.captured
    ) {
      return false;
    }
    // 引用可能出现在本函数或任意嵌套函数里：只要存在声明标识符以外的引用就
    // 保留。赋值目标也会登记 references（虽然不算读取），因此 `g += 1` 之类的
    // 复合赋值同样不会被误判为无引用。引用索引覆盖整棵分析树，按绑定直接取
    // 候选列表，避免对每个声明都全树扫描。
    const refs = this.getReferenceIndex().get(binding.id);
    if (refs) {
      for (const refNode of refs) {
        if (refNode !== idNode) return false;
      }
    }
    return true;
  }

  /**
   * 编译函数声明：生成闭包并绑定到其名（供提升）。
   * eval 声明的函数在模块函数表中是匿名的（避免未声明标识符按名字解析到它），
   * 因此这里需要用 set-function-name 补回源码中的名字。
   */
  compileFunctionDeclaration(node: Node, restoreName = false): void {
    const child = this.analyzed.childByNode.get(node);
    if (!child)
      throw new Error("IR build error: missing nested function analysis");
    if (this.isUnreferencedFunctionDeclaration(node)) return;
    const idNode = asNode(field(node, "id"));
    const ref = idNode ? this.analyzed.references.get(idNode) : undefined;
    if (!ref)
      throw new Error("IR build error: function declaration missing binding");
    this.emit({ op: "make-closure", function: child.id });
    if (restoreName && idNode)
      this.emitSetFunctionName(String(field(idNode, "name")));
    this.storeBinding(ref.binding, ref.depth, true);
  }

  /** 编译函数表达式（FunctionExpression / ArrowFunctionExpression），返回函数 ID。 */
  override compileFunctionExpression(node: Node): number {
    const child = this.analyzed.childByNode.get(node);
    if (!child)
      throw new Error("IR build error: missing nested function analysis");
    return child.id;
  }

  compileStatement(node: Node): void {
    // 解析器边界已由 `assertSupportedAst` 校验过节点类型，这里的收窄是安全的：
    // 它换来的是 `switch` 内的真类型（字段名由编译器检查）与 `default` 的 `never`。
    const stmt = asStatement(node);
    switch (stmt.type) {
      case "BlockStatement":
        this.compileBlock(stmt.body);
        return;

      case "VariableDeclaration": {
        const { declarations, kind } = stmt;
        const isAwaitUsing = kind === "await using";
        const isUsing = kind === "using" || isAwaitUsing;

        if (
          isUsing &&
          !isAwaitUsing &&
          this.isEliminableUsingDeclaration(stmt)
        ) {
          // 空 dispose 且绑定未被引用的 using：守卫通过时整个资源对象构造与
          // 释放调用都可跳过，仅需保持资源临时槽在快路径上不残留旧值。
          // 守卫失败（全局 Symbol 被改写 / 自定义全局等）时走原 using 路径。
          const declarator = declarations[0]!;
          const resourceTemp = this.newTemp();
          const methodTemp = this.newTemp();
          const scope = this.usingScopeStack[this.usingScopeStack.length - 1];
          scope?.push({
            resource: resourceTemp,
            method: methodTemp,
            isAsync: false,
          });
          const fastBlock = this.newBlock();
          const slowBlock = this.newBlock();
          const mergeBlock = this.newBlock();
          this.emit({ op: "is-intrinsic-symbol-dispose" });
          this.terminate({
            op: "branch",
            then: fastBlock.id,
            else: slowBlock.id,
          });

          this.start(fastBlock.id);
          // DISPOSE 以 method 槽为 undefined 判定跳过，无需清理资源槽。
          this.emit({ op: "push-undefined" });
          this.emit({ op: "store-local", binding: methodTemp });
          this.terminate({ op: "jump", target: mergeBlock.id });

          this.start(slowBlock.id);
          this.compileNamedExpression(declarator.init!, undefined);
          this.emit({ op: "store-local", binding: resourceTemp });
          this.emit({ op: "load-local", binding: resourceTemp });
          this.emit({ op: "using", isAsync: false });
          this.emit({ op: "store-local", binding: methodTemp });
          this.terminate({ op: "jump", target: mergeBlock.id });

          this.start(mergeBlock.id);
          return;
        }

        for (const declarator of declarations) {
          const idNode = declarator.id;
          const init = declarator.init;

          if (isUsing) {
            // using / await using：求值资源 → 暂存 → 取释放方法 → 绑定变量，
            // 并登记到当前 using 作用域，块结束时逆序释放。
            // using 声明的匿名函数 / 类表达式按绑定名推断 name。
            if (init) {
              const usingName =
                idNode.type === "Identifier" && isAnonymousFunctionLike(init)
                  ? idNode.name
                  : undefined;
              this.compileNamedExpression(init, usingName);
            } else {
              this.emit({ op: "push-undefined" });
            }
            const resourceTemp = this.newTemp();
            this.emit({ op: "store-local", binding: resourceTemp });
            this.emit({ op: "load-local", binding: resourceTemp });
            this.emit({ op: "using", isAsync: isAwaitUsing });
            const methodTemp = this.newTemp();
            this.emit({ op: "store-local", binding: methodTemp });
            const ref = this.analyzed.references.get(idNode);
            if (ref) {
              this.emit({ op: "load-local", binding: resourceTemp });
              this.storeBinding(ref.binding, ref.depth, true);
              // using 绑定不可重新赋值；运行时写入抛 TypeError。
              this.emit({ op: "mark-const", binding: ref.binding });
            }
            const scope = this.usingScopeStack[this.usingScopeStack.length - 1];
            scope?.push({
              resource: resourceTemp,
              method: methodTemp,
              isAsync: isAwaitUsing,
            });
            continue;
          }

          // 普通变量声明（var / let / const）。
          const initNode = declarator.init;
          if (initNode) {
            const initName =
              idNode.type === "Identifier" && isAnonymousFunctionLike(initNode)
                ? idNode.name
                : undefined;
            this.compileNamedExpression(initNode, initName);
          } else if (kind === "var") {
            // var 已提升；无初始化器的 var 声明不产生赋值（不会覆盖已有值）。
            continue;
          } else {
            this.emit({ op: "push-undefined" });
          }

          const pattern = this.analyzed.declarationPatterns.get(idNode);
          if (pattern) {
            this.initPattern(pattern, true);
            continue;
          }

          const ref = this.analyzed.references.get(idNode);
          if (!ref)
            throw new Error("IR build error: declaration missing binding");
          this.storeBinding(ref.binding, 0, true);
        }
        return;
      }

      case "FunctionDeclaration":
        this.compileFunctionDeclaration(stmt);
        return;

      case "ClassDeclaration": {
        const idNode = stmt.id;
        const ref = idNode ? this.analyzed.references.get(idNode) : undefined;
        if (!ref)
          throw new Error("IR build error: class declaration missing binding");
        // 先写入类绑定，使静态字段初始化器能引用类名。
        this.compileClass(stmt, ref.binding, ref.depth);
        this.storeBinding(ref.binding, ref.depth, true);
        return;
      }

      case "ReturnStatement": {
        const argument = stmt.argument;
        if (argument) {
          this.compileExpression(argument);
          // async 函数的 return 表达式隐含 Await（规范 13.10.1）：thenable 在
          // 返回前被展开，且 tick 顺序可观察。`return;` 不经过这条路径。
          if (this.analyzed.async) this.emit({ op: "await" });
        } else {
          this.emit({ op: "push-undefined" });
        }
        this.compileReturn();
        return;
      }

      case "ThrowStatement":
        this.compileExpression(stmt.argument);
        this.terminate({ op: "throw" });
        return;

      case "TryStatement":
        this.compileTry(stmt);
        return;

      case "ExpressionStatement":
        this.compileExpression(stmt.expression);
        this.emit({ op: "pop" });
        return;

      case "IfStatement":
        this.compileIf(stmt);
        return;

      case "WhileStatement":
        this.compileWhile(stmt);
        return;

      case "ForStatement":
        this.compileFor(stmt);
        return;

      case "LabeledStatement": {
        const labelName = stmt.label.name;
        const body = stmt.body;
        if (body.type === "WhileStatement") {
          this.compileWhile(body, labelName);
          return;
        }
        if (body.type === "DoWhileStatement") {
          this.compileDoWhile(body, labelName);
          return;
        }
        if (body.type === "ForStatement") {
          this.compileFor(body, labelName);
          return;
        }
        // 非循环标签：break 目标为语句之后的块。
        const breakBlock = this.newBlock();
        this.labelStack.push({ name: labelName, break: breakBlock.id });
        this.compileStatement(body);
        this.labelStack.pop();
        if (!this.isClosed(this.current.id))
          this.terminate({ op: "jump", target: breakBlock.id });
        this.start(breakBlock.id);
        return;
      }

      case "BreakStatement": {
        const labelNode = stmt.label;
        if (labelNode) {
          const name = labelNode.name;
          const entry = this.findLabel(name);
          if (!entry)
            throw new Error(`IR build error: undefined label ${name}`);
          this.compileJump(entry.break, true);
          return;
        }
        if (this.breakStack.length === 0) {
          throw new Error("IR build error: break outside loop or switch");
        }
        this.compileJump(this.breakStack[this.breakStack.length - 1]!, true);
        return;
      }

      case "ContinueStatement": {
        const labelNode = stmt.label;
        if (labelNode) {
          const name = labelNode.name;
          const entry = this.findLabel(name);
          if (!entry || entry.continue === undefined) {
            throw new Error(
              `IR build error: label ${name} is not a continueable loop`,
            );
          }
          this.compileJump(entry.continue, false);
          return;
        }
        if (this.continueStack.length === 0) {
          throw new Error("IR build error: continue outside loop");
        }
        this.compileJump(
          this.continueStack[this.continueStack.length - 1]!,
          false,
        );
        return;
      }

      case "SwitchStatement":
        this.compileSwitch(stmt);
        return;

      case "DebuggerStatement":
        return;

      case "ForInStatement":
        this.compileForIn(stmt);
        return;

      case "ForOfStatement":
        this.compileForOf(stmt);
        return;

      case "DoWhileStatement":
        this.compileDoWhile(stmt);
        return;

      case "EmptyStatement":
        return;

      default:
        // 联合成员全部覆盖时 `stmt` 退化为 `never`：新增语句类型若忘了处理，
        // 这里会先编译失败，而不是运行时抛 `unsupported statement`。
        return assertNever(stmt, "statement");
    }
  }

  compileTry(node: Node): void {
    const handlerNode = asNode(field(node, "handler")); // CatchClause
    const finalizer = asNode(field(node, "finalizer")); // BlockStatement
    const hasCatch = !!handlerNode;
    const hasFinally = !!finalizer;

    const blockNode = asNode(field(node, "block"))!;
    if (!hasCatch && !hasFinally) {
      this.compileStatement(blockNode); // 无 catch/finally：等价于普通块
      return;
    }

    // finally 体封装为 thunk，便于 finally 栈统一处理（含 using 作用域释放）。
    const finallyThunk = hasFinally
      ? () => {
          this.compileStatement(finalizer!);
        }
      : undefined;

    // 先创建 catch / rethrow / end 块（此时 handler 栈仍为外层，正确继承外层处理器）。
    const catchBlock = hasCatch ? this.newBlock() : undefined;
    const rethrowBlock = this.newBlock();
    this.markFinallyHandler(rethrowBlock.id);
    const endBlock = this.newBlock();
    const handlerId = hasCatch ? catchBlock!.id : rethrowBlock.id;

    // try 体：起始块标记为 handler，并在编译期间压栈（嵌套块自动继承）。
    // 切块保证 try 之前的语句不落入本处理器范围。
    this.beginProtectedBlock(handlerId);
    if (hasCatch && hasFinally) {
      // catch 块只接普通异常；完成信号（如生成器 return）需直达 rethrow 清理块。
      this.current.finallyHandler = rethrowBlock.id;
    }
    this.handlerStack.push(handlerId);
    if (finallyThunk)
      this.finallyStack.push({
        thunk: finallyThunk,
        breakDepth: this.breakStack.length,
        continueDepth: this.continueStack.length,
        handler: rethrowBlock.handler,
      });
    this.compileStatement(blockNode);
    if (finallyThunk) this.finallyStack.pop();
    this.handlerStack.pop();

    // 正常完成：运行 finally 后跳到 end。
    if (!this.isClosed(this.current.id)) {
      if (finallyThunk)
        this.inlineFinally(finallyThunk, rethrowBlock.handler ?? null);
      if (!this.isClosed(this.current.id))
        this.terminate({ op: "jump", target: endBlock.id });
    }

    // catch 块：入口栈顶为异常值；catch 体内异常也要经过 finally。
    if (catchBlock && handlerNode) {
      this.start(catchBlock.id);
      this.setHandler(catchBlock, rethrowBlock.id);
      this.handlerStack.push(rethrowBlock.id);
      if (finallyThunk)
        this.finallyStack.push({
          thunk: finallyThunk,
          breakDepth: this.breakStack.length,
          continueDepth: this.continueStack.length,
          handler: rethrowBlock.handler,
        });
      const param = asNode(field(handlerNode, "param"));
      const pattern = param
        ? this.analyzed.declarationPatterns.get(param)
        : undefined;
      if (pattern) {
        // catch (模式)：用入口异常值执行模式初始化，初始化本身抛错时由
        // rethrow 处理器（catchBlock.handler）接管，符合规范。
        this.initPattern(pattern, true);
      } else {
        const ref = param ? this.analyzed.references.get(param) : undefined;
        if (ref) this.storeBinding(ref.binding, ref.depth, true);
        else this.emit({ op: "pop" });
      }
      const body = asNode(field(handlerNode, "body"));
      if (body) this.compileStatement(body);
      if (finallyThunk) this.finallyStack.pop();
      this.handlerStack.pop();
      if (!this.isClosed(this.current.id)) {
        if (finallyThunk)
          this.inlineFinally(finallyThunk, rethrowBlock.handler ?? null);
        if (!this.isClosed(this.current.id))
          this.terminate({ op: "jump", target: endBlock.id });
      }
    }

    // rethrow 块：入口栈顶为异常值；运行 finally 后重新抛出。
    this.start(rethrowBlock.id);
    if (finallyThunk) {
      const tmp = this.newTemp();
      this.emit({ op: "store-local", binding: tmp });
      this.inlineFinally(finallyThunk, rethrowBlock.handler ?? null);
      if (!this.isClosed(this.current.id))
        this.emit({ op: "load-local", binding: tmp });
    }
    if (!this.isClosed(this.current.id)) this.terminate({ op: "throw" });

    this.start(endBlock.id);
  }

  /** 编译 return：若有外层 finally，则依次执行 finally 后再返回。 */
  compileReturn(): void {
    if (this.finallyStack.length === 0) {
      this.terminate({ op: "return" });
      return;
    }
    // 暂存返回值，依次执行从内到外的 finally，再取回返回值。
    const tmp = this.newTemp();
    this.emit({ op: "store-local", binding: tmp });
    if (this.runFinallyStack()) return; // finally 内 throw/return，return 被中止
    this.emit({ op: "load-local", binding: tmp });
    this.terminate({ op: "return" });
  }

  compileIf(node: Node): void {
    this.compileExpression(asNode(field(node, "test"))!);
    const thenBlock = this.newBlock();
    const elseBlock = this.newBlock();
    const mergeBlock = this.newBlock();
    this.terminate({ op: "branch", then: thenBlock.id, else: elseBlock.id });

    this.start(thenBlock.id);
    this.compileStatement(asNode(field(node, "consequent"))!);
    // 判断依据是「当前块」而非分支入口块：分支体内部可能再开新块（解构、
    // 循环、嵌套 if 都会），此时控制流终点是内层块，入口块早已被 branch 闭合。
    if (!this.isClosed(this.current.id))
      this.terminate({ op: "jump", target: mergeBlock.id });

    this.start(elseBlock.id);
    const alternate = asNode(field(node, "alternate"));
    if (alternate) this.compileStatement(alternate);
    if (!this.isClosed(this.current.id))
      this.terminate({ op: "jump", target: mergeBlock.id });

    this.start(mergeBlock.id);
  }

  compileWhile(node: Node, label?: string): void {
    const testBlock = this.newBlock();
    const bodyBlock = this.newBlock();
    const exitBlock = this.newBlock();
    this.terminate({ op: "jump", target: testBlock.id });

    this.start(testBlock.id);
    this.compileExpression(asNode(field(node, "test"))!);
    this.terminate({ op: "branch", then: bodyBlock.id, else: exitBlock.id });

    this.start(bodyBlock.id);
    // 循环体块内的 let/const 若被闭包捕获，每轮迭代换新 Cell（块作用域语义）。
    const bodyNodeWhile = asNode(field(node, "body"));
    if (bodyNodeWhile)
      this.emitFreshBindings(this.blockFreshBindings(bodyNodeWhile));
    this.breakStack.push(exitBlock.id);
    this.continueStack.push(testBlock.id);
    if (label)
      this.labelStack.push({
        name: label,
        break: exitBlock.id,
        continue: testBlock.id,
      });
    this.compileStatement(asNode(field(node, "body"))!);
    this.breakStack.pop();
    this.continueStack.pop();
    if (label) this.labelStack.pop();
    if (!this.isClosed(this.current.id))
      this.terminate({ op: "jump", target: testBlock.id });

    this.start(exitBlock.id);
  }

  compileDoWhile(node: Node, label?: string): void {
    // do { body } while (test);  —— 先执行一次再判断。
    const bodyBlock = this.newBlock();
    const testBlock = this.newBlock();
    const exitBlock = this.newBlock();
    this.terminate({ op: "jump", target: bodyBlock.id });

    this.start(bodyBlock.id);
    // 同 while：块内被捕获的 let/const 每轮换新 Cell。
    const bodyNodeDoWhile = asNode(field(node, "body"));
    if (bodyNodeDoWhile)
      this.emitFreshBindings(this.blockFreshBindings(bodyNodeDoWhile));
    this.breakStack.push(exitBlock.id);
    this.continueStack.push(testBlock.id);
    if (label)
      this.labelStack.push({
        name: label,
        break: exitBlock.id,
        continue: testBlock.id,
      });
    this.compileStatement(asNode(field(node, "body"))!);
    this.breakStack.pop();
    this.continueStack.pop();
    if (label) this.labelStack.pop();
    if (!this.isClosed(this.current.id))
      this.terminate({ op: "jump", target: testBlock.id });

    this.start(testBlock.id);
    this.compileExpression(asNode(field(node, "test"))!);
    this.terminate({ op: "branch", then: bodyBlock.id, else: exitBlock.id });

    this.start(exitBlock.id);
  }

  compileForIn(node: Node): void {
    const left = asNode(field(node, "left"))!;
    const right = asNode(field(node, "right"))!;
    const body = asNode(field(node, "body"))!;
    const objTemp = this.newTemp();
    const keysTemp = this.newTemp();
    const iTemp = this.newTemp();
    const keyTemp = this.newTemp();

    // obj = right; keys = for-in 快照（自身 + 原型链，null/undefined 为空）
    this.compileExpression(right);
    this.emit({ op: "store-local", binding: objTemp });
    this.emit({ op: "load-local", binding: objTemp });
    this.emit({ op: "for-in-keys" });
    this.emit({ op: "store-local", binding: keysTemp });
    this.emit({ op: "push-const", value: 0 });
    this.emit({ op: "store-local", binding: iTemp });

    const testBlock = this.newBlock();
    const bodyBlock = this.newBlock();
    const updateBlock = this.newBlock();
    const exitBlock = this.newBlock();
    this.terminate({ op: "jump", target: testBlock.id });

    this.start(testBlock.id);
    this.emit({ op: "load-local", binding: iTemp });
    this.emit({ op: "load-local", binding: keysTemp });
    this.emit({ op: "push-const", value: "length" });
    this.emit({ op: "get-property" });
    this.emit({ op: "binary", operator: "<" });
    this.terminate({ op: "branch", then: bodyBlock.id, else: exitBlock.id });

    this.start(bodyBlock.id);
    this.emit({ op: "load-local", binding: keysTemp });
    this.emit({ op: "load-local", binding: iTemp });
    this.emit({ op: "get-property" });
    this.emit({ op: "store-local", binding: keyTemp });
    // 枚举期间被删除的键不再访问；快照只决定顺序与候选集合。
    this.emit({ op: "load-local", binding: keyTemp });
    this.emit({ op: "load-local", binding: objTemp });
    this.emit({ op: "binary", operator: "in" });
    const assignBlock = this.newBlock();
    const skipBlock = this.newBlock();
    this.terminate({
      op: "branch",
      then: assignBlock.id,
      else: skipBlock.id,
    });

    this.start(assignBlock.id);
    // for-in 的 let/const 声明同样每轮迭代使用独立绑定。
    this.emitLoopFreshBindings(left);
    this.emit({ op: "load-local", binding: keyTemp });
    this.assignLoopTarget(left, left.type === "VariableDeclaration");
    // 循环体块内被闭包捕获的 let/const 每轮换新 Cell（与 while / for 一致）。
    this.emitFreshBindings(this.blockFreshBindings(body));
    this.breakStack.push(exitBlock.id);
    this.continueStack.push(updateBlock.id);
    this.compileStatement(body);
    this.breakStack.pop();
    this.continueStack.pop();
    if (!this.isClosed(this.current.id))
      this.terminate({ op: "jump", target: updateBlock.id });

    this.start(updateBlock.id);
    this.emit({ op: "load-local", binding: iTemp });
    this.emit({ op: "push-const", value: 1 });
    this.emit({ op: "binary", operator: "+" });
    this.emit({ op: "store-local", binding: iTemp });
    this.terminate({ op: "jump", target: testBlock.id });

    this.start(skipBlock.id);
    this.terminate({ op: "jump", target: updateBlock.id });
    this.start(exitBlock.id);
  }

  /**
   * 粗略估算循环体 AST 节点数：for-of 双路径会把循环体编译两遍，
   * 对异常巨大的循环体保守退回单路径，避免产物体积膨胀。
   */
  private static estimateNodeCount(node: Node): number {
    let count = 1;
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "start" || key === "end" || key === "raw") {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === "object" && "type" in item) {
            count += StatementBuilder.estimateNodeCount(item as Node);
          }
        }
      } else if (value && typeof value === "object" && "type" in value) {
        count += StatementBuilder.estimateNodeCount(value as Node);
      }
    }
    return count;
  }

  compileForOf(node: Node): void {
    const left = asNode(field(node, "left"))!;
    const right = asNode(field(node, "right"))!;
    const body = asNode(field(node, "body"))!;
    // `for await...of`：同一循环体，仅迭代协议与 await 点不同。
    const isAwait = field(node, "await") === true;
    const iterTemp = this.newTemp();
    const itTemp = this.newTemp();
    const nextTemp = this.newTemp();
    const resultTemp = this.newTemp();
    const valueTemp = this.newTemp();
    // iterator = right[Symbol.asyncIterator|iterator]()
    this.compileExpression(right);
    this.emit({ op: "store-local", binding: iterTemp });

    // ── 数组下标访问优化（for...of → for (let i = 0; i < arr.length; i++)） ──
    // 仅对同步 for-of 启用，两条超级指令把守卫与每轮迭代步各压成一次分发：
    //   CHECK_ARRAY_ITERABLE：一次判定内建未篡改数组，替代 11 条基础指令
    //   ARRAY_INDEX_STEP_BRANCH：每轮读 arr.length + 取值 + i++ + 分支
    // 守卫失败时回退到原生迭代器协议（下方 slowPath）。
    // exitBlock 与慢路径共享，保证两条路径在循环正常结束后汇合到同一出口。
    const exitBlock: BasicBlock = this.newBlock();
    if (!isAwait) {
      const iTemp2 = this.newTemp();
      const fastPath: BasicBlock = this.newBlock();
      const slowPath: BasicBlock = this.newBlock();
      const loopTest: BasicBlock = this.newBlock();
      const loopBody: BasicBlock = this.newBlock();
      const fastExit: BasicBlock = this.newBlock();

      // 单条守卫指令，压入布尔值供 branch 消费
      this.emit({ op: "check-array-iterable", arr: iterTemp });
      this.terminate({
        op: "branch",
        then: fastPath.id as number,
        else: slowPath.id as number,
      });

      // ── 快路径：i = 0 后进入融合迭代步 ──
      this.start(fastPath.id as number);
      this.emit({ op: "push-const", value: 0 });
      this.emit({ op: "store-local", binding: iTemp2 });
      this.terminate({ op: "jump", target: loopTest.id as number });

      // 融合迭代步：i < arr.length 时压入 arr[i]、i++、跳到循环体；
      // 结束时压入占位并落空到 fastExit（弹掉占位后汇入共享出口）。
      this.start(loopTest.id as number);
      this.emit({
        op: "array-index-step-branch",
        arr: iterTemp,
        index: iTemp2,
        target: loopBody.id as number,
      });
      this.terminate({ op: "jump", target: fastExit.id as number });
      this.start(fastExit.id as number);
      this.emit({ op: "pop" });
      this.terminate({ op: "jump", target: exitBlock.id as number });

      // 循环体：栈顶即迭代值
      this.start(loopBody.id as number);
      this.emit({ op: "store-local", binding: valueTemp });
      this.emitLoopFreshBindings(left);
      this.emit({ op: "load-local", binding: valueTemp });
      this.assignLoopTarget(left, left.type === "VariableDeclaration");
      this.emitFreshBindings(this.blockFreshBindings(body));
      this.breakStack.push(exitBlock.id as number);
      this.continueStack.push(loopTest.id as number);
      this.compileStatement(body);
      this.breakStack.pop();
      this.continueStack.pop();
      if (!this.isClosed(this.current.id))
        this.terminate({ op: "jump", target: loopTest.id as number });

      // ── 慢路径标签：原生 for...of 迭代器 ──
      this.start(slowPath.id as number);
    }

    if (isAwait) {
      // for await：优先 Symbol.asyncIterator，缺失时回退 Symbol.iterator（同步可迭代对象）。
      const asyncMethod = this.newTemp();
      this.emit({ op: "load-local", binding: iterTemp });
      this.emit({ op: "load-global", name: "Symbol" });
      this.emit({ op: "push-const", value: "asyncIterator" });
      this.emit({ op: "get-property" });
      this.emit({ op: "get-property" });
      this.emit({ op: "store-local", binding: asyncMethod });

      const callBlock = this.newBlock();
      const fallbackBlock = this.newBlock();
      const endBlock = this.newBlock();
      this.emit({ op: "load-local", binding: asyncMethod });
      this.emit({ op: "push-undefined" });
      this.emit({ op: "binary", operator: "===" });
      this.terminate({
        op: "branch",
        then: fallbackBlock.id,
        else: callBlock.id,
      });

      // 有 asyncIterator：it = asyncMethod.call(iter)
      this.start(callBlock.id);
      this.emit({ op: "load-local", binding: iterTemp });
      this.emit({ op: "load-local", binding: asyncMethod });
      this.emit({ op: "call", argc: 0 });
      this.terminate({ op: "jump", target: endBlock.id });

      // 回退：it = AsyncFromSyncIterator(iter[Symbol.iterator]())
      // 包装层负责 await result.value，next() 返回的 Promise 交给循环入口的 await。
      this.start(fallbackBlock.id);
      this.emit({ op: "load-local", binding: iterTemp });
      this.emit({ op: "dup" });
      this.emit({ op: "load-global", name: "Symbol" });
      this.emit({ op: "push-const", value: "iterator" });
      this.emit({ op: "get-property" });
      this.emit({ op: "get-property" });
      this.emit({ op: "call", argc: 0 });
      this.emit({ op: "async-from-sync" });
      this.terminate({ op: "jump", target: endBlock.id });

      this.start(endBlock.id);
      this.emit({ op: "store-local", binding: itTemp });
    } else {
      // GetIterator：完整实现「方法缺失 / 不可调用 / 返回值非对象」三个抛错点，
      // 内建数组走内部快速迭代器（跳过迭代器对象分配与逐次 next 调用）。
      this.emit({ op: "load-local", binding: iterTemp });
      this.emit({ op: "iterator-open" });
      this.emit({ op: "store-local", binding: itTemp });
    }
    // GetIterator 在 prologue 只读取一次 next 方法；后续迭代复用该引用，
    // 否则每次循环都会重新触发 next getter，违反规范且可被用户副作用观察。
    this.emit({ op: "load-local", binding: itTemp });
    this.emit({ op: "push-const", value: "next" });
    this.emit({ op: "get-property" });
    this.emit({ op: "store-local", binding: nextTemp });

    // 同步 for-of 在循环入口一次性判定快/慢迭代器，把循环体编译成两条专用路径：
    // 快路径不再读 next 槽、也不再判 isFastIterator；慢路径省去 isFastIterator。
    // 迭代器的 GetIterator / next 属性读取仍留在公共前置块（规范求值顺序不变）。
    const versionLoops =
      !isAwait &&
      this.forOfVersioningDepth === 0 &&
      StatementBuilder.estimateNodeCount(body) <= 150;

    // 注意不要改写当前块（含 GetIterator 指令）的处理器，否则 GetIterator 抛错
    // 时会误进入关闭逻辑而访问尚未初始化的迭代器临时量。
    const prevHandler = this.current.handler;
    const closeHandlerBlock = this.newBlock();
    this.setHandler(exitBlock, prevHandler);
    this.setHandler(closeHandlerBlock, prevHandler);
    this.markFinallyHandler(closeHandlerBlock.id);

    const fastHeader = versionLoops ? this.newBlock() : undefined;
    const slowHeader = versionLoops ? this.newBlock() : undefined;
    const singleHeader = versionLoops ? undefined : this.newBlock();
    if (versionLoops) {
      this.emit({ op: "iterator-is-fast", iterator: itTemp });
      this.terminate({
        op: "branch",
        then: fastHeader!.id,
        else: slowHeader!.id,
      });
    } else {
      this.terminate({ op: "jump", target: singleHeader!.id });
    }

    // 循环体 / 解构赋值的 abrupt completion 都要关闭迭代器；next() 调用、以及
    // 从 IteratorResult 取 value 的错误不关闭迭代器（此时尚未进入循环体求值），
    // 故循环头 / valueBlock 沿用外层处理器，只有 bodyBlock 受保护。
    const emitLoopVersion = (header: BlockId, fast: boolean): void => {
      this.start(header);
      this.setHandler(this.current, prevHandler);
      const loopBlock = this.current;
      const stepExitBlock = this.newBlock();
      const stepBodyBlock = this.newBlock();
      const bodyBlock = this.newBlock();
      const valueBlock = this.newBlock();
      this.setHandler(stepExitBlock, prevHandler);
      this.setHandler(stepBodyBlock, prevHandler);
      this.setHandler(valueBlock, prevHandler);
      this.setHandler(bodyBlock, closeHandlerBlock.id);

      // 受保护区域开始：迭代器已取得，循环体内的异常都要 IteratorClose 后重新抛出。
      this.handlerStack.push(closeHandlerBlock.id);

      if (!isAwait) {
        // 迭代器与 next 都在 prologue 求值完毕：一条融合指令完成「取下一步 +
        // 判断结束 + 分支」。迭代未结束时压入 value 并跳到 stepBodyBlock
        // （消费 value）；结束时压入 undefined 占位并落空，经 stepExitBlock
        // 弹掉占位后离开循环（两条路径栈深一致）。
        this.emit(
          fast
            ? {
                op: "iterator-next-fast-branch",
                iterator: itTemp,
                target: stepBodyBlock.id,
              }
            : versionLoops
              ? {
                  op: "iterator-next-slow-branch",
                  iterator: itTemp,
                  next: nextTemp,
                  target: stepBodyBlock.id,
                }
              : {
                  op: "iterator-next-branch",
                  iterator: itTemp,
                  next: nextTemp,
                  target: stepBodyBlock.id,
                },
        );
        this.terminate({ op: "jump", target: stepExitBlock.id });
        this.start(stepExitBlock.id);
        this.emit({ op: "pop" });
        this.terminate({ op: "jump", target: exitBlock.id });
        this.start(stepBodyBlock.id);
        this.emit({ op: "store-local", binding: valueTemp });
        this.terminate({ op: "jump", target: bodyBlock.id });
      } else {
        // result = it.next()；for await 时 next() 返回 Promise，需 await 得到 IteratorResult。
        this.emit({ op: "load-local", binding: itTemp });
        this.emit({ op: "load-local", binding: nextTemp });
        this.emit({ op: "call", argc: 0 });
        // 异步迭代器的 next() 返回 Promise，先 await 得到 IteratorResult。
        this.emit({ op: "await" });
        this.emit({ op: "store-local", binding: resultTemp });
        // IteratorStep 要求 next() 返回对象，否则抛 TypeError（原生属性访问不会）。
        {
          const okBlock = this.newBlock();
          const throwBlock = this.newBlock();
          // result === null || (typeof result !== "object" && typeof result !== "function")
          this.emit({ op: "load-local", binding: resultTemp });
          this.emit({ op: "push-const", value: null });
          this.emit({ op: "binary", operator: "===" });
          this.emit({ op: "load-local", binding: resultTemp });
          this.emit({ op: "unary", operator: "typeof" });
          this.emit({ op: "push-const", value: "object" });
          this.emit({ op: "binary", operator: "!==" });
          this.emit({ op: "load-local", binding: resultTemp });
          this.emit({ op: "unary", operator: "typeof" });
          this.emit({ op: "push-const", value: "function" });
          this.emit({ op: "binary", operator: "!==" });
          // 布尔值用按位运算组合（IR 的逻辑运算通过分支实现）。
          this.emit({ op: "binary", operator: "&" });
          this.emit({ op: "binary", operator: "|" });
          this.terminate({
            op: "branch",
            then: throwBlock.id,
            else: okBlock.id,
          });
          this.start(throwBlock.id);
          this.emit({ op: "load-global", name: "TypeError" });
          this.emit({
            op: "push-const",
            value: "Iterator result is not an object",
          });
          this.emit({ op: "construct", argc: 1 });
          this.terminate({ op: "throw" });
          this.start(okBlock.id);
        }
        // if (result.done) exit
        this.emit({ op: "load-local", binding: resultTemp });
        this.emit({ op: "push-const", value: "done" });
        this.emit({ op: "get-property" });
        this.terminate({
          op: "branch",
          then: exitBlock.id,
          else: valueBlock.id,
        });

        // 从 IteratorResult 取 value：属循环体求值之前的步骤，错误不触发 IteratorClose。
        this.start(valueBlock.id);
        this.emit({ op: "load-local", binding: resultTemp });
        this.emit({ op: "push-const", value: "value" });
        this.emit({ op: "get-property" });
        this.emit({ op: "store-local", binding: valueTemp });
        // IteratorResult.value 的 Await 已由 AsyncFromSyncIterator 包装层或异步迭代器
        // 自身完成，循环体拿到的直接是解包后的值。
        this.terminate({ op: "jump", target: bodyBlock.id });
      }

      this.start(bodyBlock.id);
      // for-of 的 let/const/using 声明每轮迭代使用独立绑定，闭包捕获各自的值。
      const leftKind =
        left.type === "VariableDeclaration" ? String(field(left, "kind")) : "";
      const isUsingLoop = leftKind === "using" || leftKind === "await using";

      // break / return 退出循环体时关闭迭代器；continue 不关闭（仅在 finally 深度规则下跳过）。
      const closeThunk = () => {
        this.emit({ op: "load-local", binding: itTemp });
        this.emit({ op: "iterator-close" });
      };
      this.breakStack.push(exitBlock.id);
      this.continueStack.push(loopBlock.id);
      // 迭代器的 finally 先入栈：using 作用域的释放 finally 会压在其上，
      // 因此本轮资源总是先释放、再 IteratorClose，符合规范顺序。
      this.finallyStack.push({
        thunk: closeThunk,
        breakDepth: this.breakStack.length,
        continueDepth: this.continueStack.length - 1,
        handler: closeHandlerBlock.handler,
      });
      const runIterationBody = (): void => {
        this.emitLoopFreshBindings(left);
        this.emit({ op: "load-local", binding: valueTemp });
        this.assignLoopTarget(left, left.type === "VariableDeclaration");
        // 循环体块内被闭包捕获的 let/const 每轮换新 Cell（与 while / for 一致）。
        this.emitFreshBindings(this.blockFreshBindings(body));
        this.forOfVersioningDepth++;
        try {
          this.compileStatement(body);
        } finally {
          this.forOfVersioningDepth--;
        }
      };
      if (isUsingLoop) {
        // for (using x of ...)：每轮迭代是一个独立释放作用域，本轮结束即释放。
        this.compileUsingScopeBody(runIterationBody);
      } else {
        runIterationBody();
      }
      this.finallyStack.pop();
      this.breakStack.pop();
      this.continueStack.pop();
      if (!this.isClosed(this.current.id))
        this.terminate({ op: "jump", target: loopBlock.id });

      // 受保护区域结束。
      this.handlerStack.pop();
    };

    if (versionLoops) {
      emitLoopVersion(fastHeader!.id, true);
      emitLoopVersion(slowHeader!.id, false);
    } else {
      emitLoopVersion(singleHeader!.id, false);
    }

    // 异常路径：关闭迭代器后重新抛出。因当前完成类型是 throw，
    // 关闭过程中 return 取值/调用的错误按规范被吞掉，保留原始异常。
    this.start(closeHandlerBlock.id);
    this.emit({ op: "load-local", binding: itTemp });
    this.emit({ op: "iterator-close-throw" });
    this.terminate({ op: "throw" });

    this.start(exitBlock.id);
  }

  compileFor(node: Node, label?: string): void {
    const init = asNode(field(node, "init"));
    // for 头部的 using 声明：整个 for 语句是一个释放作用域。
    if (init !== undefined && this.isUsingDeclaration(init)) {
      this.compileUsingScopeBody(() => this.compileForCore(node, label));
      return;
    }
    this.compileForCore(node, label);
  }

  compileForCore(node: Node, label?: string): void {
    const init = asNode(field(node, "init"));
    if (init) {
      if (init.type === "VariableDeclaration") this.compileStatement(init);
      else {
        this.compileExpression(init);
        this.emit({ op: "pop" });
      }
    }

    // 首轮迭代也在独立绑定上进行：初始化器所在的绑定与循环体的绑定分开，
    // 初始化阶段创建的闭包看到初值，而 test / body 中的赋值不影响它。
    if (init?.type === "VariableDeclaration") this.emitLoopFreshBindings(init);

    const testBlock = this.newBlock();
    const bodyBlock = this.newBlock();
    const updateBlock = this.newBlock();
    const exitBlock = this.newBlock();
    this.terminate({ op: "jump", target: testBlock.id });

    this.start(testBlock.id);
    const test = asNode(field(node, "test"));
    if (test) {
      this.compileExpression(test);
      this.terminate({ op: "branch", then: bodyBlock.id, else: exitBlock.id });
    } else {
      this.terminate({ op: "jump", target: bodyBlock.id });
    }

    this.start(bodyBlock.id);
    // 循环体块内的 let/const 若被闭包捕获，每轮迭代都要换新 Cell：
    // JS 每次进入块创建独立 Environment Record，闭包应捕获各自那一轮的值。
    const bodyNode = asNode(field(node, "body"));
    if (bodyNode) this.emitFreshBindings(this.blockFreshBindings(bodyNode));
    this.breakStack.push(exitBlock.id);
    this.continueStack.push(updateBlock.id);
    if (label)
      this.labelStack.push({
        name: label,
        break: exitBlock.id,
        continue: updateBlock.id,
      });
    this.compileStatement(asNode(field(node, "body"))!);
    this.breakStack.pop();
    this.continueStack.pop();
    if (label) this.labelStack.pop();
    if (!this.isClosed(this.current.id))
      this.terminate({ op: "jump", target: updateBlock.id });

    this.start(updateBlock.id);
    // for (let i = ...) / for (const i = ...) 的循环变量每轮迭代拥有独立绑定。
    // 刷新必须发生在 update 表达式之前：增量写在新的 Cell 上，本轮循环体创建的
    // 闭包仍指向旧 Cell，因此捕获的是本轮未自增的值（for-of/in 在体内刷新）。
    if (init?.type === "VariableDeclaration") this.emitLoopFreshBindings(init);
    const update = asNode(field(node, "update"));
    if (update) {
      this.compileExpression(update);
      this.emit({ op: "pop" });
    }
    this.terminate({ op: "jump", target: testBlock.id });

    this.start(exitBlock.id);
  }

  compileSwitch(node: Node): void {
    const discriminant = asNode(field(node, "discriminant"))!;
    const cases = field(node, "cases");
    const caseList: Node[] = Array.isArray(cases)
      ? (cases.map(asNode).filter(Boolean) as Node[])
      : [];

    // 判别式求值后结果留在操作数栈顶：「跳转表」形态由 SWITCH_INT_TABLE
    // 直接消费栈顶值（不落临时槽），「线性比较链」形态才落临时槽供反复读取。
    this.compileExpression(discriminant);

    // switch 的 CaseBlock 只有一个词法环境（各 case 共享）：判别式在环境外求值，
    // 进入 CaseBlock 后直接声明的 let/const/class 先重置 TDZ；被捕获的绑定换新
    // Cell，保证每次进入 switch 创建的闭包各自持有本轮绑定。
    const caseStatements = caseList.flatMap((c) => {
      const list = field(c, "consequent");
      return Array.isArray(list) ? list : [];
    });
    const lexical = this.blockLexicalBindings(caseStatements);

    const exitBlock = this.newBlock();
    const caseBlocks = caseList.map(() => this.newBlock());
    const defaultOrExit = this.newBlock();

    // 构造时就带上原下标，避免后面每次比较都做一次 indexOf 线性查找。
    const testCases = caseList
      .map((c, caseIndex) => ({
        c,
        caseIndex,
        test: asNode(field(c, "test")),
      }))
      .filter((x) => x.test);
    const defaultIdx = caseList.findIndex(
      (c) => asNode(field(c, "test")) === undefined,
    );

    // 连续整数 case 编译为一次范围检查 + 跳转表；其余形态保持逐个比较。
    const table = switchIntTable(testCases, caseBlocks, defaultOrExit.id);
    const tmp = table === undefined ? this.newTemp() : undefined;
    if (tmp !== undefined) {
      this.emit({ op: "store-local", binding: tmp });
    }
    // 刷新绑定与 TDZ 标记都不触碰操作数栈，跳转表形态的判别值留在栈顶不受影响。
    this.emitFreshBindings(
      lexical.filter((id) => this.analyzed.bindings.get(id)?.captured),
    );
    for (const binding of lexical) {
      this.emit({ op: "mark-tdz", binding });
    }

    if (table !== undefined) {
      this.emit({ op: "switch-int-table", ...table });
      this.terminate({ op: "jump", target: defaultOrExit.id });
    } else {
      let nextCheck: BlockId | null = null;
      for (let i = 0; i < testCases.length; i++) {
        if (nextCheck !== null) this.start(nextCheck);
        const tc = testCases[i]!;
        const caseIndex = tc.caseIndex;
        this.emit({ op: "load-local", binding: tmp! });
        this.compileExpression(tc.test!);
        this.emit({ op: "binary", operator: "===" });
        const falseTarget =
          i + 1 < testCases.length ? this.newBlock().id : defaultOrExit.id;
        this.terminate({
          op: "branch",
          then: caseBlocks[caseIndex]!.id,
          else: falseTarget,
        });
        nextCheck = i + 1 < testCases.length ? falseTarget : null;
      }

      // 没有 case 子句（只有 default 或空 switch）：入口块还没有终结指令，
      // 必须显式跳到 defaultOrExit，否则整个 switch 及其后续语句会被判为不可达。
      if (testCases.length === 0 && !this.isClosed(this.current.id)) {
        this.terminate({ op: "jump", target: defaultOrExit.id });
      }
    }

    // 无匹配：跳 default 或 exit。
    this.start(defaultOrExit.id);
    this.terminate({
      op: "jump",
      target: defaultIdx >= 0 ? caseBlocks[defaultIdx]!.id : exitBlock.id,
    });

    // 各 case 块按源码顺序，未 break 则顺序穿透到下一个。
    caseList.forEach((c, i) => {
      this.start(caseBlocks[i]!.id);
      this.breakStack.push(exitBlock.id);
      this.compileStatements(field(c, "consequent"));
      this.breakStack.pop();
      if (!this.isClosed(this.current.id)) {
        const next =
          i + 1 < caseList.length ? caseBlocks[i + 1]!.id : exitBlock.id;
        this.terminate({ op: "jump", target: next });
      }
    });

    this.start(exitBlock.id);
  }
}

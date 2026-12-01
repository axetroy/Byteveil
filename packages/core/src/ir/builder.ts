/**
 * IR 构建器：把（已分析的）AST 函数降级为栈式 IR。
 *
 * 采用“当前基本块 + 显式终结指令”的方式构造 CFG。表达式求值把结果留在操作数
 * 栈上；语句在块结束时保证栈平衡（由 verifier 检查）。逻辑运算 / 三元 / ++ 等
 * 需要短路的构造通过临时局部槽位 + 基本块实现。
 */

import type { AnalyzedFunction } from "../analysis/scope.js";
import type { Binding, BindingId } from "../analysis/binding.js";
import type { FunctionLikeNode, Node } from "../parser/ast-types.js";
import type {
  BasicBlock,
  BinaryOperator,
  BlockId,
  FunctionIR,
  IRInstruction,
  Terminator,
  UnaryOperator,
} from "./nodes.js";

function field(node: Node, key: string): unknown {
  return (node as unknown as Record<string, unknown>)[key];
}

function asNode(value: unknown): Node | undefined {
  if (typeof value === "object" && value !== null && "type" in value) {
    return value as Node;
  }
  return undefined;
}

// 临时绑定的起始 ID，避免与真实绑定冲突。
const TEMP_BINDING_BASE = 0x40000000;

export class IRBuilder {
  private readonly blocks: BasicBlock[] = [];
  private readonly closed = new Set<BlockId>();
  private readonly tempBindings: Binding[] = [];
  private current: BasicBlock;
  private nextSlot: number;
  private tempCount = 0;

  constructor(
    private readonly analyzed: AnalyzedFunction,
    private readonly fn: FunctionLikeNode,
    private readonly functionId: number,
    private readonly name?: string,
  ) {
    this.nextSlot = analyzed.params.length + analyzed.locals.length;
    this.current = this.newBlock();
  }

  build(): FunctionIR {
    const locals = [
      ...this.analyzed.locals,
      ...this.tempBindings.map((b) => b.id),
    ];
    return {
      id: this.functionId,
      name: this.name,
      params: this.analyzed.params,
      locals,
      blocks: this.blocks,
      entry: 0,
      sourceRange: { start: this.fn.start, end: this.fn.end },
    };
  }

  /** 入口：降级函数体。 */
  compileBody(): void {
    const body = asNode(field(this.fn, "body"));
    if (body) this.compileStatements(field(body, "body"));
  }

  // —— 基本块管理 ——
  private newBlock(): BasicBlock {
    const block: BasicBlock = {
      id: this.blocks.length,
      instructions: [],
      terminator: { op: "unreachable" },
    };
    this.blocks.push(block);
    return block;
  }

  private start(id: BlockId): void {
    this.current = this.blocks[id]!;
  }

  private emit(instruction: IRInstruction): void {
    if (this.closed.has(this.current.id)) {
      throw new Error("IR 构建错误：向已终结的基本块追加指令");
    }
    this.current.instructions.push(instruction);
  }

  private terminate(terminator: Terminator): void {
    if (this.closed.has(this.current.id)) {
      throw new Error("IR 构建错误：重复终结基本块");
    }
    this.current.terminator = terminator;
    this.closed.add(this.current.id);
  }

  private isClosed(id: BlockId): boolean {
    return this.closed.has(id);
  }

  private newTemp(): BindingId {
    const id = TEMP_BINDING_BASE + this.tempCount++;
    this.tempBindings.push({
      id,
      name: `@tmp${this.tempCount}`,
      kind: "let",
      scopeId: -1,
      slot: this.nextSlot++,
      captured: false,
    });
    return id;
  }

  // —— 语句降级 ——
  private compileStatements(statements: unknown): void {
    if (!Array.isArray(statements)) return;
    for (const statement of statements) {
      const node = asNode(statement);
      if (node) this.compileStatement(node);
    }
  }

  private compileStatement(node: Node): void {
    switch (node.type) {
      case "BlockStatement":
        this.compileStatements(field(node, "body"));
        return;

      case "VariableDeclaration": {
        const declarations = field(node, "declarations");
        if (!Array.isArray(declarations)) return;
        for (const declaration of declarations) {
          const declarator = asNode(declaration);
          if (!declarator) continue;
          const idNode = asNode(field(declarator, "id"))!;
          const binding = this.analyzed.references.get(idNode);
          if (binding === undefined || binding === null) {
            throw new Error("IR 构建错误：声明缺少绑定");
          }
          const init = asNode(field(declarator, "init"));
          if (init) this.compileExpression(init);
          else this.emit({ op: "push-undefined" });
          this.emit({ op: "store-local", binding });
        }
        return;
      }

      case "ReturnStatement": {
        const argument = asNode(field(node, "argument"));
        if (argument) this.compileExpression(argument);
        else this.emit({ op: "push-undefined" });
        this.terminate({ op: "return" });
        return;
      }

      case "ExpressionStatement":
        this.compileExpression(asNode(field(node, "expression"))!);
        this.emit({ op: "pop" });
        return;

      case "IfStatement":
        this.compileIf(node);
        return;

      case "WhileStatement":
        this.compileWhile(node);
        return;

      case "ForStatement":
        this.compileFor(node);
        return;

      case "EmptyStatement":
        return;

      default:
        throw new Error(`IR 构建错误：不支持的语句 ${node.type}`);
    }
  }

  private compileIf(node: Node): void {
    this.compileExpression(asNode(field(node, "test"))!);
    const thenBlock = this.newBlock();
    const elseBlock = this.newBlock();
    const mergeBlock = this.newBlock();
    this.terminate({ op: "branch", then: thenBlock.id, else: elseBlock.id });

    this.start(thenBlock.id);
    this.compileStatement(asNode(field(node, "consequent"))!);
    if (!this.isClosed(thenBlock.id))
      this.terminate({ op: "jump", target: mergeBlock.id });

    this.start(elseBlock.id);
    const alternate = asNode(field(node, "alternate"));
    if (alternate) this.compileStatement(alternate);
    if (!this.isClosed(elseBlock.id))
      this.terminate({ op: "jump", target: mergeBlock.id });

    this.start(mergeBlock.id);
  }

  private compileWhile(node: Node): void {
    const testBlock = this.newBlock();
    const bodyBlock = this.newBlock();
    const exitBlock = this.newBlock();
    this.terminate({ op: "jump", target: testBlock.id });

    this.start(testBlock.id);
    this.compileExpression(asNode(field(node, "test"))!);
    this.terminate({ op: "branch", then: bodyBlock.id, else: exitBlock.id });

    this.start(bodyBlock.id);
    this.compileStatement(asNode(field(node, "body"))!);
    if (!this.isClosed(bodyBlock.id))
      this.terminate({ op: "jump", target: testBlock.id });

    this.start(exitBlock.id);
  }

  private compileFor(node: Node): void {
    const init = asNode(field(node, "init"));
    if (init) {
      if (init.type === "VariableDeclaration") this.compileStatement(init);
      else {
        this.compileExpression(init);
        this.emit({ op: "pop" });
      }
    }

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
    this.compileStatement(asNode(field(node, "body"))!);
    if (!this.isClosed(bodyBlock.id))
      this.terminate({ op: "jump", target: updateBlock.id });

    this.start(updateBlock.id);
    const update = asNode(field(node, "update"));
    if (update) {
      this.compileExpression(update);
      this.emit({ op: "pop" });
    }
    this.terminate({ op: "jump", target: testBlock.id });

    this.start(exitBlock.id);
  }

  // —— 表达式降级（结果留在栈顶）——
  private compileExpression(node: Node | undefined): void {
    if (!node) {
      this.emit({ op: "push-undefined" });
      return;
    }

    switch (node.type) {
      case "Literal":
        this.emit({ op: "push-const", value: field(node, "value") as never });
        return;

      case "Identifier":
        this.compileIdentifier(node);
        return;

      case "BinaryExpression":
        this.compileBinary(node);
        return;

      case "LogicalExpression":
        this.compileLogical(node);
        return;

      case "UnaryExpression":
        this.compileUnary(node);
        return;

      case "AssignmentExpression":
        this.compileAssignment(node);
        return;

      case "UpdateExpression":
        this.compileUpdate(node);
        return;

      case "MemberExpression":
        this.compileMember(node);
        return;

      case "CallExpression":
        this.compileCall(node);
        return;

      case "ConditionalExpression":
        this.compileConditional(node);
        return;

      case "ThisExpression":
        this.emit({ op: "load-this" });
        return;

      case "ArrayExpression":
        this.compileArray(node);
        return;

      case "ObjectExpression":
        this.compileObject(node);
        return;

      default:
        throw new Error(`IR 构建错误：不支持的表达式 ${node.type}`);
    }
  }

  private compileIdentifier(node: Node): void {
    const name = String(field(node, "name"));
    if (name === "undefined") {
      this.emit({ op: "push-undefined" });
      return;
    }
    const binding = this.analyzed.references.get(node);
    if (binding === undefined || binding === null) {
      this.emit({ op: "load-global", name });
    } else {
      this.emit({ op: "load-local", binding });
    }
  }

  private compileBinary(node: Node): void {
    this.compileExpression(asNode(field(node, "left"))!);
    this.compileExpression(asNode(field(node, "right"))!);
    this.emit({
      op: "binary",
      operator: String(field(node, "operator")) as BinaryOperator,
    });
  }

  private compileLogical(node: Node): void {
    const operator = String(field(node, "operator"));
    const tmp = this.newTemp();

    this.compileExpression(asNode(field(node, "left"))!);
    this.emit({ op: "dup" });
    this.emit({ op: "store-local", binding: tmp });

    const rightBlock = this.newBlock();
    const endBlock = this.newBlock();
    // &&：左侧为假则短路到 end；||：左侧为真则短路到 end。
    this.terminate(
      operator === "&&"
        ? { op: "branch", then: rightBlock.id, else: endBlock.id }
        : { op: "branch", then: endBlock.id, else: rightBlock.id },
    );

    this.start(rightBlock.id);
    this.compileExpression(asNode(field(node, "right"))!);
    this.emit({ op: "store-local", binding: tmp });
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(endBlock.id);
    this.emit({ op: "load-local", binding: tmp });
  }

  private compileUnary(node: Node): void {
    const operator = String(field(node, "operator")) as UnaryOperator;
    this.compileExpression(asNode(field(node, "argument"))!);
    if (operator === "-") this.emit({ op: "unary", operator: "-" });
    else if (operator === "!") this.emit({ op: "unary", operator: "!" });
    else if (operator === "+") {
      // 一元加：恒等，无需指令。
    } else if (operator === "typeof") {
      this.emit({ op: "unary", operator: "typeof" });
    } else if (operator === "void") {
      this.emit({ op: "unary", operator: "void" });
    } else {
      throw new Error(`IR 构建错误：不支持的一元运算符 ${operator}`);
    }
  }

  private compileAssignment(node: Node): void {
    const operator = String(field(node, "operator"));
    const left = asNode(field(node, "left"))!;
    const right = asNode(field(node, "right"))!;

    if (left.type === "Identifier") {
      const binding = this.analyzed.references.get(left);
      if (binding === undefined || binding === null) {
        throw new Error("IR 构建错误：赋值目标缺少绑定");
      }
      if (operator === "=") {
        this.compileExpression(right);
      } else {
        this.emit({ op: "load-local", binding });
        this.compileExpression(right);
        this.emit({ op: "binary", operator: compoundToBinary(operator) });
      }
      this.emit({ op: "dup" });
      this.emit({ op: "store-local", binding });
      return;
    }

    if (left.type === "MemberExpression" && operator === "=") {
      this.compileExpression(asNode(field(left, "object"))!);
      this.compileComputedKey(left);
      this.compileExpression(right);
      this.emit({ op: "dup" });
      this.emit({ op: "set-property" });
      return;
    }

    throw new Error("IR 构建错误：M2 不支持的赋值目标或复合赋值");
  }

  private compileUpdate(node: Node): void {
    const argument = asNode(field(node, "argument"))!;
    const binding = this.analyzed.references.get(argument);
    if (binding === undefined || binding === null) {
      throw new Error("IR 构建错误：++/-- 目标缺少绑定");
    }
    const prefix = field(node, "prefix") === true;
    const delta = String(field(node, "operator")) === "++" ? 1 : -1;

    if (prefix) {
      this.emit({ op: "load-local", binding });
      this.emit({ op: "push-const", value: delta });
      this.emit({ op: "binary", operator: "+" });
      this.emit({ op: "dup" });
      this.emit({ op: "store-local", binding });
    } else {
      this.emit({ op: "load-local", binding });
      this.emit({ op: "dup" });
      this.emit({ op: "push-const", value: delta });
      this.emit({ op: "binary", operator: "+" });
      this.emit({ op: "store-local", binding });
    }
  }

  private compileMember(node: Node): void {
    this.compileExpression(asNode(field(node, "object"))!);
    this.compileComputedKey(node);
    this.emit({ op: "get-property" });
  }

  /** 压入成员访问的键：计算属性求值，否则压字符串常量。 */
  private compileComputedKey(node: Node): void {
    if (field(node, "computed") === true) {
      this.compileExpression(asNode(field(node, "property"))!);
    } else {
      const property = asNode(field(node, "property"))!;
      this.emit({ op: "push-const", value: String(field(property, "name")) });
    }
  }

  private compileCall(node: Node): void {
    const callee = asNode(field(node, "callee"))!;
    const args = field(node, "arguments");
    const argc = Array.isArray(args) ? args.length : 0;

    if (callee.type === "Identifier") {
      this.emit({ op: "push-undefined" }); // thisArg
      this.compileExpression(callee);
    } else if (callee.type === "MemberExpression") {
      // thisArg = 对象；callee = 对象.方法
      this.compileExpression(asNode(field(callee, "object"))!);
      this.emit({ op: "dup" });
      this.compileComputedKey(callee);
      this.emit({ op: "get-property" });
    } else {
      throw new Error("IR 构建错误：不支持的调用目标");
    }

    if (Array.isArray(args)) {
      for (const arg of args) this.compileExpression(asNode(arg)!);
    }
    this.emit({ op: "call", argc });
  }

  private compileArray(node: Node): void {
    const elements = field(node, "elements");
    const list = Array.isArray(elements) ? elements : [];
    this.emit({ op: "new-array", length: list.length });
    list.forEach((element, index) => {
      this.emit({ op: "dup" });
      this.emit({ op: "push-const", value: index });
      const el = asNode(element);
      if (el) this.compileExpression(el);
      else this.emit({ op: "push-undefined" }); // 数组空位
      this.emit({ op: "set-property" });
    });
  }

  private compileObject(node: Node): void {
    this.emit({ op: "new-object" });
    const properties = field(node, "properties");
    if (!Array.isArray(properties)) return;
    for (const property of properties) {
      const prop = asNode(property);
      if (!prop || prop.type !== "Property") {
        throw new Error("IR 构建错误：不支持的对象属性类型");
      }
      this.emit({ op: "dup" });
      if (field(prop, "computed") === true) {
        this.compileExpression(asNode(field(prop, "key"))!);
      } else {
        const key = asNode(field(prop, "key"))!;
        if (key.type === "Identifier") {
          this.emit({ op: "push-const", value: String(field(key, "name")) });
        } else {
          this.emit({ op: "push-const", value: field(key, "value") as never });
        }
      }
      this.compileExpression(asNode(field(prop, "value"))!);
      this.emit({ op: "set-property" });
    }
  }

  private compileConditional(node: Node): void {
    this.compileExpression(asNode(field(node, "test"))!);
    const thenBlock = this.newBlock();
    const elseBlock = this.newBlock();
    const endBlock = this.newBlock();
    const tmp = this.newTemp();
    this.terminate({ op: "branch", then: thenBlock.id, else: elseBlock.id });

    this.start(thenBlock.id);
    this.compileExpression(asNode(field(node, "consequent"))!);
    this.emit({ op: "store-local", binding: tmp });
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(elseBlock.id);
    this.compileExpression(asNode(field(node, "alternate"))!);
    this.emit({ op: "store-local", binding: tmp });
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(endBlock.id);
    this.emit({ op: "load-local", binding: tmp });
  }
}

function compoundToBinary(operator: string): BinaryOperator {
  switch (operator) {
    case "+=":
      return "+";
    case "-=":
      return "-";
    case "*=":
      return "*";
    case "/=":
      return "/";
    case "%=":
      return "%";
    default:
      throw new Error(`IR 构建错误：不支持的复合赋值 ${operator}`);
  }
}

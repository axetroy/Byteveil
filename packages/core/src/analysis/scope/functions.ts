/**
 * 函数级分析：建立函数作用域、绑定形参与 arguments、处理命名推断。
 *
 * 每个需要虚拟化的函数都会在这里得到独立的 functionId 与槽位空间，
 * 嵌套函数递归登记到 allFunctions。
 */

import {
  asNode,
  field,
  type FunctionLikeNode,
  type Node,
} from "../../frontend/parser/ast-types.js";
import type { Binding, BindingId } from "../binding.js";
import { fnNameBindingIds } from "../binding.js";
import type {
  AnalyzedFunction,
  ClassInfo,
  FuncContext,
  ParamPattern,
  Scope,
} from "./types.js";
import { walk } from "../../frontend/ast/visitor.js";
import { functionName } from "./helpers.js";
import { ClassScope } from "./classes.js";

/**
 * 成员读取的父节点是否保证只消费读取值，而没有借用 arguments 对象本身作为
 * this（方法调用）、写入目标或解构模式。未列入的节点一律按不安全处理。
 */
function isReadOnlyArgumentsMemberParent(
  member: Node,
  parent: Node | undefined,
): boolean {
  if (!parent) return false;
  switch (parent.type) {
    case "AssignmentExpression":
      return field(parent, "left") !== member;
    case "CallExpression":
    case "NewExpression":
      return field(parent, "callee") !== member;
    case "TaggedTemplateExpression":
      return field(parent, "tag") !== member;
    case "UpdateExpression":
    case "ChainExpression":
    case "ArrayPattern":
    case "ObjectPattern":
    case "AssignmentPattern":
    case "RestElement":
    case "Property":
      return false;
    case "UnaryExpression":
      return field(parent, "operator") !== "delete";
    case "ForInStatement":
    case "ForOfStatement":
      return field(parent, "left") !== member;
    case "VariableDeclarator":
      return field(parent, "init") === member;
    case "ExpressionStatement":
    case "ReturnStatement":
    case "ThrowStatement":
    case "BinaryExpression":
    case "LogicalExpression":
    case "ConditionalExpression":
    case "IfStatement":
    case "WhileStatement":
    case "DoWhileStatement":
    case "ForStatement":
    case "SwitchStatement":
    case "SwitchCase":
    case "TemplateLiteral":
    case "ArrayExpression":
    case "SpreadElement":
    case "SequenceExpression":
    case "YieldExpression":
    case "AwaitExpression":
    case "MemberExpression":
      return true;
    default:
      return false;
  }
}

/**
 * 证明函数的隐式 arguments 绑定只发生属性读取。要求每个引用都是
 * `arguments.<key>` / `arguments[<expr>]` 的读取，且该成员读取结果不作为
 * 方法调用的 this、赋值目标或解构目标。
 */
function isArgumentsReadOnly(
  fn: FunctionLikeNode,
  analyzed: AnalyzedFunction,
  bindingId: BindingId,
): boolean {
  const parents = new Map<Node, Node | null>();
  walk(fn, (node, parent) => {
    parents.set(node, parent);
  });
  for (const [node, resolved] of analyzed.references) {
    if (!resolved || resolved.binding !== bindingId || resolved.depth !== 0) {
      continue;
    }
    if (!parents.has(node)) continue;
    const member = parents.get(node);
    if (
      !member ||
      member.type !== "MemberExpression" ||
      field(member, "object") !== node ||
      field(member, "optional") === true
    ) {
      return false;
    }
    if (
      !isReadOnlyArgumentsMemberParent(member, parents.get(member) ?? undefined)
    ) {
      return false;
    }
  }
  return true;
}

export abstract class FunctionScope extends ClassScope {
  override analyzeFunction(
    fn: FunctionLikeNode,
    parent: FuncContext | undefined,
    definingScope: Scope | undefined,
    classInfo?: ClassInfo,
    strictContext = false,
    globalCode = false,
    /** 新建的函数体是否拥有 home 对象（方法 / 构造器 / 静态块）。 */
    superContext = false,
  ): AnalyzedFunction {
    const id = this.functions.length;
    // 命名函数表达式（NFE）：名称绑定位于函数环境之外、参数/函数体环境之内。
    // 单独创建一层作用域作为 functionScope 的父级，避免与同名形参 / var 冲突，
    // 同时让默认参数初始化器能够解析到该名称。
    const isNamedExpr = fn.type === "FunctionExpression" && fn.id !== null;
    const nfeName = isNamedExpr ? functionName(fn) : null;
    const fnNameScope =
      nfeName && nfeName !== "<anonymous>"
        ? this.createScope("function", undefined, id)
        : undefined;
    const functionScope = this.createScope("function", fnNameScope?.id, id);

    const analyzed: AnalyzedFunction = {
      id,
      fn,
      name: functionName(fn),
      params: [],
      locals: [],
      hoistedVars: [],
      bindings: new Map(),
      references: new Map(),
      children: [],
      childByNode: new Map(),
      parentId: parent?.id,
      paramPatterns: [],
      declarationPatterns: new Map(),
      paramTemps: [],
      fixedParamCount: 0,
      length: 0,
      classByNode: new Map(),
      // 只有根函数代表脚本全局代码；嵌套函数仍为普通函数作用域。
      globalCode: parent ? false : globalCode,
      globalBindings: parent
        ? parent.analyzed.globalBindings
        : new Map<BindingId, string>(),
      async: fn.async,
      // 严格性沿作用域链继承（父严格则子严格）；根函数还需继承脚本级
      // "use strict" 指令，否则严格脚本中的函数会被错误地按 sloppy 编译。
      // strictContext 为 true 时（如类元素）即使有父函数也是严格模式。
      strict: strictContext || (parent ? parent.analyzed.strict : false),
      generator: (fn as { generator?: boolean }).generator === true,
      arrow: fn.type === "ArrowFunctionExpression",
      isDerivedConstructor: false,
      isClassConstructor: false,
      isNamedFunctionExpression: false,
      // 私有名是词法作用域的：嵌套函数 / 类的方法都能访问外层类的私有名。
      // 显式传入的 classInfo（当前函数正是某个类的方法）优先，否则继承父函数。
      classInfo: classInfo ?? parent?.analyzed.classInfo,
    };
    this.functions.push(analyzed);
    // 直接子函数：这里集中登记，避免每个 analyzeFunction 调用点各自 push
    // （类成员 / 静态块 / 构造器由类分析创建，曾经因此漏登记）。
    parent?.analyzed.children.push(analyzed);

    const ctx: FuncContext = {
      id,
      parent,
      definingScope,
      functionScope,
      currentScope: functionScope,
      nextSlot: 0,
      analyzed,
      isArrow: fn.type === "ArrowFunctionExpression",
      // 箭头函数继承外层方法的 super 能力；普通函数没有自己的 home。
      superContext:
        superContext ||
        (fn.type === "ArrowFunctionExpression" &&
          (parent?.superContext ?? false)),
    };

    // 非箭头函数：声明隐藏 @this 绑定，用于词法 this 捕获（箭头函数经 up-scope 引用）。
    // 注意：必须在形参临时槽分配之后声明，避免打乱 pushFrame 对 0..paramCount-1 的约定。
    // arguments 走运行期 LOAD_ARGUMENTS（箭头函数向上取外层帧）。

    const params = field(fn, "params");
    const paramNodes: Node[] = [];
    if (Array.isArray(params)) {
      for (const param of params) {
        const p = asNode(param);
        if (p) paramNodes.push(p);
      }
    }

    // 第一遍：为所有固定形参分配连续的隐藏临时槽（0..fixed-1）。
    const temps: (BindingId | undefined)[] = [];
    for (const p of paramNodes) {
      if (p.type === "RestElement") {
        temps.push(undefined);
        continue;
      }
      const temp = this.nextBindingId++;
      const binding: Binding = {
        id: temp,
        name: `@arg${analyzed.params.length}`,
        kind: "parameter",
        scopeId: functionScope.id,
        functionId: id,
        slot: ctx.nextSlot++,
        captured: false,
        referenced: false,
        mutated: false,
        constructorInit: false,
      };
      this.bindings.set(temp, binding);
      analyzed.bindings.set(temp, binding);
      analyzed.params.push(temp);
      temps.push(temp);
    }

    // 非箭头函数：在形参临时槽之后声明隐藏 @this / @arguments 绑定，供形参
    // 默认值初始化器与函数体中的词法引用使用（默认值求值早于函数体）。
    if (!ctx.isArrow) {
      analyzed.thisBinding = this.declare(ctx, functionScope, "@this", "let");
      // 全局代码没有函数 arguments 对象：`arguments` 应作为普通变量处理，
      // 不声明隐藏 @arguments 绑定，避免遮蔽用户声明的 arguments 变量。
      if (!analyzed.globalCode) {
        analyzed.argumentsBinding = this.declare(
          ctx,
          functionScope,
          "@arguments",
          "let",
        );
      }
      analyzed.newTargetBinding = this.declare(
        ctx,
        functionScope,
        "@newTarget",
        "let",
      );
    }

    // NFE 名称绑定：槽位在形参临时槽之后分配，但必须在解析默认参数初始化器
    // 之前登记，否则初始化器里的同名标识符会被错误地解析成全局。
    if (fnNameScope && nfeName) {
      const bid = this.declare(ctx, fnNameScope, nfeName, "let");
      analyzed.fnNameBindingId = bid;
      analyzed.isNamedFunctionExpression = true;
      fnNameBindingIds.add(bid);
    }

    // 第二遍：声明模式中的具名绑定并生成初始化描述。
    // 普通标识符形参直接复用实参临时槽（结合名字并登记到函数作用域），
    // 省去 prologue 的“实参 → 具名绑定”拷贝，也不额外占用槽位。
    paramNodes.forEach((p, i) => {
      const temp = temps[i];
      let pattern: ParamPattern;
      if (p.type === "Identifier" && temp !== undefined) {
        const name = String(field(p, "name"));
        functionScope.bindings.set(name, temp);
        ctx.analyzed.references.set(p, { binding: temp, depth: 0 });
        pattern = { kind: "identifier", binding: temp, name };
      } else {
        pattern = this.declarePattern(p, ctx, functionScope);
      }
      analyzed.paramPatterns.push(pattern);
      analyzed.paramTemps.push(temp);
    });
    analyzed.fixedParamCount = analyzed.paramPatterns.filter(
      (pattern) => pattern.kind !== "rest",
    ).length;
    // 函数 length：首个默认参数（AssignmentPattern）或 rest 之前的形参个数。
    for (const p of paramNodes) {
      if (p.type === "RestElement" || p.type === "AssignmentPattern") break;
      analyzed.length++;
    }

    const body = asNode(field(fn, "body"));
    if (!body) throw new Error("M4: missing function body");
    if (body.type === "BlockStatement") {
      // 检测指令序言（directive prologue）中是否有 "use strict"。
      // 指令序言是函数体开头连续的字符串字面量表达式语句序列。
      // 规范要求字面量源码文本恰好是 "use strict" 或 'use strict'，
      // 含行连续符等转义的（如 'use str\ict'）不算 Use Strict Directive。
      const stmts = field(body, "body");
      const list = Array.isArray(stmts) ? stmts : [];
      for (const stmt of list) {
        const s = asNode(stmt);
        if (!s || s.type !== "ExpressionStatement") break;
        const expr = asNode(field(s, "expression"));
        if (
          !expr ||
          expr.type !== "Literal" ||
          typeof field(expr, "value") !== "string"
        )
          break;
        const raw = field(expr, "raw");
        const isUseStrict =
          typeof raw === "string"
            ? raw === '"use strict"' || raw === "'use strict'"
            : field(expr, "value") === "use strict";
        if (isUseStrict) {
          analyzed.strict = true;
          break;
        }
      }
      // 函数体块已由 analyzeFunction 解包，内部语句按普通语句遍历（嵌套块各自建作用域）。
      this.visitStatements(field(body, "body"), ctx, false);
    } else {
      // 简洁体箭头函数：函数体是一个表达式，按返回值遍历。
      this.visitExpression(body, ctx);
    }

    // 只读 arguments 快路径只适用于非严格、未映射、未被闭包捕获的函数；
    // 映射与捕获会经由形参单元格或外层作用域改写/共享对象，不能降级为普通对象。
    if (
      !analyzed.arrow &&
      !analyzed.strict &&
      analyzed.argumentsBinding !== undefined
    ) {
      const argBinding = this.bindings.get(analyzed.argumentsBinding);
      if (argBinding && !argBinding.captured) {
        analyzed.argumentsReadOnly = isArgumentsReadOnly(
          fn,
          analyzed,
          analyzed.argumentsBinding,
        );
      }
    }

    return analyzed;
  }

  /**
   * 匿名函数 / 箭头函数的 NamedEvaluation 取名：仅当子函数尚无显式名时写入。
   * 调用前须已 visitExpression，使 childByNode 建立映射。
   */
  override inferFunctionName(
    node: Node | undefined,
    name: string,
    ctx: FuncContext,
    target?: Node,
  ): void {
    if (!node || name === "" || name === "<anonymous>") return;
    // 括号包裹的赋值目标不是 IdentifierReference，不做命名推断
    // （`(fn) = function(){}` 的名字为空串）。括号不产生 AST 节点，
    // 只能比较源偏移。
    if (target !== undefined && node.start > target.start) return;
    const child = ctx.analyzed.childByNode.get(node);
    if (child && child.name === "") child.name = name;
  }
}

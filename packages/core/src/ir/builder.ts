/**
 * IR 构建器：把（已分析的）AST 函数降级为栈式 IR。
 *
 * 局部变量用 BindingId + 环境深度表达：depth=0 走本函数环境，depth>0 走祖先
 * 环境（共享 Cell）。嵌套函数通过 MAKE_CLOSURE 捕获当前环境生成闭包值。
 *
 * 具体降级按 AST 类别分在 builder/ 下的各层，本文件只负责函数入口与收尾。
 */

import { asNode, field } from "../frontend/parser/ast-types.js";
import type { AnalyzedFunction, ParamPattern } from "../analysis/scope.js";
import type { BindingId } from "../analysis/binding.js";
import { type FunctionIR } from "./nodes.js";
import { StatementBuilder } from "./builder/statements.js";

/** 参数 / 解构模式里是否出现指向祖先函数的赋值目标。 */
function patternWritesOuter(pattern: ParamPattern | null | undefined): boolean {
  if (!pattern) return false;
  switch (pattern.kind) {
    case "identifier":
      return (pattern.depth ?? 0) > 0;
    case "default":
      return patternWritesOuter(pattern.left);
    case "rest":
      return patternWritesOuter(pattern.argument);
    case "object":
      return (
        pattern.properties.some((p) => patternWritesOuter(p.value)) ||
        patternWritesOuter(pattern.rest)
      );
    case "array":
      return pattern.elements.some((element) => patternWritesOuter(element));
    default:
      return false;
  }
}

/** 本函数（含参数初始化）是否读 / 写祖先函数的绑定。 */
function capturesOuterScope(analyzed: AnalyzedFunction): boolean {
  for (const ref of analyzed.references.values()) {
    if (ref !== null && ref.depth > 0) return true;
  }
  if (analyzed.paramPatterns.some(patternWritesOuter)) return true;
  for (const pattern of analyzed.declarationPatterns.values()) {
    if (patternWritesOuter(pattern)) return true;
  }
  return false;
}

export class IRBuilder extends StatementBuilder {
  build(): FunctionIR {
    const mappedArguments =
      !this.analyzed.strict &&
      this.analyzed.paramPatterns.length > 0 &&
      this.analyzed.paramPatterns.every(
        (pattern) => pattern.kind === "identifier",
      );
    const locals = [
      ...this.analyzed.locals,
      ...this.tempBindings.map((b) => b.id),
    ];
    return {
      id: this.analyzed.id,
      name: this.analyzed.name,
      params: this.analyzed.params,
      length: this.analyzed.length,
      locals,
      blocks: this.blocks,
      entry: 0,
      sourceRange: { start: this.fn.start, end: this.fn.end },
      async: this.analyzed.async,
      strict: this.analyzed.strict,
      generator: this.analyzed.generator,
      arrow: this.analyzed.arrow,
      derived: this.analyzed.isDerivedConstructor,
      isClassConstructor: this.analyzed.isClassConstructor,
      isClassMethod:
        this.analyzed.classInfo !== undefined &&
        !this.analyzed.isClassConstructor,
      owningClassConstructorId:
        this.analyzed.classInfo !== undefined &&
        !this.analyzed.isClassConstructor
          ? this.analyzed.classInfo.ctor
          : undefined,
      owningClassSuperConstructorId:
        this.analyzed.classInfo !== undefined &&
        !this.analyzed.isClassConstructor
          ? this.analyzed.classInfo.superCtor
          : undefined,
      nfe: this.analyzed.isNamedFunctionExpression === true,
      mappedArguments,
      argumentsReadOnly:
        this.analyzed.argumentsReadOnly === true && !mappedArguments,
      // 体内创建了任何函数对象 → 本帧环境可能被闭包持有（保守判定：不区分
      // 闭包是否真的引用了本帧绑定，创建点本身即足以让环境逃逸）。
      hasNestedFunction: this.analyzed.children.length > 0,
      capturesOuter: capturesOuterScope(this.analyzed),
      prologueInstructionCount: this.prologueInstructionCount,
    };
  }

  compileBody(): void {
    // let/const/class 绑定在函数入口处于 TDZ：先标记，随后读写都受运行时
    // 检查约束，直到对应的声明初始化（init-binding）写入值。
    for (const binding of this.analyzed.bindings.values()) {
      if (
        binding.functionId === this.analyzed.id &&
        // using 绑定与 const 同语义：不可重新赋值，运行期 store-local 会抛 TypeError。
        (binding.kind === "let" ||
          binding.kind === "const" ||
          binding.kind === "using") &&
        // 隐藏绑定（@this / @arguments / @newTarget）由 prologue 直接写入，
        // 其 TDZ 语义依赖 initialized 标志，不走用户 let/const 的写检查。
        !binding.name.startsWith("@")
      ) {
        this.emit({ op: "mark-tdz", binding: binding.id });
        // 规范把 const / using 赋值定义为运行期 TypeError：入口即把单元标记为不可变，
        // 后续 store-local 会抛错；init-binding / REFRESH_BINDING 不受该检查影响。
        if (binding.kind === "const" || binding.kind === "using") {
          this.emit({ op: "mark-const", binding: binding.id });
        }
      }
    }
    // 命名函数表达式名称绑定：在函数入口初始化为当前函数句柄并标记 fnNameBinding。
    if (this.analyzed.fnNameBindingId !== undefined) {
      this.emit({ op: "init-fn-name", binding: this.analyzed.fnNameBindingId });
    }
    // var 提升：函数入口初始化为 undefined（块内 var 在块外仍可见）。
    for (const binding of this.analyzed.hoistedVars) {
      // `var arguments` 重复声明已有的 arguments 绑定，不是新变量，
      // 不能把它重置为 undefined。
      if (binding === this.analyzed.argumentsBinding) continue;
      this.emit({ op: "push-undefined" });
      this.emit({ op: "store-local", binding });
    }
    this.compilePrologue();
    // 早错：若编译期检测到早错（如重复 let/const、var 与词法绑定同名等），
    // 在函数入口处抛出 SyntaxError，由调用方捕获（与原生 JS 在调用时抛错一致）。
    if (this.analyzed.earlyError) {
      this.emit({ op: "load-global", name: "SyntaxError" });
      this.emit({ op: "push-const", value: this.analyzed.earlyError.message });
      this.emit({ op: "construct", argc: 1 });
      if (this.analyzed.generator) {
        // 生成器需要在创建对象时执行参数初始化/早错；bodyOffset 必须大于 0。
        // 用恒假分支保留一个可达的 prologue-end 块（优化器不会折叠
        // push-undefined 条件），实际执行时先抛错，断点不会到达。
        const marker = this.newBlock();
        const throwBlock = this.newBlock();
        this.emit({ op: "push-undefined" });
        this.terminate({
          op: "branch",
          then: marker.id,
          else: throwBlock.id,
        });
        this.current = throwBlock;
        this.terminate({ op: "throw" });
        this.current = marker;
        this.emit({ op: "prologue-end" });
        this.terminate({ op: "return" });
      } else {
        this.terminate({ op: "throw" });
      }
      return;
    }
    // 生成器函数：发射 prologue-end 标记，供编译器记录 bodyOffset。
    if (this.analyzed.generator) {
      this.emit({ op: "prologue-end" });
    }
    // 顶层 let / const / class 属于 realm 的全局词法环境：在入口先登记（未初始化，
    // 即 TDZ），重声明冲突在此抛出 SyntaxError。登记必须早于 var / 用户代码，
    // 这样「声明冲突」不会伴随任何副作用（规范要求先完成全部声明检查）。
    const lexicals = this.analyzed.globalLexicals;
    if (lexicals !== undefined) {
      for (const lexical of lexicals) {
        this.emit({
          op: "declare-global-lex",
          name: lexical.name,
          binding: lexical.binding,
        });
      }
    }
    // 全局代码模式：顶层 var / 函数声明须在全局对象上创建不可配置属性。
    // 先于用户代码声明，保证 `typeof x` 与 `this.x` 在声明前也是可观察的。
    for (const binding of this.analyzed.bindings.values()) {
      if (
        binding.functionId === this.analyzed.id &&
        binding.globalCode === true
      ) {
        this.emit({ op: "declare-global-var", name: binding.name });
      }
    }
    // 私有访问器（#x 的 getter/setter）：进入函数体前对 this 做品牌校验，
    // 使外层类的私有访问器被内层类调用时，非声明类实例抛 TypeError。
    // 静态访问器品牌为类句柄，实例访问器品牌为原型。
    const privStaticFlag = this.privateAccessorStaticFlag();
    if (privStaticFlag !== undefined) {
      this.emit({ op: "load-this" });
      this.emit({ op: "brand-check", static: privStaticFlag });
    }
    const body = asNode(field(this.fn, "body"));
    // 预扫描顶层 const 箭头函数，为调用点内联准备候选表。
    if (body?.type === "BlockStatement") {
      const statements = field(body, "body");
      if (Array.isArray(statements)) {
        const candidates = new Map<
          BindingId,
          {
            readonly child: AnalyzedFunction;
            readonly paramCount: number;
            readonly declaredEnd: number;
          }
        >();
        for (const raw of statements) {
          const stmt = asNode(raw);
          if (!stmt || stmt.type !== "VariableDeclaration") continue;
          if (field(stmt, "kind") !== "const") continue;
          const decls = field(stmt, "declarations");
          if (!Array.isArray(decls)) continue;
          for (const rawDecl of decls) {
            const decl = asNode(rawDecl);
            if (!decl) continue;
            const id = asNode(field(decl, "id"));
            const init = asNode(field(decl, "init"));
            if (!id || id.type !== "Identifier" || !init) continue;
            if (init.type !== "ArrowFunctionExpression") continue;
            if (field(init, "async") === true) continue;
            if (field(init, "generator") === true) continue;
            const params = field(init, "params");
            if (!Array.isArray(params)) continue;
            if (params.some((p) => asNode(p)?.type !== "Identifier")) {
              continue;
            }
            const initBody = asNode(field(init, "body"));
            if (!initBody || initBody.type === "BlockStatement") continue;
            const ref = this.analyzed.references.get(id);
            if (!ref || ref.depth !== 0) continue;
            const child = this.analyzed.childByNode.get(init);
            if (!child || child.params.length !== params.length) continue;
            const end =
              (stmt as { end?: unknown }).end ??
              (init as { end?: unknown }).end ??
              0;
            candidates.set(ref.binding, {
              child,
              paramCount: params.length,
              declaredEnd: typeof end === "number" ? end : 0,
            });
          }
        }
        if (candidates.size > 0) this.inlineArrowCandidates = candidates;
      }
      this.compileBlock(field(body, "body"));
    } else if (body) {
      // 简洁体箭头函数：表达式即返回值。
      this.compileExpression(body);
      this.terminate({ op: "return" });
    }
    // 函数体自然结束：显式返回（构造函数由运行时替换为 constructResult）。
    if (!this.isClosed(this.current.id)) this.terminate({ op: "return" });
  }
}

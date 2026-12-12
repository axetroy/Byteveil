/**
 * IR 构建器：把（已分析的）AST 函数降级为栈式 IR（M4：闭包版）。
 *
 * 局部变量用 BindingId + 环境深度表达：depth=0 走本函数环境，depth>0 走祖先
 * 环境（共享 Cell）。嵌套函数通过 MAKE_CLOSURE 捕获当前环境生成闭包值。
 */

import type {
  AnalyzedFunction,
  ClassInfo,
  ParamPattern,
  StaticInit,
} from "../analysis/scope.js";
import type { Binding, BindingId } from "../analysis/binding.js";
import { NO_NAME } from "../backend/bytecode/container.js";
import {
  asNode,
  field,
  type FunctionLikeNode,
  type Node,
} from "../frontend/parser/ast-types.js";
import { walk } from "../frontend/ast/visitor.js";
import type {
  BasicBlock,
  BinaryOperator,
  BlockId,
  FunctionIR,
  IRInstruction,
  Terminator,
} from "./nodes.js";

/**
 * 子表达式是否被括号包裹。
 *
 * 括号不产生 AST 节点，只能靠源偏移差判断：`(fn) = f` 的 AssignmentExpression
 * 起点是 `(`，而 left 的起点是 `fn`。规范里括号包裹的 LeftHandSideExpression
 * 不是 IdentifierReference，因此不做命名推断（`(fn) = function(){}` 的名字为 ""）。
 */
function isParenthesized(child: Node, parent: Node): boolean {
  return child.start > parent.start;
}

/** 匿名函数 / 箭头函数 / 类表达式才会获得 NameInference 推导的名字。 */
function isAnonymousFunctionLike(node: Node | undefined): boolean {
  if (!node) return false;
  if (
    node.type !== "FunctionExpression" &&
    node.type !== "ArrowFunctionExpression" &&
    node.type !== "ClassExpression"
  ) {
    return false;
  }
  const id = field(node, "id");
  return id === undefined || id === null;
}

/**
 * 检查函数（含参数默认值）是否可能用到 super。
 *
 * 用于判断对象字面量的方法 / 访问器是否需要 home 对象：`m(x = super.y) {}`
 * 的 super 在参数初始化时就会求值，漏掉参数会导致 home 缺失。
 * 直接 eval 也算命中：`m() { return eval("super.x"); }` 的方法体里没有 Super
 * 节点，但内联的 eval 体会在同一个帧里求值 super，同样需要 home。
 */
function functionContainsSuper(node: FunctionLikeNode): boolean {
  let hasSuper = false;
  const check = (root: Node | undefined): void => {
    if (!root) return;
    walk(root, (n) => {
      if (n.type === "Super") hasSuper = true;
      else if (n.type === "CallExpression") {
        const callee = asNode(field(n, "callee"));
        if (
          callee?.type === "Identifier" &&
          String(field(callee, "name")) === "eval"
        ) {
          hasSuper = true;
        }
      }
    });
  };
  const params = field(node, "params");
  if (Array.isArray(params)) {
    for (const param of params) check(asNode(param));
  }
  check(node.body);
  return hasSuper;
}

const TEMP_BINDING_BASE = 0x40000000;

/** 单个 using 资源：资源值槽、释放方法槽与是否异步释放。 */
interface UsingResource {
  readonly resource: BindingId;
  readonly method: BindingId;
  readonly isAsync: boolean;
}

/** 数组解构中提前求值的成员引用目标（lref），valueTemp 用于稍后写入。 */
interface PreparedMemberRef {
  readonly objTemp: BindingId;
  readonly keyTemp: BindingId;
  readonly valueTemp: BindingId;
}

export class IRBuilder {
  private readonly blocks: BasicBlock[] = [];
  private readonly closed = new Set<BlockId>();
  private readonly tempBindings: Binding[] = [];
  private readonly handlerStack: (BlockId | undefined)[] = [];
  /** 处理器块的类型；用于区分 catch 与 finally / 迭代器关闭处理器。 */
  private readonly handlerKinds = new Map<BlockId, "catch" | "finally">();
  private readonly breakStack: BlockId[] = [];
  private readonly continueStack: BlockId[] = [];
  /** 从内到外的 using 作用域（各块直接 containing 的 using 资源）。 */
  private readonly usingScopeStack: UsingResource[][] = [];
  private current: BasicBlock;
  private nextSlot: number;
  private tempCount = 0;
  /** 从内到外的 finally 块（用于 return/break/continue 时依次执行）。 */
  private readonly finallyStack: {
    thunk: () => void;
    breakDepth: number;
    continueDepth: number;
    /** finally 体内异常应去往的外层处理器。 */
    handler?: BlockId;
  }[] = [];
  /** 当前正在内联的 finally 体（其中 return 只执行外层 finally，避免无限递归）。 */
  private currentFinally: (() => void) | undefined;
  /** 标签目标栈：标签名 → { break, continue? }。 */
  private readonly labelStack: {
    name: string;
    break: BlockId;
    continue?: BlockId;
  }[] = [];

  private prologueInstructionCount = 0;
  /** 正在内联的 eval 体：表达式语句的完成值写入该槽（eval 返回最后完成值）。 */
  private evalCompletionTemp?: BindingId;
  /**
   * NamedEvaluation 为下一个匿名类表达式推断出的名字。
   *
   * 匿名类的 name 必须在静态字段 / 静态块求值之前就位（规范在 MakeClassConstructor
   * 之后、静态元素之前 SetFunctionName），而赋值 / 声明处的命名发生在类求值之后，
   * 因此把推断名提前带给 compileClass。
   */
  private classNameInfer?: string;
  /** 数组解构元素提前求值的成员引用：pattern → 已求值的 obj / key / value 槽。 */
  private readonly preparedMemberRefs = new Map<
    ParamPattern,
    PreparedMemberRef
  >();

  constructor(
    private readonly analyzed: AnalyzedFunction,
    private readonly fn: FunctionLikeNode,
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
      nfe: this.analyzed.isNamedFunctionExpression === true,
      mappedArguments:
        !this.analyzed.strict &&
        this.analyzed.paramPatterns.length > 0 &&
        this.analyzed.paramPatterns.every(
          (pattern) => pattern.kind === "identifier",
        ),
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
    // 必须先于参数初始化（compilePrologue）：参数默认值中的 sloppy 直接 eval
    // 可以声明 var（如 eval('var x = 1')），该 var 与函数体共享变量环境；
    // 若提升在参数初始化之后执行，会把 eval 写入的值重置为 undefined。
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
    // 例外是 sloppy 直接 eval 引入的 var：它们只在 eval 执行时才创建。
    const evalGlobal = this.evalGlobalBindings();
    for (const binding of this.analyzed.bindings.values()) {
      if (
        binding.functionId === this.analyzed.id &&
        binding.globalCode === true &&
        !evalGlobal.has(binding.id)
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
    if (body?.type === "BlockStatement") {
      this.compileBlock(field(body, "body"));
    } else if (body) {
      // 简洁体箭头函数：表达式即返回值。
      this.compileExpression(body);
      this.terminate({ op: "return" });
    }
    // 函数体自然结束：显式返回（构造函数由运行时替换为 constructResult）。
    if (!this.isClosed(this.current.id)) this.terminate({ op: "return" });
  }

  // —— 参数初始化（默认 / rest / 解构）——
  private compilePrologue(): void {
    const patterns = this.analyzed.paramPatterns;
    const temps = this.analyzed.paramTemps;
    const fixed = this.analyzed.fixedParamCount;

    // arguments 对象在参数初始化之前创建：默认参数初始化器可以引用它。
    if (
      this.analyzed.argumentsBinding !== undefined &&
      this.analyzed.bindings.get(this.analyzed.argumentsBinding)?.referenced ===
        true
    ) {
      this.emit({ op: "load-arguments" });
      this.emit({
        op: "store-local",
        binding: this.analyzed.argumentsBinding,
      });
    }

    for (let i = 0; i < patterns.length; i++) {
      const pattern = patterns[i]!;
      if (pattern.kind === "rest") {
        // rest：从固定参数之后收集实参为数组。
        this.emit({ op: "rest", start: fixed });
        this.initPattern(pattern.argument, true);
      } else {
        const temp = temps[i];
        if (temp === undefined) {
          throw new Error("IR build error: fixed parameter missing temp slot");
        }
        // 普通标识符形参已与实参临时槽合并：无需拷贝。
        if (pattern.kind === "identifier" && pattern.binding === temp) {
          continue;
        }
        this.emit({ op: "load-local", binding: temp });
        this.initPattern(pattern, true);
      }
    }

    // 词法 this / arguments：非箭头函数把帧的 this 与 arguments 存入隐藏绑定，
    // 供本函数及嵌套箭头函数经 up-scope 读取（跨 callSync 边界也正确）。
    // 派生类构造器在 super() 之前不写 @this：绑定保持未初始化，使任何 this
    // 读取（含嵌套箭头）都触发 TDZ ReferenceError，super() 之后才由调用点写入。
    // 未被引用的 @this/@arguments/@newTarget 不必初始化，直接省去 prologue 指令。
    if (this.analyzed.thisBinding !== undefined) {
      const referenced = (binding: BindingId | undefined): boolean =>
        binding !== undefined &&
        this.analyzed.bindings.get(binding)?.referenced === true;

      if (!this.analyzed.isDerivedConstructor) {
        if (referenced(this.analyzed.thisBinding)) {
          this.emit({ op: "load-this" });
          this.emit({ op: "store-local", binding: this.analyzed.thisBinding });
        }
        // 基类构造器：初始化实例品牌（私有成员访问凭此区分多次求值）。
        if (this.analyzed.classInfo?.ctor === this.analyzed.id) {
          this.emit({ op: "init-brand" });
        }
      }
      if (referenced(this.analyzed.newTargetBinding)) {
        this.emit({ op: "load-new-target" });
        this.emit({
          op: "store-local",
          binding: this.analyzed.newTargetBinding!,
        });
      }
    }
  }

  /** 栈顶为待初始化的值，按模式写入绑定（可能创建基本块）。 */
  /** 数组解构：在 IteratorStep 之前求值成员目标的引用（lref）。
   *  规范要求先求值 DestructuringAssignmentTarget，再取下一个迭代值；这样
   *  目标求值抛错时迭代器尚未前进，IteratorClose 的行为才能与原生一致。 */
  private prepareMemberRef(pattern: ParamPattern | undefined): void {
    let target = pattern;
    if (target?.kind === "default") target = target.left;
    if (target?.kind === "rest") target = target.argument;
    if (target?.kind !== "member") return;
    const propNode = target.property;
    // 私有成员写回（#x）不能当普通属性处理，交由 initPattern 的品牌安全路径。
    if (propNode.type === "PrivateIdentifier") return;
    const objTemp = this.newTemp();
    const keyTemp = this.newTemp();
    const valueTemp = this.newTemp();
    this.compileExpression(asNode(field(target.object, "object"))!);
    this.emit({ op: "store-local", binding: objTemp });
    if (target.computed) {
      // 计算属性键只求值一次；ToPropertyKey 延后到 PutValue（set-property），
      // 这样对象的副作用顺序与规范一致。
      this.compileExpression(target.property);
    } else {
      this.emit({
        op: "push-const",
        value:
          target.property.type === "Identifier"
            ? String(field(target.property, "name"))
            : (field(target.property, "value") as never),
      });
    }
    this.emit({ op: "store-local", binding: keyTemp });
    this.preparedMemberRefs.set(target, { objTemp, keyTemp, valueTemp });
  }

  private initPattern(pattern: ParamPattern, isDeclaration = false): void {
    switch (pattern.kind) {
      case "identifier":
        this.storeBinding(pattern.binding, pattern.depth ?? 0, isDeclaration);
        return;

      case "global":
        // 未绑定标识符：写全局对象。严格模式下必须先确认全局属性已存在，
        // 否则 PutValue 应抛 ReferenceError；解构目标需要消费栈顶值。
        if (this.analyzed.strict) {
          const value = this.newTemp();
          const throwBlock = this.newBlock();
          const assignBlock = this.newBlock();
          const endBlock = this.newBlock();
          this.emit({ op: "store-local", binding: value });
          this.emit({ op: "push-const", value: pattern.name });
          this.emit({ op: "load-global", name: "globalThis" });
          this.emit({ op: "binary", operator: "in" });
          this.terminate({
            op: "branch",
            then: assignBlock.id,
            else: throwBlock.id,
          });
          this.start(throwBlock.id);
          this.emit({ op: "load-global", name: "ReferenceError" });
          this.emit({
            op: "push-const",
            value: `cannot assign to unresolvable reference '${pattern.name}'`,
          });
          this.emit({ op: "construct", argc: 1 });
          this.terminate({ op: "throw" });
          this.start(assignBlock.id);
          this.emit({ op: "load-local", binding: value });
          this.emitWriteGlobal(pattern.name);
          this.emit({ op: "pop" });
          this.terminate({ op: "jump", target: endBlock.id });
          this.start(endBlock.id);
          return;
        }
        // emitWriteGlobal 保留赋值结果（赋值表达式语义），解构目标需要消费它。
        this.emitWriteGlobal(pattern.name);
        this.emit({ op: "pop" });
        return;

      case "const-write":
        this.emit({ op: "pop" });
        this.emitThrowExpression(
          `Assignment to constant variable '${pattern.name}'`,
        );
        return;

      case "member": {
        const prepared = this.preparedMemberRefs.get(pattern);
        if (prepared) {
          // 引用已在 IteratorStep 之前求值：此处只写入值并清理缓存。
          this.emit({ op: "store-local", binding: prepared.valueTemp });
          this.emit({ op: "load-local", binding: prepared.objTemp });
          this.emit({ op: "load-local", binding: prepared.keyTemp });
          this.emit({ op: "load-local", binding: prepared.valueTemp });
          this.emit({ op: "set-property" });
          this.preparedMemberRefs.delete(pattern);
          return;
        }
        // 解构目标 obj.#x：私有字段 / 方法 / 访问器必须按品牌安全写入，
        // 不能当普通属性处理（否则会用错误键静默写失败）。
        const propNode = pattern.property;
        if (propNode.type === "PrivateIdentifier") {
          const p = this.resolvePriv(String(field(propNode, "name")));
          const privValueTemp = this.newTemp();
          this.emit({ op: "store-local", binding: privValueTemp });
          this.compileExpression(asNode(field(pattern.object, "object"))!);
          if (p.kind === "accessor" || p.kind === "method") {
            const privKey = this.privMethodKey(p.privId);
            if (p.setFnId === undefined) {
              // 私有方法 / 只有 getter 的访问器不可写：PutValue 抛 TypeError。
              this.emit({ op: "pop" });
              this.emitThrowExpression(
                "Byteveil VM: cannot set private accessor without a setter",
              );
              // 抛错块不可达；丢弃其表达式结果以恢复净零栈效应。
              this.emit({ op: "pop" });
              return;
            }
            this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
            this.emit({ op: "push-const", value: privKey });
            this.emit({ op: "load-local", binding: privValueTemp });
            this.emit({ op: "set-property" });
          } else if (p.kind === "static") {
            // 静态字段与接收者无关：丢弃接收者，直接写模块槽。
            this.emit({ op: "pop" });
            this.emit({ op: "load-local", binding: privValueTemp });
            this.emit({ op: "set-priv-static", priv: p.privId });
          } else {
            this.emit({ op: "load-local", binding: privValueTemp });
            this.emit({ op: "set-priv", priv: p.privId });
          }
          return;
        }
        // 解构赋值目标 obj.x / obj[k]：先暂存待写入的值（消费栈顶），
        // 再求值对象与键，set-property 消费 [obj, key, value]，净效应 0。
        const valueTemp = this.newTemp();
        this.emit({ op: "store-local", binding: valueTemp });
        this.compileExpression(asNode(field(pattern.object, "object"))!);
        if (pattern.computed) this.compileExpression(pattern.property);
        else
          this.emit({
            op: "push-const",
            value:
              pattern.property.type === "Identifier"
                ? String(field(pattern.property, "name"))
                : (field(pattern.property, "value") as never),
          });
        this.emit({ op: "load-local", binding: valueTemp });
        this.emit({ op: "set-property" });
        return;
      }

      case "default": {
        // [v] → 若 v === undefined 则用默认值
        this.emit({ op: "dup" });
        this.emit({ op: "push-undefined" });
        this.emit({ op: "binary", operator: "===" });
        const defaultBlock = this.newBlock();
        const endBlock = this.newBlock();
        this.terminate({
          op: "branch",
          then: defaultBlock.id,
          else: endBlock.id,
        });
        this.start(defaultBlock.id);
        this.emit({ op: "pop" }); // 丢弃条件
        this.compileNamedExpression(
          pattern.defaultExpr,
          pattern.left.kind === "identifier" &&
            pattern.left.name !== undefined &&
            isAnonymousFunctionLike(pattern.defaultExpr)
            ? pattern.left.name
            : undefined,
        );
        this.terminate({ op: "jump", target: endBlock.id });
        this.start(endBlock.id);
        this.initPattern(pattern.left, isDeclaration);
        return;
      }

      case "rest":
        // rest 只能出现在末尾，其 argument 为标识符或模式
        this.initPattern(pattern.argument, isDeclaration);
        return;

      case "object": {
        const objTemp = this.newTemp();
        this.emit({ op: "store-local", binding: objTemp });
        // RequireObjectCoercible：若值为 null 或 undefined 则抛 TypeError。
        const throwBlock = this.newBlock();
        const continueBlock = this.newBlock();
        this.emit({ op: "load-local", binding: objTemp });
        this.emit({ op: "push-const", value: null });
        this.emit({ op: "binary", operator: "==" });
        this.terminate({
          op: "branch",
          then: throwBlock.id,
          else: continueBlock.id,
        });
        this.start(throwBlock.id);
        this.emit({ op: "load-global", name: "TypeError" });
        this.emit({
          op: "push-const",
          value: "Cannot destructure value as it is null or undefined",
        });
        this.emit({ op: "construct", argc: 1 });
        this.terminate({ op: "throw" });
        this.start(continueBlock.id);
        // 已消费属性键：静态键在编译期确定，计算键在求值时暂存，供 rest 时排除。
        const excludedKeys: { name?: string; binding?: BindingId }[] = [];
        for (const prop of pattern.properties) {
          if (prop.computed) {
            // 计算键必须先于源对象求值，与规范求值顺序一致。
            // 栈需保持 [obj, key] 供 GET_PROP 使用，故将键暂存在临时槽。
            this.compileExpression(prop.key);
            this.emit({ op: "to-property-key" });
            const keyTemp = this.newTemp();
            this.emit({ op: "store-local", binding: keyTemp });
            if (pattern.rest) excludedKeys.push({ binding: keyTemp });
            this.prepareMemberRef(prop.value);
            this.emit({ op: "load-local", binding: objTemp });
            this.emit({ op: "load-local", binding: keyTemp });
            this.emit({ op: "get-property" });
          } else {
            // 对象解构的赋值目标引用先于取值求值；成员目标的键在 PutValue 时
            // 才做 ToPropertyKey，与规范求值顺序一致。
            this.prepareMemberRef(prop.value);
            this.emit({ op: "load-local", binding: objTemp });
            const key = prop.key;
            const name =
              key.type === "Identifier"
                ? String(field(key, "name"))
                : (field(key, "value") as string);
            // 非计算键直接用 GET_PROP_CONST，省掉每个属性的键临时槽与
            // PUSH_CONST / STORE_LOCAL / LOAD_LOCAL 往返。
            this.emit({ op: "get-property-const", key: name });
            // 排除集合按字符串比较：数字字面量键（`{0: x, ...r}`）要转成 "0"，
            // 否则与 [[OwnPropertyKeys]] 给出的字符串键对不上。
            if (pattern.rest) excludedKeys.push({ name: String(name) });
          }
          this.initPattern(prop.value, isDeclaration);
        }
        // 对象 rest：CopyDataProperties(target, source, excludedNames)。
        // 必须先 [[OwnPropertyKeys]] 再按顺序对「未被排除」的键取
        // [[GetOwnProperty]]：用 Object.assign 再 delete 会对排除键也调用
        // gopd / Get（Proxy 陷阱次数与顺序都不符合规范）。
        if (pattern.rest) {
          const restTemp = this.newTemp();
          this.emit({ op: "load-local", binding: objTemp });
          for (const key of excludedKeys) {
            if (key.binding !== undefined) {
              this.emit({ op: "load-local", binding: key.binding });
            } else {
              this.emit({ op: "push-const", value: key.name! });
            }
          }
          this.emit({ op: "copy-data-excluded", count: excludedKeys.length });
          this.emit({ op: "store-local", binding: restTemp });
          this.emit({ op: "load-local", binding: restTemp });
          this.initPattern(pattern.rest, isDeclaration);
        }
        return;
      }

      case "array": {
        const arrTemp = this.newTemp();
        this.emit({ op: "store-local", binding: arrTemp });
        // GetIterator：调用 arr[Symbol.iterator]()，若抛错则传播，不需要 IteratorClose。
        const iterTemp = this.newTemp();
        this.emit({ op: "load-local", binding: arrTemp });
        this.emit({ op: "get-iterator" });
        this.emit({ op: "store-local", binding: iterTemp });
        // 迭代器尚未推进时 done 为 false：目标求值抛错仍需 IteratorClose。
        const doneTemp = this.newTemp();
        this.emit({ op: "push-const", value: false });
        this.emit({ op: "store-local", binding: doneTemp });
        // 为 abrupt completion 设置 IteratorClose 处理器。注意受保护区域必须
        // 从成功取得迭代器之后开始：GetIterator 本身抛错时没有可关闭的迭代器。
        const closeHandlerBlock = this.newBlock();
        this.markFinallyHandler(closeHandlerBlock.id);
        const endBlock = this.newBlock();
        const protectedBlock = this.newBlock();
        const prevHandler = this.current.handler;
        this.terminate({ op: "jump", target: protectedBlock.id });
        this.start(protectedBlock.id);
        this.setHandler(this.current, closeHandlerBlock.id);
        // done 在 IteratorStep 时读取一次并缓存：闭包检查不能再触发 done getter，
        // 也保证嵌套解构抛错时能判断迭代器是否已耗尽（已耗尽不调用 return）。
        pattern.elements.forEach((element) => {
          // 先求值元素的成员目标引用（若有），再调用 next()：规范顺序要求
          // DestructuringAssignmentTarget 的求值早于 IteratorStep。
          this.prepareMemberRef(element ?? undefined);
          // IteratorStep：调用 iter.next()
          this.emit({ op: "load-local", binding: iterTemp });
          this.emit({ op: "iterator-step" });
          const resultTemp = this.newTemp();
          this.emit({ op: "store-local", binding: resultTemp });
          this.emit({ op: "load-local", binding: resultTemp });
          this.emit({ op: "push-const", value: "done" });
          this.emit({ op: "get-property" });
          this.emit({ op: "store-local", binding: doneTemp });
          if (element?.kind === "rest") {
            // rest：收集剩余元素到数组
            const restArrTemp = this.newTemp();
            this.emit({ op: "new-array", length: 0 });
            this.emit({ op: "store-local", binding: restArrTemp });
            const loopBlock = this.newBlock();
            const loopBodyBlock = this.newBlock();
            const endLoopBlock = this.newBlock();
            this.terminate({ op: "jump", target: loopBlock.id });
            this.start(loopBlock.id);
            this.emit({ op: "load-local", binding: doneTemp });
            this.terminate({
              op: "branch",
              then: endLoopBlock.id,
              else: loopBodyBlock.id,
            });
            this.start(loopBodyBlock.id);
            // restArr[restArr.length] = result.value
            this.emit({ op: "load-local", binding: restArrTemp });
            this.emit({ op: "dup" });
            this.emit({ op: "push-const", value: "length" });
            this.emit({ op: "get-property" });
            this.emit({ op: "load-local", binding: resultTemp });
            this.emit({ op: "push-const", value: "value" });
            this.emit({ op: "get-property" });
            this.emit({ op: "set-property" });
            // result = iter.next()，并同步缓存 done
            this.emit({ op: "load-local", binding: iterTemp });
            this.emit({ op: "iterator-step" });
            this.emit({ op: "store-local", binding: resultTemp });
            this.emit({ op: "load-local", binding: resultTemp });
            this.emit({ op: "push-const", value: "done" });
            this.emit({ op: "get-property" });
            this.emit({ op: "store-local", binding: doneTemp });
            this.terminate({ op: "jump", target: loopBlock.id });
            this.start(endLoopBlock.id);
            this.emit({ op: "load-local", binding: restArrTemp });
            this.initPattern(element.argument, isDeclaration);
            return;
          }
          // 非 rest：根据缓存的 done 决定值
          this.emit({ op: "load-local", binding: doneTemp });
          const doneBlock = this.newBlock();
          const notDoneBlock = this.newBlock();
          const assignBlock = this.newBlock();
          this.terminate({
            op: "branch",
            then: doneBlock.id,
            else: notDoneBlock.id,
          });
          this.start(doneBlock.id);
          this.emit({ op: "push-undefined" });
          this.terminate({ op: "jump", target: assignBlock.id });
          this.start(notDoneBlock.id);
          this.emit({ op: "load-local", binding: resultTemp });
          this.emit({ op: "push-const", value: "value" });
          this.emit({ op: "get-property" });
          this.terminate({ op: "jump", target: assignBlock.id });
          this.start(assignBlock.id);
          if (element) this.initPattern(element, isDeclaration);
          else this.emit({ op: "pop" });
        });
        // 受保护区域到此结束：正常完成路径（含 IteratorClose 检查）必须放到
        // 不受 close handler 保护的块，避免 return() 抛错时被再次 close。
        const savedHandler = this.current.handler;
        const savedHandlerKind = this.current.handlerKind;
        this.setHandler(this.current, prevHandler);
        const afterProtectedBlock = this.newBlock();
        this.current.handler = savedHandler;
        this.current.handlerKind = savedHandlerKind;
        if (!this.isClosed(this.current.id)) {
          this.terminate({ op: "jump", target: afterProtectedBlock.id });
        }
        this.start(afterProtectedBlock.id);
        // IteratorClose：若未耗尽则调用 iter.return()
        {
          this.emit({ op: "load-local", binding: doneTemp });
          const closeBlock = this.newBlock();
          const endCloseBlock = this.newBlock();
          this.terminate({
            op: "branch",
            then: endCloseBlock.id,
            else: closeBlock.id,
          });
          this.start(closeBlock.id);
          this.emit({ op: "load-local", binding: iterTemp });
          this.emit({ op: "iterator-close" });
          this.terminate({ op: "jump", target: endCloseBlock.id });
          this.start(endCloseBlock.id);
        }
        // 正常完成：跳到 end。
        if (!this.isClosed(this.current.id))
          this.terminate({ op: "jump", target: endBlock.id });
        // closeHandler 块：throw 完成时调用 IteratorClose 后重新抛出原始异常。
        // 必须使用 ITERATOR_CLOSE_THROW：规范要求以 throw 完成关闭迭代器时，
        // 忽略 GetMethod / Call / 返回值检查过程中的所有错误，保留原始异常。
        this.start(closeHandlerBlock.id);
        this.setHandler(closeHandlerBlock, prevHandler);
        // 迭代器已耗尽（含嵌套解构抛错的场景）时不调用 return，直接重抛。
        {
          const skipCloseBlock = this.newBlock();
          const closeThrowBlock = this.newBlock();
          this.emit({ op: "load-local", binding: doneTemp });
          this.terminate({
            op: "branch",
            then: skipCloseBlock.id,
            else: closeThrowBlock.id,
          });
          this.start(closeThrowBlock.id);
          this.emit({ op: "load-local", binding: iterTemp });
          this.emit({ op: "iterator-close-throw" });
          this.terminate({ op: "throw" });
          this.start(skipCloseBlock.id);
          this.terminate({ op: "throw" });
        }
        // end 块。
        this.start(endBlock.id);
        this.setHandler(endBlock, prevHandler);
        return;
      }
    }
  }

  // —— 基本块管理 ——
  private newBlock(): BasicBlock {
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
    };
    this.blocks.push(block);
    return block;
  }

  private currentHandler(): BlockId | undefined {
    return this.handlerStack[this.handlerStack.length - 1];
  }

  /** 把块标记为清理处理器（finally / 迭代器关闭），完成信号也会进入它。 */
  private markFinallyHandler(id: BlockId): void {
    this.handlerKinds.set(id, "finally");
  }

  /** 设置块的异常处理器，并同步记录处理器类型。 */
  private setHandler(block: BasicBlock, handler: BlockId | undefined): void {
    block.handler = handler;
    block.handlerKind =
      handler === undefined
        ? undefined
        : (this.handlerKinds.get(handler) ?? "catch");
  }

  private findLabel(
    name: string,
  ): { name: string; break: BlockId; continue?: BlockId } | undefined {
    for (let i = this.labelStack.length - 1; i >= 0; i--) {
      if (this.labelStack[i]!.name === name) return this.labelStack[i];
    }
    return undefined;
  }

  private start(id: BlockId): void {
    this.current = this.blocks[id]!;
  }

  private emit(instruction: IRInstruction): void {
    if (this.closed.has(this.current.id)) {
      throw new Error(
        "IR build error: appending instruction to a terminated block",
      );
    }
    this.current.instructions.push(instruction);
  }

  private terminate(terminator: Terminator): void {
    if (this.closed.has(this.current.id)) {
      throw new Error("IR build error: block terminated twice");
    }
    this.current.terminator = terminator;
    this.closed.add(this.current.id);
  }

  private isClosed(id: BlockId): boolean {
    return this.closed.has(id);
  }

  /** eval 体内 break/continue 等空完成会清除已记录的完成值。 */
  private resetEvalCompletion(): void {
    if (this.evalCompletionTemp === undefined) return;
    this.emit({ op: "push-undefined" });
    this.emit({ op: "store-local", binding: this.evalCompletionTemp });
  }

  /** 语句的完成值是否需要在使用前清空：内联 eval 未记录这些语句的完成值。 */
  private statementClearsEvalCompletion(node: Node): boolean {
    switch (node.type) {
      case "IfStatement":
      case "WhileStatement":
      case "DoWhileStatement":
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "SwitchStatement":
        return true;
      // 标签语句的完成值同其主体（`l: while (…) ;` 仍是空完成）。
      case "LabeledStatement": {
        const body = asNode(field(node, "body"));
        return body !== undefined && this.statementClearsEvalCompletion(body);
      }
      default:
        return false;
    }
  }

  private newTemp(): BindingId {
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

  /** sloppy 直接 eval 引入的全局 var 绑定集合（不参与入口提升）。 */
  private evalGlobalBindings(): Set<BindingId> {
    const out = new Set<BindingId>();
    const map = this.analyzed.evalGlobalVars;
    if (map === undefined) return out;
    for (const ids of map.values()) for (const id of ids) out.add(id);
    return out;
  }

  /** 全局代码模式下，该绑定对应的全局属性名；普通绑定返回 undefined。 */
  private globalSyncName(binding: BindingId): string | undefined {
    return this.analyzed.globalBindings.get(binding);
  }

  // —— 绑定读写（按深度选择本/祖先环境）——
  private loadBinding(binding: BindingId, depth: number): void {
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

  private storeBinding(
    binding: BindingId,
    depth: number,
    isDeclaration = false,
  ): void {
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
    if (depth === 0) this.emit({ op: "store-local", binding });
    else this.emit({ op: "store-up", depth, binding });
    if (globalName !== undefined) {
      this.emit({ op: "set-global-var", name: globalName });
    }
  }

  // —— 语句降级 ——
  /** 判断节点是否为 using / await using 声明。 */
  private isUsingDeclaration(node: Node): boolean {
    if (node.type !== "VariableDeclaration") return false;
    const kind = String(field(node, "kind"));
    return kind === "using" || kind === "await using";
  }

  /**
   * 编译一个块：若块内直接包含 using 声明，则建立隐式 try/finally 作用域，
   * 在块正常结束 / 异常 / return 时逆序释放资源；否则按普通语句序列编译。
   */
  private compileBlock(statements: unknown): void {
    if (!Array.isArray(statements)) return;
    const hasUsing = statements.some((statement) => {
      const node = asNode(statement);
      return node !== undefined && this.isUsingDeclaration(node);
    });
    if (hasUsing) this.compileUsingScope(statements);
    else this.compileStatements(statements);
  }

  /** 以隐式 try/finally 编译 using 作用域（释放逻辑放在 finally 路径）。 */
  private compileUsingScope(statements: unknown[]): void {
    this.compileUsingScopeBody(() => this.compileStatements(statements));
  }

  /** 用隐式 try/finally 包裹任意语句体，供块与 for 头部 using 复用。 */
  private compileUsingScopeBody(bodyThunk: () => void): void {
    const rethrowBlock = this.newBlock();
    this.markFinallyHandler(rethrowBlock.id);
    const endBlock = this.newBlock();
    const resources: UsingResource[] = [];
    this.usingScopeStack.push(resources);

    const disposeThunk = () => this.compileDisposals(resources);

    // try 体：异常处理器指向 rethrow 块（释放后重抛）。
    this.setHandler(this.current, rethrowBlock.id);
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
  private compileDisposals(resources: UsingResource[]): void {
    for (let i = resources.length - 1; i >= 0; i--) {
      const resource = resources[i]!;
      // 栈序 [resource, method]：DISPOSE 先弹 method 再弹 resource。
      // 初始化失败的资源尚未记录释放方法，用可选读取避免清理阶段抛 ReferenceError。
      this.emit({ op: "load-local-optional", binding: resource.resource });
      this.emit({ op: "load-local-optional", binding: resource.method });
      this.emit({ op: "dispose", isAsync: resource.isAsync });
    }
  }

  private compileStatements(statements: unknown): void {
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
   * 编译函数声明：生成闭包并绑定到其名（供提升）。
   * eval 声明的函数在模块函数表中是匿名的（避免未声明标识符按名字解析到它），
   * 因此这里需要用 set-function-name 补回源码中的名字。
   */
  private compileFunctionDeclaration(node: Node, restoreName = false): void {
    const child = this.analyzed.childByNode.get(node);
    if (!child)
      throw new Error("IR build error: missing nested function analysis");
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
  private compileFunctionExpression(node: Node): number {
    const child = this.analyzed.childByNode.get(node);
    if (!child)
      throw new Error("IR build error: missing nested function analysis");
    return child.id;
  }

  private compileStatement(node: Node): void {
    // eval 体：if / 循环 / switch 可能以非空完成值结束却未记录该值，
    // 执行前先清空旧值（UpdateEmpty 语义）；声明与空语句不覆盖旧值。
    if (this.statementClearsEvalCompletion(node)) this.resetEvalCompletion();
    switch (node.type) {
      case "BlockStatement":
        this.compileBlock(field(node, "body"));
        return;

      case "VariableDeclaration": {
        const declarations = field(node, "declarations");
        if (!Array.isArray(declarations)) return;
        const kind = String(field(node, "kind"));
        const isAwaitUsing = kind === "await using";
        const isUsing = kind === "using" || isAwaitUsing;

        for (const declaration of declarations) {
          const declarator = asNode(declaration);
          if (!declarator) continue;
          const idNode = asNode(field(declarator, "id"))!;
          const init = asNode(field(declarator, "init"));

          if (isUsing) {
            // using / await using：求值资源 → 暂存 → 取释放方法 → 绑定变量，
            // 并登记到当前 using 作用域，块结束时逆序释放。
            // using 声明的匿名函数 / 类表达式按绑定名推断 name。
            if (init) {
              const usingName =
                idNode.type === "Identifier" && isAnonymousFunctionLike(init)
                  ? String(field(idNode, "name"))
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
          const initNode = asNode(field(declarator, "init"));
          if (initNode) {
            const initName =
              idNode.type === "Identifier" && isAnonymousFunctionLike(initNode)
                ? String(field(idNode, "name"))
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
        this.compileFunctionDeclaration(node);
        return;

      case "ClassDeclaration": {
        const idNode = asNode(field(node, "id"));
        const ref = idNode ? this.analyzed.references.get(idNode) : undefined;
        if (!ref)
          throw new Error("IR build error: class declaration missing binding");
        // 先写入类绑定，使静态字段初始化器能引用类名。
        this.compileClass(node, ref.binding, ref.depth);
        this.storeBinding(ref.binding, ref.depth, true);
        return;
      }

      case "ReturnStatement": {
        const argument = asNode(field(node, "argument"));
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
        this.compileExpression(asNode(field(node, "argument"))!);
        this.terminate({ op: "throw" });
        return;

      case "TryStatement":
        this.compileTry(node);
        return;

      case "ExpressionStatement":
        this.compileExpression(asNode(field(node, "expression"))!);
        // eval 体：记录每个表达式语句的完成值，最终作为 eval 的返回值。
        if (this.evalCompletionTemp !== undefined) {
          this.emit({ op: "dup" });
          this.emit({ op: "store-local", binding: this.evalCompletionTemp });
        }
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

      case "LabeledStatement": {
        const labelName = String(field(asNode(field(node, "label"))!, "name"));
        const body = asNode(field(node, "body"))!;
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
        const labelNode = asNode(field(node, "label"));
        if (labelNode) {
          const name = String(field(labelNode, "name"));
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
        const labelNode = asNode(field(node, "label"));
        if (labelNode) {
          const name = String(field(labelNode, "name"));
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
        this.compileSwitch(node);
        return;

      case "DebuggerStatement":
        return;

      case "ForInStatement":
        this.compileForIn(node);
        return;

      case "ForOfStatement":
        this.compileForOf(node);
        return;

      case "DoWhileStatement":
        this.compileDoWhile(node);
        return;

      case "EmptyStatement":
        return;

      default:
        throw new Error(`IR build error: unsupported statement ${node.type}`);
    }
  }

  private compileTry(node: Node): void {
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
          // finally 正常完成时的值不参与 try 语句的完成值，抑制记录。
          const savedCompletion = this.evalCompletionTemp;
          this.evalCompletionTemp = undefined;
          this.compileStatement(finalizer!);
          this.evalCompletionTemp = savedCompletion;
        }
      : undefined;

    // 先创建 catch / rethrow / end 块（此时 handler 栈仍为外层，正确继承外层处理器）。
    const catchBlock = hasCatch ? this.newBlock() : undefined;
    const rethrowBlock = this.newBlock();
    this.markFinallyHandler(rethrowBlock.id);
    const endBlock = this.newBlock();
    const handlerId = hasCatch ? catchBlock!.id : rethrowBlock.id;

    // try 体：起始块标记为 handler，并在编译期间压栈（嵌套块自动继承）。
    this.setHandler(this.current, handlerId);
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
  private compileReturn(): void {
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

  /**
   * 依次内联执行 finally 栈（从内到外，跳过当前正在内联的 finally），
   * 返回是否已终止（finally 内 throw/return）。
   */
  private runFinallyStack(): boolean {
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
  private compileJump(target: BlockId, isBreak: boolean): void {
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
    if (!this.isClosed(this.current.id)) this.terminate({ op: "jump", target });
  }

  /** 内联执行 finally 体（其中 return 覆盖未决完成，throw 允许）。 */
  private inlineFinally(thunk: () => void, handler?: BlockId | null): void {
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

  private compileWhile(node: Node, label?: string): void {
    const testBlock = this.newBlock();
    const bodyBlock = this.newBlock();
    const exitBlock = this.newBlock();
    this.terminate({ op: "jump", target: testBlock.id });

    this.start(testBlock.id);
    this.compileExpression(asNode(field(node, "test"))!);
    this.terminate({ op: "branch", then: bodyBlock.id, else: exitBlock.id });

    this.start(bodyBlock.id);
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

  private compileDoWhile(node: Node, label?: string): void {
    this.resetEvalCompletion();
    // do { body } while (test);  —— 先执行一次再判断。
    const bodyBlock = this.newBlock();
    const testBlock = this.newBlock();
    const exitBlock = this.newBlock();
    this.terminate({ op: "jump", target: bodyBlock.id });

    this.start(bodyBlock.id);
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

  /** 递归收集模式中位于本函数环境的绑定（用于每轮迭代换 Cell）。 */
  private collectPatternBindings(
    pattern: ParamPattern | undefined,
    add: (binding: BindingId) => void,
  ): void {
    if (!pattern) return;
    switch (pattern.kind) {
      case "identifier":
        if (pattern.depth === undefined || pattern.depth === 0)
          add(pattern.binding);
        return;
      case "default":
        this.collectPatternBindings(pattern.left, add);
        return;
      case "rest":
        this.collectPatternBindings(pattern.argument, add);
        return;
      case "object":
        for (const p of pattern.properties)
          this.collectPatternBindings(p.value, add);
        if (pattern.rest) this.collectPatternBindings(pattern.rest, add);
        return;
      case "array":
        for (const element of pattern.elements)
          if (element) this.collectPatternBindings(element, add);
        return;
      default:
        return;
    }
  }

  /** 收集 let/const 循环声明的绑定；var 是函数作用域，不需要每轮换 Cell。 */
  private loopFreshBindings(left: Node): BindingId[] {
    if (left.type !== "VariableDeclaration") return [];
    const kind = field(left, "kind");
    // using / await using 与 let 一样是词法绑定，for-of 每轮迭代都要换新单元，
    // 否则闭包捕获的是同一个槽位，拿到的永远是最后一轮的值。
    if (
      kind !== "let" &&
      kind !== "const" &&
      kind !== "using" &&
      kind !== "await using"
    )
      return [];
    const declarations = field(left, "declarations");
    const out: BindingId[] = [];
    const seen = new Set<BindingId>();
    const add = (binding: BindingId) => {
      if (!seen.has(binding)) {
        seen.add(binding);
        out.push(binding);
      }
    };
    for (const declaration of Array.isArray(declarations) ? declarations : []) {
      const id = asNode(field(asNode(declaration)!, "id"));
      if (!id) continue;
      const pattern = this.analyzed.declarationPatterns.get(id);
      if (pattern) this.collectPatternBindings(pattern, add);
      else {
        const ref = this.analyzed.references.get(id);
        if (ref && (ref.depth === undefined || ref.depth === 0))
          add(ref.binding);
      }
    }
    return out;
  }

  /** 在循环体入口刷新 let/const 循环变量绑定。 */
  private emitLoopFreshBindings(left: Node): void {
    for (const binding of this.loopFreshBindings(left))
      this.emit({ op: "refresh-binding", binding });
  }

  /** 把栈顶值赋给 for-in/of 的循环变量。 */
  private assignLoopTarget(left: Node, isDeclaration = false): void {
    let idNode: Node | undefined;
    if (left.type === "VariableDeclaration") {
      const declarations = field(left, "declarations");
      const declarator = asNode(
        Array.isArray(declarations) ? declarations[0] : undefined,
      );
      idNode = declarator ? asNode(field(declarator, "id")) : undefined;
    } else if (
      left.type === "Identifier" ||
      left.type === "MemberExpression" ||
      left.type === "ObjectPattern" ||
      left.type === "ArrayPattern"
    ) {
      idNode = left;
    }

    // 解构 / 成员循环目标：按模式初始化（复用变量声明的绑定分析）。
    const pattern = idNode
      ? this.analyzed.declarationPatterns.get(idNode)
      : undefined;
    if (pattern) {
      // 模式会消费迭代值；循环目标不产生表达式结果。
      this.initPattern(pattern, isDeclaration);
      return;
    }

    const ref = idNode ? this.analyzed.references.get(idNode) : undefined;
    if (!ref) {
      // 未声明标识符（隐式全局）：写全局对象。
      if (idNode?.type === "Identifier") {
        this.emitWriteGlobal(String(field(idNode, "name")));
        this.emit({ op: "pop" });
        return;
      }
      throw new Error("IR build error: loop variable missing binding");
    }
    const loopKind =
      isDeclaration && left.type === "VariableDeclaration"
        ? String(field(left, "kind"))
        : "";
    if (loopKind === "using" || loopKind === "await using") {
      // for (using x of ...)：每轮的迭代值都是独立资源，需在**本轮**结束时释放。
      // 栈顶是迭代值：先解析释放方法，再写入（全新的）绑定，最后登记到
      // 循环体包裹的 using 作用域，由该作用域的 finally 逆序释放。
      const resourceTemp = this.newTemp();
      const methodTemp = this.newTemp();
      this.emit({ op: "store-local", binding: resourceTemp });
      this.emit({ op: "load-local", binding: resourceTemp });
      this.emit({ op: "using", isAsync: loopKind === "await using" });
      this.emit({ op: "store-local", binding: methodTemp });
      this.emit({ op: "load-local", binding: resourceTemp });
      this.storeBinding(ref.binding, ref.depth, isDeclaration);
      this.emit({ op: "mark-const", binding: ref.binding });
      const scope = this.usingScopeStack[this.usingScopeStack.length - 1];
      scope?.push({
        resource: resourceTemp,
        method: methodTemp,
        isAsync: loopKind === "await using",
      });
      return;
    }
    this.storeBinding(ref.binding, ref.depth, isDeclaration);
  }

  private compileForIn(node: Node): void {
    this.resetEvalCompletion();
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

  private compileForOf(node: Node): void {
    this.resetEvalCompletion();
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
      this.emit({ op: "load-local", binding: iterTemp });
      this.emit({ op: "dup" });
      this.emit({ op: "load-global", name: "Symbol" });
      this.emit({ op: "push-const", value: "iterator" });
      this.emit({ op: "get-property" });
      this.emit({ op: "get-property" });
      this.emit({ op: "call", argc: 0 });
      this.emit({ op: "store-local", binding: itTemp });
    }
    // GetIterator 在 prologue 只读取一次 next 方法；后续迭代复用该引用，
    // 否则每次循环都会重新触发 next getter，违反规范且可被用户副作用观察。
    this.emit({ op: "load-local", binding: itTemp });
    this.emit({ op: "push-const", value: "next" });
    this.emit({ op: "get-property" });
    this.emit({ op: "store-local", binding: nextTemp });

    const loopBlock = this.newBlock();
    const valueBlock = this.newBlock();
    const bodyBlock = this.newBlock();
    const exitBlock = this.newBlock();
    const closeHandlerBlock = this.newBlock();
    this.markFinallyHandler(closeHandlerBlock.id);
    // 循环体 / 解构赋值的 abrupt completion 都要关闭迭代器；next() 调用、以及
    // 从 IteratorResult 取 value 的错误不关闭迭代器（此时尚未进入循环体求值），
    // 故 loopBlock / valueBlock 沿用外层处理器。
    this.setHandler(bodyBlock, closeHandlerBlock.id);
    this.terminate({ op: "jump", target: loopBlock.id });

    // 受保护区域开始：迭代器已取得，循环体内的异常都要 IteratorClose 后重新抛出。
    // 注意不要改写当前块（含 GetIterator 指令）的处理器，否则 GetIterator 抛错
    // 时会误进入关闭逻辑而访问尚未初始化的迭代器临时量。
    const prevHandler = this.current.handler;
    this.handlerStack.push(closeHandlerBlock.id);

    this.start(loopBlock.id);
    // result = it.next()；for await 时 next() 返回 Promise，需 await 得到 IteratorResult。
    this.emit({ op: "load-local", binding: itTemp });
    this.emit({ op: "load-local", binding: nextTemp });
    this.emit({ op: "call", argc: 0 });
    if (isAwait) this.emit({ op: "await" });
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
      this.terminate({ op: "branch", then: throwBlock.id, else: okBlock.id });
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
    this.terminate({ op: "branch", then: exitBlock.id, else: valueBlock.id });

    // 从 IteratorResult 取 value：属循环体求值之前的步骤，错误不触发 IteratorClose。
    this.start(valueBlock.id);
    this.emit({ op: "load-local", binding: resultTemp });
    this.emit({ op: "push-const", value: "value" });
    this.emit({ op: "get-property" });
    this.emit({ op: "store-local", binding: valueTemp });
    // IteratorResult.value 的 Await 已由 AsyncFromSyncIterator 包装层或异步迭代器
    // 自身完成，循环体拿到的直接是解包后的值。
    this.terminate({ op: "jump", target: bodyBlock.id });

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
      this.compileStatement(body);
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

    // 异常路径：关闭迭代器后重新抛出。因当前完成类型是 throw，
    // 关闭过程中 return 取值/调用的错误按规范被吞掉，保留原始异常。
    this.start(closeHandlerBlock.id);
    this.setHandler(closeHandlerBlock, prevHandler);
    this.emit({ op: "load-local", binding: itTemp });
    this.emit({ op: "iterator-close-throw" });
    this.terminate({ op: "throw" });

    this.start(exitBlock.id);
    this.setHandler(exitBlock, prevHandler);
  }

  private compileFor(node: Node, label?: string): void {
    const init = asNode(field(node, "init"));
    // for 头部的 using 声明：整个 for 语句是一个释放作用域。
    if (init !== undefined && this.isUsingDeclaration(init)) {
      this.compileUsingScopeBody(() => this.compileForCore(node, label));
      return;
    }
    this.compileForCore(node, label);
  }

  private compileForCore(node: Node, label?: string): void {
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

  private compileSwitch(node: Node): void {
    const discriminant = asNode(field(node, "discriminant"))!;
    const cases = field(node, "cases");
    const caseList: Node[] = Array.isArray(cases)
      ? (cases.map(asNode).filter(Boolean) as Node[])
      : [];

    // 判别值存入临时槽，供逐个比较。
    const tmp = this.newTemp();
    this.compileExpression(discriminant);
    this.emit({ op: "store-local", binding: tmp });

    const exitBlock = this.newBlock();
    const caseBlocks = caseList.map(() => this.newBlock());
    const defaultOrExit = this.newBlock();

    const testCases = caseList
      .map((c) => ({ c, test: asNode(field(c, "test")) }))
      .filter((x) => x.test);
    const defaultIdx = caseList.findIndex(
      (c) => asNode(field(c, "test")) === undefined,
    );

    // 逐个比较：相等跳对应 case，否则下一个比较 / defaultOrExit。
    let nextCheck: BlockId | null = null;
    for (let i = 0; i < testCases.length; i++) {
      if (nextCheck !== null) this.start(nextCheck);
      const tc = testCases[i]!;
      const caseIndex = caseList.indexOf(tc.c);
      this.emit({ op: "load-local", binding: tmp });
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

  // —— 表达式降级（结果留在栈顶）——
  private compileExpression(node: Node | undefined): void {
    if (!node) {
      this.emit({ op: "push-undefined" });
      return;
    }

    switch (node.type) {
      case "Literal": {
        const regex = field(node, "regex") as
          { pattern: string; flags: string } | undefined;
        if (regex) {
          // 正则字面量：每次求值都新建对象（`/x/ !== /x/`）。不能用共享常量，
          // 否则同一字面量的两次求值会得到同一个对象。
          this.emit({ op: "load-global", name: "RegExp" });
          this.emit({ op: "push-const", value: regex.pattern });
          this.emit({ op: "push-const", value: regex.flags });
          this.emit({ op: "construct", argc: 2 });
          return;
        }
        // 普通字面量：acorn 的 node.value 即真值——数字/字符串/布尔，BigInt 字面量
        // （10n）的 value 是 BigInt 本身（node.bigint 仅为 "10n" 标记字符串，勿用）。
        this.emit({
          op: "push-const",
          value: field(node, "value") as never,
        });
        return;
      }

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

      case "ThisExpression": {
        // 词法 this：加载 @this 绑定（箭头函数经 up-scope 取外层）。
        const ref = this.analyzed.references.get(node);
        if (ref) this.loadBinding(ref.binding, ref.depth);
        else this.emit({ op: "load-this" });
        return;
      }

      case "ImportExpression": {
        // 动态 import(source[, options])：求值参数后调用宿主 importFn，压入其 Promise。
        this.compileExpression(asNode(field(node, "source"))!);
        const options = asNode(field(node, "options"));
        if (options) {
          this.compileExpression(options);
          this.emit({ op: "dynamic-import", argc: 2 });
        } else {
          this.emit({ op: "dynamic-import", argc: 1 });
        }
        return;
      }

      case "MetaProperty": {
        const meta = asNode(field(node, "meta"));
        const property = asNode(field(node, "property"));
        const metaName = meta ? String(field(meta, "name")) : "";
        const propName = property ? String(field(property, "name")) : "";
        // new.target：词法捕获（@newTarget 绑定，箭头函数经 up-scope 取外层）。
        if (metaName === "new" && propName === "target") {
          // 类字段初始化器内联 eval 中的 new.target 恒为 undefined。
          if (this.analyzed.fieldInitNewTargets?.has(node)) {
            this.emit({ op: "push-undefined" });
            return;
          }
          const ref = this.analyzed.references.get(node);
          if (ref) this.loadBinding(ref.binding, ref.depth);
          else this.emit({ op: "load-new-target" });
          return;
        }
        // import.meta：压入宿主提供的模块元对象。
        if (metaName === "import" && propName === "meta") {
          this.emit({ op: "load-import-meta" });
          return;
        }
        throw new Error("IR build error: unsupported meta property");
      }

      case "Super":
        // `super` 只能作为成员访问 / 调用的目标，单独出现非法。
        throw new Error(
          "IR build error: super is only valid as a member or call target",
        );

      case "ArrayExpression":
        this.compileArray(node);
        return;

      case "ObjectExpression":
        this.compileObject(node);
        return;

      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const child = this.analyzed.childByNode.get(node);
        if (!child)
          throw new Error("IR build error: missing nested function analysis");
        this.emit({ op: "make-closure", function: child.id });
        return;
      }

      case "ClassExpression":
        this.compileClass(node);
        return;

      case "SequenceExpression": {
        const expressions = field(node, "expressions");
        if (Array.isArray(expressions)) {
          expressions.forEach((expr, index) => {
            this.compileExpression(asNode(expr)!);
            if (index < expressions.length - 1) this.emit({ op: "pop" });
          });
        }
        return;
      }

      case "ChainExpression":
        this.compileChain(node);
        return;

      case "TaggedTemplateExpression":
        this.compileTaggedTemplate(node);
        return;

      case "TemplateLiteral":
        this.compileTemplateLiteral(node);
        return;

      case "YieldExpression":
        this.compileYield(node);
        return;

      case "AwaitExpression":
        this.compileExpression(asNode(field(node, "argument"))!);
        this.emit({ op: "await" });
        return;

      case "NewExpression":
        this.compileNew(node);
        return;

      default:
        throw new Error(`IR build error: unsupported expression ${node.type}`);
    }
  }

  private compileIdentifier(node: Node): void {
    const name = String(field(node, "name"));
    if (name === "undefined") {
      this.emit({ op: "push-undefined" });
      return;
    }
    const ref = this.analyzed.references.get(node);
    if (
      name === "arguments" &&
      !ref &&
      this.analyzed.argumentsBinding !== undefined
    ) {
      // 普通函数中的 arguments 对象（未绑定到局部变量时）。
      this.emit({ op: "load-arguments" });
      return;
    }
    if (!ref) this.emit({ op: "load-global", name });
    else this.loadBinding(ref.binding, ref.depth);
  }

  private compileBinary(node: Node): void {
    const leftNode = asNode(field(node, "left"))!;
    // `#x in obj`：检查私有字段是否存在（不触发品牌 TypeError）。
    if (
      String(field(node, "operator")) === "in" &&
      leftNode.type === "PrivateIdentifier"
    ) {
      const p = this.resolvePriv(String(field(leftNode, "name")));
      this.compileExpression(asNode(field(node, "right"))!);
      this.emit({ op: "has-priv", priv: p.privId });
      return;
    }
    this.compileExpression(leftNode);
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

    const rightBlock = this.newBlock();
    const endBlock = this.newBlock();
    if (operator === "??") {
      // 空值合并：把左值存入临时槽（不保留栈副本），再判断是否为 null/undefined。
      // 若保留副本，短路与非短路路径都会残留一个左值，嵌套在成员访问等位置时
      // 会破坏栈平衡（例如 `o[x ?? 1]` 取到错误的对象）。
      this.emit({ op: "store-local", binding: tmp });
      this.emit({ op: "load-local", binding: tmp });
      this.emit({ op: "push-const", value: null });
      this.emit({ op: "binary", operator: "==" });
      this.terminate({
        op: "branch",
        then: rightBlock.id,
        else: endBlock.id,
      });
    } else {
      // || / &&：保留一份左值作为短路结果，分支条件消费其副本。
      this.emit({ op: "dup" });
      this.emit({ op: "store-local", binding: tmp });
      this.terminate(
        operator === "&&"
          ? { op: "branch", then: rightBlock.id, else: endBlock.id }
          : { op: "branch", then: endBlock.id, else: rightBlock.id },
      );
    }

    this.start(rightBlock.id);
    this.compileExpression(asNode(field(node, "right"))!);
    this.emit({ op: "store-local", binding: tmp });
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(endBlock.id);
    this.emit({ op: "load-local", binding: tmp });
  }

  private compileUnary(node: Node): void {
    const operator = String(field(node, "operator"));
    if (operator === "delete") {
      const argument = asNode(field(node, "argument"))!;
      if (argument.type === "MemberExpression") {
        // delete super.x：规范要求先取 this 绑定（未初始化即抛 ReferenceError），
        // 再求值键，最后才抛「不可删除 super 引用」的 ReferenceError。
        if (asNode(field(argument, "object"))?.type === "Super") {
          this.emit({ op: "super-check-this" });
          this.compileComputedKey(argument);
          this.emit({ op: "pop" });
          this.emitThrowExpression(
            "SuperReferences may not be deleted",
            "ReferenceError",
          );
          return;
        }
        this.compileExpression(asNode(field(argument, "object"))!);
        this.compileComputedKey(argument);
        this.emit({ op: "delete" });
        return;
      }
      // delete 标识符：局部绑定返回 false（非严格）/ 语法错误（严格）；
      // 未解析标识符 / 隐式全局 / 全局绑定走 [[Delete]]（可删除属性返回 true，不可删除返回 false）。
      if (argument.type === "Identifier") {
        const ref = this.analyzed.references.get(argument);
        if (ref) {
          const binding = this.analyzed.bindings.get(ref.binding);
          const isLocalBinding =
            binding &&
            (binding.kind === "var" ||
              binding.kind === "let" ||
              binding.kind === "const" ||
              binding.kind === "parameter" ||
              binding.kind === "function");
          if (isLocalBinding) {
            if (this.analyzed.strict) {
              // 严格模式下删除局部绑定是早期语法错误。
              this.emitThrowExpression(
                "Cannot delete local variable",
                "SyntaxError",
              );
              return;
            }
            this.emit({ op: "push-const", value: false });
            return;
          }
        }
        const name = String(field(argument, "name"));
        this.emit({ op: "load-global", name: "globalThis" });
        this.emit({ op: "push-const", value: name });
        this.emit({ op: "delete" });
        return;
      }
      this.compileExpression(argument);
      this.emit({ op: "pop" });
      this.emit({ op: "push-const", value: true });
      return;
    }
    const argument = asNode(field(node, "argument"))!;
    if (operator === "typeof") {
      // typeof 未声明标识符：不抛 ReferenceError，返回 "undefined"。
      // （`arguments` 是特殊的隐式绑定，需走正常路径。）
      if (
        argument.type === "Identifier" &&
        String(field(argument, "name")) !== "arguments" &&
        !this.analyzed.references.get(argument)
      ) {
        this.emit({ op: "push-const", value: String(field(argument, "name")) });
        this.emit({ op: "typeof-global" });
        return;
      }
      this.compileExpression(argument);
      this.emit({ op: "unary", operator: "typeof" });
      return;
    }
    this.compileExpression(argument);
    if (operator === "-") this.emit({ op: "unary", operator: "-" });
    else if (operator === "!") this.emit({ op: "unary", operator: "!" });
    else if (operator === "~") this.emit({ op: "unary", operator: "~" });
    else if (operator === "+") {
      // 一元加：执行 ToNumber（会触发 valueOf，BigInt/Symbol 抛 TypeError）。
      this.emit({ op: "unary", operator: "+" });
    } else if (operator === "void") {
      this.emit({ op: "unary", operator: "void" });
    } else {
      throw new Error(`IR build error: unsupported unary operator ${operator}`);
    }
  }

  /** 读取隐式全局（globalThis[name]）。 */
  private emitReadGlobal(name: string): void {
    this.emit({ op: "load-global", name: "globalThis" });
    this.emit({ op: "push-const", value: name });
    this.emit({ op: "get-property" });
  }

  /** 写入隐式全局并把值留在栈顶作为表达式结果。 */
  private emitWriteGlobal(name: string): void {
    const value = this.newTemp();
    this.emit({ op: "store-local", binding: value });
    this.emit({ op: "load-global", name: "globalThis" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: name });
    this.emit({ op: "load-local", binding: value });
    this.emit({ op: "set-property" });
    this.emit({ op: "pop" });
    this.emit({ op: "load-local", binding: value });
  }

  /** 严格模式隐式全局写入前检查 `name in globalThis`，不存在则抛 ReferenceError。 */
  private emitStrictGlobalExistenceCheck(name: string): void {
    this.emit({ op: "push-const", value: name });
    this.emit({ op: "load-global", name: "globalThis" });
    this.emit({ op: "binary", operator: "in" });
    const ok = this.newBlock();
    const fail = this.newBlock();
    this.terminate({ op: "branch", then: ok.id, else: fail.id });
    this.start(fail.id);
    this.emit({ op: "load-global", name: "ReferenceError" });
    this.emit({
      op: "push-const",
      value: `cannot assign to unresolvable reference '${name}'`,
    });
    this.emit({ op: "construct", argc: 1 });
    this.terminate({ op: "throw" });
    this.start(ok.id);
  }

  /** 未绑定标识符的赋值（隐式全局）：普通赋值、复合赋值与逻辑赋值。 */
  private compileImplicitGlobalAssignment(
    name: string,
    operator: string,
    right: Node,
  ): void {
    if (operator === "&&=" || operator === "||=" || operator === "??=") {
      const current = this.newTemp();
      const result = this.newTemp();
      // 读取阶段：未解析引用抛 ReferenceError（GetValue 早于右值求值）。
      this.emit({ op: "load-global", name });
      this.emit({ op: "store-local", binding: current });
      this.emit({ op: "load-local", binding: current });
      this.emit({ op: "store-local", binding: result });

      // 未解析标识符的逻辑赋值：短路时不做 PutValue；真正写入时（右值求值之后）
      // 才检查存在性，不存在则抛 ReferenceError。
      const assignBlock = this.newBlock();
      const endBlock = this.newBlock();
      this.emit({ op: "load-local", binding: current });
      if (operator === "??=") {
        this.emit({ op: "push-const", value: null });
        this.emit({ op: "binary", operator: "==" });
        this.terminate({
          op: "branch",
          then: assignBlock.id,
          else: endBlock.id,
        });
      } else {
        this.terminate(
          operator === "&&="
            ? { op: "branch", then: assignBlock.id, else: endBlock.id }
            : { op: "branch", then: endBlock.id, else: assignBlock.id },
        );
      }
      this.start(assignBlock.id);
      this.compileExpression(right);
      this.emit({ op: "store-local", binding: result });

      this.emit({ op: "push-const", value: name });
      this.emit({ op: "load-global", name: "globalThis" });
      this.emit({ op: "binary", operator: "in" });
      const throwBlock = this.newBlock();
      const writeBlock = this.newBlock();
      this.terminate({
        op: "branch",
        then: writeBlock.id,
        else: throwBlock.id,
      });
      this.start(throwBlock.id);
      this.emit({ op: "load-global", name: "ReferenceError" });
      this.emit({
        op: "push-const",
        value: `cannot assign to unresolvable reference '${name}'`,
      });
      this.emit({ op: "construct", argc: 1 });
      this.terminate({ op: "throw" });

      this.start(writeBlock.id);
      this.emit({ op: "load-local", binding: result });
      this.emitWriteGlobal(name);
      this.emit({ op: "pop" });
      this.terminate({ op: "jump", target: endBlock.id });
      this.start(endBlock.id);
      this.emit({ op: "load-local", binding: result });
      return;
    }

    if (this.analyzed.strict || operator !== "=") {
      // 复合赋值/严格模式：先检查存在性，不存在则抛 ReferenceError（非 "=" 的松模式也如此）。
      this.compileStrictGlobalAssignment(name, operator, right);
      return;
    }
    this.compileExpression(right);
    this.emitWriteGlobal(name);
  }

  /** 严格模式下未解析标识符的赋值：PutValue 时不存在则抛 ReferenceError。 */
  private compileStrictGlobalAssignment(
    name: string,
    operator: string,
    right: Node,
  ): void {
    const current = this.newTemp();
    const result = this.newTemp();
    const existed = this.newTemp();

    // ResolveBinding 在求值 LHS 时完成：先把「此刻是否可解析」记下来。
    // 未解析引用（strict PutValue）无论右值是否顺带创建了同名属性都要抛错，
    // 不能等到右值之后再看属性是否存在。
    this.emit({ op: "push-const", value: name });
    this.emit({ op: "load-global", name: "globalThis" });
    this.emit({ op: "binary", operator: "in" });
    this.emit({ op: "store-local", binding: existed });

    // 复合/逻辑赋值先读取（可能触发 getter 删除属性）；未解析引用在此抛错。
    if (operator !== "=") {
      this.emit({ op: "load-global", name });
      this.emit({ op: "store-local", binding: current });
    }

    if (operator === "=") {
      this.compileExpression(right);
    } else {
      this.emit({ op: "load-local", binding: current });
      this.compileExpression(right);
      this.emit({ op: "binary", operator: compoundToBinary(operator) });
    }
    this.emit({ op: "store-local", binding: result });

    // PutValue：existed && stillExists。已解析引用被右值删除时由 SetMutableBinding
    // 复核（`x = (delete globalThis.x, 1)`），未解析引用直接抛错。
    this.emit({ op: "load-local", binding: existed });
    this.emit({ op: "push-const", value: name });
    this.emit({ op: "load-global", name: "globalThis" });
    this.emit({ op: "binary", operator: "in" });
    this.emit({ op: "binary", operator: "&" });

    const throwBlock = this.newBlock();
    const assignBlock = this.newBlock();
    const endBlock = this.newBlock();

    this.terminate({ op: "branch", then: assignBlock.id, else: throwBlock.id });

    this.start(throwBlock.id);
    this.emit({ op: "load-global", name: "ReferenceError" });
    this.emit({
      op: "push-const",
      value: `cannot assign to unresolvable reference '${name}'`,
    });
    this.emit({ op: "construct", argc: 1 });
    this.terminate({ op: "throw" });

    this.start(assignBlock.id);
    this.emit({ op: "load-local", binding: result });
    this.emitWriteGlobal(name);
    this.emit({ op: "pop" });
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(endBlock.id);
    this.emit({ op: "load-local", binding: result });
  }

  private compileAssignment(node: Node): void {
    const operator = String(field(node, "operator"));
    const left = asNode(field(node, "left"))!;
    const right = asNode(field(node, "right"))!;

    // 解构赋值：({a} = obj) / [a] = arr / ({a = 1} = obj)。
    if (
      operator === "=" &&
      (left.type === "ObjectPattern" || left.type === "ArrayPattern")
    ) {
      const pattern = this.analyzed.declarationPatterns.get(left);
      if (pattern) {
        // 解构表达式结果是右值：先把 RHS 存入临时变量（initPattern 会消费它），
        // 再压回栈顶作为表达式的求值结果。
        const rhsTemp = this.newTemp();
        this.compileExpression(right);
        this.emit({ op: "store-local", binding: rhsTemp });
        this.emit({ op: "load-local", binding: rhsTemp });
        this.initPattern(pattern);
        this.emit({ op: "load-local", binding: rhsTemp });
        return;
      }
      throw new Error(
        "IR build error: destructuring assignment missing pattern",
      );
    }

    // 逻辑赋值先算一次目标值，按需短路，最后把结果写回。
    if (operator === "&&=" || operator === "||=" || operator === "??=") {
      if (left.type === "Identifier" && !this.analyzed.references.get(left)) {
        this.compileImplicitGlobalAssignment(
          String(field(left, "name")),
          operator,
          right,
        );
        return;
      }
      this.compileLogicalAssignment(left, right, operator, node);
      return;
    }

    if (left.type === "Identifier") {
      const name = String(field(left, "name"));
      const ref = this.analyzed.references.get(left);
      if (!ref) {
        // 隐式全局：sloppy 模式下赋值到未声明标识符即写全局对象。
        this.compileImplicitGlobalAssignment(name, operator, right);
        return;
      }
      if (operator === "=") {
        // 命名求值：匿名函数 / 类表达式赋值给标识符时推断 name。
        // `(fn) = f` 的赋值目标是括号覆盖语法，不是 IdentifierReference，不推断。
        this.compileNamedExpression(
          right,
          isAnonymousFunctionLike(right) && !isParenthesized(left, node)
            ? name
            : undefined,
        );
      } else {
        this.loadBinding(ref.binding, ref.depth);
        this.compileExpression(right);
        this.emit({ op: "binary", operator: compoundToBinary(operator) });
      }
      this.emit({ op: "dup" });
      this.storeBinding(ref.binding, ref.depth);
      return;
    }

    if (left.type === "MemberExpression") {
      // super.x = v：receiver 必须是当前 this，需专用的 super-set。
      if (asNode(field(left, "object"))?.type === "Super") {
        const home = this.newTemp();
        const key = this.newTemp();
        this.emit({ op: "super-check-this" });
        this.emit({ op: "load-home" });
        this.emit({ op: "store-local", binding: home });
        if (operator === "=") {
          // 简单赋值：键表达式在右值之前求值，但 ToPropertyKey 和 base 空值检查
          // 都属于 PutValue，须等右值求值完成后在 super-set 内做。
          this.compileComputedKey(left);
          this.emit({ op: "store-local", binding: key });
          this.compileExpression(right);
        } else {
          this.compileReusablePropertyKey(left, home);
          this.emit({ op: "store-local", binding: key });
          this.emit({ op: "load-local", binding: home });
          this.emit({ op: "load-local", binding: key });
          this.emit({ op: "super-get" });
          this.compileExpression(right);
          this.emit({ op: "binary", operator: compoundToBinary(operator) });
        }
        const value = this.newTemp();
        this.emit({ op: "store-local", binding: value });
        this.emit({ op: "load-local", binding: home });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "load-local", binding: value });
        this.emit({ op: "super-set" });
        this.emit({ op: "load-local", binding: value });
        return;
      }
      // 私有字段赋值 this.#x = v / this.#s = v（含复合）：经 set-priv / set-priv-static。
      const leftProp = asNode(field(left, "property"));
      if (leftProp?.type === "PrivateIdentifier") {
        const p = this.resolvePriv(String(field(leftProp, "name")));
        // 私有方法与只读访问器都不可写：统一走访问器分支，在 PutValue 处抛 TypeError。
        if (p.kind === "accessor" || p.kind === "method") {
          // 私有访问器赋值 obj.#x = v / obj.#x op= v：经 mangled 键触发 setter。
          const key = this.privMethodKey(p.privId);
          const objTemp = this.newTemp();
          const valueTemp = this.newTemp();
          this.compileExpression(asNode(field(left, "object"))!);
          this.emit({ op: "store-local", binding: objTemp });
          if (operator === "=") {
            this.compileExpression(right);
          } else {
            this.emit({ op: "load-local", binding: objTemp });
            this.emit({ op: "push-const", value: key });
            this.emit({ op: "get-property" });
            this.compileExpression(right);
            this.emit({ op: "binary", operator: compoundToBinary(operator) });
          }
          this.emit({ op: "store-local", binding: valueTemp });
          if (p.setFnId === undefined) {
            // 只读私有访问器赋值：没有 setter 时抛 TypeError（读取与 RHS 求值均已发生）。
            this.emitThrowExpression(
              "Byteveil VM: cannot set private accessor without a setter",
            );
            return;
          }
          this.emit({ op: "load-local", binding: objTemp });
          this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
          this.emit({ op: "push-const", value: key });
          this.emit({ op: "load-local", binding: valueTemp });
          this.emit({ op: "set-property" });
          this.emit({ op: "load-local", binding: valueTemp });
          return;
        }
        // 赋值表达式结果为新值，须留在栈顶（外层表达式语句会 pop 丢弃）。
        const result = this.newTemp();
        if (p.kind === "static") {
          if (operator === "=") {
            this.compileExpression(right);
          } else {
            this.emit({ op: "get-priv-static", priv: p.privId });
            this.compileExpression(right);
            this.emit({ op: "binary", operator: compoundToBinary(operator) });
          }
          this.emit({ op: "store-local", binding: result });
          this.emit({ op: "load-local", binding: result });
          this.emit({ op: "set-priv-static", priv: p.privId });
          this.emit({ op: "load-local", binding: result });
          return;
        }
        // 实例私有字段：recv.#x op= v 即 计算 (recv.#x op v) 写回 recv。
        this.compileExpression(asNode(field(left, "object"))!);
        if (operator === "=") {
          this.compileExpression(right);
        } else {
          this.emit({ op: "dup" });
          this.emit({ op: "get-priv", priv: p.privId });
          this.compileExpression(right);
          this.emit({ op: "binary", operator: compoundToBinary(operator) });
        }
        this.emit({ op: "store-local", binding: result });
        this.emit({ op: "load-local", binding: result });
        // 字段声明初始化安装品牌；普通赋值的品牌检查在运行期 set-priv 完成。
        this.emit({
          op: field(node, "bvPrivInit") === true ? "init-priv" : "set-priv",
          priv: p.privId,
        });
        this.emit({ op: "load-local", binding: result });
        return;
      }
      const obj = this.newTemp();
      const key = this.newTemp();
      // 目标对象与键只求值一次，存入临时槽。
      this.compileExpression(asNode(field(left, "object"))!);
      this.emit({ op: "store-local", binding: obj });
      if (operator === "=") {
        // 简单赋值：规范把 base 的 ToObject 与键的 ToPropertyKey 都推迟到
        // PutValue（set-property），此时只求值键表达式、保留原始值，
        // 等 RHS 求值完成后再由 set-property 转换 —— 这样键的副作用
        // （如 toString 抛错）发生在 RHS 之后。
        this.compileComputedKey(left);
      } else {
        // 复合赋值 / 逻辑赋值需要先 GetValue：空值检查与键转换必须在
        // RHS 之前完成，并缓存转换后的键供写回复用。
        this.compileReusablePropertyKey(left, obj);
      }
      this.emit({ op: "store-local", binding: key });

      if (operator === "=") {
        this.compileExpression(right);
      } else {
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "get-property" });
        this.compileExpression(right);
        this.emit({ op: "binary", operator: compoundToBinary(operator) });
      }

      // 保存表达式结果，再回填 value 执行 set-property。
      const value = this.newTemp();
      this.emit({ op: "store-local", binding: value });
      this.emit({ op: "load-local", binding: obj });
      this.emit({ op: "load-local", binding: key });
      this.emit({ op: "load-local", binding: value });
      // 字段声明初始化按 DefineField 语义（CreateDataPropertyOrThrow）定义自有属性：
      // 走 [[Set]] 会触发原型链上的 setter，`__proto__` 也会被当成原型改写。
      if (field(node, "bvFieldInit") === true) {
        this.emit({ op: "define-field" });
      } else {
        this.emit({ op: "set-property" });
      }
      this.emit({ op: "load-local", binding: value });
      return;
    }

    throw new Error(
      "IR build error: unsupported assignment target or compound assignment",
    );
  }

  /** 逻辑赋值（&&= / ||= / ??=）：短路时不写回。 */
  private compileLogicalAssignment(
    left: Node,
    right: Node,
    operator: string,
    whole: Node,
  ): void {
    const current = this.newTemp();
    const result = this.newTemp();
    const obj = this.newTemp();
    const key = this.newTemp();

    // 未绑定标识符：委托给隐式全局赋值。
    if (left.type === "Identifier" && !this.analyzed.references.has(left)) {
      this.compileImplicitGlobalAssignment(
        String(field(left, "name")),
        operator,
        right,
      );
      return;
    }
    if (left.type === "Identifier") {
      const ref = this.analyzed.references.get(left)!;
      this.loadBinding(ref.binding, ref.depth);
    } else if (left.type === "MemberExpression") {
      const propNode = asNode(field(left, "property"));
      if (propNode?.type === "PrivateIdentifier") {
        // 私有字段：先求值 obj 并存槽，再读取私有成员。
        this.compileExpression(asNode(field(left, "object"))!);
        this.emit({ op: "store-local", binding: obj });
        const p = this.resolvePriv(String(field(propNode, "name")));
        if (p.kind === "method") {
          const privKey = this.privMethodKey(p.privId);
          this.emit({ op: "load-local", binding: obj });
          this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
          this.emit({ op: "push-const", value: privKey });
          this.emit({ op: "get-property" });
        } else if (p.kind === "accessor") {
          // 只有 setter 的私有访问器：复合赋值的读阶段抛 TypeError。
          if (p.getFnId === undefined) {
            this.emitThrowExpression(
              "Byteveil VM: cannot get private accessor without a getter",
            );
          } else {
            const privKey = this.privMethodKey(p.privId);
            this.emit({ op: "load-local", binding: obj });
            this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
            this.emit({ op: "push-const", value: privKey });
            this.emit({ op: "get-property" });
          }
        } else if (p.kind === "static") {
          this.emit({ op: "get-priv-static", priv: p.privId });
        } else {
          this.emit({ op: "load-local", binding: obj });
          this.emit({ op: "get-priv", priv: p.privId });
        }
      } else if (asNode(field(left, "object"))?.type === "Super") {
        this.emit({ op: "super-check-this" });
        this.emit({ op: "load-home" });
        this.emit({ op: "store-local", binding: obj });
        this.compileReusablePropertyKey(left, obj);
        this.emit({ op: "store-local", binding: key });
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "super-get" });
      } else {
        this.compileExpression(asNode(field(left, "object"))!);
        this.emit({ op: "store-local", binding: obj });
        this.compileReusablePropertyKey(left, obj);
        this.emit({ op: "store-local", binding: key });
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "get-property" });
      }
    } else {
      throw new Error(
        "IR build error: unsupported assignment target or compound assignment",
      );
    }

    this.emit({ op: "store-local", binding: current });
    this.emit({ op: "load-local", binding: current });
    this.emit({ op: "store-local", binding: result });

    const assignBlock = this.newBlock();
    const endBlock = this.newBlock();

    this.emit({ op: "load-local", binding: current });
    if (operator === "??=") {
      this.emit({ op: "push-const", value: null });
      this.emit({ op: "binary", operator: "==" });
      this.terminate({
        op: "branch",
        then: assignBlock.id,
        else: endBlock.id,
      });
    } else {
      this.terminate(
        operator === "&&="
          ? { op: "branch", then: assignBlock.id, else: endBlock.id }
          : { op: "branch", then: endBlock.id, else: assignBlock.id },
      );
    }

    this.start(assignBlock.id);
    // 命名求值：匿名函数赋值给标识符时推断函数名（括号包裹的目标不推断）。
    this.compileNamedExpression(
      right,
      left.type === "Identifier" &&
        !isParenthesized(left, whole) &&
        isAnonymousFunctionLike(right)
        ? String(field(left, "name"))
        : undefined,
    );
    this.emit({ op: "store-local", binding: result });
    let threw = false;
    if (left.type === "Identifier") {
      const ref = this.analyzed.references.get(left)!;
      this.emit({ op: "load-local", binding: result });
      this.storeBinding(ref.binding, ref.depth);
    } else {
      const propNode = asNode(field(left, "property"));
      if (propNode?.type === "PrivateIdentifier") {
        // 私有字段写回。
        const p = this.resolvePriv(String(field(propNode, "name")));
        if (p.kind === "method") {
          // 私有方法不可写：PutValue 抛 TypeError。
          this.emit({ op: "load-global", name: "TypeError" });
          this.emit({
            op: "push-const",
            value: "Byteveil VM: cannot assign to a private method",
          });
          this.emit({ op: "construct", argc: 1 });
          this.terminate({ op: "throw" });
          threw = true;
        } else if (p.kind === "accessor") {
          if (p.setFnId === undefined) {
            // 只读私有访问器：没有 setter 时 PutValue 抛 TypeError。
            this.emit({ op: "load-global", name: "TypeError" });
            this.emit({
              op: "push-const",
              value:
                "Byteveil VM: cannot set private accessor without a setter",
            });
            this.emit({ op: "construct", argc: 1 });
            this.terminate({ op: "throw" });
            threw = true;
          } else {
            const privKey = this.privMethodKey(p.privId);
            this.emit({ op: "load-local", binding: obj });
            this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
            this.emit({ op: "push-const", value: privKey });
            this.emit({ op: "load-local", binding: result });
            this.emit({ op: "set-property" });
          }
        } else if (p.kind === "static") {
          this.emit({ op: "load-local", binding: result });
          this.emit({ op: "set-priv-static", priv: p.privId });
        } else {
          this.emit({ op: "load-local", binding: obj });
          this.emit({ op: "load-local", binding: result });
          this.emit({ op: "set-priv", priv: p.privId });
        }
      } else if (asNode(field(left, "object"))?.type === "Super") {
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "load-local", binding: result });
        this.emit({ op: "super-set" });
      } else {
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "load-local", binding: result });
        this.emit({ op: "set-property" });
      }
    }
    if (!threw) this.terminate({ op: "jump", target: endBlock.id });

    this.start(endBlock.id);
    this.emit({ op: "load-local", binding: result });
  }

  private compileUpdate(node: Node): void {
    const argument = asNode(field(node, "argument"))!;
    const ref = this.analyzed.references.get(argument);
    const prefix = field(node, "prefix") === true;
    const delta = String(field(node, "operator")) === "++" ? 1 : -1;

    // ++/-- 先对旧值做 ToNumeric，再按 number / BigInt 计算 ±1。
    // 后缀返回转换后的旧值，前缀返回新值。
    const emitUpdate = (): void => {
      this.emit({ op: "update-numeric", delta });
    };

    if (!ref && argument.type === "Identifier") {
      // 隐式全局 ++/--：读取必须走 LOAD_GLOBAL，未声明时抛 ReferenceError。
      const name = String(field(argument, "name"));
      this.emit({ op: "load-global", name });
      this.emit({ op: "to-numeric" });
      if (prefix) {
        emitUpdate();
        if (this.analyzed.strict) {
          // 严格模式 PutValue：getter 可能删除属性，写入前重新检查存在性。
          const next = this.newTemp();
          this.emit({ op: "store-local", binding: next });
          this.emitStrictGlobalExistenceCheck(name);
          this.emit({ op: "load-local", binding: next });
          this.emitWriteGlobal(name);
          return;
        }
        this.emitWriteGlobal(name);
        return;
      }
      // 后缀：旧值留在栈底，update 消费副本，写入新值后弹出新值得到旧值。
      this.emit({ op: "dup" });
      emitUpdate();
      if (this.analyzed.strict) {
        const next = this.newTemp();
        this.emit({ op: "store-local", binding: next });
        this.emitStrictGlobalExistenceCheck(name);
        this.emit({ op: "load-local", binding: next });
        this.emitWriteGlobal(name);
        this.emit({ op: "pop" });
        return;
      }
      this.emitWriteGlobal(name);
      this.emit({ op: "pop" });
      return;
    }
    if (!ref && argument.type === "MemberExpression") {
      // 成员目标 ++/--：对象与键只求值一次。
      const isSuper = asNode(field(argument, "object"))?.type === "Super";
      const obj = this.newTemp();
      const key = this.newTemp();
      if (isSuper) {
        this.emit({ op: "super-check-this" });
        this.emit({ op: "load-home" });
      } else {
        this.compileExpression(asNode(field(argument, "object"))!);
      }
      this.emit({ op: "store-local", binding: obj });
      this.compileReusablePropertyKey(argument, obj);
      this.emit({ op: "store-local", binding: key });

      this.emit({ op: "load-local", binding: obj });
      this.emit({ op: "load-local", binding: key });
      if (isSuper) {
        this.emit({ op: "super-get" });
      } else {
        this.emit({ op: "get-property" });
      }
      this.emit({ op: "to-numeric" });

      const next = this.newTemp();
      if (prefix) {
        emitUpdate();
        this.emit({ op: "store-local", binding: next });
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "load-local", binding: next });
        if (isSuper) {
          this.emit({ op: "super-set" });
        } else {
          this.emit({ op: "set-property" });
        }
        this.emit({ op: "load-local", binding: next });
        return;
      }

      // 后缀：旧值留在栈底，update 消费副本，写入新值后旧值即表达式结果。
      this.emit({ op: "dup" });
      emitUpdate();
      this.emit({ op: "store-local", binding: next });
      this.emit({ op: "load-local", binding: obj });
      this.emit({ op: "load-local", binding: key });
      this.emit({ op: "load-local", binding: next });
      if (isSuper) {
        this.emit({ op: "super-set" });
      } else {
        this.emit({ op: "set-property" });
      }
      return;
    }
    if (!ref) throw new Error("IR build error: ++/-- target missing binding");

    this.loadBinding(ref.binding, ref.depth);
    this.emit({ op: "to-numeric" });
    if (prefix) {
      emitUpdate();
      this.emit({ op: "dup" });
      this.storeBinding(ref.binding, ref.depth);
      return;
    }
    // 后缀：dup 保留 ToNumeric 后的旧值，update 消费副本，store 弹出新值，
    // 栈顶留下旧值作为表达式结果。
    this.emit({ op: "dup" });
    emitUpdate();
    this.storeBinding(ref.binding, ref.depth);
  }

  /** 解析 #name：沿词法类链查找（嵌套函数 / 嵌套类可访问外层私有名）。 */
  /**
   * 若当前函数是某个类的私有访问器（#x 的 getter/setter），返回其 isStatic 标志；
   * 否则返回 undefined。用于在函数体入口注入品牌校验。
   */
  private privateAccessorStaticFlag(): boolean | undefined {
    const info = this.analyzed.classInfo;

    if (!info) return undefined;
    for (const priv of info.privates) {
      if (priv.kind !== "accessor") continue;
      if (
        priv.getFnId === this.analyzed.id ||
        priv.setFnId === this.analyzed.id
      ) {
        return priv.isStatic === true;
      }
    }
    return undefined;
  }

  private resolvePriv(name: string): ClassInfo["privates"][number] {
    let info = this.analyzed.classInfo;
    let depth = 0;
    while (info) {
      const p = info.privates.find((pp) => pp.name === name);
      if (p) return depth === 0 ? p : { ...p, fromOuter: true };
      info = info.parent;
      depth++;
    }
    throw new Error(`IR build error: unknown private #${name}`);
  }

  /** 私有方法在原型 / 类句柄上的 mangled 键（编译器层隐私，非运行时强制）。 */
  private privMethodKey(privId: number): string {
    return `__bvP${privId}`;
  }

  private compileMember(node: Node): void {
    const objectNode = asNode(field(node, "object"))!;
    // super.x：home 对象即 super 的目标（父原型 / 父构造），receiver 为当前 this。
    if (objectNode.type === "Super") {
      this.emit({ op: "super-check-this" });
      this.emit({ op: "load-home" });
      this.compileComputedKey(node);
      this.emit({ op: "super-get" });
      return;
    }
    // 私有成员：#x（字段经 get-priv 品牌检查）、#s（静态槽）、#m（mangled 键）、#x 访问器（mangled 键）。
    const propertyNode = asNode(field(node, "property"));
    if (propertyNode?.type === "PrivateIdentifier") {
      const p = this.resolvePriv(String(field(propertyNode, "name")));
      if (p.kind === "method") {
        this.compileExpression(objectNode);
        const key = this.privMethodKey(p.privId);
        this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
        this.emit({ op: "push-const", value: key });
        this.emit({ op: "get-property" });
        return;
      }
      if (p.kind === "accessor") {
        // 只有 setter 的私有访问器没有 [[Get]]：读取时须抛 TypeError
        // （PrivateFieldGet 语义），而非返回 undefined。先求值接收者以保留副作用，
        // 再无条件抛错。
        if (p.getFnId === undefined) {
          this.compileExpression(objectNode);
          this.emit({ op: "pop" });
          this.emitThrowExpression(
            "Byteveil VM: cannot get private accessor without a getter",
          );
          return;
        }
        // 私有访问器：经 mangled 键在原型/类句柄上查找，宿主属性访问触发 getter。
        this.compileExpression(objectNode);
        const key = this.privMethodKey(p.privId);
        this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
        this.emit({ op: "push-const", value: key });
        this.emit({ op: "get-property" });
        return;
      }
      if (p.kind === "static") {
        // 静态私有字段为每类一份的模块槽，接收者无关。
        this.emit({ op: "get-priv-static", priv: p.privId });
        return;
      }
      this.compileExpression(objectNode);
      this.emit({ op: "get-priv", priv: p.privId });
      return;
    }
    this.compileExpression(objectNode);
    this.compileComputedKey(node);
    this.emit({ op: "get-property" });
  }

  private compileComputedKey(node: Node): void {
    if (field(node, "computed") === true) {
      this.compileExpression(asNode(field(node, "property"))!);
    } else {
      const property = asNode(field(node, "property"))!;
      this.emit({ op: "push-const", value: String(field(property, "name")) });
    }
  }

  /**
   * 计算键并转成 property key，供后续读取与写回复用。
   *
   * get-property / set-property 会对传入的对象键各自做一次 ToPropertyKey；
   * 复合赋值、逻辑赋值与 ++/-- 复用同一个键读后写，必须把转换后的键缓存，
   * 否则带 toString 副作用的键会被转换两次。prepare-ref-key 先检查 base
   * 非空再做转换，保持 GetValue 的错误优先级（base 为 null 时抛 TypeError）。
   */
  private compileReusablePropertyKey(node: Node, obj: number): void {
    if (field(node, "computed") !== true) {
      this.compileComputedKey(node);
      return;
    }
    // 栈顺序须为 [base, key]：prepare-ref-key 先弹出 key，再弹出 base 做空值检查。
    this.emit({ op: "load-local", binding: obj });
    this.compileComputedKey(node);
    this.emit({ op: "prepare-ref-key" });
  }

  /** 去掉 ChainExpression 外壳，返回内部表达式（括号不破坏引用语义）。 */
  private static unwrapChain(node: Node): Node {
    return node.type === "ChainExpression"
      ? (field(node, "expression") as Node)
      : node;
  }

  private compileCall(node: Node): void {
    const calleeNode = asNode(field(node, "callee"))!;
    const callee = IRBuilder.unwrapChain(calleeNode);
    const args = field(node, "arguments");
    const list = Array.isArray(args) ? args : [];

    // 编译期内联的字面量直接 eval：在当前帧 / 词法环境中执行，
    // 返回值取最后一个表达式语句的完成值（无则 undefined）。
    const evalBody = this.analyzed.evalBodies?.get(node);
    if (evalBody) {
      // eval 体内的早错（如 var 与已存在的词法绑定同名）：执行到 eval 时抛错。
      const evalError = this.analyzed.evalErrors?.get(node);
      if (evalError) {
        this.emit({ op: "load-global", name: "SyntaxError" });
        this.emit({ op: "push-const", value: evalError.message });
        this.emit({ op: "construct", argc: 1 });
        this.terminate({ op: "throw" });
        // 后续代码不可达，但表达式仍须产出一个值。
        this.start(this.newBlock().id);
        this.emit({ op: "push-undefined" });
        return;
      }
      // 多余实参（只用于副作用）按实参顺序先求值：直接 eval 只取第一个实参
      // 作为源码，但所有实参都会在 eval 之前求值。
      for (let ai = 1; ai < list.length; ai++) {
        this.compileExpression(asNode(list[ai])!);
        this.emit({ op: "pop" });
      }
      const previous = this.evalCompletionTemp;
      const completion = this.newTemp();
      this.emit({ op: "push-undefined" });
      this.emit({ op: "store-local", binding: completion });
      // 严格 eval 的 var 在每次执行 eval 时重新初始化为 undefined。
      for (const binding of this.analyzed.evalVars?.get(node) ?? []) {
        this.emit({ op: "push-undefined" });
        this.emit({ op: "store-local", binding });
      }
      this.evalCompletionTemp = completion;
      // sloppy 直接 eval 引入的全局 var：执行到 eval 时才在全局对象上创建
      // （可配置属性），与脚本顶层 var 的入口提升区分开。
      for (const binding of this.analyzed.evalGlobalVars?.get(node) ?? []) {
        const info = this.analyzed.bindings.get(binding);
        if (info !== undefined) {
          this.emit({ op: "declare-eval-global-var", name: info.name });
        }
      }
      // 每次执行内联 eval 都是一次独立的 Parse Node 实例：分配独立作用域，
      // 让模板对象缓存与 eval 之外的代码、以及其它 eval 执行互不共享。
      if (evalBody.length > 0 || this.analyzed.evalVars?.has(node)) {
        this.emit({ op: "eval-enter" });
      }
      // eval 顶层函数声明在 eval 开始时创建（提升），先于任何语句执行。
      for (const stmt of evalBody) {
        const s = asNode(stmt);
        if (s?.type === "FunctionDeclaration")
          this.compileFunctionDeclaration(s, true);
      }
      for (const stmt of evalBody) {
        const s = asNode(stmt);
        // 函数声明已提升；其完成值为 empty，直接跳过。
        if (!s || s.type === "FunctionDeclaration") continue;
        this.compileStatement(s);
      }
      this.evalCompletionTemp = previous;
      this.emit({ op: "load-local", binding: completion });
      return;
    }

    // super(...args)：以当前 this 为接收者调用父构造（home.constructor）。
    if (callee.type === "Super") {
      this.emit({ op: "load-this" });
      this.emit({ op: "load-home" });
      this.emit({ op: "push-const", value: "constructor" });
      this.emit({ op: "get-property" });
      if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
        this.emitSuperConstructorSpreadCall(list);
      } else {
        for (const arg of list) this.compileExpression(asNode(arg)!);
        // super-call：调用父构造并传播当前 new.target。
        this.emit({ op: "super-call", argc: list.length });
      }
      // super() 的返回值即派生类构造器的新 this（原生基类会返回新建对象），
      // 回写到词法 this 绑定，供后续语句与字段初始化使用；同时保留栈值，
      // 因为 `super()` 作为表达式时其结果可被使用。
      if (this.analyzed.thisBinding !== undefined) {
        this.emit({ op: "dup" });
        this.emit({ op: "store-local", binding: this.analyzed.thisBinding });
        this.emit({ op: "dup" });
        this.emit({ op: "set-construct-result" });
      }
      return;
    }

    // super.x(...args)：this 为接收者，函数在 home 上查找。
    // 派生构造器中 super() 之前访问 super 属性同样抛 ReferenceError。
    if (
      callee.type === "MemberExpression" &&
      asNode(field(callee, "object"))?.type === "Super"
    ) {
      this.emit({ op: "super-check-this" });
      this.emit({ op: "load-this" });
      this.emit({ op: "load-home" });
      this.compileComputedKey(callee);
      this.emit({ op: "get-property" });
      if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
        this.emitSuperSpreadCall(list);
        return;
      }
      for (const arg of list) this.compileExpression(asNode(arg)!);
      this.emit({ op: "call", argc: list.length });
      return;
    }

    // 私有方法调用 this.#m(...args)：thisArg = 接收者，fn = 接收者[mangledKey]。
    if (
      callee.type === "MemberExpression" &&
      asNode(field(callee, "property"))?.type === "PrivateIdentifier"
    ) {
      const p = this.resolvePriv(
        String(field(asNode(field(callee, "property"))!, "name")),
      );
      if (p.kind === "method") {
        this.compileExpression(asNode(field(callee, "object"))!);
        const key = this.privMethodKey(p.privId);
        this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
        this.emit({ op: "dup" });
        this.emit({ op: "push-const", value: key });
        this.emit({ op: "get-property" });
        if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
          this.emitSuperSpreadCall(list);
          return;
        }
        for (const arg of list) this.compileExpression(asNode(arg)!);
        this.emit({ op: "call", argc: list.length });
        return;
      }
      if (p.kind === "accessor") {
        // 只有 setter 的私有访问器没有 [[Get]]：调用须抛 TypeError。
        if (p.getFnId === undefined) {
          this.compileExpression(asNode(field(callee, "object"))!);
          this.emit({ op: "pop" });
          this.emitThrowExpression(
            "Byteveil VM: cannot get private accessor without a getter",
          );
          return;
        }
        // 私有访问器调用 this.#x(...args)：先取 getter 结果，再以 this 为接收者调用。
        this.compileExpression(asNode(field(callee, "object"))!);
        const key = this.privMethodKey(p.privId);
        this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
        this.emit({ op: "dup" });
        this.emit({ op: "push-const", value: key });
        this.emit({ op: "get-property" });
        if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
          this.emitSuperSpreadCall(list);
          return;
        }
        for (const arg of list) this.compileExpression(asNode(arg)!);
        this.emit({ op: "call", argc: list.length });
        return;
      }
      // 私有字段也可能存放函数并被调用：`this.#f()`。先求值接收者作为 thisArg，
      // 再读取字段值（get-priv 自带品牌检查；静态字段为每类一份的模块槽）。
      if (p.kind === "static") {
        this.compileExpression(asNode(field(callee, "object"))!);
        this.emit({ op: "get-priv-static", priv: p.privId });
      } else {
        this.compileExpression(asNode(field(callee, "object"))!);
        this.emit({ op: "dup" });
        this.emit({ op: "get-priv", priv: p.privId });
      }
      if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
        this.emitSuperSpreadCall(list);
        return;
      }
      for (const arg of list) this.compileExpression(asNode(arg)!);
      this.emit({ op: "call", argc: list.length });
      return;
    }

    if (
      calleeNode.type === "ChainExpression" &&
      callee.type === "MemberExpression"
    ) {
      // 可选链结果作为调用目标：保留接收者（`(a?.b)()` 的 this 为 a），
      // 若链被短路则调用 undefined 并抛 TypeError。
      const exit = this.newBlock();
      const recv = this.newTemp();
      const fn = this.newTemp();

      this.compileChainNode(asNode(field(callee, "object"))!, exit.id);
      this.emit({ op: "store-local", binding: recv });
      if (field(callee, "optional") === true) {
        this.emitChainGuard(recv, exit.id);
      }
      this.emit({ op: "load-local", binding: recv });
      this.emit({ op: "dup" });
      this.compileComputedKey(callee);
      this.emit({ op: "get-property" });
      // 栈上为 [recv, fn]，先取出再按调用约定重新压入。
      this.emit({ op: "store-local", binding: fn });
      this.emit({ op: "store-local", binding: recv });

      // 主路径结束后再创建 end 块（保证代码布局顺序正确）。
      const end = this.newBlock();
      this.terminate({ op: "jump", target: end.id });

      this.start(exit.id);
      this.emit({ op: "push-undefined" });
      this.emit({ op: "store-local", binding: recv });
      this.emit({ op: "push-undefined" });
      this.emit({ op: "store-local", binding: fn });
      this.terminate({ op: "jump", target: end.id });

      this.start(end.id);
      this.emit({ op: "load-local", binding: recv });
      this.emit({ op: "load-local", binding: fn });
      for (const arg of list) this.compileExpression(asNode(arg)!);
      this.emit({ op: "call", argc: list.length });
      return;
    }

    if (callee.type === "MemberExpression") {
      this.compileExpression(asNode(field(callee, "object"))!);
      this.emit({ op: "dup" });
      this.compileComputedKey(callee);
      this.emit({ op: "get-property" });
    } else {
      // 其余调用目标（IIFE、间接 eval、链式调用结果等）按普通表达式编译，
      // this 为 undefined；成员表达式才需要绑定对象作为 receiver。
      this.emit({ op: "push-undefined" });
      this.compileExpression(callee);
    }

    if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
      // [thisArg, fn] → Reflect.apply(fn, thisArg, argsArray)
      const thisArg = this.newTemp();
      const fn = this.newTemp();
      this.emit({ op: "store-local", binding: fn });
      this.emit({ op: "store-local", binding: thisArg });
      this.emit({ op: "load-global", name: "Reflect" });
      this.emit({ op: "dup" });
      this.emit({ op: "push-const", value: "apply" });
      this.emit({ op: "get-property" });
      this.emit({ op: "load-local", binding: fn });
      this.emit({ op: "load-local", binding: thisArg });
      this.compileArgumentArray(list);
      this.emit({ op: "call", argc: 3 });
      return;
    }

    if (Array.isArray(args)) {
      for (const arg of args) this.compileExpression(asNode(arg)!);
    }
    this.emit({ op: "call", argc: list.length });
  }

  /** super 调用含展开参数：[thisArg, fn] → Reflect.apply(fn, thisArg, argsArray)。 */
  /** super(...args) 含展开：用 Reflect.construct 构造父类（传播 new.target）。 */
  private emitSuperConstructorSpreadCall(args: unknown[]): void {
    // 栈顶为 [thisArg, fn]；先暂存 fn，再丢弃构造调用不需要的 thisArg。
    const fn = this.newTemp();
    this.emit({ op: "store-local", binding: fn });
    this.emit({ op: "pop" });
    this.emit({ op: "load-local", binding: fn });
    this.compileArgumentArray(args);
    this.emit({ op: "super-construct-spread" });
  }

  /** super.x(...args) / 私有方法调用含展开：Reflect.apply(fn, thisArg, argsArray)。 */
  private emitSuperSpreadCall(args: unknown[]): void {
    const thisArg = this.newTemp();
    const fn = this.newTemp();
    this.emit({ op: "store-local", binding: fn });
    this.emit({ op: "store-local", binding: thisArg });
    this.emit({ op: "load-global", name: "Reflect" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "apply" });
    this.emit({ op: "get-property" });
    this.emit({ op: "load-local", binding: fn });
    this.emit({ op: "load-local", binding: thisArg });
    this.compileArgumentArray(args);
    this.emit({ op: "call", argc: 3 });
  }

  /** 把参数列表编译为一个数组（栈顶），支持其中含 SpreadElement。 */
  private compileArgumentArray(args: unknown[]): void {
    const arr = this.newTemp();
    this.emit({ op: "new-array", length: 0 });
    this.emit({ op: "store-local", binding: arr });
    for (const arg of args) {
      const node = asNode(arg);
      if (node?.type === "SpreadElement") {
        // 用迭代器协议展开：GetIterator + IteratorStep + IteratorClose。
        this.compileExpression(asNode(field(node, "argument"))!);
        const iterTemp = this.newTemp();
        this.emit({ op: "get-iterator" });
        this.emit({ op: "store-local", binding: iterTemp });
        const loopBlock = this.newBlock();
        const bodyBlock = this.newBlock();
        const endBlock = this.newBlock();
        this.terminate({ op: "jump", target: loopBlock.id });
        this.start(loopBlock.id);
        this.emit({ op: "load-local", binding: iterTemp });
        this.emit({ op: "iterator-step" });
        const resultTemp = this.newTemp();
        this.emit({ op: "store-local", binding: resultTemp });
        this.emit({ op: "load-local", binding: resultTemp });
        this.emit({ op: "push-const", value: "done" });
        this.emit({ op: "get-property" });
        this.terminate({
          op: "branch",
          then: endBlock.id,
          else: bodyBlock.id,
        });
        this.start(bodyBlock.id);
        // arr[arr.length] = result.value
        this.emit({ op: "load-local", binding: arr });
        this.emit({ op: "dup" });
        this.emit({ op: "push-const", value: "length" });
        this.emit({ op: "get-property" });
        this.emit({ op: "load-local", binding: resultTemp });
        this.emit({ op: "push-const", value: "value" });
        this.emit({ op: "get-property" });
        this.emit({ op: "set-property" });
        this.terminate({ op: "jump", target: loopBlock.id });
        this.start(endBlock.id);
      } else {
        this.emit({ op: "load-local", binding: arr });
        if (node) this.compileExpression(node);
        else this.emit({ op: "push-undefined" });
        this.emit({ op: "array-push" });
      }
    }
    this.emit({ op: "load-local", binding: arr });
  }

  private compileClass(node: Node, binding?: BindingId, depth = 0): void {
    const info = this.analyzed.classByNode.get(node);
    if (!info) throw new Error("IR build error: missing class info");
    // 类体内（静态块 / 静态字段 / 计算键）需要本类的私有名上下文。
    const prevClassInfo = this.analyzed.classInfo;
    // 推断名属于本类，必须在入口取走：heritage / 计算键 / 方法体里还可能
    // 出现其它匿名类表达式，留给它们就会把名字错配给内层类。
    const inferredName = this.classNameInfer;
    this.classNameInfer = undefined;
    this.analyzed.classInfo = info;
    try {
      this.compileClassBody(node, info, binding, depth, inferredName);
    } finally {
      this.analyzed.classInfo = prevClassInfo;
    }
  }

  private compileClassBody(
    node: Node,
    info: ClassInfo,
    binding: BindingId | undefined,
    depth: number,
    inferredName: string | undefined,
  ): void {
    const superNode = info.superClass;
    const hasSuper = superNode !== undefined;

    // 命名类的内部类名绑定在整段类定义求值期间未初始化：heritage 里读取它
    // （如 `class x extends x {}`）必须抛 ReferenceError，闭包也只会在初始化后
    // 才读到类句柄。初始化在建类句柄之后由 init-binding 完成。
    if (info.classNameBinding !== undefined) {
      this.emit({ op: "mark-tdz", binding: info.classNameBinding });
    }

    // 1. 先求值父构造（若有），存入临时槽，供创建原型与静态继承复用。
    let superTemp: BindingId | undefined;
    if (hasSuper) {
      this.compileExpression(superNode!);
      superTemp = this.newTemp();
      this.emit({ op: "store-local", binding: superTemp });
      // IsConstructor 检查必须早于访问 `superclass.prototype`（规范步骤 5.f），
      // 否则被投毒的 prototype getter 会先于 TypeError 被触发。
      this.emit({ op: "load-local", binding: superTemp });
      this.emit({ op: "check-constructor" });
    }

    // 1b. 计算成员名（`[k]`）按声明序求值，存入类定义作用域的临时绑定
    // （实例字段初始化在构造器中经 up-scope 读取这些绑定）。
    for (const computed of info.computedKeys) {
      // 计算属性名在类定义时立即做 ToPropertyKey（规范在 ClassElementName
      // 求值阶段完成），保证 @@toPrimitive 抛错不会被推迟到实例化时。
      this.compileExpression(computed.key);
      this.emit({ op: "to-property-key" });
      this.storeBinding(computed.binding, 0, true);
    }

    // 2. 创建原型对象：派生类用 Object.create(父.prototype)，基类用字面量对象。
    if (hasSuper) {
      this.emit({ op: "load-global", name: "Object" });
      this.emit({ op: "dup" });
      this.emit({ op: "push-const", value: "create" });
      this.emit({ op: "get-property" });
      // `extends null` 时父原型为 null，需用 Object.create(null)；否则取
      // 父构造的 prototype。用分支在运行时区分，避免对 null 取 `.prototype`。
      const nullProtoBlock = this.newBlock();
      const nonNullProtoBlock = this.newBlock();
      const afterProtoBlock = this.newBlock();
      this.emit({ op: "load-local", binding: superTemp! });
      this.emit({ op: "push-const", value: null });
      this.emit({ op: "binary", operator: "===" });
      this.terminate({
        op: "branch",
        then: nullProtoBlock.id,
        else: nonNullProtoBlock.id,
      });

      this.start(nullProtoBlock.id);
      this.emit({ op: "push-const", value: null });
      this.terminate({ op: "jump", target: afterProtoBlock.id });

      this.start(nonNullProtoBlock.id);
      this.emit({ op: "load-local", binding: superTemp! });
      this.emit({ op: "push-const", value: "prototype" });
      this.emit({ op: "get-property" });
      this.terminate({ op: "jump", target: afterProtoBlock.id });

      this.start(afterProtoBlock.id);
      this.emit({ op: "call", argc: 1 });
    } else {
      this.emit({ op: "new-object" });
    }
    const protoTemp = this.newTemp();
    this.emit({ op: "store-local", binding: protoTemp });

    // 3. superProto = 原型的上级（实例方法的 super 目标）。
    this.emit({ op: "load-local", binding: protoTemp });
    this.emit({ op: "get-proto" });
    const superProtoTemp = this.newTemp();
    this.emit({ op: "store-local", binding: superProtoTemp });

    // 3b. 预先定义原型上的 constructor 占位（不可枚举），确保随后按声明序定义
    // 实例方法时 constructor 仍是最先创建的属性，与原生 class 的属性顺序一致。
    this.emitConstructorPlaceholder(protoTemp);

    // 4. 实例方法：home = superProto，挂到原型上。
    for (const method of info.methods) {
      this.emitDefineClassMethod(
        protoTemp,
        () => this.emitKeyName(info, method.name, method.computedIndex),
        () => {
          this.emit({ op: "load-local", binding: superProtoTemp });
          this.emit({ op: "make-method", function: method.id });
          // 方法句柄品牌：实例方法取声明类原型，用于私有品牌检查。
          this.emit({ op: "load-local", binding: protoTemp });
          this.emit({ op: "set-handle-brand" });
        },
        method.computedIndex !== undefined,
      );
    }

    // 4b. 实例访问器（get/set）：经 Object.defineProperty 安装到原型，
    // 值为宿主可调用闭包（MAKE_CLOSURE），宿主原生属性访问即可触发。
    for (const accessor of info.accessors) {
      if (accessor.static) continue;
      this.emitAccessor(
        protoTemp,
        accessor.name,
        accessor.kind,
        accessor.id,
        accessor.computedIndex !== undefined
          ? info.computedKeys[accessor.computedIndex]!.binding
          : undefined,
        superProtoTemp,
        protoTemp,
      );
    }

    // 4c. 实例私有方法：以 mangled 键挂到原型（this.#m() 经原型链查找）。
    for (const priv of info.privates) {
      if (priv.kind !== "method" || priv.isStatic) continue;
      this.emitDefineClassMethod(
        protoTemp,
        () => {
          this.emit({
            op: "push-const",
            value: this.privMethodKey(priv.privId),
          });
        },
        () => {
          this.emit({ op: "load-local", binding: superProtoTemp });
          this.emit({ op: "make-method", function: priv.fnId! });
          // 方法句柄品牌：实例私有方法取声明类原型。
          this.emit({ op: "load-local", binding: protoTemp });
          this.emit({ op: "set-handle-brand" });
          // 私有方法名按 SetFunctionName 取 `#name`（mangled 键仅用于属性查找）。
          this.emitSetFunctionName(`#${priv.name}`);
        },
      );
    }

    // 4d. 实例私有访问器（get/set #x）：经 Object.defineProperty 安装到原型，
    // 值为宿主可调用闭包，宿主原生属性访问即可触发。
    for (const priv of info.privates) {
      if (priv.kind !== "accessor" || priv.isStatic) continue;
      const key = this.privMethodKey(priv.privId);
      if (priv.getFnId !== undefined)
        this.emitAccessor(
          protoTemp,
          key,
          "get",
          priv.getFnId,
          undefined,
          superProtoTemp,
          protoTemp,
        );
      if (priv.setFnId !== undefined)
        this.emitAccessor(
          protoTemp,
          key,
          "set",
          priv.setFnId,
          undefined,
          superProtoTemp,
          protoTemp,
        );
    }

    // 5. 生成类句柄（派生类额外传入父构造以建立静态继承）。
    this.emit({ op: "load-local", binding: protoTemp });
    if (hasSuper) {
      this.emit({ op: "load-local", binding: superTemp! });
      this.emit({ op: "make-derived-class", ctor: info.ctor ?? NO_NAME });
    } else {
      this.emit({ op: "make-class", ctor: info.ctor ?? NO_NAME });
    }
    const classTemp = this.newTemp();
    this.emit({ op: "store-local", binding: classTemp });

    // 类的 name：命名类用类名，匿名类用 NamedEvaluation 推断出的名字，都没有
    // 则为空串。必须在静态元素求值之前设置：静态字段初始化器里的 `this.name`
    // 已经能看到推断名（`var C = class { static f = this.name }`）。
    {
      const idNode = asNode(field(node, "id"));
      const className =
        idNode && typeof field(idNode, "name") === "string"
          ? String(field(idNode, "name"))
          : (inferredName ?? "");
      this.emit({ op: "load-local", binding: classTemp });
      this.emitSetFunctionName(className);
      this.emit({ op: "pop" });
    }

    // 命名类：把类句柄写入类作用域的内部类名绑定（方法 / 静态块读取类名），
    // 并标记为不可变（类体内再次赋值抛 TypeError）。
    if (info.classNameBinding !== undefined) {
      this.emit({ op: "load-local", binding: classTemp });
      this.storeBinding(info.classNameBinding, 0, true);
      this.emit({ op: "mark-const", binding: info.classNameBinding });
    }

    // 类声明：把类句柄写入外部绑定，供类名在类外引用。
    if (binding !== undefined) {
      this.emit({ op: "load-local", binding: classTemp });
      this.storeBinding(binding, depth, true);
    }

    // 6. 静态方法：home = 类句柄的上级（静态 super 目标）。
    this.emit({ op: "load-local", binding: classTemp });
    this.emit({ op: "get-proto" });
    const staticHomeTemp = this.newTemp();
    this.emit({ op: "store-local", binding: staticHomeTemp });
    for (const method of info.staticMethods) {
      this.emitDefineClassMethod(
        classTemp,
        () => this.emitKeyName(info, method.name, method.computedIndex),
        () => {
          this.emit({ op: "load-local", binding: staticHomeTemp });
          this.emit({ op: "make-method", function: method.id });
          // 静态方法品牌为类句柄。
          this.emit({ op: "load-local", binding: classTemp });
          this.emit({ op: "set-handle-brand" });
        },
        method.computedIndex !== undefined,
      );
    }

    // 6b. 静态访问器：经 defineProperty 安装到类句柄（home = 类句柄的上级）。
    for (const accessor of info.accessors) {
      if (!accessor.static) continue;
      this.emitAccessor(
        classTemp,
        accessor.name,
        accessor.kind,
        accessor.id,
        accessor.computedIndex !== undefined
          ? info.computedKeys[accessor.computedIndex]!.binding
          : undefined,
        staticHomeTemp,
        classTemp,
      );
    }

    // 7. 静态初始化（类定义时按声明序执行）：静态字段求值挂到类句柄，
    // 私有静态字段写入模块级私有槽，静态块调用其独立函数。
    // 静态字段初始化器中的 this 应绑定到类句柄；先保存原 this，循环结束后恢复，
    // 避免影响类声明之后的 this 读取。
    const hasThisBinding = this.analyzed.thisBinding !== undefined;
    if (hasThisBinding) {
      const savedThis = this.newTemp();
      this.emit({ op: "load-this" });
      this.emit({ op: "store-local", binding: savedThis });
      for (const init of info.staticInits) {
        // 静态字段初始化器的 this 是类（含私有静态字段）：set-priv-static 的
        // 不可扩展检查需要拿到类对象，初始化器里 Object.preventExtensions(C)
        // 之后写私有字段必须抛 TypeError。
        if (init.type === "field") {
          this.emit({ op: "load-local", binding: classTemp });
          this.emit({ op: "store-local", binding: this.analyzed.thisBinding! });
        }
        this.compileStaticInit(init, info, classTemp);
      }
      this.emit({ op: "load-local", binding: savedThis });
      this.emit({ op: "store-local", binding: this.analyzed.thisBinding! });
    } else {
      for (const init of info.staticInits)
        this.compileStaticInit(init, info, classTemp);
    }

    // 7b. 静态私有方法：以 mangled 键挂到类句柄（C.#m() 经类句柄查找）。
    for (const priv of info.privates) {
      if (priv.kind !== "method" || !priv.isStatic) continue;
      this.emitDefineClassMethod(
        classTemp,
        () => {
          this.emit({
            op: "push-const",
            value: this.privMethodKey(priv.privId),
          });
        },
        () => {
          this.emit({ op: "load-local", binding: staticHomeTemp });
          this.emit({ op: "make-method", function: priv.fnId! });
          // 静态私有方法品牌为类句柄。
          this.emit({ op: "load-local", binding: classTemp });
          this.emit({ op: "set-handle-brand" });
          this.emitSetFunctionName(`#${priv.name}`);
        },
      );
    }

    // 7d. 静态私有访问器：经 Object.defineProperty 安装到类句柄。
    for (const priv of info.privates) {
      if (priv.kind !== "accessor" || !priv.isStatic) continue;
      const key = this.privMethodKey(priv.privId);
      if (priv.getFnId !== undefined)
        this.emitAccessor(
          classTemp,
          key,
          "get",
          priv.getFnId,
          undefined,
          staticHomeTemp,
          classTemp,
        );
      if (priv.setFnId !== undefined)
        this.emitAccessor(
          classTemp,
          key,
          "set",
          priv.setFnId,
          undefined,
          staticHomeTemp,
          classTemp,
        );
    }

    // 类句柄作为表达式结果留在栈顶。
    this.emit({ op: "load-local", binding: classTemp });
  }

  /**
   * 在表达式位置必然抛出 TypeError：运行时进入 throw 块，另建一个不可达的
   * 继续块承载后续指令（如 return 的 RETURN），避免「块被终止两次」。
   */
  private emitThrowExpression(message: string, errorName = "TypeError"): void {
    const throwBlock = this.newBlock();
    const contBlock = this.newBlock();
    this.emit({ op: "push-const", value: true });
    this.terminate({
      op: "branch",
      then: throwBlock.id,
      else: contBlock.id,
    });

    this.start(throwBlock.id);
    this.emit({ op: "load-global", name: errorName });
    this.emit({ op: "push-const", value: message });
    this.emit({ op: "construct", argc: 1 });
    this.terminate({ op: "throw" });

    // 不可达：仅为编译期后续指令提供落点，并保持表达式栈平衡。
    this.start(contBlock.id);
    this.emit({ op: "push-undefined" });
  }

  /**
   * 私有成员品牌检查：接收者必须携带声明该私有成员的类的品牌。
   * `isStatic` 决定期望品牌是类句柄（静态）还是原型（实例）。
   * 栈约定：进入时栈顶为接收者，检查后接收者仍留在栈顶。
   */
  private emitPrivateBrandCheck(
    isStatic: boolean | undefined,
    fromOuter = false,
  ): void {
    const objTemp = this.newTemp();
    this.emit({ op: "store-local", binding: objTemp }); // 暂存接收者
    // 外层类的私有名：当前帧品牌属于嵌套类，无法用于校验；改用 mangled 键查找。
    if (!fromOuter) {
      this.emit({ op: "load-local", binding: objTemp });
      // 私有品牌检查：接收者必须已附加正确品牌（实例为原型 / 静态为类句柄）。
      this.emit({ op: "brand-check", static: isStatic === true });
    }
    this.emit({ op: "load-local", binding: objTemp }); // 恢复接收者
  }

  /**
   * 栈顶是匿名函数 / 类时，按宿主语义设置其推导出的 name，再把值留在栈顶。
   * name 属性可配置，直接用 defineProperty 覆盖运行时写入的 <anonymous>。
   *
   * 类表达式可能自带静态 name 方法 / 字段 / 访问器，规范要求 HasOwnProperty
   * 时不再推断名称；只覆盖自动生成、writable=false 的 name 描述符。
   */
  /**
   * 编译会做 NamedEvaluation 的匿名函数 / 类表达式。
   *
   * 匿名类表达式与匿名函数不同：它的 name 在类定义求值期间就要可见（静态字段
   * 初始化器读 `this.name`），所以推断名必须提前交给 compileClass；函数 / 箭头
   * 函数在求值结束后补名即可。name 为 undefined 表示不推断（保持空名）。
   */
  private compileNamedExpression(node: Node, name: string | undefined): void {
    if (name === undefined) {
      this.compileExpression(node);
      return;
    }
    if (node.type === "ClassExpression" && isAnonymousFunctionLike(node)) {
      this.classNameInfer = name;
    }
    this.compileExpression(node);
    this.classNameInfer = undefined;
    if (isAnonymousFunctionLike(node)) this.emitSetFunctionName(name);
  }

  private emitSetFunctionName(name: string): void {
    const fn = this.newTemp();
    this.emit({ op: "store-local", binding: fn });
    const nameTemp = this.newTemp();
    this.emit({ op: "push-const", value: name });
    this.emit({ op: "store-local", binding: nameTemp });
    this.emitApplyFunctionName(fn, nameTemp);
  }

  /**
   * 由运行时属性键（字符串 / 数字 / Symbol）推导 name。
   *
   * 依据 SetFunctionName：Symbol 键取 `[description]`（无描述为空串），
   * 其余键取 ToString(key)；访问器再加 `get ` / `set ` 前缀。
   * 计算属性键的值只能在运行时得到，因此这里生成相应 IR。
   */
  private emitSetFunctionNameFromKey(
    key: BindingId,
    prefix?: "get" | "set",
  ): void {
    const fn = this.newTemp();
    this.emit({ op: "store-local", binding: fn });
    const nameTemp = this.newTemp();

    // 默认：name = String(key)（字符串 / 数字键）。
    this.emit({ op: "push-undefined" }); // 普通调用的 thisArg 槽
    this.emit({ op: "load-global", name: "String" });
    this.emit({ op: "load-local", binding: key });
    this.emit({ op: "call", argc: 1 });
    this.emit({ op: "store-local", binding: nameTemp });

    const symBlock = this.newBlock();
    const descBlock = this.newBlock();
    const noDescBlock = this.newBlock();
    const symEnd = this.newBlock();

    // typeof key === "symbol" 时改走 Symbol 分支。
    this.emit({ op: "load-local", binding: key });
    this.emit({ op: "unary", operator: "typeof" });
    this.emit({ op: "push-const", value: "symbol" });
    this.emit({ op: "binary", operator: "===" });
    this.terminate({ op: "branch", then: symBlock.id, else: symEnd.id });

    this.start(symBlock.id);
    const desc = this.newTemp();
    this.emit({ op: "load-local", binding: key });
    this.emit({ op: "push-const", value: "description" });
    this.emit({ op: "get-property" });
    this.emit({ op: "store-local", binding: desc });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "push-undefined" });
    this.emit({ op: "binary", operator: "===" });
    this.terminate({
      op: "branch",
      then: noDescBlock.id,
      else: descBlock.id,
    });

    // 无 description：name = ""。
    this.start(noDescBlock.id);
    this.emit({ op: "push-const", value: "" });
    this.emit({ op: "store-local", binding: nameTemp });
    this.terminate({ op: "jump", target: symEnd.id });

    // 有 description：name = "[" + description + "]"。
    this.start(descBlock.id);
    this.emit({ op: "push-const", value: "[" });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "binary", operator: "+" });
    this.emit({ op: "push-const", value: "]" });
    this.emit({ op: "binary", operator: "+" });
    this.emit({ op: "store-local", binding: nameTemp });
    this.terminate({ op: "jump", target: symEnd.id });

    this.start(symEnd.id);
    if (prefix !== undefined) {
      this.emit({ op: "push-const", value: `${prefix} ` });
      this.emit({ op: "load-local", binding: nameTemp });
      this.emit({ op: "binary", operator: "+" });
      this.emit({ op: "store-local", binding: nameTemp });
    }

    this.emitApplyFunctionName(fn, nameTemp);
  }

  /**
   * 依据现有 name 描述符决定是否覆盖为给定名称，最后把函数值留在栈顶。
   * 仅当没有自有 name（undefined）或其为自动生成的 writable=false 时才覆盖，
   * 从而保留类 / 对象上用户显式定义的静态 name 成员。
   */
  private emitApplyFunctionName(fn: BindingId, name: BindingId): void {
    const desc = this.newTemp();
    this.emit({ op: "load-global", name: "Object" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "getOwnPropertyDescriptor" });
    this.emit({ op: "get-property" });
    this.emit({ op: "load-local", binding: fn });
    this.emit({ op: "push-const", value: "name" });
    this.emit({ op: "call", argc: 2 });
    this.emit({ op: "store-local", binding: desc });

    const setNameBlock = this.newBlock();
    const checkBlock = this.newBlock();
    const skipBlock = this.newBlock();
    const endBlock = this.newBlock();

    // desc === undefined：没有自有 name，可以写入推断名。
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "push-undefined" });
    this.emit({ op: "binary", operator: "===" });
    this.terminate({
      op: "branch",
      then: setNameBlock.id,
      else: checkBlock.id,
    });

    // 自动生成的 name 描述符 writable=false；用户静态成员 / 访问器的
    // writable 为 true 或 undefined，此时保留原定义。
    this.start(checkBlock.id);
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "push-const", value: "writable" });
    this.emit({ op: "get-property" });
    this.emit({ op: "push-const", value: false });
    this.emit({ op: "binary", operator: "===" });
    this.terminate({
      op: "branch",
      then: setNameBlock.id,
      else: skipBlock.id,
    });

    this.start(setNameBlock.id);
    this.emit({ op: "load-global", name: "Object" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "defineProperty" });
    this.emit({ op: "get-property" });
    this.emit({ op: "load-local", binding: fn });
    this.emit({ op: "push-const", value: "name" });

    this.emit({ op: "new-object" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "value" });
    this.emit({ op: "load-local", binding: name });
    this.emit({ op: "set-property" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "configurable" });
    this.emit({ op: "push-const", value: true });
    this.emit({ op: "set-property" });

    this.emit({ op: "call", argc: 3 });
    this.emit({ op: "pop" }); // load-global 的 dup 会留下一个 Object
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(skipBlock.id);
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(endBlock.id);
    this.emit({ op: "load-local", binding: fn });
  }

  /**
   * 在目标对象上安装类方法：原生 class 方法不可枚举、可写、可配置。
   *
   * 先求值键与方法值（保持声明顺序），再用 defineProperty 安装；
   * 直接用 set-property 会创建可枚举属性，与原生 class 语义不符。
   */
  private emitDefineClassMethod(
    target: BindingId,
    emitKey: () => void,
    emitValue: () => void,
    inferName = false,
  ): void {
    emitKey();
    const keyTemp = this.newTemp();
    this.emit({ op: "store-local", binding: keyTemp });

    emitValue();
    // 计算方法名的类方法：按运行时键推导 name（Symbol 键需要运行时描述）。
    if (inferName) this.emitSetFunctionNameFromKey(keyTemp);
    const valueTemp = this.newTemp();
    this.emit({ op: "store-local", binding: valueTemp });

    const desc = this.newTemp();
    this.emit({ op: "new-object" });
    this.emit({ op: "store-local", binding: desc });
    const fields: Array<[string, boolean | BindingId]> = [
      ["value", valueTemp],
      ["writable", true],
      ["enumerable", false],
      ["configurable", true],
    ];
    for (const [name, value] of fields) {
      this.emit({ op: "load-local", binding: desc });
      this.emit({ op: "push-const", value: name });
      if (typeof value === "boolean") this.emit({ op: "push-const", value });
      else this.emit({ op: "load-local", binding: value });
      this.emit({ op: "set-property" });
    }

    this.emit({ op: "load-global", name: "Object" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "defineProperty" });
    this.emit({ op: "get-property" });
    this.emit({ op: "load-local", binding: target });
    this.emit({ op: "load-local", binding: keyTemp });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "call", argc: 3 });
    this.emit({ op: "pop" });
  }

  /**
   * 在目标对象上安装访问器（get/set）。
   *
   * 访问器函数经 MAKE_CLOSURE 生成宿主可调用闭包，宿主原生属性访问
   * （obj.x / obj.x = v）即可触发；this 绑定到接收者。栈约定：不残留。
   */
  private emitAccessor(
    target: BindingId,
    name: string,
    kind: "get" | "set",
    fnId: number,
    keyBinding?: BindingId,
    home?: BindingId,
    brandBinding?: BindingId,
  ): void {
    const desc = this.newTemp();
    // 构造描述符 { kind: closure, enumerable: false, configurable: true }。
    // 与原生 class 一致：原型上的访问器不可枚举（对象字面量访问器才可枚举，
    // 由 compileObject 单独处理）。
    this.emit({ op: "new-object" });
    this.emit({ op: "store-local", binding: desc });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "push-const", value: kind });
    if (home !== undefined) {
      // 访问器需要 home（父原型/父类）以支持 super。
      this.emit({ op: "load-local", binding: home });
      this.emit({ op: "make-accessor", function: fnId });
    } else {
      this.emit({ op: "make-closure", function: fnId });
    }
    // 访问器函数句柄品牌。
    if (brandBinding !== undefined) {
      this.emit({ op: "load-local", binding: brandBinding });
      this.emit({ op: "set-handle-brand" });
    }
    // 计算键的访问器：按运行时键推导 `get `/`set ` 名称。
    if (keyBinding !== undefined) {
      this.emitSetFunctionNameFromKey(keyBinding, kind);
    }
    this.emit({ op: "set-property" });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "push-const", value: "enumerable" });
    this.emit({ op: "push-const", value: false });
    this.emit({ op: "set-property" });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "push-const", value: "configurable" });
    this.emit({ op: "push-const", value: true });
    this.emit({ op: "set-property" });
    // Object.defineProperty(target, name, desc)
    this.emit({ op: "load-global", name: "Object" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "defineProperty" });
    this.emit({ op: "get-property" });
    this.emit({ op: "load-local", binding: target });
    if (keyBinding !== undefined) this.loadBinding(keyBinding, 0);
    else this.emit({ op: "push-const", value: name });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "call", argc: 3 });
    this.emit({ op: "pop" });
  }

  /**
   * 在类原型上预先定义不可枚举的 constructor 占位（value=undefined）。
   *
   * 原生 class 的 `prototype.constructor` 总是最先创建的属性；本实现先建原型
   * 再逐个定义方法，若等 make-class 最后写入 constructor 会排到方法之后。
   * 预置占位可固定属性顺序，随后 buildClassFunction 会以真实类句柄覆盖它。
   */
  private emitConstructorPlaceholder(target: BindingId): void {
    const desc = this.newTemp();
    this.emit({ op: "new-object" });
    this.emit({ op: "store-local", binding: desc });
    const fields: Array<[string, boolean | undefined]> = [
      ["value", undefined],
      ["enumerable", false],
      ["configurable", true],
      ["writable", true],
    ];
    for (const [name, value] of fields) {
      this.emit({ op: "load-local", binding: desc });
      this.emit({ op: "push-const", value: name });
      if (value === undefined) this.emit({ op: "push-undefined" });
      else this.emit({ op: "push-const", value });
      this.emit({ op: "set-property" });
    }
    this.emit({ op: "load-global", name: "Object" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "defineProperty" });
    this.emit({ op: "get-property" });
    this.emit({ op: "load-local", binding: target });
    this.emit({ op: "push-const", value: "constructor" });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "call", argc: 3 });
    this.emit({ op: "pop" });
  }

  /** 压入成员名：计算名从类定义作用域的临时绑定加载，否则压入字符串常量。 */
  private emitKeyName(
    info: ClassInfo,
    name: string,
    computedIndex: number | undefined,
  ): void {
    if (computedIndex !== undefined) {
      this.loadBinding(info.computedKeys[computedIndex]!.binding, 0);
    } else {
      this.emit({ op: "push-const", value: name });
    }
  }

  private compileNew(node: Node): void {
    this.compileExpression(asNode(field(node, "callee"))!);
    const args = field(node, "arguments");
    const list = Array.isArray(args) ? args : [];

    if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
      // new C(...args) → Reflect.construct(C, argsArray)
      const fn = this.newTemp();
      this.emit({ op: "store-local", binding: fn });
      this.emit({ op: "load-global", name: "Reflect" });
      this.emit({ op: "dup" });
      this.emit({ op: "push-const", value: "construct" });
      this.emit({ op: "get-property" });
      this.emit({ op: "load-local", binding: fn });
      this.compileArgumentArray(list);
      this.emit({ op: "call", argc: 2 });
      return;
    }

    for (const arg of list) this.compileExpression(asNode(arg)!);
    this.emit({ op: "construct", argc: list.length });
  }

  private compileArray(node: Node): void {
    const elements = field(node, "elements");
    const list = Array.isArray(elements) ? elements : [];
    // 稠密字面量：元素依次求值入栈，MAKE_ARRAY 一次成型。
    // 省掉逐元素的索引常量与数组局部读写；空位 / 展开走下面各自路径。
    const dense = list.every((e) => {
      const el = asNode(e);
      return el !== undefined && el.type !== "SpreadElement";
    });
    if (dense) {
      for (const el of list) this.compileExpression(asNode(el)!);
      this.emit({ op: "make-array", count: list.length });
      return;
    }
    if (list.some((e) => asNode(e)?.type === "SpreadElement")) {
      // 含展开：用 append 方式（空洞转 undefined，可接受）。
      this.compileArgumentArray(list);
      return;
    }
    // 含空位：预分配长度，按索引设置非空元素（保留空洞 / elision）。
    const arr = this.newTemp();
    this.emit({ op: "new-array", length: list.length });
    this.emit({ op: "store-local", binding: arr });
    for (let i = 0; i < list.length; i++) {
      const el = asNode(list[i]);
      if (!el) continue; // 空洞
      this.emit({ op: "load-local", binding: arr });
      this.emit({ op: "push-const", value: i });
      this.compileExpression(el);
      // 数组元素用 CreateDataProperty，不是 [[Set]]：原型上的只读属性或
      // setter 不能阻止字面量创建自有元素。
      this.emit({ op: "define-field" });
    }
    this.emit({ op: "load-local", binding: arr });
  }

  private compileObject(node: Node): void {
    const properties = field(node, "properties");
    const props = Array.isArray(properties) ? properties : [];
    // 静态键的纯数据属性：key/value 成对压栈后由 MAKE_OBJECT 一次成型。
    // 省掉每个属性的键临时槽与 define-field 往返；计算键、访问器、方法、
    // 展开、匿名函数名称推断和 __proto__ 仍需走下面的逐属性路径。
    const compact = props.every((property) => {
      const p = asNode(property);
      if (!p || p.type !== "Property") return false;
      if (field(p, "computed") === true) return false;
      if (String(field(p, "kind")) !== "init") return false;
      const keyNode = asNode(field(p, "key"));
      const keyName = keyNode
        ? keyNode.type === "Identifier"
          ? String(field(keyNode, "name"))
          : String(field(keyNode, "value"))
        : undefined;
      if (keyName === undefined || keyName === "__proto__") return false;
      const valueNode = asNode(field(p, "value"));
      return !(valueNode && isAnonymousFunctionLike(valueNode));
    });
    if (compact) {
      for (const property of props) {
        const p = asNode(property)!;
        const keyNode = asNode(field(p, "key"))!;
        const key =
          keyNode.type === "Identifier"
            ? String(field(keyNode, "name"))
            : (field(keyNode, "value") as never);
        this.emit({ op: "push-const", value: key });
        const valueNode = asNode(field(p, "value"));
        if (valueNode) this.compileExpression(valueNode);
        else this.emit({ op: "push-undefined" });
      }
      this.emit({ op: "make-object", count: props.length });
      return;
    }
    const obj = this.newTemp();
    this.emit({ op: "new-object" });
    this.emit({ op: "store-local", binding: obj });
    // 对象字面量里的访问器会创建自有访问器属性；后续同名数据属性必须用
    // CreateDataProperty（defineProperty）覆盖，不能走 [[Set]] 触发 setter。
    const accessorKeys = new Set<string>();
    if (Array.isArray(properties)) {
      for (const property of properties) {
        const prop = asNode(property);
        if (!prop) continue;
        if (prop.type === "SpreadElement") {
          // 对象展开：Object.assign(target, source)。
          this.emit({ op: "load-global", name: "Object" });
          this.emit({ op: "dup" });
          this.emit({ op: "push-const", value: "assign" });
          this.emit({ op: "get-property" });
          this.emit({ op: "load-local", binding: obj });
          this.compileExpression(asNode(field(prop, "argument"))!);
          this.emit({ op: "call", argc: 2 });
          this.emit({ op: "pop" });
          continue;
        }
        if (prop.type !== "Property") {
          throw new Error("IR build error: unsupported object property type");
        }
        const kind = String(field(prop, "kind"));
        // 键只求值一次，存入临时槽。
        const key = this.newTemp();
        let staticKeyName: string | undefined;
        if (field(prop, "computed") === true) {
          this.compileExpression(asNode(field(prop, "key"))!);
          // 计算键在求值 value 之前完成 ToPropertyKey。
          this.emit({ op: "to-property-key" });
        } else {
          const keyNode = asNode(field(prop, "key"))!;
          if (keyNode.type === "Identifier") {
            staticKeyName = String(field(keyNode, "name"));
            this.emit({ op: "push-const", value: staticKeyName });
          } else {
            staticKeyName = String(field(keyNode, "value"));
            this.emit({
              op: "push-const",
              value: field(keyNode, "value") as never,
            });
          }
        }
        this.emit({ op: "store-local", binding: key });

        if (kind !== "init") {
          if (staticKeyName !== undefined) accessorKeys.add(staticKeyName);
          // getter / setter：构造访问器描述符后交给 Object.defineProperty。
          // 先创建描述符对象，再编译函数表达式（产生闭包/访问器），再设置描述符属性。
          this.emit({ op: "new-object" });
          this.emit({ op: "dup" });
          this.emit({ op: "push-const", value: kind });
          const valueNode = asNode(field(prop, "value"))!;
          const fnId = this.compileFunctionExpression(valueNode);
          const needsDynamicHome = functionContainsSuper(
            valueNode as FunctionLikeNode,
          );
          if (needsDynamicHome) {
            // 对象字面量访问器中的 super：需动态解析 home（当前 this 的原型）。
            this.emit({ op: "load-dynamic-home" });
            this.emit({ op: "make-accessor", function: fnId });
          } else {
            this.emit({ op: "make-closure", function: fnId });
          }
          if (isAnonymousFunctionLike(valueNode)) {
            this.emitSetFunctionNameFromKey(key, kind as "get" | "set");
          }
          this.emit({ op: "set-property" });
          this.emit({ op: "dup" });
          this.emit({ op: "push-const", value: "enumerable" });
          this.emit({ op: "push-const", value: true });
          this.emit({ op: "set-property" });
          this.emit({ op: "dup" });
          this.emit({ op: "push-const", value: "configurable" });
          this.emit({ op: "push-const", value: true });
          this.emit({ op: "set-property" });
          const desc = this.newTemp();
          this.emit({ op: "store-local", binding: desc });
          this.emit({ op: "load-global", name: "Object" });
          this.emit({ op: "dup" });
          this.emit({ op: "push-const", value: "defineProperty" });
          this.emit({ op: "get-property" });
          this.emit({ op: "load-local", binding: obj });
          this.emit({ op: "load-local", binding: key });
          this.emit({ op: "load-local", binding: desc });
          this.emit({ op: "call", argc: 3 });
          this.emit({ op: "pop" });
          continue;
        }
        const valueNode = asNode(field(prop, "value"));
        const isMethod = field(prop, "method") === true;
        const forceDefine =
          staticKeyName !== undefined &&
          staticKeyName !== "__proto__" &&
          accessorKeys.has(staticKeyName);
        if (field(prop, "computed") === true || forceDefine) {
          // 计算属性：用 Object.defineProperty 创建自有属性，避免触发 __proto__ 设置器等。
          // 先编译值并存入临时槽。
          if (
            valueNode &&
            isMethod &&
            valueNode.type === "FunctionExpression"
          ) {
            const fnId = this.compileFunctionExpression(valueNode);
            const needsDynamicHome = functionContainsSuper(
              valueNode as FunctionLikeNode,
            );
            if (needsDynamicHome) {
              this.emit({ op: "load-dynamic-home" });
            } else {
              // 不使用 super 的方法不需要 home；MAKE_METHOD 仍会消费一个值。
              this.emit({ op: "push-undefined" });
            }
            // 方法简写始终创建非构造器句柄（无自有 prototype）；
            // 是否为它获取动态 home 取决于是否使用 super。
            this.emit({ op: "make-method", function: fnId });
          } else if (valueNode) {
            this.compileExpression(valueNode);
          }
          if (valueNode && isAnonymousFunctionLike(valueNode)) {
            this.emitSetFunctionNameFromKey(key);
          }
          // 先收起值，再按 [obj, key, value] 顺序压栈交给专用指令，
          // 省掉逐字段拼装描述符对象与被改写的全局 Object。
          const valTemp = this.newTemp();
          this.emit({ op: "store-local", binding: valTemp });
          this.emit({ op: "load-local", binding: obj });
          this.emit({ op: "load-local", binding: key });
          this.emit({ op: "load-local", binding: valTemp });
          this.emit({ op: "define-data-property" });
          continue;
        }
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        if (valueNode && isMethod && valueNode.type === "FunctionExpression") {
          // 对象字面量简写方法：检查是否包含 super。
          const fnId = this.compileFunctionExpression(valueNode);
          const needsDynamicHome = functionContainsSuper(
            valueNode as FunctionLikeNode,
          );
          if (needsDynamicHome) {
            this.emit({ op: "load-dynamic-home" });
          } else {
            // 不使用 super 的方法不需要 home；MAKE_METHOD 仍会消费一个值。
            this.emit({ op: "push-undefined" });
          }
          // 方法简写始终创建非构造器句柄（无自有 prototype）。
          this.emit({ op: "make-method", function: fnId });
        } else if (valueNode) {
          this.compileExpression(valueNode);
        }
        if (
          staticKeyName !== "__proto__" &&
          valueNode &&
          isAnonymousFunctionLike(valueNode)
        ) {
          // 静态字符串键的方法名可在编译期预计算，避免运行时符号检查、
          // String() 调用和 getOwnPropertyDescriptor 分支。（getter/setter
          // 已在前面的 kind !== "init" 分支中 continue，此处 kind 始终为 "init"。）
          // ClassExpression 的句柄由 compileClass 留在栈顶，可直接复用。
          this.emit({ op: "set-function-name", value: staticKeyName });
        }
        if (
          staticKeyName === "__proto__" &&
          isMethod !== true &&
          field(prop, "shorthand") !== true
        ) {
          // 字面量里的 `__proto__: v` 是设置原型，不是创建属性；
          // 简写 `{__proto__}` 与方法 `{__proto__(){}}` 都是普通属性。
          const vTemp = this.newTemp();
          this.emit({ op: "store-local", binding: vTemp });
          this.emit({ op: "pop" });
          this.emit({ op: "load-local", binding: obj });
          this.emit({ op: "load-local", binding: vTemp });
          // 原始值不改变原型，也不创建属性。
          this.emit({ op: "set-proto-literal" });
        } else {
          // 数据属性用 CreateDataProperty，原型上的只读属性或 setter 不影响。
          this.emit({ op: "define-field" });
        }
      }
    }
    this.emit({ op: "load-local", binding: obj });
  }

  /** 模板元素文本：优先 cooked，缺失时回退 raw。 */
  /** 模板对象的 cooked 值：非法转义序列 cooked 为 null，应得到 undefined。 */
  private quasiCooked(node: Node): string | undefined {
    const value = field(node, "value") as
      { cooked?: unknown; raw?: unknown } | undefined;
    if (!value) return "";
    if (value.cooked === null || value.cooked === undefined) return undefined;
    return String(value.cooked);
  }

  private quasiText(node: Node, raw = false): string {
    const value = field(node, "value") as
      { cooked?: unknown; raw?: unknown } | undefined;
    if (!value) return "";
    const text = raw ? value.raw : (value.cooked ?? value.raw);
    return text === null || text === undefined ? "" : String(text);
  }

  private compileTemplateLiteral(node: Node): void {
    const quasis = field(node, "quasis");
    const expressions = field(node, "expressions");
    const qs = Array.isArray(quasis) ? quasis : [];
    const ex = Array.isArray(expressions) ? expressions : [];
    this.emit({ op: "push-const", value: "" });
    qs.forEach((item, index) => {
      const quasi = asNode(item);
      if (quasi) {
        this.emit({ op: "push-const", value: this.quasiText(quasi) });
        this.emit({ op: "binary", operator: "+" });
      }
      if (index < ex.length) {
        this.compileExpression(asNode(ex[index])!);
        this.emit({ op: "push-const", value: "" });
        this.emit({ op: "binary", operator: "+" });
        this.emit({ op: "binary", operator: "+" });
      }
    });
  }

  private compileTaggedTemplate(node: Node): void {
    const tag = asNode(field(node, "tag"))!;
    const quasi = asNode(field(node, "quasi"))!;

    // [thisArg, tag]：成员标签保留接收者，其余 this 为 undefined。
    if (tag.type === "MemberExpression") {
      // 保留接收者作为 this（GET_PROP 会消费对象与键）。
      this.compileExpression(asNode(field(tag, "object"))!);
      this.emit({ op: "dup" });
      this.compileComputedKey(tag);
      this.emit({ op: "get-property" });
    } else {
      this.emit({ op: "push-undefined" });
      this.compileExpression(tag);
    }

    // 模板对象按 TemplateLiteral 的源码位置缓存；链式 tag 的父节点 start 相同，
    // 必须用 quasi 自身的 start 才能区分每个模板站点。
    const site = Number(field(quasi, "start") ?? 0);
    this.emit({ op: "load-template-cache", site });
    this.emit({ op: "dup" });
    this.emit({ op: "push-undefined" });
    this.emit({ op: "binary", operator: "===" });
    const buildBlock = this.newBlock();
    const cachedBlock = this.newBlock();
    this.terminate({
      op: "branch",
      then: buildBlock.id,
      else: cachedBlock.id,
    });

    this.start(buildBlock.id);
    this.emit({ op: "pop" }); // 丢弃缓存未命中的 undefined
    const quasis = field(quasi, "quasis");
    const qs = Array.isArray(quasis) ? quasis : [];
    // cooked / raw 都是定长稠密数组：文本直接压栈后由 MAKE_ARRAY 一次成型，
    // 省掉逐元素的索引常量与 dup / set-property 往返。
    for (const item of qs) {
      const q = asNode(item);
      const cooked = q ? this.quasiCooked(q) : "";
      if (cooked === undefined) this.emit({ op: "push-undefined" });
      else this.emit({ op: "push-const", value: cooked });
    }
    this.emit({ op: "make-array", count: qs.length });
    for (const item of qs) {
      const q = asNode(item);
      this.emit({ op: "push-const", value: q ? this.quasiText(q, true) : "" });
    }
    this.emit({ op: "make-array", count: qs.length });
    this.emit({ op: "make-template-object" });
    this.emit({ op: "store-template-cache", site });
    const templateEnd = this.newBlock();
    this.terminate({ op: "jump", target: templateEnd.id });

    this.start(cachedBlock.id);
    this.terminate({ op: "jump", target: templateEnd.id });
    this.start(templateEnd.id);

    const expressions = field(quasi, "expressions");
    const ex = Array.isArray(expressions) ? expressions : [];
    for (const item of ex) this.compileExpression(asNode(item)!);
    this.emit({ op: "call", argc: ex.length + 1 });
  }

  /** 可选链：任一可选环节为 null/undefined 时整条链求值为 undefined。 */
  private compileChain(node: Node): void {
    const expr = asNode(field(node, "expression"))!;
    // 先编译主路径，再创建 end 块，保证主路径在代码布局中位于 exit 之前。
    const exit = this.newBlock();
    this.compileChainNode(expr, exit.id);
    const result = this.newTemp();
    this.emit({ op: "store-local", binding: result });

    const end = this.newBlock();
    this.terminate({ op: "jump", target: end.id });

    this.start(exit.id);
    this.emit({ op: "push-undefined" });
    this.emit({ op: "store-local", binding: result });
    this.terminate({ op: "jump", target: end.id });

    this.start(end.id);
    this.emit({ op: "load-local", binding: result });
  }

  /** 值为 null/undefined 时跳到 exit（短路）。 */
  private emitChainGuard(binding: BindingId, exit: BlockId): void {
    const cont = this.newBlock();
    this.emit({ op: "load-local", binding });
    this.emit({ op: "push-const", value: null });
    this.emit({ op: "binary", operator: "==" });
    this.terminate({ op: "branch", then: exit, else: cont.id });
    this.start(cont.id);
  }

  /** 编译可选链中的一环（成员访问 / 调用），短路时跳到 exit。 */
  private compileChainNode(node: Node, exit: BlockId): void {
    if (node.type === "MemberExpression") {
      // super.x 作为链的基值（super.a?.c）：super 不是普通表达式，直接按
      // 父原型属性读取编译，receiver 为当前 this。
      if (asNode(field(node, "object"))?.type === "Super") {
        this.emit({ op: "super-check-this" });
        this.emit({ op: "load-home" });
        this.compileComputedKey(node);
        this.emit({ op: "super-get" });
        return;
      }
      this.compileChainNode(asNode(field(node, "object"))!, exit);
      if (field(node, "optional") === true) {
        const base = this.newTemp();
        this.emit({ op: "store-local", binding: base });
        this.emitChainGuard(base, exit);
        this.emit({ op: "load-local", binding: base });
      }
      const propertyNode = asNode(field(node, "property"));
      if (propertyNode?.type === "PrivateIdentifier") {
        // 可选链中的私有成员：按私有访问语义编译（品牌检查 / 私有槽读取）。
        const p = this.resolvePriv(String(field(propertyNode, "name")));
        if (p.kind === "method") {
          const key = this.privMethodKey(p.privId);
          this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
          this.emit({ op: "push-const", value: key });
          this.emit({ op: "get-property" });
          return;
        }
        if (p.kind === "accessor") {
          const key = this.privMethodKey(p.privId);
          this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
          this.emit({ op: "push-const", value: key });
          this.emit({ op: "get-property" });
          return;
        }
        if (p.kind === "static") {
          this.emit({ op: "pop" });
          this.emit({ op: "get-priv-static", priv: p.privId });
          return;
        }
        this.emit({ op: "get-priv", priv: p.privId });
        return;
      }
      this.compileComputedKey(node);
      this.emit({ op: "get-property" });
      return;
    }
    if (node.type === "CallExpression") {
      this.compileChainCall(node, exit);
      return;
    }
    this.compileExpression(node);
  }

  private compileChainCall(node: Node, exit: BlockId): void {
    const callee = IRBuilder.unwrapChain(asNode(field(node, "callee"))!);
    const args = field(node, "arguments");
    const list = Array.isArray(args) ? args : [];
    const optional = field(node, "optional") === true;
    const spread = list.some((arg) => asNode(arg)?.type === "SpreadElement");
    const thisArg = this.newTemp();
    const fn = this.newTemp();

    // super()?.x：super 构造调用的结果作为可选链的基值，与 compileCall 的
    // 普通 super() 路径一致（回写 this 与构造结果）。
    if (callee.type === "Super") {
      this.emit({ op: "load-this" });
      this.emit({ op: "load-home" });
      this.emit({ op: "push-const", value: "constructor" });
      this.emit({ op: "get-property" });
      if (spread) {
        this.emitSuperConstructorSpreadCall(list);
      } else {
        for (const arg of list) this.compileExpression(asNode(arg)!);
        this.emit({ op: "super-call", argc: list.length });
      }
      if (this.analyzed.thisBinding !== undefined) {
        this.emit({ op: "dup" });
        this.emit({ op: "store-local", binding: this.analyzed.thisBinding });
        this.emit({ op: "dup" });
        this.emit({ op: "set-construct-result" });
      }
      return;
    }

    if (callee.type === "MemberExpression") {
      // super.x?.()：接收者是当前 this，方法从 home 上查找。
      if (asNode(field(callee, "object"))?.type === "Super") {
        this.emit({ op: "super-check-this" });
        this.emit({ op: "load-this" });
        this.emit({ op: "store-local", binding: thisArg });
        this.emit({ op: "load-home" });
        this.compileComputedKey(callee);
        this.emit({ op: "get-property" });
        this.emit({ op: "store-local", binding: fn });
      } else {
        // 方法调用：先求接收者，再取方法；`a?.b()` 的短路检查在取属性之前。
        this.compileChainNode(asNode(field(callee, "object"))!, exit);
        this.emit({ op: "store-local", binding: thisArg });
        if (field(callee, "optional") === true) {
          this.emitChainGuard(thisArg, exit);
        }
        this.emit({ op: "load-local", binding: thisArg });
        this.emit({ op: "dup" });
        this.compileComputedKey(callee);
        this.emit({ op: "get-property" });
        // 栈上为 [recv, fn]，先取出再按调用约定重新压入。
        this.emit({ op: "store-local", binding: fn });
        this.emit({ op: "store-local", binding: thisArg });
      }
    } else {
      this.emit({ op: "push-undefined" });
      this.emit({ op: "store-local", binding: thisArg });
      this.compileChainNode(callee, exit);
      this.emit({ op: "store-local", binding: fn });
    }

    if (optional) this.emitChainGuard(fn, exit);

    if (spread) {
      this.emit({ op: "load-global", name: "Reflect" });
      this.emit({ op: "dup" });
      this.emit({ op: "push-const", value: "apply" });
      this.emit({ op: "get-property" });
      this.emit({ op: "load-local", binding: fn });
      this.emit({ op: "load-local", binding: thisArg });
      this.compileArgumentArray(list);
      this.emit({ op: "call", argc: 3 });
      return;
    }

    this.emit({ op: "load-local", binding: thisArg });
    this.emit({ op: "load-local", binding: fn });
    for (const arg of list) this.compileExpression(asNode(arg)!);
    this.emit({ op: "call", argc: list.length });
  }

  private compileYield(node: Node): void {
    if (field(node, "delegate") === true) {
      // yield* iterable：委托给可迭代对象，逐个产出，表达式值为迭代器返回值。
      this.compileExpression(asNode(field(node, "argument"))!);
      this.emit({ op: "yield-delegate" });
      return;
    }
    const argument = asNode(field(node, "argument"));
    if (argument) this.compileExpression(argument);
    else this.emit({ op: "push-undefined" });
    this.emit({ op: "yield" });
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

  /** 编译一个静态初始化项（字段或静态块），在 this 已绑定到类句柄的前提下求值。 */
  private compileStaticInit(
    init: StaticInit,
    info: ClassInfo,
    classTemp: BindingId,
  ): void {
    if (init.type === "field") {
      if (init.fnId !== undefined) {
        // 以类句柄为 this 调用初始化函数：静态字段里的 this 就是类本身。
        this.emit({ op: "load-local", binding: classTemp });
        this.emit({ op: "load-local", binding: classTemp });
        this.emit({ op: "make-method", function: init.fnId });
        this.emit({ op: "push-undefined" });
        this.emit({ op: "call", argc: 1 });
        if (init.privId !== undefined) {
          if (isAnonymousFunctionLike(init.value)) {
            this.emitSetFunctionName(`#${init.name}`);
          }
          const valueTemp = this.newTemp();
          this.emit({ op: "store-local", binding: valueTemp });
          this.emit({ op: "load-local", binding: classTemp });
          this.emit({ op: "load-local", binding: valueTemp });
          this.emit({ op: "init-priv-static", priv: init.privId });
          return;
        }
        if (
          init.computedIndex === undefined &&
          isAnonymousFunctionLike(init.value)
        ) {
          this.emitSetFunctionName(init.name);
        }
        const valueTemp = this.newTemp();
        this.emit({ op: "store-local", binding: valueTemp });
        this.emit({ op: "load-local", binding: classTemp });
        this.emitKeyName(info, init.name, init.computedIndex);
        this.emit({ op: "load-local", binding: valueTemp });
        this.emit({ op: "define-field" });
        return;
      }
      if (init.privId !== undefined) {
        // 静态私有字段：求值后写入模块级槽。
        if (init.value) this.compileExpression(init.value);
        else this.emit({ op: "push-undefined" });
        if (isAnonymousFunctionLike(init.value)) {
          this.emitSetFunctionName(`#${init.name}`);
        }
        const valueTemp = this.newTemp();
        this.emit({ op: "store-local", binding: valueTemp });
        // 初始化表达式里可能已经 preventExtensions(类)：PrivateFieldAdd 必须抛。
        this.emit({ op: "load-local", binding: classTemp });
        this.emit({ op: "load-local", binding: valueTemp });
        this.emit({ op: "init-priv-static", priv: init.privId });
        return;
      }
      this.emit({ op: "load-local", binding: classTemp });
      this.emitKeyName(info, init.name, init.computedIndex);
      if (init.value) this.compileExpression(init.value);
      else this.emit({ op: "push-undefined" });
      // 静态字段的匿名函数按字段名推断 name（公共字段）。
      if (
        init.computedIndex === undefined &&
        isAnonymousFunctionLike(init.value)
      ) {
        this.emitSetFunctionName(init.name);
      }
      // 静态字段用 CreateDataPropertyOrThrow 语义定义（不触发 setter，
      // 且定义 prototype 等不可重定义属性时必须抛 TypeError）。
      this.emit({ op: "define-field" });
    } else {
      // 静态块：以类句柄为 home 创建方法并调用（持有本类私有名上下文）。
      this.emit({ op: "load-local", binding: classTemp });
      this.emit({ op: "load-local", binding: classTemp });
      this.emit({ op: "make-method", function: init.fnId });
      this.emit({ op: "push-undefined" });
      this.emit({ op: "call", argc: 1 });
      this.emit({ op: "pop" });
    }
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
    case "**=":
      return "**";
    case "&=":
      return "&";
    case "|=":
      return "|";
    case "^=":
      return "^";
    case "<<=":
      return "<<";
    case ">>=":
      return ">>";
    case ">>>=":
      return ">>>";
    default:
      throw new Error(
        `IR build error: unsupported compound assignment ${operator}`,
      );
  }
}

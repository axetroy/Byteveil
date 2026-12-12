/**
 * 作用域分析器（M4：闭包版）。
 *
 * 为单个函数构建作用域链与绑定表，并为每个函数分配独立的“环境单元”槽位
 * （参数从 0 开始）。标识符引用解析为 {binding, depth}：depth 表示从当前函数
 * 到绑定所属函数跨越的函数边界数（0 表示本函数）。depth>0 的绑定会被标记为
 * captured，运行时通过共享 Cell 读写。支持嵌套函数（形成分析树）。
 */

import {
  asNode,
  field,
  type FunctionLikeNode,
  type Node,
} from "../frontend/parser/ast-types.js";
import { AcornParserAdapter } from "../frontend/parser/acorn-adapter.js";
import { fnNameBindingIds } from "./binding.js";
import type { Binding, BindingId, BindingKind, ScopeId } from "./binding.js";

export type ScopeKind = "function" | "block" | "class";

export interface Scope {
  readonly id: ScopeId;
  readonly kind: ScopeKind;
  readonly parentId?: ScopeId;
  /** 该作用域所属函数编号。 */
  readonly functionId: number;
  readonly bindings: Map<string, BindingId>;
  readonly children: ScopeId[];
}

/** 解析后的引用：绑定 + 相对当前函数的函数边界深度。 */
export interface ResolvedRef {
  readonly binding: BindingId;
  readonly depth: number;
}

/** 类信息：构造函数编号与方法表。 */
export interface ClassInfo {
  ctor?: number;
  /** 词法外层类（嵌套类可访问外层私有名）。 */
  parent?: ClassInfo;
  readonly methods: {
    readonly name: string;
    readonly id: number;
    readonly computedIndex?: number;
  }[];
  readonly staticMethods: {
    readonly name: string;
    readonly id: number;
    readonly computedIndex?: number;
  }[];
  /** 访问器（class 的 get/set）：经 Object.defineProperty 安装，值须宿主可调用。 */
  readonly accessors: {
    readonly name: string;
    readonly kind: "get" | "set";
    readonly static: boolean;
    readonly id: number;
    readonly computedIndex?: number;
  }[];
  /** 静态初始化（类定义时按声明序执行）：静态字段求值 或 静态块语句。 */
  readonly staticInits: (
    | {
        readonly type: "field";
        readonly name: string;
        readonly value?: Node;
        readonly computedIndex?: number;
        /** 私有静态字段：写入模块级私有槽而非类句柄属性。 */
        readonly privId?: number;
        /**
         * 初始化值的求值函数：以类句柄为 this 调用，返回值再写入字段。
         * 这样静态字段里的 this / super / new.target 才符合规范。
         */
        readonly fnId?: number;
      }
    | {
        readonly type: "block";
        readonly fnId: number;
      }
  )[];
  /**
   * 计算成员名（`[k]`）按声明序求值：key 为表达式，binding 为类定义作用域内的
   * 临时绑定（构造器可经 up-scope 捕获，用于实例字段初始化）。
   */
  readonly computedKeys: { readonly key: Node; readonly binding: BindingId }[];
  /** 私有成员（#x）：字段 / 静态字段 / 方法 / 访问器，privId 为模块级唯一索引。 */
  readonly privates: {
    readonly name: string;
    readonly privId: number;
    readonly kind: "instance" | "static" | "method" | "accessor";
    /** 字段初始值。 */
    value?: Node;
    /** 方法体函数 id（对于方法）。 */
    fnId?: number;
    /** 访问器 getter 函数 id（kind 为 accessor）。 */
    getFnId?: number;
    /** 访问器 setter 函数 id（kind 为 accessor）。 */
    setFnId?: number;
    /** 方法/访问器是否为 static。 */
    readonly isStatic?: boolean;
    /** 该私有名来自外层类（嵌套类 / 嵌套函数访问）。 */
    fromOuter?: boolean;
  }[];
  /** 父类表达式（`extends` 子句）；undefined 表示无继承。 */
  superClass?: Node;
  /** 命名类的内部类名绑定（类作用域内不可变）。 */
  classNameBinding?: BindingId;
}

/** 类定义时按声明序执行的静态初始化项：静态字段求值或静态块语句。 */
export type StaticInit =
  | {
      readonly type: "field";
      readonly name: string;
      readonly value?: Node;
      readonly computedIndex?: number;
      /** 私有静态字段：写入模块级私有槽而非类句柄属性。 */
      readonly privId?: number;
      /** 初始化值的求值函数：以类句柄为 this 调用，返回值再写入字段。 */
      readonly fnId?: number;
    }
  | {
      readonly type: "block";
      readonly fnId: number;
    };

/** 参数模式（用于默认 / rest / 解构参数的入口初始化）。 */
export type ParamPattern =
  | {
      readonly kind: "identifier";
      readonly binding: BindingId;
      readonly name?: string;
      /** 相对当前函数的环境深度；赋值目标可写到外层绑定。 */
      readonly depth?: number;
    }
  | {
      readonly kind: "global";
      readonly name: string;
    }
  | { readonly kind: "const-write"; readonly name: string }
  | {
      readonly kind: "default";
      readonly left: ParamPattern;
      readonly defaultExpr: Node;
    }
  | { readonly kind: "rest"; readonly argument: ParamPattern }
  | {
      readonly kind: "object";
      readonly properties: {
        readonly key: Node;
        readonly computed: boolean;
        readonly value: ParamPattern;
      }[];
      readonly rest?: ParamPattern;
    }
  | { readonly kind: "array"; readonly elements: (ParamPattern | null)[] }
  | {
      readonly kind: "member";
      readonly object: Node;
      readonly property: Node;
      readonly computed: boolean;
      readonly privateId?: number;
    };

/** 单个函数的分析结果（构成树）。 */
export interface AnalyzedFunction {
  readonly id: number;
  readonly fn: FunctionLikeNode;
  /** 函数名；匿名函数可在分析期按 NamedEvaluation 推断（赋值 / 属性名）。 */
  name: string;
  readonly params: BindingId[];
  readonly locals: BindingId[];
  /** 提升的 var 绑定（函数入口初始化为 undefined）。 */
  readonly hoistedVars: BindingId[];
  readonly bindings: Map<BindingId, Binding>;
  /** 本函数内 Identifier 节点 → 解析结果；null 表示全局。 */
  readonly references: Map<Node, ResolvedRef | null>;
  readonly children: AnalyzedFunction[];
  /** 嵌套函数节点 → 子分析结果。 */
  readonly childByNode: Map<Node, AnalyzedFunction>;
  readonly parentId?: number;
  /** 每个形参的模式（顺序与源码一致；rest 仅可出现在末尾）。 */
  readonly paramPatterns: ParamPattern[];
  /** 变量声明的解构模式（key 为 declarator 的 id 节点）。 */
  readonly declarationPatterns: Map<Node, ParamPattern>;
  /** 固定形参（非 rest）的隐藏临时槽绑定，与 paramPatterns 对齐。 */
  readonly paramTemps: (BindingId | undefined)[];
  /** 固定形参数量（不含 rest），即函数表 paramCount。 */
  fixedParamCount: number;
  /** 函数 length：首个默认 / rest 形参之前的固定形参数量。 */
  length: number;
  /** 类节点 → 类信息（构造函数 / 方法）。 */
  readonly classByNode: Map<Node, ClassInfo>;
  /** 若本函数是某个类的方法 / 构造器，则为其所属类的信息（用于解析 #私有成员）。 */
  classInfo?: ClassInfo;
  /** 是否按脚本全局代码编译（顶层 var / 函数声明写入全局对象）。 */
  readonly globalCode?: boolean;
  /** 全局代码模式的绑定 → 全局属性名（子函数共享父函数的映射）。 */
  readonly globalBindings: Map<BindingId, string>;
  /**
   * 全局代码顶层的 let / const / class 绑定。
   *
   * 它们属于 realm 的全局词法环境（不在全局对象上），因此要在脚本入口登记到
   * 运行时的全局词法环境表，供后续脚本 / 间接 eval 解析与重声明检查。
   */
  globalLexicals?: { readonly name: string; readonly binding: BindingId }[];
  /** 是否为 async 函数。 */
  readonly async: boolean;
  /** 是否为严格模式函数（自身含 "use strict" 指令）。 */
  strict: boolean;
  /** 是否为生成器函数（function*）。 */
  readonly generator: boolean;
  /** 是否为箭头函数（词法 this / arguments）。 */
  readonly arrow: boolean;
  /** 隐藏 @this 绑定（非箭头函数，词法 this 捕获）。 */
  thisBinding?: BindingId;
  /** 隐藏 @arguments 绑定（非箭头函数，词法 arguments 捕获）。 */
  argumentsBinding?: BindingId;
  /** 隐藏 @newTarget 绑定（非箭头函数，词法 new.target 捕获）。 */
  newTargetBinding?: BindingId;
  /** 是否为派生类构造器（super() 之前 this 处于 TDZ）。 */
  isDerivedConstructor: boolean;
  /** 命名函数表达式名称绑定的 BindingId（若为 NFE）。 */
  fnNameBindingId?: BindingId;
  /** 是否为命名函数表达式。 */
  isNamedFunctionExpression?: boolean;
  /** 编译期可内联的直接 eval（字面量参数 → 解析后的语句）。 */
  evalBodies?: Map<Node, Node[]>;
  /** 严格 eval 的 var 绑定：每次执行 eval 时重新初始化为 undefined。 */
  evalVars?: Map<Node, BindingId[]>;
  /**
   * sloppy 直接 eval 在全局代码里引入的 var 绑定。
   *
   * 这些绑定对应全局对象属性，但必须在 eval 执行时才创建（`eval("var x")`
   * 之前的标识符引用仍应抛 ReferenceError），且属性可配置。
   */
  evalGlobalVars?: Map<Node, BindingId[]>;
  /** 内联 eval 在运行时应抛出的早错（执行到该 eval 时抛出）。 */
  evalErrors?: Map<Node, Error>;
  /** 类字段初始化器内联 eval 中的 new.target 节点：求值恒为 undefined。 */
  fieldInitNewTargets?: Set<Node>;
  /** 编译期检测到的早错（如重复 let/const、var 与词法绑定同名等）。
   * 由运行时在函数入口抛出，避免编译期直接失败导致测试无法捕获。 */
  earlyError?: Error;
}

interface FuncContext {
  id: number;
  parent?: FuncContext;
  /** 在父函数中定义本函数时所处的作用域。 */
  definingScope?: Scope;
  functionScope: Scope;
  currentScope: Scope;
  nextSlot: number;
  analyzed: AnalyzedFunction;
  isArrow: boolean;
  /** 正在分析形参初始化器（默认值 / 解构）：其中的直接 eval 受参数环境限制。 */
  inParams?: boolean;
  /** 本函数所有形参名，供参数位置 eval 的 var 冲突早错检测。 */
  paramNames?: Set<string>;
  /** 严格 eval 的 var 目标作用域（仅分析 eval 体期间设置，不泄漏到外层）。 */
  evalVarScope?: Scope;
  /** 正在分析的 eval 节点：其体内的早错须延迟到 eval 执行时抛出。 */
  evalNode?: Node;
  /** 正在分析类字段初始化器：其中的直接 eval 受"Eval Inside Initializer"早错规则限制。 */
  inFieldInit?: boolean;
  /** 处于方法 / 构造器 / 静态块等允许 `super` 的上下文中（箭头函数继承）。 */
  superContext?: boolean;
  /** 正在分析类字段初始化器里的内联 eval 体：其中 new.target 恒为 undefined。 */
  inFieldInitEval?: boolean;
  /** 正在分析类 heritage（extends）表达式：其中定义的函数处于严格模式。 */
  inClassHeritage?: boolean;
}

/**
 * 构造合成 AST 节点（无源码偏移，start/end 置 0）。
 * 用于把实例字段初始化注入构造器 / 合成构造器；编译器只读 type 与具名字段，
 * 偏移仅用于诊断与源码映射，故 0 值可安全占位。
 */
function synNode(type: string, extra: Record<string, unknown>): Node {
  return { type, start: 0, end: 0, ...extra } as unknown as Node;
}

/**
 * 检测源码文本中是否出现 `arguments` 标识符（忽略字符串与注释）。
 * 用于类字段初始化器内直接 eval 的早错判定：该规则会穿透箭头函数体。
 */
function containsArgumentsReference(text: string): boolean {
  let inString = false;
  let stringChar = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === stringChar && text[i - 1] !== "\\") inString = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inString = true;
      stringChar = ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (text.startsWith("arguments", i)) {
      const before = i === 0 || !/[\w$]/.test(text.charAt(i - 1));
      const after = i + 9 >= text.length || !/[\w$]/.test(text.charAt(i + 9));
      if (before && after) return true;
      i += 8;
    }
  }
  return false;
}

export class ScopeAnalyzer {
  private readonly scopes: Scope[] = [];
  private readonly bindings = new Map<BindingId, Binding>();
  private readonly functions: AnalyzedFunction[] = [];
  /** 已在块入口预声明的 let/const 绑定节点。 */
  private readonly predeclared = new Set<Node>();
  /** 类字段初始化值表达式：访问这些节点时临时打开 inFieldInit。 */
  private readonly fieldInitNodes = new WeakSet<Node>();

  private nextBindingId = 0;
  private nextScopeId = 0;
  /** 私有成员（#x）的模块级唯一索引。 */
  private nextPrivId = 0;
  /** 计算成员名（[k]）的全局唯一后缀，避免多个类在同一作用域中冲突。 */
  private nextComputedKeyId = 0;

  /** 分析入口函数，返回根分析结果；全部函数可通过 .functions 获取。 */
  analyze(
    fn: FunctionLikeNode,
    strictContext = false,
    globalCode = false,
  ): AnalyzedFunction {
    // 绑定编号在每次分析中从 0 重新分配；清空上一轮的 NFE 集合，避免优化器
    // 把复用编号的普通绑定误判为 NFE 名称绑定。
    fnNameBindingIds.clear();
    return this.analyzeFunction(
      fn,
      undefined,
      undefined,
      undefined,
      strictContext,
      globalCode,
    );
  }

  /** 所有已分析函数（索引即 functionId，根在 0）。 */
  get allFunctions(): readonly AnalyzedFunction[] {
    return this.functions;
  }

  private createScope(
    kind: ScopeKind,
    parentId: ScopeId | undefined,
    functionId: number,
  ): Scope {
    const scope: Scope = {
      id: this.nextScopeId++,
      kind,
      parentId,
      functionId,
      bindings: new Map(),
      children: [],
    };
    this.scopes.push(scope);
    if (parentId !== undefined) this.scopes[parentId]!.children.push(scope.id);
    return scope;
  }

  private declare(
    ctx: FuncContext,
    scope: Scope,
    name: string,
    kind: BindingKind,
  ): BindingId {
    // var / 函数声明提升到本函数的函数作用域；同名 var 复用既有绑定。
    let target = scope;
    if (kind === "var" || kind === "function") {
      // 严格 eval 的 var/函数声明落在 eval 自己的变量环境，不污染外层函数。
      target = ctx.evalVarScope ?? ctx.functionScope;
      const existing = target.bindings.get(name);
      if (existing !== undefined) {
        const existingBinding = this.bindings.get(existing)!;
        // 早错：var/函数不能与已有的 let/const 同名（同一词法环境）。
        // var 与 parameter 同名在非严格模式下允许（var 被忽略/复用），不报错。
        if (
          existingBinding.kind === "let" ||
          existingBinding.kind === "const"
        ) {
          this.recordEarlyError(
            ctx,
            `Identifier '${name}' has already been declared`,
          );
        }
        return existing; // 同名 var/函数/参数复用
      }
    } else {
      // let/const/class：检查当前作用域是否已有同名绑定（重复词法声明）
      const existing = scope.bindings.get(name);
      if (existing !== undefined) {
        this.recordEarlyError(
          ctx,
          `Identifier '${name}' has already been declared`,
        );
      } else if (scope === ctx.functionScope) {
        // 仅在函数体顶层（scope === functionScope）才检查与 var/函数的同名冲突。
        // 块内的 let/const 与外层 var 不冲突（如 class 表达式的类名 vs 外层 var C）。
        const funcExisting = ctx.functionScope.bindings.get(name);
        if (funcExisting !== undefined) {
          const funcBinding = this.bindings.get(funcExisting)!;
          if (funcBinding.kind === "var" || funcBinding.kind === "function") {
            this.recordEarlyError(
              ctx,
              `Identifier '${name}' has already been declared`,
            );
          }
        }
      }
    }

    // 函数里的 `var arguments` 是重复声明隐式 arguments 绑定，不是新变量。
    if (
      kind === "var" &&
      name === "arguments" &&
      target === ctx.functionScope &&
      ctx.analyzed.argumentsBinding !== undefined
    ) {
      return ctx.analyzed.argumentsBinding;
    }

    // 全局代码模式：根函数作用域的 var / 函数声明同时是全局对象属性。
    // 块级函数声明是 let 绑定，不计入；eval 变量环境中的声明也不计入。
    const isGlobalCodeBinding =
      (kind === "var" || kind === "function") &&
      target === ctx.functionScope &&
      ctx.analyzed.globalCode === true;
    const id = this.nextBindingId++;
    const binding: Binding = {
      id,
      name,
      kind,
      scopeId: target.id,
      functionId: ctx.id,
      slot: ctx.nextSlot++,
      captured: false,
      referenced: false,
      ...(isGlobalCodeBinding ? { globalCode: true } : {}),
    };
    this.bindings.set(id, binding);
    target.bindings.set(name, id);
    ctx.analyzed.bindings.set(id, binding);
    if (isGlobalCodeBinding) ctx.analyzed.globalBindings.set(id, name);
    // eval 局部 var 由 eval 入口初始化，不能提升到函数入口。
    if (kind === "var" && ctx.evalVarScope === undefined)
      ctx.analyzed.hoistedVars.push(id);
    if (kind !== "parameter") ctx.analyzed.locals.push(id);
    return id;
  }

  /** 记录早错（仅记录第一个，后续编译继续，由运行时抛出）。 */
  private recordEarlyError(ctx: FuncContext, message: string): void {
    // eval 体内的早错属于该 eval 代码本身：须在 eval 执行时抛出，
    // 不能提前到外层函数入口（否则调用函数就抛错）。
    if (ctx.evalNode !== undefined) {
      if (!ctx.analyzed.evalErrors) ctx.analyzed.evalErrors = new Map();
      if (!ctx.analyzed.evalErrors.has(ctx.evalNode)) {
        ctx.analyzed.evalErrors.set(ctx.evalNode, new SyntaxError(message));
      }
      return;
    }
    if (!ctx.analyzed.earlyError) {
      ctx.analyzed.earlyError = new SyntaxError(message);
    }
  }

  /** 解析名字：先本函数作用域链，再逐层父函数（depth 递增）。 */
  private resolve(ctx: FuncContext, name: string): ResolvedRef | null {
    let current: FuncContext = ctx;
    let scope: Scope | undefined = ctx.currentScope;
    let depth = 0;

    for (;;) {
      while (scope) {
        const found = scope.bindings.get(name);
        if (found !== undefined) {
          if (depth > 0) this.bindings.get(found)!.captured = true;
          return { binding: found, depth };
        }
        scope =
          scope.parentId !== undefined
            ? this.scopes[scope.parentId]
            : undefined;
      }
      if (!current.parent) return null; // 全局
      // 跨越到父函数：从“当前函数在父作用域中的定义位置”继续查找。
      scope = current.definingScope;
      current = current.parent;
      depth++;
    }
  }

  /** 记录一次“读取”引用：登记到 references，并把目标绑定标记为已引用。 */
  private recordRead(
    node: Node,
    ctx: FuncContext,
    resolved: ResolvedRef | null,
  ): void {
    ctx.analyzed.references.set(node, resolved);
    if (resolved) {
      const binding = this.bindings.get(resolved.binding);
      if (binding) binding.referenced = true;
    }
  }

  /**
   * 解析 `arguments` 标识符的绑定目标。
   *
   * 非箭头函数里 arguments 是本函数的隐式绑定：外层同名变量不能遮蔽它，
   * 因此只在「本函数拥有隐藏 @arguments 绑定且解析不到更近的绑定」时使用它。
   * 箭头函数没有自己的 arguments，优先外层真实绑定，其次捕获外层 @arguments。
   */
  private resolveArgumentsRef(ctx: FuncContext): ResolvedRef | null {
    const ref = this.resolve(ctx, "arguments");
    if (
      !ctx.isArrow &&
      ctx.analyzed.argumentsBinding !== undefined &&
      (!ref || ref.depth > 0)
    ) {
      return this.resolve(ctx, "@arguments");
    }
    if (ctx.isArrow && !ref) {
      const outerArgs = this.resolve(ctx, "@arguments");
      if (outerArgs) return outerArgs;
    }
    return ref;
  }

  private analyzeFunction(
    fn: FunctionLikeNode,
    parent: FuncContext | undefined,
    definingScope: Scope | undefined,
    classInfo?: ClassInfo,
    strictContext = false,
    globalCode = false,
    /** 新建的函数体是否就是类字段初始化上下文（静态块）。 */
    inFieldInit = false,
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
      isNamedFunctionExpression: false,
      // 私有名是词法作用域的：嵌套函数 / 类的方法都能访问外层类的私有名。
      // 显式传入的 classInfo（当前函数正是某个类的方法）优先，否则继承父函数。
      classInfo: classInfo ?? parent?.analyzed.classInfo,
    };
    this.functions.push(analyzed);

    const ctx: FuncContext = {
      id,
      parent,
      definingScope,
      functionScope,
      currentScope: functionScope,
      nextSlot: 0,
      analyzed,
      isArrow: fn.type === "ArrowFunctionExpression",
      // 只有箭头函数继承字段初始化上下文（箭头没有自己的函数环境，eval 仍属于
      // 初始化器）；普通函数 / 方法体中的 eval 只是普通 eval。
      inFieldInit:
        inFieldInit ||
        (fn.type === "ArrowFunctionExpression" &&
          (parent?.inFieldInit ?? false)),
      // 同理，new.target 恒为 undefined 的规则只沿箭头函数向下传递。
      inFieldInitEval:
        fn.type === "ArrowFunctionExpression" &&
        (parent?.inFieldInitEval ?? false),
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
    // 收集全部形参名：eval 在形参初始化器中声明同名 var 属早错，
    // 即使冲突的形参在文本上位于 eval 之后也要能检测到。
    ctx.paramNames = new Set<string>();
    const collectParamNames = (p: Node): void => {
      switch (p.type) {
        case "Identifier":
          ctx.paramNames!.add(String(field(p, "name")));
          return;
        case "AssignmentPattern":
          collectParamNames(asNode(field(p, "left"))!);
          return;
        case "RestElement":
          collectParamNames(asNode(field(p, "argument"))!);
          return;
        case "ArrayPattern": {
          const elements = field(p, "elements");
          if (Array.isArray(elements)) {
            for (const item of elements) {
              const e = asNode(item);
              if (e) collectParamNames(e);
            }
          }
          return;
        }
        case "ObjectPattern": {
          const properties = field(p, "properties");
          if (Array.isArray(properties)) {
            for (const item of properties) {
              const prop = asNode(item);
              if (!prop) continue;
              if (prop.type === "RestElement") {
                collectParamNames(asNode(field(prop, "argument"))!);
              } else {
                collectParamNames(asNode(field(prop, "value"))!);
              }
            }
          }
          return;
        }
        default:
          return;
      }
    };
    for (const p of paramNodes) collectParamNames(p);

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

    ctx.inParams = true;
    // 预扫描：提前注册参数默认值中直接 eval 引入的 var 绑定。
    // sloppy 直接 eval 在形参列表中声明的 var 落在变量环境，必须对所有参数
    // 闭包（包括 eval 之前的闭包）可见。若在常规参数遍历时才声明，eval 之前
    // 的闭包会把该名字错误解析到外层全局。literalEvalBody 带缓存，后续遍历
    // 到同一 eval 时直接返回，不会重复声明。
    const preScanEval = (node: Node | undefined): void => {
      if (!node) return;
      switch (node.type) {
        case "CallExpression":
          if (!this.literalEvalBody(node, ctx)) {
            preScanEval(asNode(field(node, "callee")));
            const callArgs = field(node, "arguments");
            if (Array.isArray(callArgs))
              for (const a of callArgs) preScanEval(asNode(a));
          }
          return;
        case "SequenceExpression": {
          const exprs = field(node, "expressions");
          if (Array.isArray(exprs))
            for (const e of exprs) preScanEval(asNode(e));
          return;
        }
        case "AssignmentExpression":
        case "BinaryExpression":
        case "LogicalExpression":
          preScanEval(asNode(field(node, "right")));
          if (node.type !== "AssignmentExpression")
            preScanEval(asNode(field(node, "left")));
          return;
        case "UnaryExpression":
        case "UpdateExpression":
        case "AwaitExpression":
        case "SpreadElement":
        case "RestElement":
        case "YieldExpression":
          preScanEval(asNode(field(node, "argument")));
          return;
        case "ConditionalExpression":
          preScanEval(asNode(field(node, "test")));
          preScanEval(asNode(field(node, "consequent")));
          preScanEval(asNode(field(node, "alternate")));
          return;
        case "MemberExpression":
          preScanEval(asNode(field(node, "object")));
          if (field(node, "computed") === true)
            preScanEval(asNode(field(node, "property")));
          return;
        case "AssignmentPattern":
          preScanEval(asNode(field(node, "left")));
          preScanEval(asNode(field(node, "right")));
          return;
        case "ArrayPattern":
        case "ArrayExpression": {
          const elements = field(node, "elements");
          if (Array.isArray(elements))
            for (const item of elements) preScanEval(asNode(item));
          return;
        }
        case "ObjectPattern":
        case "ObjectExpression": {
          const properties = field(node, "properties");
          if (Array.isArray(properties))
            for (const item of properties) {
              const prop = asNode(item);
              if (!prop) continue;
              if (prop.type === "RestElement")
                preScanEval(asNode(field(prop, "argument")));
              else preScanEval(asNode(field(prop, "value")));
            }
          return;
        }
        case "TaggedTemplateExpression":
          preScanEval(asNode(field(node, "tag")));
          return;
        case "TemplateLiteral": {
          const exprs = field(node, "expressions");
          if (Array.isArray(exprs))
            for (const e of exprs) preScanEval(asNode(e));
          return;
        }
        default:
          // 标识符 / 字面量 / 嵌套函数体不属于参数列表作用域，无需预扫描。
          return;
      }
    };
    for (const p of paramNodes) preScanEval(p);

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
    ctx.inParams = false;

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

    return analyzed;
  }

  /**
   * 匿名函数 / 箭头函数的 NamedEvaluation 取名：仅当子函数尚无显式名时写入。
   * 调用前须已 visitExpression，使 childByNode 建立映射。
   */
  private inferFunctionName(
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

  /** 递归声明参数模式中的绑定，返回模式描述。 */
  private declarePattern(
    node: Node,
    ctx: FuncContext,
    scope: Scope,
    kind: BindingKind = "let",
  ): ParamPattern {
    switch (node.type) {
      case "Identifier": {
        const name = String(field(node, "name"));
        const bid = this.declare(ctx, scope, name, kind);
        ctx.analyzed.references.set(node, { binding: bid, depth: 0 });
        return { kind: "identifier", binding: bid, name };
      }
      case "AssignmentPattern": {
        const left = this.declarePattern(
          asNode(field(node, "left"))!,
          ctx,
          scope,
          kind,
        );
        const def = asNode(field(node, "right"))!;
        this.visitExpression(def, ctx);
        // 默认值中的匿名函数：按 NamedEvaluation 取绑定名。
        if (left.kind === "identifier") {
          this.inferFunctionName(def, left.name ?? "", ctx);
        }
        return { kind: "default", left, defaultExpr: def };
      }
      case "RestElement": {
        const argument = asNode(field(node, "argument"))!;
        const pattern = this.declarePattern(argument, ctx, scope, kind);
        return { kind: "rest", argument: pattern };
      }
      case "MemberExpression": {
        this.visitExpression(asNode(field(node, "object")), ctx);
        const computed = field(node, "computed") === true;
        if (computed)
          this.visitExpression(asNode(field(node, "property")), ctx);
        return {
          kind: "member",
          object: node,
          property: asNode(field(node, "property"))!,
          computed,
        };
      }
      case "ObjectPattern": {
        const props = field(node, "properties");
        const properties: {
          key: Node;
          computed: boolean;
          value: ParamPattern;
        }[] = [];
        let rest: ParamPattern | undefined;
        if (Array.isArray(props)) {
          for (const prop of props) {
            const p = asNode(prop);
            if (!p) continue;
            if (p.type === "RestElement") {
              rest = this.declarePattern(
                asNode(field(p, "argument"))!,
                ctx,
                scope,
                kind,
              );
              continue;
            }
            if (p.type !== "Property") {
              throw new Error("M4: unsupported object parameter property type");
            }
            const computed = field(p, "computed") === true;
            if (computed) {
              this.visitExpression(asNode(field(p, "key")), ctx);
            }
            const value = this.declarePattern(
              asNode(field(p, "value"))!,
              ctx,
              scope,
              kind,
            );
            properties.push({ key: asNode(field(p, "key"))!, computed, value });
          }
        }
        return { kind: "object", properties, rest };
      }
      case "ArrayPattern": {
        const elems = field(node, "elements");
        const elements: (ParamPattern | null)[] = [];
        if (Array.isArray(elems)) {
          for (const el of elems) {
            const e = asNode(el);
            elements.push(e ? this.declarePattern(e, ctx, scope, kind) : null);
          }
        }
        return { kind: "array", elements };
      }
      default:
        throw new Error(`M4: unsupported parameter pattern: ${node.type}`);
    }
  }

  /**
   * 递归解析赋值目标模式（与 declarePattern 同构），标识符解析为既有绑定
   * 而非新声明——解构赋值目标 / 循环目标不引入新名字。
   */
  private resolvePattern(node: Node, ctx: FuncContext): ParamPattern {
    switch (node.type) {
      case "Identifier": {
        const name = String(field(node, "name"));
        // arguments 与普通标识符一样参与解构赋值；必须解析到隐藏 @arguments，
        // 否则会被当成隐式全局写入。
        const ref =
          name === "arguments"
            ? this.resolveArgumentsRef(ctx)
            : this.resolve(ctx, name);
        if (!ref) {
          // 未绑定标识符：隐式全局赋值。
          return { kind: "global", name };
        }
        // 解构赋值写入 const 是运行时 TypeError（简单赋值才是早期错误）。
        if (this.bindings.get(ref.binding)?.kind === "const") {
          return { kind: "const-write", name };
        }
        ctx.analyzed.references.set(node, {
          binding: ref.binding,
          depth: ref.depth,
        });
        return {
          kind: "identifier",
          binding: ref.binding,
          name,
          depth: ref.depth,
        };
      }
      case "AssignmentPattern": {
        const left = this.resolvePattern(asNode(field(node, "left"))!, ctx);
        const def = asNode(field(node, "right"))!;
        this.visitExpression(def, ctx);
        // 解构赋值默认值：匿名函数按 NamedEvaluation 取绑定名。
        if (left.kind === "identifier") {
          this.inferFunctionName(def, left.name ?? "", ctx);
        }
        return { kind: "default", left, defaultExpr: def };
      }
      case "RestElement": {
        const argument = this.resolvePattern(
          asNode(field(node, "argument"))!,
          ctx,
        );
        return { kind: "rest", argument };
      }
      case "MemberExpression": {
        this.visitExpression(asNode(field(node, "object")), ctx);
        const computed = field(node, "computed") === true;
        if (computed)
          this.visitExpression(asNode(field(node, "property")), ctx);
        return {
          kind: "member",
          object: node,
          property: asNode(field(node, "property"))!,
          computed,
        };
      }
      case "ObjectPattern": {
        const props = field(node, "properties");
        const properties: {
          key: Node;
          computed: boolean;
          value: ParamPattern;
        }[] = [];
        let rest: ParamPattern | undefined;
        if (Array.isArray(props)) {
          for (const prop of props) {
            const p = asNode(prop);
            if (!p) continue;
            if (p.type === "RestElement") {
              rest = this.resolvePattern(asNode(field(p, "argument"))!, ctx);
              continue;
            }
            if (p.type !== "Property") {
              throw new Error("M4: unsupported object property type");
            }
            const computed = field(p, "computed") === true;
            if (computed) {
              this.visitExpression(asNode(field(p, "key")), ctx);
            }
            const value = this.resolvePattern(asNode(field(p, "value"))!, ctx);
            properties.push({ key: asNode(field(p, "key"))!, computed, value });
          }
        }
        return { kind: "object", properties, rest };
      }
      case "ArrayPattern": {
        const elems = field(node, "elements");
        const elements: (ParamPattern | null)[] = [];
        if (Array.isArray(elems)) {
          for (const el of elems) {
            const e = asNode(el);
            elements.push(e ? this.resolvePattern(e, ctx) : null);
          }
        }
        return { kind: "array", elements };
      }
      default:
        throw new Error(`M4: unsupported assignment target: ${node.type}`);
    }
  }

  /** 分析类体：构造 / 方法 / 访问器 / 静态字段，并把实例字段初始化注入构造器。 */
  private analyzeClass(node: Node, ctx: FuncContext): ClassInfo {
    const info: ClassInfo = {
      methods: [],
      staticMethods: [],
      accessors: [],
      staticInits: [],
      privates: [],
      computedKeys: [],
      parent: ctx.analyzed.classInfo,
    };
    // 类体在“类定义作用域”中分析：类名绑定 + 私有名环境。静态初始化与计算键
    // 都在此作用域求值，可访问本类（及外层类）的私有名。
    const classScope = this.createScope("class", ctx.currentScope.id, ctx.id);
    const prevClassInfo = ctx.analyzed.classInfo;
    ctx.analyzed.classInfo = info;
    try {
      // 命名类：在类作用域内声明不可变的内部类名绑定（方法 / heritage 可见），
      // 与外层同名绑定相互独立。
      const idNode = asNode(field(node, "id"));
      if (idNode && String(field(idNode, "name")) !== "") {
        const name = String(field(idNode, "name"));
        // 登记到类作用域：方法体 / heritage 中的同名标识符会解析到它。
        const classNameBinding = this.declare(ctx, classScope, name, "let");
        info.classNameBinding = classNameBinding;
      }
      return this.analyzeClassBody(node, info, ctx, classScope);
    } finally {
      ctx.analyzed.classInfo = prevClassInfo;
    }
  }

  private analyzeClassBody(
    node: Node,
    info: ClassInfo,
    ctx: FuncContext,
    classScope: Scope,
  ): ClassInfo {
    // 父类表达式在类作用域求值（命名类可见内部类名绑定）。
    const superClass = asNode(field(node, "superClass"));
    const isDerived = superClass !== undefined;
    if (superClass) {
      const prevInClassHeritage = ctx.inClassHeritage;
      ctx.inClassHeritage = true;
      // heritage 里的同名标识符必须解析到内部类名绑定（TDZ 期间读取抛
      // ReferenceError，闭包也捕获该绑定），而不是外层同名变量。
      const prevScope = ctx.currentScope;
      ctx.currentScope = classScope;
      try {
        this.visitExpression(superClass, ctx);
      } finally {
        ctx.currentScope = prevScope;
      }
      ctx.inClassHeritage = prevInClassHeritage;
      info.superClass = superClass;
    }
    const bodyNode = asNode(field(node, "body"));
    const methodNodes = bodyNode ? field(bodyNode, "body") : [];
    if (!Array.isArray(methodNodes)) {
      return info;
    }

    // 预扫描：私有名在整个类体可见（声明顺序无关），先登记再分析。
    if (Array.isArray(methodNodes)) {
      for (const m of methodNodes) {
        const method = asNode(m);
        if (!method) continue;
        if (method.type === "PropertyDefinition") {
          const keyNode = asNode(field(method, "key"));
          if (keyNode?.type === "PrivateIdentifier") {
            const pName = String(field(keyNode, "name"));
            if (!info.privates.some((p) => p.name === pName)) {
              info.privates.push({
                name: pName,
                privId: this.nextPrivId++,
                kind: field(method, "static") === true ? "static" : "instance",
              });
            }
          }
        } else if (method.type === "MethodDefinition") {
          const key = asNode(field(method, "key"));
          if (key?.type === "PrivateIdentifier") {
            const pName = String(field(key, "name"));
            const mKind = String(field(method, "kind"));
            if (!info.privates.some((p) => p.name === pName)) {
              info.privates.push({
                name: pName,
                privId: this.nextPrivId++,
                kind:
                  mKind === "get" || mKind === "set" ? "accessor" : "method",
                isStatic: field(method, "static") === true,
              });
            }
          }
        }
      }
    }

    // 第一遍：分类。构造器与实例字段延后处理（字段初始化需注入构造器 AST），
    // 其余方法 / 访问器 / 静态字段 / 私有成员就地分析。
    let ctorDef: Node | undefined;
    const instanceFields: {
      keyNode: Node;
      name: string;
      value: Node | undefined;
      privId?: number;
      isPrivate?: boolean;
      computed?: boolean;
    }[] = [];

    for (const m of methodNodes) {
      const method = asNode(m);
      if (!method) continue;
      if (method.type === "PropertyDefinition") {
        const keyNode = asNode(field(method, "key"))!;
        const value = asNode(field(method, "value"));
        // 字段初始化值（实例 / 静态）中的直接 eval 受初始化器早错规则约束。
        if (value) this.fieldInitNodes.add(value);
        if (keyNode.type === "PrivateIdentifier") {
          // 私有字段（#x）：复用预扫描条目，补充初始值。
          const pName = String(field(keyNode, "name"));
          const entry = info.privates.find((p) => p.name === pName)!;
          const privId = entry.privId;
          if (field(method, "static") === true) {
            // 静态私有字段：类定义时按声明序求值（类作用域，可访问本类私有名）。
            entry.value = value;
            info.staticInits.push({
              type: "field",
              name: pName,
              value: value ?? undefined,
              privId,
              fnId: this.wrapStaticFieldValue(value, ctx, classScope, info),
            });
          } else {
            // 实例私有字段：初始值注入构造器（同实例字段）。
            entry.value = value;
            instanceFields.push({
              keyNode,
              name: pName,
              value,
              privId,
              isPrivate: true,
            });
          }
          continue;
        }
        if (field(method, "computed") === true) {
          // 计算字段名 `[k]`：key 在类作用域求值（可访问本类私有名），结果存入临时绑定。
          const computedIndex = this.declareComputedKey(info, keyNode, ctx);
          const keyName = `__bvKey${computedIndex}`;
          if (field(method, "static") === true) {
            info.staticInits.push({
              type: "field",
              name: keyName,
              value: value!,
              computedIndex,
              fnId: this.wrapStaticFieldValue(value, ctx, classScope, info),
            });
            continue;
          }
          instanceFields.push({
            keyNode,
            name: keyName,
            value,
            computed: true,
          });
          continue;
        }
        const name =
          keyNode.type === "Identifier"
            ? String(field(keyNode, "name"))
            : String(field(keyNode, "value"));
        if (field(method, "static") === true) {
          // 静态字段：类定义时求值（类作用域），挂到类句柄（与静态块按声明序执行）。
          info.staticInits.push({
            type: "field",
            name,
            value: value!,
            fnId: this.wrapStaticFieldValue(value, ctx, classScope, info),
          });
          continue;
        }
        // 实例字段：值在构造器作用域分析（可捕获形参与 this），此处仅记录。
        instanceFields.push({ keyNode, name, value });
        continue;
      }
      if (method.type === "StaticBlock") {
        // 静态块：分析为独立的类静态块函数（持有本类私有名上下文），
        // 类定义时调用它。语句在块自身的函数作用域中分析。
        const blockStmts = field(method, "body");
        const statements = Array.isArray(blockStmts) ? blockStmts : [];
        const blockFn = synNode("FunctionExpression", {
          id: null,
          params: [],
          body: synNode("BlockStatement", { body: statements }),
          async: false,
          generator: false,
        });
        const child = this.analyzeFunction(
          blockFn as unknown as FunctionLikeNode,
          ctx,
          classScope,
          info,
          true,
          false,
          true,
          true,
        );
        child.classInfo = info;
        child.strict = true;
        info.staticInits.push({ type: "block", fnId: child.id });
        continue;
      }
      if (method.type !== "MethodDefinition") {
        throw new Error("M4: unsupported class body element: " + method.type);
      }
      const key = asNode(field(method, "key"))!;
      if (key.type === "PrivateIdentifier") {
        // 私有方法（#m）或私有访问器（get/set #x）。
        const pName = String(field(key, "name"));
        const isStatic = field(method, "static") === true;
        const mKind = String(field(method, "kind"));
        const value = asNode(field(method, "value"))!;
        const child = this.analyzeFunction(
          value as FunctionLikeNode,
          ctx,
          classScope,
          info,
          true,
          false,
          false,
          true,
        );
        child.classInfo = info;
        if (mKind === "get" || mKind === "set") {
          // 私有访问器：get 与 set 共享同一 privId（mangled 键），分别记录函数 id。
          let entry = info.privates.find(
            (p) =>
              p.kind === "accessor" &&
              p.name === pName &&
              p.isStatic === isStatic,
          );
          if (!entry) {
            entry = {
              name: pName,
              privId: this.nextPrivId++,
              kind: "accessor",
              isStatic,
            };
            info.privates.push(entry);
          }
          if (mKind === "get") entry.getFnId = child.id;
          else entry.setFnId = child.id;
        } else {
          const entry = info.privates.find(
            (p) => p.name === pName && p.kind === "method",
          )!;
          entry.fnId = child.id;
        }
        continue;
      }
      let computedIndex: number | undefined;
      let name: string;
      if (field(method, "computed") === true) {
        // 计算方法 / 访问器名 `[k]`：key 在类作用域求值，结果存入临时绑定。
        computedIndex = this.declareComputedKey(info, key, ctx);
        name = `__bvKey${computedIndex}`;
      } else {
        name =
          key.type === "Identifier"
            ? String(field(key, "name"))
            : String(field(key, "value"));
      }
      if (String(field(method, "kind")) === "constructor") {
        ctorDef = method;
        continue;
      }
      const value = asNode(field(method, "value"))!;
      const child = this.analyzeFunction(
        value as FunctionLikeNode,
        ctx,
        classScope,
        info,
        true,
        false,
        false,
        true,
      );
      const kind = String(field(method, "kind"));
      // 类体始终处于严格模式（无论外层脚本是否严格）。
      child.strict = true;
      // 类方法 / 访问器：匿名函数按方法键推断 name（getter/setter 带前缀）。
      if (computedIndex === undefined && child.name === "") {
        child.name =
          kind === "get" || kind === "set" ? `${kind} ${name}` : name;
      }
      if (kind === "get" || kind === "set") {
        // 访问器：经 defineProperty 安装，函数体在自身作用域分析（可闭包外部绑定）。
        info.accessors.push({
          name,
          kind,
          static: field(method, "static") === true,
          id: child.id,
          computedIndex,
        });
      } else if (field(method, "static") === true) {
        info.staticMethods.push({ name, id: child.id, computedIndex });
      } else {
        info.methods.push({ name, id: child.id, computedIndex });
      }
    }

    // 第二遍：确定构造器。有实例字段（含私有）时把 `this.name = <init>` / `this.#p = <init>`
    // 注入构造器体（基类放体首；派生类放首个 super() 调用之后）；无显式构造器则合成一个。
    const ctorNode = this.resolveCtor(ctorDef, instanceFields, isDerived);
    if (ctorNode !== undefined) {
      const child = this.analyzeFunction(
        ctorNode,
        ctx,
        classScope,
        info,
        true,
        false,
        false,
        true,
      );
      // 派生类构造器在 super() 之前 this 未初始化，运行期据此做 TDZ 检查。
      child.isDerivedConstructor = isDerived;
      // 类构造器同样处于严格模式。
      child.strict = true;
      info.ctor = child.id;
    }
    return info;
  }

  /**
   * 把静态字段初始化值包成独立函数：以类句柄为 this 求值。
   * 字段初始化器里的 this / super / new.target / 直接 eval 都按初始化器上下文处理。
   */
  private wrapStaticFieldValue(
    value: Node | undefined,
    ctx: FuncContext,
    classScope: Scope,
    info: ClassInfo,
  ): number {
    const body: Node[] = value
      ? [synNode("ReturnStatement", { argument: value })]
      : [];
    const fieldFn = synNode("FunctionExpression", {
      id: null,
      params: [],
      body: synNode("BlockStatement", { body }),
      async: false,
      generator: false,
    });
    const child = this.analyzeFunction(
      fieldFn as unknown as FunctionLikeNode,
      ctx,
      classScope,
      info,
      true,
      false,
      true,
      true,
    );
    child.classInfo = info;
    child.strict = true;
    return child.id;
  }

  /** 依据实例字段与是否继承，构造「注入字段初始化后的」构造器节点（或 undefined）。 */
  private resolveCtor(
    ctorDef: Node | undefined,
    instanceFields: {
      keyNode: Node;
      name: string;
      value: Node | undefined;
      privId?: number;
      isPrivate?: boolean;
      computed?: boolean;
    }[],
    isDerived: boolean,
  ): FunctionLikeNode | undefined {
    if (instanceFields.length === 0) {
      // 无实例字段：原样使用显式构造器（可能没有）。
      if (!ctorDef) return undefined;
      return asNode(field(ctorDef, "value")) as unknown as FunctionLikeNode;
    }

    const fieldStmts = instanceFields.map((f) => this.makeFieldInitStmt(f));
    const restParam = synNode("RestElement", {
      argument: synNode("Identifier", { name: "bvRestArgs" }),
    });

    if (ctorDef) {
      const value = asNode(field(ctorDef, "value"))!;
      const body = asNode(field(value, "body"));
      let original: Node[] = [];
      if (
        body &&
        body.type === "BlockStatement" &&
        Array.isArray(field(body, "body"))
      ) {
        original = (field(body, "body") as unknown[])
          .map(asNode)
          .filter((x): x is Node => !!x);
      }
      // 派生类字段初始化须在 super() 之后；找首个顶层 super() 调用，否则退化为体首。
      const superIndex = isDerived
        ? this.findFirstSuperCallIndex(original)
        : -1;
      const insertAt = superIndex >= 0 ? superIndex + 1 : 0;
      const newBody = synNode("BlockStatement", {
        body: [
          ...original.slice(0, insertAt),
          ...fieldStmts,
          ...original.slice(insertAt),
        ],
      });
      return {
        ...(value as unknown as Record<string, unknown>),
        body: newBody,
      } as unknown as FunctionLikeNode;
    }

    // 合成构造器：派生类转发 super(...args)，随后初始化字段。
    const stmts: Node[] = [];
    if (isDerived) {
      stmts.push(
        synNode("ExpressionStatement", {
          expression: synNode("CallExpression", {
            callee: synNode("Super", {}),
            arguments: [
              synNode("SpreadElement", {
                argument: synNode("Identifier", { name: "bvRestArgs" }),
              }),
            ],
          }),
        }),
      );
    }
    stmts.push(...fieldStmts);
    return synNode("FunctionExpression", {
      id: null,
      params: [restParam],
      body: synNode("BlockStatement", { body: stmts }),
      async: false,
      generator: false,
    }) as unknown as FunctionLikeNode;
  }

  /** 构造器体首个顶层 super(...) 调用语句下标；找不到返回 -1。 */
  private findFirstSuperCallIndex(statements: Node[]): number {
    for (let i = 0; i < statements.length; i++) {
      const stmt = statements[i]!;
      if (stmt.type !== "ExpressionStatement") continue;
      const expr = asNode(field(stmt, "expression"));
      if (
        expr?.type === "CallExpression" &&
        asNode(field(expr, "callee"))?.type === "Super"
      ) {
        return i;
      }
    }
    return -1;
  }

  /** 生成实例字段初始化语句 `this.name = <init>` / `this[k] = <init>` / `this.#p = <init>`。 */
  private makeFieldInitStmt(f: {
    keyNode: Node;
    name: string;
    value: Node | undefined;
    privId?: number;
    isPrivate?: boolean;
    computed?: boolean;
  }): Node {
    // 私有字段的 property 用原始 PrivateIdentifier 节点；普通字段用合成 Identifier；
    // 计算字段名用合成 Identifier（指向类定义作用域的临时绑定），computed 置 true。
    const property = f.isPrivate
      ? f.keyNode
      : synNode("Identifier", { name: f.name });
    const member = synNode("MemberExpression", {
      object: synNode("ThisExpression", {}),
      property,
      computed: f.computed === true,
      optional: false,
    });
    // 无初始化器的字段（`x;`）等价于 `x = undefined`。
    const right = f.value ?? synNode("Identifier", { name: "undefined" });
    return synNode("ExpressionStatement", {
      expression: synNode("AssignmentExpression", {
        left: member,
        operator: "=",
        right,
        // 标记为「字段声明初始化」：私有字段须先在接收者上安装品牌，
        // 与普通赋值（要求品牌已存在）区分，否则声明前的访问无法按规范抛错。
        ...(f.isPrivate === true
          ? { bvPrivInit: true }
          : // 公共字段走 DefineField（CreateDataPropertyOrThrow），不是 [[Set]]：
            // 原型链上的 setter 不能被触发，`__proto__` 也要建成普通自有属性。
            { bvFieldInit: true }),
      }),
    });
  }

  // —— 语句遍历 ——
  /** 预声明函数声明（提升）：块入口声明其名绑定，供声明前引用。 */
  private hoistFunctions(statements: unknown[], ctx: FuncContext): void {
    for (const statement of statements) {
      const node = asNode(statement);
      if (!node || node.type !== "FunctionDeclaration") continue;
      const idNode = asNode(field(node, "id"));
      if (!idNode || this.predeclared.has(idNode)) continue;
      this.predeclared.add(idNode);
      const name = String(field(idNode, "name"));
      // 重复函数声明在非严格模式下允许，复用现有绑定（避免与 let/const 早错检查冲突）。
      const existing = ctx.currentScope.bindings.get(name);
      if (existing !== undefined) {
        ctx.analyzed.references.set(idNode, { binding: existing, depth: 0 });
        continue;
      }
      // 函数体顶层的函数声明进入变量环境（全局代码模式下即全局属性）；
      // 块级函数声明仍为块作用域的 let 绑定。
      const kind = ctx.currentScope === ctx.functionScope ? "function" : "let";
      const binding = this.declare(ctx, ctx.currentScope, name, kind);
      ctx.analyzed.references.set(idNode, { binding, depth: 0 });
    }
  }

  /**
   * 为计算成员名（`[k]`）求值表达式，并在类定义作用域内建立临时绑定，
   * 返回其声明序索引（供编译器按序求值并供构造器经 up-scope 捕获）。
   */
  private declareComputedKey(
    info: ClassInfo,
    keyNode: Node,
    ctx: FuncContext,
  ): number {
    this.visitExpression(keyNode, ctx);
    // 使用全局递增后缀，避免多个类在同一作用域中产生同名绑定（触发早错）。
    const name = `__bvKey${this.nextComputedKeyId++}`;
    const binding = this.declare(ctx, ctx.currentScope, name, "let");
    info.computedKeys.push({ key: keyNode, binding });
    return info.computedKeys.length - 1;
  }

  private visitStatements(
    statements: unknown,
    ctx: FuncContext,
    isFunctionBody: boolean,
  ): void {
    if (!Array.isArray(statements)) return;
    // 先预声明函数声明（提升），使声明前可调用；也让 let/const 模式默认值中的
    // 函数名引用能解析到绑定，而不是退化成全局查找。
    this.hoistFunctions(statements, ctx);
    // 块入口预声明 let/const，使提前引用解析到绑定（TDZ 由运行期 initialized 标志保证）。
    this.hoistLexical(statements, ctx);
    for (const statement of statements) {
      const node = asNode(statement);
      if (node) this.visitStatement(node, ctx, isFunctionBody);
    }
  }

  /** 预声明块内 let/const 绑定（不初始化，运行期保持 TDZ）。 */
  private hoistLexical(statements: unknown[], ctx: FuncContext): void {
    for (const statement of statements) {
      const node = asNode(statement);
      if (!node) continue;
      // 类声明同样有 TDZ：块入口预声明类名（不初始化），提前访问抛 ReferenceError。
      if (node.type === "ClassDeclaration") {
        const idNode = asNode(field(node, "id"));
        if (idNode && !this.predeclared.has(idNode)) {
          this.predeclared.add(idNode);
          const binding = this.declare(
            ctx,
            ctx.currentScope,
            String(field(idNode, "name")),
            "let",
          );
          // 登记引用：类声明语句处按此复用绑定，避免重复声明。
          ctx.analyzed.references.set(idNode, { binding, depth: 0 });
          this.recordGlobalLexical(ctx, String(field(idNode, "name")), binding);
        }
        continue;
      }
      // for / for-in / for-of 头部的 var 也提升到函数作用域；否则循环前的
      // 同名引用会被当成未声明标识符（globalCode=false 时直接抛 ReferenceError）。
      if (
        node.type === "ForStatement" ||
        node.type === "ForInStatement" ||
        node.type === "ForOfStatement"
      ) {
        const head = asNode(
          field(node, node.type === "ForStatement" ? "init" : "left"),
        );
        if (
          head?.type === "VariableDeclaration" &&
          String(field(head, "kind")) === "var"
        ) {
          const declarations = field(head, "declarations");
          for (const declaration of Array.isArray(declarations)
            ? declarations
            : []) {
            const declarator = asNode(declaration);
            const idNode = declarator && asNode(field(declarator, "id"));
            if (!idNode || this.predeclared.has(idNode)) continue;
            this.predeclared.add(idNode);
            const pattern = this.declarePattern(
              idNode,
              ctx,
              ctx.functionScope,
              "var",
            );
            if (idNode.type !== "Identifier") {
              ctx.analyzed.declarationPatterns.set(idNode, pattern);
            }
          }
        }
        continue;
      }
      if (node.type !== "VariableDeclaration") continue;
      const kind = String(field(node, "kind"));
      // var 提升到函数作用域（declare 内部处理），块入口预声明以支持提升读取。
      if (kind !== "let" && kind !== "const" && kind !== "var") continue;
      const declarations = field(node, "declarations");
      for (const declaration of Array.isArray(declarations)
        ? declarations
        : []) {
        const declarator = asNode(declaration);
        if (!declarator) continue;
        const idNode = asNode(field(declarator, "id"));
        if (!idNode || this.predeclared.has(idNode)) continue;
        this.predeclared.add(idNode);
        const pattern = this.declarePattern(
          idNode,
          ctx,
          ctx.currentScope,
          kind as BindingKind,
        );
        if (idNode.type !== "Identifier") {
          ctx.analyzed.declarationPatterns.set(idNode, pattern);
        }
        if (kind === "let" || kind === "const") {
          this.collectGlobalLexicals(ctx, pattern);
        }
      }
    }
  }

  /**
   * 登记全局代码顶层的词法绑定。
   *
   * 只有「函数体最外层、且该函数按脚本体编译」的 let / const / class 才属于
   * realm 的全局词法环境；块内的词法绑定仍留在块作用域里。
   */
  private recordGlobalLexical(
    ctx: FuncContext,
    name: string,
    binding: BindingId,
  ): void {
    if (ctx.analyzed.globalCode !== true) return;
    if (ctx.currentScope !== ctx.functionScope) return;
    if (!ctx.analyzed.globalLexicals) ctx.analyzed.globalLexicals = [];
    ctx.analyzed.globalLexicals.push({ name, binding });
  }

  /** 解构声明模式里逐个登记词法绑定。 */
  private collectGlobalLexicals(ctx: FuncContext, pattern: ParamPattern): void {
    switch (pattern.kind) {
      case "identifier":
        this.recordGlobalLexical(
          ctx,
          pattern.name ?? this.bindings.get(pattern.binding)?.name ?? "",
          pattern.binding,
        );
        return;
      case "default":
        this.collectGlobalLexicals(ctx, pattern.left);
        return;
      case "rest":
        this.collectGlobalLexicals(ctx, pattern.argument);
        return;
      case "array":
        for (const element of pattern.elements) {
          if (element) this.collectGlobalLexicals(ctx, element);
        }
        return;
      case "object":
        for (const property of pattern.properties) {
          this.collectGlobalLexicals(ctx, property.value);
        }
        if (pattern.rest) this.collectGlobalLexicals(ctx, pattern.rest);
        return;
      default:
        return;
    }
  }

  private visitStatement(
    node: Node,
    ctx: FuncContext,
    isFunctionBody: boolean,
  ): void {
    switch (node.type) {
      case "BlockStatement":
        if (isFunctionBody) {
          this.visitStatements(field(node, "body"), ctx, true);
        } else {
          const inner = this.createScope("block", ctx.currentScope.id, ctx.id);
          const prev = ctx.currentScope;
          ctx.currentScope = inner;
          this.visitStatements(field(node, "body"), ctx, false);
          ctx.currentScope = prev;
        }
        return;

      case "VariableDeclaration": {
        const kind = String(field(node, "kind")) as BindingKind;
        const declarations = field(node, "declarations");
        if (!Array.isArray(declarations)) return;
        for (const declaration of declarations) {
          const declarator = asNode(declaration);
          if (!declarator) continue;
          const idNode = asNode(field(declarator, "id"));
          if (!idNode) continue;
          // 已在块入口预声明：跳过重复声明，仅访问初始化表达式。
          if (this.predeclared.has(idNode)) {
            const initNode = asNode(field(declarator, "init"));
            this.visitExpression(initNode, ctx);
            if (idNode.type === "Identifier") {
              this.inferFunctionName(
                initNode,
                String(field(idNode, "name")),
                ctx,
              );
            }
            continue;
          }
          if (idNode.type !== "Identifier") {
            const pattern = this.declarePattern(
              idNode,
              ctx,
              ctx.currentScope,
              kind,
            );
            ctx.analyzed.declarationPatterns.set(idNode, pattern);
          } else {
            const name = String(field(idNode, "name"));
            const bid = this.declare(ctx, ctx.currentScope, name, kind);
            ctx.analyzed.references.set(idNode, { binding: bid, depth: 0 });
          }
          this.visitExpression(asNode(field(declarator, "init")), ctx);
          if (idNode.type === "Identifier") {
            this.inferFunctionName(
              asNode(field(declarator, "init")),
              String(field(idNode, "name")),
              ctx,
            );
          }
        }
        return;
      }

      case "FunctionDeclaration": {
        const idNode = asNode(field(node, "id"));
        const name = idNode ? String(field(idNode, "name")) : "<anonymous>";
        // 已预声明的函数绑定须复用（否则闭包存入新绑定、调用读到未初始化的旧绑定）：
        // 绑定可能位于当前块，也可能位于变量环境（eval 顶层函数声明）。
        const hoisted = idNode
          ? ctx.analyzed.references.get(idNode)
          : undefined;
        const bid = hoisted
          ? hoisted.binding
          : this.declare(ctx, ctx.currentScope, name, "function");
        if (idNode) {
          ctx.analyzed.references.set(idNode, { binding: bid, depth: 0 });
        }
        const child = this.analyzeFunction(
          node as FunctionLikeNode,
          ctx,
          ctx.currentScope,
        );
        ctx.analyzed.childByNode.set(node, child);
        ctx.analyzed.children.push(child);
        return;
      }

      case "ClassDeclaration": {
        const idNode = asNode(field(node, "id"));
        const name = idNode ? String(field(idNode, "name")) : "<anonymous>";
        // 已在块入口预声明（TDZ）则复用现有绑定，否则就地声明。
        const hoisted = idNode
          ? ctx.analyzed.references.get(idNode)
          : undefined;
        const bid = hoisted
          ? hoisted.binding
          : this.declare(ctx, ctx.currentScope, name, "let");
        if (idNode) {
          ctx.analyzed.references.set(idNode, { binding: bid, depth: 0 });
        }
        const info = this.analyzeClass(node, ctx);
        ctx.analyzed.classByNode.set(node, info);
        return;
      }

      case "ReturnStatement":
        this.visitExpression(asNode(field(node, "argument")), ctx);
        return;

      case "ThrowStatement":
        this.visitExpression(asNode(field(node, "argument")), ctx);
        return;

      case "ExpressionStatement":
        this.visitExpression(asNode(field(node, "expression")), ctx);
        return;

      case "IfStatement": {
        this.visitExpression(asNode(field(node, "test")), ctx);
        const consequent = asNode(field(node, "consequent"));
        if (consequent) this.visitStatement(consequent, ctx, false);
        const alternate = asNode(field(node, "alternate"));
        if (alternate) this.visitStatement(alternate, ctx, false);
        return;
      }

      case "WhileStatement": {
        this.visitExpression(asNode(field(node, "test")), ctx);
        const body = asNode(field(node, "body"));
        if (body) this.visitStatement(body, ctx, false);
        return;
      }

      case "ForStatement": {
        const loopScope = this.createScope(
          "block",
          ctx.currentScope.id,
          ctx.id,
        );
        const prev = ctx.currentScope;
        ctx.currentScope = loopScope;
        const init = asNode(field(node, "init"));
        if (init && init.type === "VariableDeclaration") {
          this.visitStatement(init, ctx, false);
        } else {
          this.visitExpression(init, ctx);
        }
        this.visitExpression(asNode(field(node, "test")), ctx);
        this.visitExpression(asNode(field(node, "update")), ctx);
        const body = asNode(field(node, "body"));
        if (body) this.visitStatement(body, ctx, false);
        ctx.currentScope = prev;
        return;
      }

      case "TryStatement": {
        const block = asNode(field(node, "block"));
        if (block) this.visitStatement(block, ctx, false);
        const handler = asNode(field(node, "handler")); // CatchClause
        if (handler) {
          const catchScope = this.createScope(
            "block",
            ctx.currentScope.id,
            ctx.id,
          );
          const prev = ctx.currentScope;
          ctx.currentScope = catchScope;
          const param = asNode(field(handler, "param"));
          if (param) {
            if (param.type === "Identifier") {
              const name = String(field(param, "name"));
              const bid = this.declare(ctx, catchScope, name, "let");
              ctx.analyzed.references.set(param, { binding: bid, depth: 0 });
            } else {
              // catch 形参支持解构模式：声明其中的绑定并记录初始化描述，
              // 由 IR 在 catch 入口用异常值执行模式初始化。
              const pattern = this.declarePattern(
                param,
                ctx,
                catchScope,
                "let",
              );
              ctx.analyzed.declarationPatterns.set(param, pattern);
            }
          }
          const body = asNode(field(handler, "body"));
          if (body) this.visitStatement(body, ctx, false);
          ctx.currentScope = prev;
        }
        const finalizer = asNode(field(node, "finalizer"));
        if (finalizer) this.visitStatement(finalizer, ctx, false);
        return;
      }

      case "ForInStatement":
      case "ForOfStatement": {
        const loopScope = this.createScope(
          "block",
          ctx.currentScope.id,
          ctx.id,
        );
        const prev = ctx.currentScope;
        ctx.currentScope = loopScope;
        const left = asNode(field(node, "left"));
        if (left && left.type === "VariableDeclaration") {
          this.visitStatement(left, ctx, false);
        } else {
          this.visitAssignmentTarget(left, ctx);
        }
        this.visitExpression(asNode(field(node, "right")), ctx);
        const body = asNode(field(node, "body"));
        if (body) this.visitStatement(body, ctx, false);
        ctx.currentScope = prev;
        return;
      }

      case "DoWhileStatement":
        this.visitStatement(asNode(field(node, "body"))!, ctx, false);
        this.visitExpression(asNode(field(node, "test")), ctx);
        return;

      case "LabeledStatement":
        this.visitStatement(asNode(field(node, "body"))!, ctx, false);
        return;

      case "BreakStatement":
      case "ContinueStatement":
        return;

      case "SwitchStatement": {
        this.visitExpression(asNode(field(node, "discriminant")), ctx);
        const switchScope = this.createScope(
          "block",
          ctx.currentScope.id,
          ctx.id,
        );
        const prev = ctx.currentScope;
        ctx.currentScope = switchScope;
        const cases = field(node, "cases");
        if (Array.isArray(cases)) {
          const caseNodes = cases
            .map(asNode)
            .filter(
              (item): item is Node => !!item && item.type === "SwitchCase",
            );
          // CaseBlock 的所有 case 共享一个词法作用域，绑定在进入块时就已实例化
          // （TDZ）。因此必须在求值任何 case 选择器之前预声明全部 let/const，
          // 否则选择器里的闭包会解析到外层同名变量。
          for (const caseNode of caseNodes) {
            const consequent = field(caseNode, "consequent");
            if (Array.isArray(consequent)) {
              this.hoistFunctions(consequent, ctx);
              this.hoistLexical(consequent, ctx);
            }
          }
          for (const caseNode of caseNodes) {
            this.visitExpression(asNode(field(caseNode, "test")), ctx);
            this.visitStatements(field(caseNode, "consequent"), ctx, false);
          }
        }
        ctx.currentScope = prev;
        return;
      }

      case "DebuggerStatement":
        return;

      case "EmptyStatement":
        return;

      default:
        throw new Error(`M4: unsupported statement type: ${node.type}`);
    }
  }

  // —— 表达式遍历 ——
  /**
   * 把直接 eval("字面量") 在编译期内联：eval 体与当前函数共享词法环境，
   * 因此可读写外层绑定；sloppy 的 var / 顶层函数声明进入当前变量环境，
   * 严格 eval 则落在 eval 自己的变量环境。非字面量参数、间接 eval、
   * 块级函数声明与 try 语句仍交给宿主 eval。
   */
  private literalEvalBody(node: Node, ctx: FuncContext): boolean {
    if (ctx.analyzed.evalBodies?.has(node)) return true;
    // 严格调用方的直接 eval 也是严格模式；eval 体中自带的 "use strict"
    // 需要切换内联代码的严格语义，暂仍交给宿主 eval。
    const callerStrict = ctx.analyzed.strict;
    const callee = asNode(field(node, "callee"));
    if (
      callee?.type !== "Identifier" ||
      String(field(callee, "name")) !== "eval" ||
      this.resolve(ctx, "eval") !== null
    ) {
      return false;
    }
    // 直接 eval 只使用第一个实参，其余实参仍会被求值（为副作用）后丢弃，
    // 因此多实参形式同样可以内联。
    const args = field(node, "arguments");
    if (!Array.isArray(args) || args.length < 1) return false;
    const arg = asNode(args[0]);
    if (arg?.type !== "Literal" || typeof field(arg, "value") !== "string") {
      return false;
    }
    const raw = String(field(arg, "value"));
    if (raw.length === 0 || raw.length > 65536) return false;
    // hashbang（#!）只在解析文本的开头有效。内联时源码会被包进容器或加前置
    // 指令，位置不再为 0；当作行注释改写以保留原语义。
    const text = raw.startsWith("#!") ? "//" + raw.slice(2) : raw;
    // 类字段初始化器中的直接 eval 不得包含 `arguments` 引用（含箭头函数体）。
    // Acorn 对静态块只在语句层拒绝，箭头函数体仍会放行，所以先自行判定，
    // 直接登记为“执行到 eval 时抛 SyntaxError”。
    if (ctx.inFieldInit && containsArgumentsReference(text)) {
      if (!ctx.analyzed.evalBodies) ctx.analyzed.evalBodies = new Map();
      ctx.analyzed.evalBodies.set(node, []);
      if (!ctx.analyzed.evalErrors) ctx.analyzed.evalErrors = new Map();
      ctx.analyzed.evalErrors.set(
        node,
        new SyntaxError("Invalid or unexpected token"),
      );
      return true;
    }
    // 分析 eval 体期间会临时切换到 eval 作用域；任何提前退出都须恢复，
    // 否则后续语句会被错误地解析到 eval 内部的绑定。
    const savedScope = ctx.currentScope;
    const savedEvalVarScope = ctx.evalVarScope;
    const savedEvalNode = ctx.evalNode;
    try {
      // 严格调用方的 eval 代码也按严格模式解析：借助指令前缀让 Acorn
      // 拒绝严格模式保留字（如 var let = 1），失败时仍交给宿主 eval 抛错。
      const prefix = callerStrict ? '"use strict";\n' : "";
      // 类字段初始化器里的 eval 代码“像方法内部一样”求值：super 属性和
      // new.target 合法。用静态块作为解析容器获得正确的作用域标记；super()
      // 调用仍会被 Acorn 拒绝，符合规范（此时回退到宿主 eval 抛 SyntaxError）。
      // 选择解析容器：字段初始化器 -> 静态块；方法 -> 派生类方法；派生构造器
      // -> 派生类构造器（允许 super()）。super 只有在这些上下文中才合法。
      const wrap: "static" | "method" | "ctor" | "none" = ctx.inFieldInit
        ? "static"
        : ctx.superContext
          ? ctx.analyzed.isDerivedConstructor
            ? "ctor"
            : "method"
          : "none";
      const wrapped = wrap !== "none";
      let source: string;
      if (wrap === "static") {
        source = `class __bvEvalInit { static {\n${prefix}${text}\n} }`;
      } else if (wrap === "method") {
        source =
          `class __bvEvalBase {}\n` +
          `class __bvEvalInit extends __bvEvalBase { m() {\n${prefix}${text}\n} }`;
      } else if (wrap === "ctor") {
        source =
          `class __bvEvalBase {}\n` +
          `class __bvEvalInit extends __bvEvalBase { constructor() {\n${prefix}${text}\n} }`;
      } else {
        source = prefix + text;
      }
      let ast: Node;
      try {
        ast = new AcornParserAdapter().parse(source, {
          sourceType: "script",
          ecmaVersion: "latest",
          preserveComments: false,
          // eval 体可能引用外层类的私有成员（#m），Acorn 默认要求私有名在
          // 包围类中声明；内联 eval 共享类作用域，由 Byteveil 自身解析私有名，
          // 因此关闭 Acorn 的私有字段存在性校验。
          checkPrivateFields: false,
        }).ast;
      } catch (err) {
        // eval 代码本身语法错误：必须在执行到该 eval 时抛 SyntaxError。回退到
        // 宿主 eval 会用不同的作用域 / 严格模式重新解析，可能不报错。
        if (!ctx.analyzed.evalBodies) ctx.analyzed.evalBodies = new Map();
        ctx.analyzed.evalBodies.set(node, []);
        if (!ctx.analyzed.evalErrors) ctx.analyzed.evalErrors = new Map();
        ctx.analyzed.evalErrors.set(
          node,
          err instanceof Error
            ? err
            : new SyntaxError("Invalid or unexpected token"),
        );
        return true;
      }
      let parsedBody = field(ast, "body");
      if (wrapped) {
        const programBody = parsedBody;
        const classNode = Array.isArray(programBody)
          ? asNode(programBody[wrap === "static" ? 0 : 1])
          : undefined;
        const classBody = classNode
          ? asNode(field(classNode, "body"))
          : undefined;
        const members = classBody ? field(classBody, "body") : undefined;
        const member = Array.isArray(members) ? asNode(members[0]) : undefined;
        if (wrap === "static") {
          parsedBody = member ? field(member, "body") : undefined;
        } else {
          const fnBody = member ? asNode(field(member, "value")) : undefined;
          const stmtList = fnBody ? asNode(field(fnBody, "body")) : undefined;
          parsedBody = stmtList ? field(stmtList, "body") : undefined;
        }
      }
      if (!Array.isArray(parsedBody)) return false;
      const body = prefix ? parsedBody.slice(1) : parsedBody;
      // eval 自身的 "use strict" 指令使其成为严格 eval：变量/函数声明不泄漏，
      // 暂不内联，保留宿主 eval 的独立变量环境语义。
      for (const stmt of body) {
        const s = asNode(stmt);
        if (!s || s.type !== "ExpressionStatement") break;
        const expr = asNode(field(s, "expression"));
        if (!expr || expr.type !== "Literal") break;
        const raw = field(expr, "raw");
        const isDirective =
          typeof raw === "string"
            ? raw === '"use strict"' || raw === "'use strict'"
            : field(expr, "value") === "use strict";
        if (isDirective && !callerStrict) return false;
      }

      // 收集 eval 代码的 VarDeclaredNames（不进入嵌套函数）。
      const varNames: string[] = [];
      const collectNames = (pattern: Node): void => {
        switch (pattern.type) {
          case "Identifier":
            varNames.push(String(field(pattern, "name")));
            return;
          case "AssignmentPattern":
            collectNames(asNode(field(pattern, "left"))!);
            return;
          case "RestElement":
            collectNames(asNode(field(pattern, "argument"))!);
            return;
          case "ArrayPattern": {
            const elements = field(pattern, "elements");
            if (Array.isArray(elements)) {
              for (const item of elements) {
                const e = asNode(item);
                if (e) collectNames(e);
              }
            }
            return;
          }
          case "ObjectPattern": {
            const properties = field(pattern, "properties");
            if (Array.isArray(properties)) {
              for (const item of properties) {
                const prop = asNode(item);
                if (!prop) continue;
                if (prop.type === "RestElement") {
                  collectNames(asNode(field(prop, "argument"))!);
                } else {
                  collectNames(asNode(field(prop, "value"))!);
                }
              }
            }
            return;
          }
          default:
            return;
        }
      };
      // 块级函数声明（Annex B 提升语义）暂不支持，交给宿主 eval。
      let hasNestedFunctionDeclaration = false;
      let hasTryStatement = false;
      const visitVarDecls = (statement: Node, topLevel: boolean): void => {
        if (statement.type === "FunctionDeclaration") {
          if (!topLevel) {
            hasNestedFunctionDeclaration = true;
            return;
          }
          // 顶层函数声明与 var 一样进入变量环境，须参与同名冲突检查。
          const idNode = asNode(field(statement, "id"));
          if (idNode) varNames.push(String(field(idNode, "name")));
          return;
        }
        if (statement.type === "TryStatement") hasTryStatement = true;
        if (
          statement.type === "FunctionExpression" ||
          statement.type === "ArrowFunctionExpression"
        ) {
          return;
        }
        if (
          statement.type === "VariableDeclaration" &&
          String(field(statement, "kind")) === "var"
        ) {
          const declarations = field(statement, "declarations");
          if (Array.isArray(declarations)) {
            for (const item of declarations) {
              const declarator = asNode(item);
              const id = declarator
                ? asNode(field(declarator, "id"))
                : undefined;
              if (id) collectNames(id);
            }
          }
        }
        for (const key of [
          "body",
          "init",
          "consequent",
          "alternate",
          "block",
          "handler",
          "finalizer",
          "cases",
        ]) {
          const child = field(statement, key);
          if (Array.isArray(child)) {
            for (const item of child) {
              const c = asNode(item);
              if (c) visitVarDecls(c, false);
            }
          } else {
            const c = asNode(child);
            if (c) visitVarDecls(c, false);
          }
        }
      };
      for (const stmt of body) {
        const s = asNode(stmt);
        if (s) visitVarDecls(s, true);
      }
      if (hasNestedFunctionDeclaration) return false;
      // finally/break/continue 的完成值合并规则较细，交给宿主 eval 处理。
      if (hasTryStatement) return false;
      // 与已存在的 let/const 同名时，规范在 eval 执行时抛 SyntaxError。
      let conflictName: string | undefined;
      if (!callerStrict) {
        for (const name of varNames) {
          // 参数初始化器中的 eval 声明同名 var 是早错（参数环境与 var 环境冲突）。
          if (ctx.inParams && ctx.paramNames?.has(name)) {
            this.recordEarlyError(
              ctx,
              `Identifier '${name}' has already been declared`,
            );
            continue;
          }
          if (ctx.paramNames?.has(name)) continue;
          // 从当前作用域向外查找同名词法绑定（含函数体的独立词法环境）。
          let scope: Scope | undefined = ctx.currentScope;
          while (scope) {
            const existing = scope.bindings.get(name);
            if (existing) {
              const info = this.bindings.get(existing);
              if (info?.kind === "let" || info?.kind === "const") {
                conflictName = name;
              }
              break;
            }
            scope =
              scope.parentId === undefined
                ? undefined
                : this.scopes[scope.parentId];
          }
        }
      }

      if (!ctx.analyzed.evalBodies) ctx.analyzed.evalBodies = new Map();
      ctx.analyzed.evalBodies.set(node, body as Node[]);
      // eval 的 let/const 使用独立词法作用域；sloppy var 仍提升到当前函数
      // 作用域，严格 eval 的 var 则落在 eval 自己的变量环境。
      const evalScope = this.createScope("block", ctx.currentScope.id, ctx.id);
      const prevScope = ctx.currentScope;
      const prevEvalVarScope = ctx.evalVarScope;
      const prevEvalNode = ctx.evalNode;
      // 冲突时 var 隔离在 eval 作用域，避免被早错检查当作与词法绑定重复声明。
      if (callerStrict || conflictName !== undefined) {
        ctx.evalVarScope = evalScope;
      }
      ctx.currentScope = evalScope;
      // 此后的早错属于 eval 代码本身，须在 eval 执行时抛出。
      ctx.evalNode = node;
      if (conflictName !== undefined) {
        this.recordEarlyError(
          ctx,
          `Identifier '${conflictName}' has already been declared`,
        );
      }
      // eval 顶层函数声明提升到变量环境（sloppy）或 eval 自己的变量环境
      // （strict），运行期在 eval 开始时创建闭包；提前登记也避免了
      // visitStatements 把它当作块级函数预声明成 let。
      for (const stmt of body) {
        const s = asNode(stmt);
        if (s?.type !== "FunctionDeclaration") continue;
        const idNode = asNode(field(s, "id"));
        if (!idNode) continue;
        const binding = this.declare(
          ctx,
          evalScope,
          String(field(idNode, "name")),
          "function",
        );
        ctx.analyzed.references.set(idNode, { binding, depth: 0 });
        this.predeclared.add(idNode);
      }
      const prevInFieldInitEval = ctx.inFieldInitEval;
      if (ctx.inFieldInit) ctx.inFieldInitEval = true;
      this.visitStatements(body, ctx, false);
      ctx.inFieldInitEval = prevInFieldInitEval;
      // eval 声明的函数不能以名字出现在模块函数表中：运行时的未声明标识符
      // 回退会按名字查找模块函数，否则 `func(); eval("function func(){}")`
      // 会在声明前就解析到函数（原生应抛 ReferenceError）。这里改登记为
      // 匿名，运行期创建闭包后再用 set-function-name 还原真正的 name。
      for (const stmt of body) {
        const s = asNode(stmt);
        if (s?.type !== "FunctionDeclaration") continue;
        const child = ctx.analyzed.childByNode.get(s);
        if (child) child.name = "";
      }
      ctx.currentScope = prevScope;
      ctx.evalVarScope = prevEvalVarScope;
      // sloppy 下 var/函数与 eval 自身顶层词法声明同名也是早错；
      // 严格 eval 共用同一变量环境，declare 已检测。
      if (!callerStrict && conflictName === undefined) {
        for (const name of varNames) {
          const existing = evalScope.bindings.get(name);
          const info =
            existing === undefined ? undefined : this.bindings.get(existing);
          if (info?.kind === "let" || info?.kind === "const") {
            this.recordEarlyError(
              ctx,
              `Identifier '${name}' has already been declared`,
            );
            break;
          }
        }
      }
      ctx.evalNode = prevEvalNode;
      if (!callerStrict && ctx.analyzed.globalCode === true) {
        // sloppy eval 的 var 落在当前变量环境（此处即全局环境）：登记成
        // 「eval 执行时声明」，避免被脚本入口当成顶层 var 提前创建。
        const evalGlobalVars: BindingId[] = [];
        for (const name of varNames) {
          const bid = ctx.functionScope.bindings.get(name);
          const info = bid === undefined ? undefined : this.bindings.get(bid);
          if (bid !== undefined && info?.globalCode === true) {
            evalGlobalVars.push(bid);
          }
        }
        if (evalGlobalVars.length > 0) {
          if (!ctx.analyzed.evalGlobalVars)
            ctx.analyzed.evalGlobalVars = new Map();
          ctx.analyzed.evalGlobalVars.set(node, evalGlobalVars);
        }
      }
      if (callerStrict) {
        const evalVars: BindingId[] = [];
        for (const binding of evalScope.bindings.values()) {
          const info = this.bindings.get(binding);
          if (info && info.kind === "var") evalVars.push(binding);
        }
        if (!ctx.analyzed.evalVars) ctx.analyzed.evalVars = new Map();
        ctx.analyzed.evalVars.set(node, evalVars);
      }
      return true;
    } catch {
      // 分析失败时恢复上下文，交给宿主 eval 处理。
      ctx.currentScope = savedScope;
      ctx.evalVarScope = savedEvalVarScope;
      ctx.evalNode = savedEvalNode;
      ctx.inFieldInitEval = false;
      return false;
    }
  }

  private visitExpression(node: Node | undefined, ctx: FuncContext): void {
    if (!node) return;
    if (!this.fieldInitNodes.has(node)) {
      this.visitExpressionInner(node, ctx);
      return;
    }
    // 字段初始化值表达式：其内部（含箭头函数）的直接 eval 走初始化器规则。
    const prev = ctx.inFieldInit;
    ctx.inFieldInit = true;
    try {
      this.visitExpressionInner(node, ctx);
    } finally {
      ctx.inFieldInit = prev;
    }
  }

  private visitExpressionInner(node: Node | undefined, ctx: FuncContext): void {
    if (!node) return;

    switch (node.type) {
      case "Identifier": {
        const name = String(field(node, "name"));
        // arguments 是隐式绑定，读取与写入必须解析到同一个目标。
        if (name === "arguments") {
          this.recordRead(node, ctx, this.resolveArgumentsRef(ctx));
          return;
        }
        this.recordRead(node, ctx, this.resolve(ctx, name));
        return;
      }

      case "Literal":
        return;

      case "BinaryExpression":
      case "LogicalExpression":
        this.visitExpression(asNode(field(node, "left")), ctx);
        this.visitExpression(asNode(field(node, "right")), ctx);
        return;

      case "UnaryExpression":
        this.visitExpression(asNode(field(node, "argument")), ctx);
        return;

      case "AssignmentExpression":
        this.visitAssignmentTarget(asNode(field(node, "left")), ctx);
        {
          const right = asNode(field(node, "right"));
          this.visitExpression(right, ctx);
          // 标识符直接赋值：匿名函数按 NamedEvaluation 取名（成员赋值不推断）。
          const left = asNode(field(node, "left"));
          if (field(node, "operator") === "=" && left?.type === "Identifier") {
            this.inferFunctionName(
              right,
              String(field(left, "name")),
              ctx,
              node,
            );
          }
        }
        return;

      case "UpdateExpression":
        this.visitUpdateTarget(asNode(field(node, "argument")), ctx);
        return;

      case "MemberExpression": {
        this.visitExpression(asNode(field(node, "object")), ctx);
        const propNode = asNode(field(node, "property"));
        if (field(node, "computed") === true) {
          this.visitExpression(propNode, ctx);
        } else if (propNode?.type === "PrivateIdentifier") {
          // eval 体中引用的私有名须在包围类中声明；否则 Acorn 原会在解析期
          // 抛 SyntaxError，此处内联 eval 共享类作用域，由 Byteveil 自身校验
          // 并延迟到 eval 执行时抛出（recordEarlyError）。
          const name = String(field(propNode, "name"));
          const info = ctx.analyzed.classInfo;
          let found = false;
          let cur: ClassInfo | undefined = info;
          while (cur) {
            if (cur.privates.some((p) => p.name === name)) {
              found = true;
              break;
            }
            cur = cur.parent;
          }
          if (!found) {
            if (ctx.evalNode !== undefined) {
              this.recordEarlyError(
                ctx,
                `Private field '#${name}' must be declared in an enclosing class`,
              );
            } else {
              throw new SyntaxError(
                `Private field '#${name}' must be declared in an enclosing class`,
              );
            }
          }
        }
        return;
      }

      case "CallExpression":
        if (!this.literalEvalBody(node, ctx)) {
          this.visitExpression(asNode(field(node, "callee")), ctx);
          this.visitArguments(field(node, "arguments"), ctx);
        }
        return;

      case "ConditionalExpression":
        this.visitExpression(asNode(field(node, "test")), ctx);
        this.visitExpression(asNode(field(node, "consequent")), ctx);
        this.visitExpression(asNode(field(node, "alternate")), ctx);
        return;

      case "ThisExpression":
        // 词法 this：非箭头函数 @this（depth 0），箭头函数经 up-scope 取外层 @this。
        this.recordRead(node, ctx, this.resolve(ctx, "@this"));
        return;

      case "MetaProperty":
        // new.target：词法捕获（非箭头函数 @newTarget，箭头函数经 up-scope）。
        if (
          String(field(asNode(field(node, "meta"))!, "name")) === "new" &&
          String(field(asNode(field(node, "property"))!, "name")) === "target"
        ) {
          // 类字段初始化器内联 eval 中的 new.target 恒为 undefined（规范中
          // eval 代码的 [[NewTarget]] 为空），不能捕获外层构造器的 new.target。
          if (ctx.inFieldInitEval) {
            if (!ctx.analyzed.fieldInitNewTargets) {
              ctx.analyzed.fieldInitNewTargets = new Set();
            }
            ctx.analyzed.fieldInitNewTargets.add(node);
            return;
          }
          this.recordRead(node, ctx, this.resolve(ctx, "@newTarget"));
        }
        return;

      case "ImportExpression":
        // 动态 import(source[, options])：遍历参数表达式。
        this.visitExpression(asNode(field(node, "source")), ctx);
        this.visitExpression(asNode(field(node, "options")), ctx);
        return;

      case "Super":
        // `super` 本身无绑定，由 IR 构建期基于帧的 home 对象解析。
        return;

      case "ArrayExpression": {
        const elements = field(node, "elements");
        if (Array.isArray(elements)) {
          for (const element of elements) {
            this.visitExpression(asNode(element), ctx);
          }
        }
        return;
      }

      case "ObjectExpression": {
        const properties = field(node, "properties");
        if (Array.isArray(properties)) {
          for (const property of properties) {
            const prop = asNode(property);
            if (!prop) continue;
            if (prop.type === "SpreadElement") {
              this.visitExpression(asNode(field(prop, "argument")), ctx);
              continue;
            }
            if (prop.type !== "Property") {
              throw new Error("M4: unsupported object property type");
            }
            if (field(prop, "computed") === true) {
              this.visitExpression(asNode(field(prop, "key")), ctx);
            }
            const value = asNode(field(prop, "value"));
            // 对象字面量的方法简写 / 访问器拥有 home 对象（按接收者动态解析），
            // 其 eval 体与箭头闭包可以合法使用 super；普通函数表达式没有 home。
            if (
              value?.type === "FunctionExpression" &&
              (field(prop, "method") === true ||
                String(field(prop, "kind")) === "get" ||
                String(field(prop, "kind")) === "set")
            ) {
              this.visitObjectMethod(value as FunctionLikeNode, ctx);
            } else {
              this.visitExpression(value, ctx);
            }
            // 对象字面量属性 / 方法 / 访问器：匿名函数按属性名推断 name。
            const keyNode = asNode(field(prop, "key"));
            const computed = field(prop, "computed") === true;
            const kind = String(field(prop, "kind"));
            const propName = computed
              ? keyNode?.type === "Literal" &&
                (typeof field(keyNode, "value") === "string" ||
                  typeof field(keyNode, "value") === "number")
                ? String(field(keyNode, "value"))
                : undefined
              : keyNode && !computed
                ? keyNode.type === "Identifier"
                  ? String(field(keyNode, "name"))
                  : keyNode.type === "Literal"
                    ? String(field(keyNode, "value"))
                    : undefined
                : undefined;
            // 属性名 "__proto__" 且非计算键时是原型设置器，不推断函数名。
            if (
              propName !== undefined &&
              !(propName === "__proto__" && !computed)
            ) {
              const inferred =
                kind === "get" || kind === "set"
                  ? `${kind} ${propName}`
                  : propName;
              this.inferFunctionName(value, inferred, ctx);
            }
          }
        }
        return;
      }

      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        // 嵌套函数继承当前（类）上下文，才能访问外层类的私有名。
        const child = this.analyzeFunction(
          node as FunctionLikeNode,
          ctx,
          ctx.currentScope,
          ctx.analyzed.classInfo,
        );
        // 类 heritage（extends）中的函数处于严格模式。
        if (ctx.inClassHeritage) child.strict = true;
        ctx.analyzed.childByNode.set(node, child);
        ctx.analyzed.children.push(child);
        return;
      }

      case "ClassExpression": {
        const info = this.analyzeClass(node, ctx);
        ctx.analyzed.classByNode.set(node, info);
        return;
      }

      case "SequenceExpression": {
        const expressions = field(node, "expressions");
        if (Array.isArray(expressions)) {
          for (const expr of expressions)
            this.visitExpression(asNode(expr), ctx);
        }
        return;
      }

      case "ChainExpression":
        this.visitExpression(asNode(field(node, "expression")), ctx);
        return;

      case "TemplateLiteral": {
        const expressions = field(node, "expressions");
        if (Array.isArray(expressions)) {
          for (const expr of expressions)
            this.visitExpression(asNode(expr), ctx);
        }
        return;
      }

      case "TaggedTemplateExpression": {
        this.visitExpression(asNode(field(node, "tag")), ctx);
        this.visitExpression(asNode(field(node, "quasi")), ctx);
        return;
      }

      case "YieldExpression":
        this.visitExpression(asNode(field(node, "argument")), ctx);
        return;

      case "AwaitExpression":
        this.visitExpression(asNode(field(node, "argument")), ctx);
        return;

      case "SpreadElement":
        this.visitExpression(asNode(field(node, "argument")), ctx);
        return;

      case "NewExpression":
        this.visitExpression(asNode(field(node, "callee")), ctx);
        this.visitArguments(field(node, "arguments"), ctx);
        return;

      // 私有名作为值出现时（如 `#x in obj` 的左侧）不参与求值。
      case "PrivateIdentifier":
        return;

      default:
        throw new Error(`M4: unsupported expression type: ${node.type}`);
    }
  }

  private visitAssignmentTarget(
    node: Node | undefined,
    ctx: FuncContext,
  ): void {
    if (!node) return;
    if (node.type === "Identifier") {
      const name = String(field(node, "name"));
      // arguments 走与读取相同的解析：否则 `arguments = v` 会被当成隐式全局
      // 写入，后续读取仍然拿到原来的 arguments 对象（写入被静默丢弃）。
      const ref =
        name === "arguments"
          ? this.resolveArgumentsRef(ctx)
          : this.resolve(ctx, name);
      // const 赋值是运行期 TypeError（不是早期错误），由运行时的常量单元检查抛出。
      ctx.analyzed.references.set(node, ref);
    } else if (node.type === "MemberExpression") {
      // 成员目标（obj.k / obj[k]）：成员表达式不是绑定，直接注册为
      // member 模式，IR 端用 set-property 写回。
      this.visitExpression(asNode(field(node, "object")), ctx);
      const computed = field(node, "computed") === true;
      if (computed) this.visitExpression(asNode(field(node, "property")), ctx);
      ctx.analyzed.declarationPatterns.set(node, {
        kind: "member",
        object: node,
        property: asNode(field(node, "property"))!,
        computed,
      });
    } else if (
      node.type === "ObjectPattern" ||
      node.type === "ArrayPattern" ||
      node.type === "AssignmentPattern" ||
      node.type === "RestElement"
    ) {
      // 赋值目标中的标识符引用既有绑定（可能跨块作用域），不能声明新绑定，
      // 否则会遮蔽外层变量。
      const pattern = this.resolvePattern(node, ctx);
      ctx.analyzed.declarationPatterns.set(node, pattern);
    } else {
      throw new Error("M4: unsupported assignment target");
    }
  }

  private visitUpdateTarget(node: Node | undefined, ctx: FuncContext): void {
    if (node && node.type === "Identifier") {
      const name = String(field(node, "name"));
      const ref = this.resolve(ctx, name);
      this.recordRead(node, ctx, ref);
    } else if (node && node.type === "MemberExpression") {
      this.visitExpression(asNode(field(node, "object")), ctx);
      if (field(node, "computed") === true) {
        this.visitExpression(asNode(field(node, "property")), ctx);
      }
    } else {
      throw new Error("M4: ++/-- target is not supported");
    }
  }

  /**
   * 分析对象字面量的方法 / 访问器：除常规嵌套函数分析外，标记为「拥有 home
   * 对象」，使 eval 体与箭头闭包里的 super 合法（super 的基对象按接收者原型
   * 动态解析，运行期由动态 home 提供）。
   */
  private visitObjectMethod(fn: FunctionLikeNode, ctx: FuncContext): void {
    const child = this.analyzeFunction(
      fn,
      ctx,
      ctx.currentScope,
      ctx.analyzed.classInfo,
      false,
      false,
      false,
      true,
    );
    if (ctx.inClassHeritage) child.strict = true;
    ctx.analyzed.childByNode.set(fn, child);
    ctx.analyzed.children.push(child);
  }

  private visitArguments(args: unknown, ctx: FuncContext): void {
    if (!Array.isArray(args)) return;
    for (const arg of args) this.visitExpression(asNode(arg), ctx);
  }
}

function functionName(fn: FunctionLikeNode): string {
  const id = fn.id as { name?: unknown } | null;
  // 匿名函数的 name 属性为空串（而非展示用的占位符）。
  return id && typeof id.name === "string" ? id.name : "";
}

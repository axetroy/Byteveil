/**
 * 作用域分析产出的类型：作用域图、绑定、类信息与函数视图。
 *
 * 这些结构既被分析器自身使用，也被 IR builder 读取，因此独立成模块。
 */

import type {
  FunctionLikeNode,
  Node,
} from "../../frontend/parser/ast-types.js";
import type { Binding, BindingId, ScopeId } from "../binding.js";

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
    /** 访问点词法类链到声明类的深度（0 表示本类），由 IR 构建期 resolvePriv 填充。 */
    depth?: number;
  }[];
  /** 父类表达式（`extends` 子句）；undefined 表示无继承。 */
  superClass?: Node;
  /**
   * 父类表达式解析出的词法绑定（若为标识符）；供 IR 构建期链接父类构造器使用。
   */
  superClassBinding?: BindingId;
  /**
   * 父类构造器函数 id（由 IR 构建期填充）；供继承链方法解析使用。
   */
  superCtor?: number;
  /** 命名类的内部类名绑定（类作用域内不可变）。 */
  classNameBinding?: BindingId;
  /**
   * 编译期判定：类子树内无任何私有名且无动态计算属性访问，可跳过品牌安装
   * （INIT_BRAND / SET_HANDLE_BRAND）与类作用域 / 品牌登记。
   */
  readonly noBrand?: boolean;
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
   * 运行时的全局词法环境表，供后续脚本解析同名标识符与重声明检查。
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
  /**
   * @arguments 是否只被属性读取（不逃逸、不写入、不被方法调用借用 this）。
   * 为 true 时运行时可构造轻量等价对象替代完整描述符对象。
   */
  argumentsReadOnly?: boolean;
  /** 隐藏 @newTarget 绑定（非箭头函数，词法 new.target 捕获）。 */
  newTargetBinding?: BindingId;
  /** 是否为派生类构造器（super() 之前 this 处于 TDZ）。 */
  isDerivedConstructor: boolean;
  /** 是否为类构造器（普通 / 派生均算）：仅此类函数需要构造器返回语义。 */
  isClassConstructor: boolean;
  /** 命名函数表达式名称绑定的 BindingId（若为 NFE）。 */
  fnNameBindingId?: BindingId;
  /** 是否为命名函数表达式。 */
  isNamedFunctionExpression?: boolean;
  /** 编译期检测到的早错（如重复 let/const、var 与词法绑定同名等）。
   * 由运行时在函数入口抛出，避免编译期直接失败导致测试无法捕获。 */
  earlyError?: Error;
}

export interface FuncContext {
  id: number;
  parent?: FuncContext;
  /** 在父函数中定义本函数时所处的作用域。 */
  definingScope?: Scope;
  functionScope: Scope;
  currentScope: Scope;
  nextSlot: number;
  analyzed: AnalyzedFunction;
  isArrow: boolean;
  /** 处于方法 / 构造器 / 静态块等允许 `super` 的上下文中（箭头函数继承）。 */
  superContext?: boolean;
  /** 正在分析类 heritage（extends）表达式：其中定义的函数处于严格模式。 */
  inClassHeritage?: boolean;
}

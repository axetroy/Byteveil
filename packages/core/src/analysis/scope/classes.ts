/**
 * 类分析：heritage、成员表、私有名、计算键、静态字段与构造器合成。
 *
 * 类体内的求值顺序与早错规则都在这层落地，构造函数会被改写成
 * 「字段初始化 + 原构造器」的形式。
 */

import {
  asNode,
  field,
  type FunctionLikeNode,
  type Node,
} from "../../frontend/parser/ast-types.js";
import { walk } from "../../frontend/ast/visitor.js";
import type { ClassInfo, FuncContext, Scope } from "./types.js";
import { synNode } from "./helpers.js";
import { PatternScope } from "./patterns.js";

/**
 * 键表达式是否为编译期已知且不会撞上 `__bvP*` 私有 mangled 键的静态键。
 * 只有这类键才不需要运行时借助 frame.brand 做 `__bvP` 兼容兜底。
 */
function isSafeStaticKey(node: Node | undefined): boolean {
  if (!node || node.type !== "Literal") return false;
  const value = field(node, "value");
  return typeof value !== "string" || !value.startsWith("__bvP");
}

/** 静态键是否可能命中 `__bvP*` 私有 mangled 键（字符串字面量或标识符）。 */
function isPrivateLikeKey(node: Node | undefined): boolean {
  if (!node) return false;
  if (node.type === "Identifier") {
    return String(field(node, "name")).startsWith("__bvP");
  }
  if (node.type === "Literal") {
    const value = field(node, "value");
    return typeof value === "string" && value.startsWith("__bvP");
  }
  return false;
}

/**
 * 判断类子树是否可以完全跳过品牌（brand）安装与类作用域登记。
 *
 * 必须同时满足：
 * - 子树内没有任何私有名（声明与引用都不含，嵌套类 / 函数保守计入）；
 * - 没有 `super`（静态方法的 super 基对象依赖帧品牌在调用时动态刷新）；
 * - 没有动态计算属性访问（键在运行时才确定，可能拼出 `__bvP*` 私有 mangled
 *   键，运行时属性读取会走 frame.brand 兼容分支）；显式 `__bvP*` 键访问与
 *   计算类成员名同样保留品牌，避免改变该兼容路径或合成初始化代码的行为。
 */
function classCanSkipBrand(node: Node): boolean {
  let canSkip = true;
  walk(node, (n, parent) => {
    if (!canSkip) return;
    if (n.type === "PrivateIdentifier") {
      canSkip = false;
      return;
    }
    if (n.type === "Super") {
      // 静态方法的 `super.x` / `super()` 之外，只有构造器调用 `super(...)`
      // 直接以 Super 作为 callee：它只需要父类品牌（父类自己的类定义处理），
      // 派生类品牌仅在派生类私有名 / 动态键存在时被读取。静态成员的 super
      // 基对象依赖帧品牌在调用时动态刷新，因此保留品牌。
      if (
        parent !== null &&
        parent.type === "CallExpression" &&
        asNode(field(parent, "callee")) === n
      ) {
        return;
      }
      canSkip = false;
      return;
    }
    if (n.type === "MemberExpression") {
      const computed = field(n, "computed") === true;
      const property = asNode(field(n, "property"));
      if (computed) {
        if (!isSafeStaticKey(property)) canSkip = false;
      } else if (isPrivateLikeKey(property)) {
        canSkip = false;
      }
      return;
    }
    if (n.type === "Property") {
      if (field(n, "computed") === true) {
        // 对象字面量 / 解构模式中的计算键保守按动态键处理。
        if (!isSafeStaticKey(asNode(field(n, "key")))) canSkip = false;
      } else if (isPrivateLikeKey(asNode(field(n, "key")))) {
        canSkip = false;
      }
      return;
    }
    if (n.type === "MethodDefinition" || n.type === "PropertyDefinition") {
      if (field(n, "computed") === true) {
        // 计算类成员名会生成以运行时键访问字段 / 方法的合成代码。
        canSkip = false;
      } else if (isPrivateLikeKey(asNode(field(n, "key")))) {
        canSkip = false;
      }
    }
  });
  return canSkip;
}

export abstract class ClassScope extends PatternScope {
  /** 分析类体：构造 / 方法 / 访问器 / 静态字段，并把实例字段初始化注入构造器。 */
  analyzeClass(node: Node, ctx: FuncContext): ClassInfo {
    const info: ClassInfo = {
      methods: [],
      staticMethods: [],
      accessors: [],
      staticInits: [],
      privates: [],
      computedKeys: [],
      parent: ctx.analyzed.classInfo,
      noBrand: classCanSkipBrand(node),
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

  analyzeClassBody(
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
      if (superClass.type === "Identifier") {
        const ref = ctx.analyzed.references.get(superClass);
        if (ref && ref.depth === 0) info.superClassBinding = ref.binding;
      }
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
          true,
        );
        child.classInfo = info;
        // 私有方法 / 访问器的最终名在分析期确定，创建句柄时一次成型。
        if (child.name === "") {
          child.name =
            mKind === "get" || mKind === "set"
              ? `${mKind} #${pName}`
              : `#${pName}`;
        }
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
        true,
      );
      // 派生类构造器在 super() 之前 this 未初始化，运行期据此做 TDZ 检查。
      child.isDerivedConstructor = isDerived;
      // 类构造器（含无显式构造器时的合成构造器）在调用时可能带构造帧状态。
      child.isClassConstructor = true;
      // 类构造器同样处于严格模式。
      child.strict = true;
      info.ctor = child.id;
    }
    return info;
  }

  /**
   * 把静态字段初始化值包成独立函数：以类句柄为 this 求值。
   * 字段初始化器里的 this / super / new.target 都按初始化器上下文处理。
   */
  wrapStaticFieldValue(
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
    );
    child.classInfo = info;
    child.strict = true;
    return child.id;
  }

  /** 依据实例字段与是否继承，构造「注入字段初始化后的」构造器节点（或 undefined）。 */
  resolveCtor(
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
  findFirstSuperCallIndex(statements: Node[]): number {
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
  makeFieldInitStmt(f: {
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

  /**
   * 为计算成员名（`[k]`）求值表达式，并在类定义作用域内建立临时绑定，
   * 返回其声明序索引（供编译器按序求值并供构造器经 up-scope 捕获）。
   */
  declareComputedKey(info: ClassInfo, keyNode: Node, ctx: FuncContext): number {
    this.visitExpression(keyNode, ctx);
    // 使用全局递增后缀，避免多个类在同一作用域中产生同名绑定（触发早错）。
    const name = `__bvKey${this.nextComputedKeyId++}`;
    const binding = this.declare(ctx, ctx.currentScope, name, "let");
    info.computedKeys.push({ key: keyNode, binding });
    return info.computedKeys.length - 1;
  }
}

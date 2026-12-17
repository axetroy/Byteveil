import { describe, expect, it } from "vitest";

import { AcornParserAdapter } from "@byteveil/core";
import {
  analyzeModuleScope,
  type ModuleScopeAnalysis,
  type ScopeNode,
} from "../src/analysis/module-scope.js";

function analyze(source: string): ModuleScopeAnalysis {
  const { ast } = new AcornParserAdapter().parse(source, {
    sourceType: "module",
    ecmaVersion: "latest",
    preserveComments: false,
  });
  return analyzeModuleScope(ast);
}

function childScope(scope: ScopeNode, kind: ScopeNode["kind"]): ScopeNode {
  const found = scope.children.find((child) => child.kind === kind);
  if (!found) throw new Error(`未找到 ${kind} 子作用域`);
  return found;
}

describe("模块作用域树分析", () => {
  it("构建作用域树并正确解析遮蔽引用", () => {
    const analysis = analyze(`
      const top = 1;
      function outer(param) {
        var hoisted = param;
        {
          let top = 2;
          const inner = () => top + param;
          return inner;
        }
      }
      const result = outer(top);
    `);

    expect(analysis.root.kind).toBe("module");
    expect(analysis.root.parent).toBeNull();
    expect(analysis.scopes.map((scope) => scope.kind)).toEqual([
      "module",
      "function",
      "block",
      "function",
    ]);

    const outerFn = childScope(analysis.root, "function");
    const block = childScope(outerFn, "block");
    const arrow = childScope(block, "function");
    expect(arrow.parent).toBe(block);
    expect(block.parent).toBe(outerFn);

    expect([...analysis.root.bindings.keys()].sort()).toEqual([
      "outer",
      "result",
      "top",
    ]);
    expect(analysis.root.bindings.get("top")!.declarations[0]!.kind).toBe(
      "const",
    );
    expect(outerFn.bindings.get("param")!.declarations[0]!.kind).toBe("param");
    expect(outerFn.bindings.get("hoisted")!.declarations[0]!.kind).toBe("var");
    expect(block.bindings.get("top")!.declarations[0]!.kind).toBe("let");
    expect(block.bindings.get("inner")!.declarations[0]!.kind).toBe("const");

    // 箭头函数里的 top 命中块级绑定，而不是模块顶层同名 const。
    const arrowTopRefs = arrow.references.filter((ref) => ref.name === "top");
    expect(arrowTopRefs).toHaveLength(1);
    expect(arrowTopRefs[0]!.binding).toBe(block.bindings.get("top"));
    // param 向上解析到外层函数参数。
    const arrowParamRef = arrow.references.find((ref) => ref.name === "param");
    expect(arrowParamRef!.binding).toBe(outerFn.bindings.get("param"));
    // 模块调用实参里的 top 解析到模块绑定。
    const moduleTopRef = analysis.root.references.find(
      (ref) => ref.name === "top",
    );
    expect(moduleTopRef!.binding).toBe(analysis.root.bindings.get("top"));
    expect(analysis.resolve(arrow, "param")).toBe(
      outerFn.bindings.get("param"),
    );
    expect(analysis.resolve(arrow, "missing")).toBeNull();
  });

  it("处理 var 提升、catch / for / switch / 类作用域并忽略属性键", () => {
    const analysis = analyze(`
      function f() {
        if (true) { var lifted = 1; }
        try { throw 1; } catch (err) { const inside = err; }
        for (let i = 0; i < 1; i++) { lifted += i; }
        switch (1) { case 1: let sw = 2; break; }
        const obj = { lifted, key: lifted, method() { return lifted; } };
        return obj.lifted;
      }
      const lifted = 0;
    `);

    const fn = childScope(analysis.root, "function");
    // `var` 提升到函数作用域；块/循环里的引用都解析到它。
    expect(fn.bindings.get("lifted")!.declarations[0]!.kind).toBe("var");
    expect(analysis.root.bindings.get("lifted")!.references).toHaveLength(0);

    const block = childScope(fn, "block");
    const catchScope = childScope(fn, "catch");
    const forScope = childScope(fn, "for");
    const switchScope = childScope(fn, "switch");
    expect(block.bindings.get("inside")).toBeUndefined();
    expect(catchScope.bindings.get("err")!.declarations[0]!.kind).toBe("catch");
    expect(catchScope.bindings.get("inside")!.declarations[0]!.kind).toBe(
      "const",
    );
    expect(forScope.bindings.get("i")!.declarations[0]!.kind).toBe("let");
    expect(switchScope.bindings.get("sw")!.declarations[0]!.kind).toBe("let");

    // 对象简写属性记下原属性键；非简写属性键与成员属性不算引用。
    const shorthand = fn.references.find(
      (ref) => ref.name === "lifted" && ref.shorthandKey === "lifted",
    );
    expect(shorthand?.binding).toBe(fn.bindings.get("lifted"));
    expect(
      fn.references.some((ref) => ref.name === "key" || ref.name === "method"),
    ).toBe(false);
    // 所有 lifted 引用（对象简写、属性值、循环体、方法体）都解析到函数内 var。
    const liftedRefs = fn.bindings.get("lifted")!.references;
    expect(liftedRefs.length).toBeGreaterThanOrEqual(4);
    expect(
      liftedRefs.every((ref) => ref.binding === fn.bindings.get("lifted")),
    ).toBe(true);
    // `obj.lifted` 的成员属性不是标识符引用。
    const memberRef = analysis.root.references.find(
      (ref) => ref.name === "lifted",
    );
    expect(memberRef).toBeUndefined();
  });

  it("登记顶层变量声明元信息，区分导出、解构与嵌套声明", () => {
    const analysis = analyze(`
      import def, { orig as alias } from "m";
      import { plain } from "n";
      export const value = alias + def + plain;
      const { a, b } = { a: 1, b: 2 };
      if (true) { var nested = 1; }
      function wrapper() { const local = 1; return local; }
    `);

    const value = analysis.root.bindings.get("value")!;
    expect(value.declarations[0]!.variable).toMatchObject({
      declarationKind: "const",
      simple: true,
      topLevel: true,
      exported: true,
    });
    expect(value.declarations[0]!.variable!.exportStatement).toBeDefined();
    expect(analysis.exportVariableStatements).toHaveLength(1);

    const a = analysis.root.bindings.get("a")!;
    expect(a.declarations[0]!.variable).toMatchObject({
      declarationKind: "const",
      simple: false,
      topLevel: true,
      exported: false,
    });

    // 块内 var 提升到模块作用域，但不是“模块顶层直接声明”。
    const nested = analysis.root.bindings.get("nested")!;
    expect(nested.declarations[0]!.variable).toMatchObject({
      declarationKind: "var",
      simple: true,
      topLevel: false,
    });

    const fn = childScope(analysis.root, "function");
    expect(fn.bindings.get("local")!.declarations[0]!.variable).toMatchObject({
      topLevel: false,
      simple: true,
    });

    const alias = analysis.root.bindings.get("alias")!;
    expect(alias.declarations[0]!.kind).toBe("import");
    expect(alias.declarations[0]!.importInfo).toMatchObject({
      shorthand: false,
    });
    const plain = analysis.root.bindings.get("plain")!;
    expect(plain.declarations[0]!.importInfo).toMatchObject({
      shorthand: true,
    });
    const def = analysis.root.bindings.get("def")!;
    expect(def.declarations[0]!.kind).toBe("import");
    expect(def.declarations[0]!.importInfo).toBeUndefined();

    // 引用解析到真实导入绑定。
    expect(
      analysis.root.references.find((ref) => ref.name === "alias")!.binding,
    ).toBe(alias);
    expect(
      analysis.root.references.find((ref) => ref.name === "def")!.binding,
    ).toBe(def);
  });

  it("导出子句的本地名作为引用记录并带上导出说明符", () => {
    const analysis = analyze(`
      const local = 1;
      export { local as publicName };
      export { local };
    `);

    const local = analysis.root.bindings.get("local")!;
    const exportRefs = local.references.filter((ref) => ref.exportSpecifier);
    expect(exportRefs).toHaveLength(2);
    expect(exportRefs[0]!.exportSpecifier!.shorthand).toBe(false);
    expect(exportRefs[1]!.exportSpecifier!.shorthand).toBe(true);
  });

  it("赋值解构中的简写属性也标记原键，避免改名破坏解构键", () => {
    const analysis = analyze(`
      let x = 1;
      let y = 2;
      ({ x, key: y } = source);
    `);

    const xRefs = analysis.root.bindings.get("x")!.references;
    expect(xRefs).toHaveLength(1);
    expect(xRefs[0]!.shorthandKey).toBe("x");
    const yRefs = analysis.root.bindings.get("y")!.references;
    expect(yRefs).toHaveLength(1);
    expect(yRefs[0]!.shorthandKey).toBeUndefined();
  });

  it("函数声明提升、具名函数表达式与箭头表达式体", () => {
    const analysis = analyze(`
      const value = compute(1);
      function compute(n) { return n; }
      const expr = function inner() { return inner; };
      const arrow = () => value;
      const holder = { m() { return compute; } };
    `);

    // 四次函数定义各自创建 function 作用域：compute、inner、箭头、对象方法。
    const fns = analysis.scopes.filter((scope) => scope.kind === "function");
    expect(fns).toHaveLength(4);
    const [computeFn, innerFn, arrowFn, methodFn] = fns as [
      ScopeNode,
      ScopeNode,
      ScopeNode,
      ScopeNode,
    ];
    for (const fn of fns) expect(fn.parent).toBe(analysis.root);

    // 函数声明名只出现在模块作用域；声明前的调用仍能解析到它。
    expect(analysis.root.bindings.get("compute")!.declarations[0]!.kind).toBe(
      "function",
    );
    const callCompute = analysis.root.references.find(
      (ref) => ref.name === "compute" && ref.scope === analysis.root,
    );
    expect(callCompute!.binding).toBe(analysis.root.bindings.get("compute"));
    expect(computeFn.bindings.has("compute")).toBe(false);

    // 具名函数表达式的名字只绑定在函数自身作用域内。
    expect(analysis.root.bindings.has("inner")).toBe(false);
    expect(innerFn.bindings.get("inner")!.declarations[0]!.kind).toBe(
      "function",
    );
    const innerRef = innerFn.references.filter((ref) => ref.name === "inner");
    expect(innerRef).toHaveLength(1);
    expect(innerRef[0]!.binding).toBe(innerFn.bindings.get("inner"));
    expect(analysis.root.references.some((ref) => ref.name === "inner")).toBe(
      false,
    );

    // 箭头表达式体（非块体）直接引用模块绑定。
    expect(arrowFn.bindings.size).toBe(0);
    const arrowValueRef = arrowFn.references.find(
      (ref) => ref.name === "value",
    );
    expect(arrowValueRef!.binding).toBe(analysis.root.bindings.get("value"));

    // 对象方法体是 function 作用域，内部引用解析到模块绑定。
    const methodComputeRef = methodFn.references.find(
      (ref) => ref.name === "compute",
    );
    expect(methodComputeRef!.binding).toBe(
      analysis.root.bindings.get("compute"),
    );
  });

  it("循环作用域：var 提升、for-of 右侧外部求值与无声明左值", () => {
    const analysis = analyze(`
      function f(list) {
        for (var i = 0; i < list.length; i++) { var inner = i; }
        for (const item of list) { let body = item; }
        for (let key in list) { key; }
        let target;
        for (target of list) { target; }
      }
    `);

    const fn = childScope(analysis.root, "function");
    // var 声明提升到函数作用域，for-var 不创建 for 作用域。
    expect(fn.bindings.get("i")!.declarations[0]!.kind).toBe("var");
    expect(fn.bindings.get("inner")!.declarations[0]!.kind).toBe("var");
    expect(fn.bindings.has("item")).toBe(false);
    expect(fn.bindings.has("key")).toBe(false);
    expect(fn.bindings.has("body")).toBe(false);

    const forScopes = fn.children.filter((scope) => scope.kind === "for");
    expect(forScopes).toHaveLength(2);
    const [forOfScope, forInScope] = forScopes as [ScopeNode, ScopeNode];
    expect(forOfScope.bindings.get("item")!.declarations[0]!.kind).toBe(
      "const",
    );
    expect(forInScope.bindings.get("key")!.declarations[0]!.kind).toBe("let");

    // for-of 右侧在循环词法作用域之外求值，list 引用落在函数作用域。
    expect(forOfScope.references.some((ref) => ref.name === "list")).toBe(
      false,
    );
    const listRefs = fn.references.filter((ref) => ref.name === "list");
    expect(listRefs).toHaveLength(4);
    expect(
      listRefs.every((ref) => ref.binding === fn.bindings.get("list")),
    ).toBe(true);

    // 循环体块里的 item 引用解析到 for-of 作用域绑定。
    const forOfBody = childScope(forOfScope, "block");
    expect(forOfBody.bindings.get("body")!.declarations[0]!.kind).toBe("let");
    const bodyItemRef = forOfBody.references.find((ref) => ref.name === "item");
    expect(bodyItemRef!.binding).toBe(forOfScope.bindings.get("item"));

    // 无声明的赋值左值不创建新 for 作用域；target 引用解析到函数内的 let。
    const targetBinding = fn.bindings.get("target")!;
    expect(targetBinding.declarations[0]!.kind).toBe("let");
    expect(targetBinding.references).toHaveLength(2);
    expect(
      targetBinding.references.every((ref) => ref.binding === targetBinding),
    ).toBe(true);
  });

  it("catch 解构参数与默认值在 catch 作用域求值", () => {
    const analysis = analyze(`
      let fallback = 1;
      function g() {
        try {} catch ({ message, code = fallback }) {
          let detail = message;
          message;
        }
      }
    `);

    const fn = childScope(analysis.root, "function");
    const catchScope = childScope(fn, "catch");
    expect(catchScope.bindings.get("message")!.declarations[0]!.kind).toBe(
      "catch",
    );
    expect(catchScope.bindings.get("code")!.declarations[0]!.kind).toBe(
      "catch",
    );
    // catch 体直接并入 catch 作用域，不再单独建块作用域。
    expect(catchScope.bindings.get("detail")!.declarations[0]!.kind).toBe(
      "let",
    );
    expect(fn.bindings.has("message")).toBe(false);

    // 默认值 fallback 在 catch 作用域求值，解析到模块绑定。
    const fallbackRef = catchScope.references.find(
      (ref) => ref.name === "fallback" && ref.shorthandKey === undefined,
    );
    expect(fallbackRef!.binding).toBe(analysis.root.bindings.get("fallback"));
    // message 的两处引用（初始化器与表达式语句）都解析到 catch 绑定。
    const messageBinding = catchScope.bindings.get("message")!;
    expect(messageBinding.references).toHaveLength(2);
    expect(
      messageBinding.references.every((ref) => ref.binding === messageBinding),
    ).toBe(true);
  });

  it("类作用域：声明与表达式名、superClass、计算键、字段与静态块", () => {
    const analysis = analyze(`
      const computed = "c";
      const key = "k";
      const value = 1;
      const hidden = 2;
      const Base = class {};
      const expr = class Named extends Base {
        [computed]() { return Named; }
        field = value;
        [key] = hidden;
        static #secret = value;
        static { var tmp = expr; tmp; }
      };
      class Foo {
        method() { return Foo; }
      }
    `);

    // 根作用域登记模块绑定，类表达式名不泄露到外层。
    expect(analysis.root.bindings.get("Foo")!.declarations[0]!.kind).toBe(
      "class",
    );
    expect(analysis.root.bindings.has("Named")).toBe(false);

    const classScopes = analysis.root.children.filter(
      (scope) => scope.kind === "class",
    );
    expect(classScopes).toHaveLength(3);
    const [, namedClass, fooClass] = classScopes as [
      ScopeNode,
      ScopeNode,
      ScopeNode,
    ];

    // 具名类表达式的名字绑定在类作用域；方法内引用解析到它。
    const namedBinding = namedClass.bindings.get("Named")!;
    expect(namedBinding.declarations[0]!.kind).toBe("class");
    const methodFn = childScope(namedClass, "function");
    const namedRef = methodFn.references.find((ref) => ref.name === "Named");
    expect(namedRef!.binding).toBe(namedBinding);

    // superClass、计算键名与字段初始化器在类作用域求值。
    const classRefNames = namedClass.references.map((ref) => ref.name);
    for (const name of ["Base", "computed", "value", "key", "hidden"]) {
      expect(classRefNames).toContain(name);
    }
    expect(
      namedClass.references.find((ref) => ref.name === "Base")!.binding,
    ).toBe(analysis.root.bindings.get("Base"));
    // 非计算属性键与私有字段名不算引用。
    expect(classRefNames).not.toContain("field");
    expect(classRefNames).not.toContain("secret");
    expect(classRefNames).not.toContain("#secret");

    // 静态块有自己的 var 作用域，tmp 不泄露到类或模块作用域。
    const staticBlock = childScope(namedClass, "static-block");
    expect(staticBlock.bindings.get("tmp")!.declarations[0]!.kind).toBe("var");
    expect(namedClass.bindings.has("tmp")).toBe(false);
    expect(analysis.root.bindings.has("tmp")).toBe(false);
    const staticTmpRef = staticBlock.references.find(
      (ref) => ref.name === "tmp",
    );
    expect(staticTmpRef!.binding).toBe(staticBlock.bindings.get("tmp"));
    const staticExprRef = staticBlock.references.find(
      (ref) => ref.name === "expr",
    );
    expect(staticExprRef!.binding).toBe(analysis.root.bindings.get("expr"));

    // 类声明名在模块作用域，类体内另有自己的不可变内部绑定，方法内的 Foo
    // 命中内部绑定（外层 Foo 被重赋值也不影响类体内对类名的引用）。
    const innerFoo = fooClass.bindings.get("Foo")!;
    expect(innerFoo.declarations[0]!.kind).toBe("class");
    expect(innerFoo).not.toBe(analysis.root.bindings.get("Foo"));
    const fooMethodFn = childScope(fooClass, "function");
    const fooRef = fooMethodFn.references.find((ref) => ref.name === "Foo");
    expect(fooRef!.binding).toBe(innerFoo);

    // ClassDeclaration 的父类表达式同样在类作用域求值，自引用解析到内部绑定。
    const selfExtends = analyze(`
      const Base = 1;
      class Derived extends Derived {}
    `);
    const derivedClass = childScope(selfExtends.root, "class");
    const superRef = derivedClass.references.find(
      (ref) => ref.name === "Derived",
    );
    expect(superRef!.binding).toBe(derivedClass.bindings.get("Derived"));
    expect(superRef!.binding).not.toBe(
      selfExtends.root.bindings.get("Derived"),
    );
  });

  it("解构声明模式：计算键、默认值、rest 与嵌套引用", () => {
    const analysis = analyze(`
      const key = "a";
      const fallback = 0;
      const src = {};
      const { [key]: first = fallback, nested: { deep = first } = {}, ...rest } = src;
      const [head, , ...tail] = list;
      function h({ x, y = x, z: [w = fallback] } = {}) { return [x, y, w]; }
    `);

    const first = analysis.root.bindings.get("first")!;
    expect(first.declarations[0]!.variable).toMatchObject({
      declarationKind: "const",
      simple: false,
      topLevel: true,
      exported: false,
    });
    expect(
      analysis.root.bindings.get("deep")!.declarations[0]!.variable!.simple,
    ).toBe(false);
    expect(
      analysis.root.bindings.get("rest")!.declarations[0]!.variable!.simple,
    ).toBe(false);
    expect(analysis.root.bindings.get("head")!.declarations[0]!.kind).toBe(
      "const",
    );
    expect(analysis.root.bindings.get("tail")!.declarations[0]!.kind).toBe(
      "const",
    );

    // 计算键、默认值里的标识符作为引用，解析到各自绑定。
    expect(
      analysis.root.references.find((ref) => ref.name === "key")!.binding,
    ).toBe(analysis.root.bindings.get("key"));
    const fallbackRefs = analysis.root.references.filter(
      (ref) => ref.name === "fallback",
    );
    expect(fallbackRefs.length).toBeGreaterThanOrEqual(1);
    expect(
      fallbackRefs.every(
        (ref) => ref.binding === analysis.root.bindings.get("fallback"),
      ),
    ).toBe(true);
    expect(
      analysis.root.references.find((ref) => ref.name === "first")!.binding,
    ).toBe(first);
    expect(
      analysis.root.references.find((ref) => ref.name === "src")!.binding,
    ).toBe(analysis.root.bindings.get("src"));
    // 未声明的 list 作为全局引用，不属于任何绑定。
    const listRef = analysis.root.references.find((ref) => ref.name === "list");
    expect(listRef!.binding).toBeNull();

    // 参数解构的默认值在同一函数作用域求值：y = x 命中参数 x。
    const fn = childScope(analysis.root, "function");
    expect(fn.bindings.get("x")!.declarations[0]!.kind).toBe("param");
    expect(fn.bindings.get("y")!.declarations[0]!.kind).toBe("param");
    expect(fn.bindings.get("w")!.declarations[0]!.kind).toBe("param");
    const xRefs = fn.bindings.get("x")!.references;
    expect(xRefs.length).toBeGreaterThanOrEqual(2);
    expect(xRefs.every((ref) => ref.binding === fn.bindings.get("x"))).toBe(
      true,
    );
    expect(fn.references.find((ref) => ref.name === "fallback")!.binding).toBe(
      analysis.root.bindings.get("fallback"),
    );
  });

  it("解构赋值模式：默认值、计算键、rest 与简写属性键（含带默认值）", () => {
    const analysis = analyze(`
      let p, q, r, s, t, u, v, w;
      const k = "key";
      const source = {};
      ({ p, [k]: q = r, nested: { s = p } = {}, ...t } = source);
      [u = v, ...w] = list;
    `);

    const pRefs = analysis.root.bindings.get("p")!.references;
    // `p` 简写引用带属性键；`s = p` 的默认值里是普通引用。
    const shorthandP = pRefs.filter((ref) => ref.shorthandKey !== undefined);
    expect(shorthandP).toHaveLength(1);
    expect(shorthandP[0]!.shorthandKey).toBe("p");
    expect(pRefs.some((ref) => ref.shorthandKey === undefined)).toBe(true);

    // 带默认值的简写 `{ s = p }` 同样保留原属性键。
    const sRefs = analysis.root.bindings.get("s")!.references;
    expect(sRefs).toHaveLength(1);
    expect(sRefs[0]!.shorthandKey).toBe("s");

    // 非简写属性、计算键、默认值与 rest 都不带属性键标记。
    const qRef = analysis.root.bindings.get("q")!.references[0]!;
    expect(qRef.shorthandKey).toBeUndefined();
    const rRef = analysis.root.bindings.get("r")!.references[0]!;
    expect(rRef.shorthandKey).toBeUndefined();
    const tRef = analysis.root.bindings.get("t")!.references[0]!;
    expect(tRef.shorthandKey).toBeUndefined();
    const wRef = analysis.root.bindings.get("w")!.references[0]!;
    expect(wRef.shorthandKey).toBeUndefined();

    const kRef = analysis.root.references.find((ref) => ref.name === "k")!;
    expect(kRef.binding).toBe(analysis.root.bindings.get("k"));
    expect(kRef.shorthandKey).toBeUndefined();
    expect(
      analysis.root.references.find((ref) => ref.name === "source")!.binding,
    ).toBe(analysis.root.bindings.get("source"));
    expect(
      analysis.root.references.find((ref) => ref.name === "list")!.binding,
    ).toBeNull();
  });

  it("导入导出变体：命名空间导入、默认导出与转发导出", () => {
    const analysis = analyze(`
      import def, * as ns from "m";
      import { orig as alias, plain } from "n";
      import "side-effect";
      export { flattened } from "forwarded";
      export * from "all";
      export function fn() {}
      export class Cls {}
      export default function defaultFn() { return alias; }
    `);

    const def = analysis.root.bindings.get("def")!;
    expect(def.declarations[0]!.kind).toBe("import");
    expect(def.declarations[0]!.importInfo).toBeUndefined();
    const ns = analysis.root.bindings.get("ns")!;
    expect(ns.declarations[0]!.kind).toBe("import");
    expect(ns.declarations[0]!.importInfo).toBeUndefined();
    expect(
      analysis.root.bindings.get("alias")!.declarations[0]!.importInfo,
    ).toMatchObject({ shorthand: false });
    expect(
      analysis.root.bindings.get("plain")!.declarations[0]!.importInfo,
    ).toMatchObject({ shorthand: true });

    // 函数/类声明导出不进入导出变量语句列表；转发导出不产生本地引用。
    expect(analysis.root.bindings.get("fn")!.declarations[0]!.kind).toBe(
      "function",
    );
    expect(analysis.root.bindings.get("Cls")!.declarations[0]!.kind).toBe(
      "class",
    );
    expect(analysis.exportVariableStatements).toHaveLength(0);
    expect(
      analysis.root.references.some((ref) => ref.name === "flattened"),
    ).toBe(false);

    // export default function 的名字是模块绑定，函数体内引用解析到导入绑定。
    const defaultFn = analysis.root.bindings.get("defaultFn")!;
    expect(defaultFn.declarations[0]!.kind).toBe("function");
    const rootFns = analysis.root.children.filter(
      (scope) => scope.kind === "function",
    );
    expect(rootFns).toHaveLength(2);
    const defaultFnScope = rootFns.find((scope) =>
      scope.references.some((ref) => ref.name === "alias"),
    )!;
    const aliasRef = defaultFnScope.references.find(
      (ref) => ref.name === "alias",
    );
    expect(aliasRef!.binding).toBe(analysis.root.bindings.get("alias"));

    // 默认导出表达式与默认导出类。
    const exprDefault = analyze(`
      const local = 1;
      export default local + missing;
    `);
    expect(
      exprDefault.root.references.find((ref) => ref.name === "local")!.binding,
    ).toBe(exprDefault.root.bindings.get("local"));
    expect(
      exprDefault.root.references.find((ref) => ref.name === "missing")!
        .binding,
    ).toBeNull();

    const classDefault = analyze(`
      export default class Named {}
    `);
    expect(classDefault.root.bindings.get("Named")!.declarations[0]!.kind).toBe(
      "class",
    );
    expect(
      classDefault.root.children.some((scope) => scope.kind === "class"),
    ).toBe(true);

    // 导出解构声明：绑定标记为 exported 且非简单声明。
    const destructured = analyze(`
      const obj = {};
      export const { a, b: renamed, ...rest } = obj;
    `);
    expect(destructured.exportVariableStatements).toHaveLength(1);
    for (const name of ["a", "renamed", "rest"]) {
      const binding = destructured.root.bindings.get(name)!;
      expect(binding.declarations[0]!.variable).toMatchObject({
        declarationKind: "const",
        simple: false,
        topLevel: true,
        exported: true,
      });
      expect(binding.declarations[0]!.variable!.exportStatement).toBeDefined();
    }
  });

  it("同一作用域重复声明合并为一个绑定并保留全部声明", () => {
    const analysis = analyze(`
      var dup;
      var dup;
      function container() {
        function same() {}
        var same;
      }
      {
        var dup;
        function blockFn() {}
      }
    `);

    const dup = analysis.root.bindings.get("dup")!;
    expect(dup.declarations).toHaveLength(3);
    expect(dup.declarations.map((decl) => decl.kind)).toEqual([
      "var",
      "var",
      "var",
    ]);
    // 前两个是模块顶层直接声明，块内 var 提升后不算 topLevel。
    expect(dup.declarations.map((decl) => decl.variable!.topLevel)).toEqual([
      true,
      true,
      false,
    ]);

    const container = childScope(analysis.root, "function");
    const same = container.bindings.get("same")!;
    expect(same.declarations.map((decl) => decl.kind)).toEqual([
      "function",
      "var",
    ]);

    // 块内函数声明属于块作用域，不进入模块绑定。
    const block = childScope(analysis.root, "block");
    expect(block.bindings.get("blockFn")!.declarations[0]!.kind).toBe(
      "function",
    );
    expect(analysis.root.bindings.has("blockFn")).toBe(false);
  });

  it("未解析的全局引用、属性访问、标签与 meta 属性", () => {
    const analysis = analyze(`
      const obj = { prop: 1, [dynamicKey]: 2 };
      function f(v) {
        const nested = { v };
        const value = obj.prop + obj.dynamicKey + missingGlobal;
        outer: for (;;) {
          if (v) break outer;
          continue outer;
        }
        return new.target === undefined ? nested.v : this;
      }
    `);

    const fn = childScope(analysis.root, "function");
    // 简写属性值 v 是引用并带属性键，解析到参数。
    const shorthandV = fn.references.find(
      (ref) => ref.name === "v" && ref.shorthandKey === "v",
    );
    expect(shorthandV!.binding).toBe(fn.bindings.get("v"));
    // 成员访问的非计算属性键、标签名、meta 属性都不是引用。
    const allNames = analysis.scopes.flatMap((scope) =>
      scope.references.map((ref) => ref.name),
    );
    for (const ignored of ["prop", "outer", "new", "target"]) {
      expect(allNames).not.toContain(ignored);
    }
    // 非计算属性 obj.dynamicKey 不算引用，只有计算键 [dynamicKey] 算一次。
    expect(allNames.filter((name) => name === "dynamicKey")).toHaveLength(1);
    // 未解析的全局引用 binding 为 null，且不挂到任何绑定上。
    const unresolved = analysis.scopes.flatMap((scope) =>
      scope.references.filter(
        (ref) => ref.name === "missingGlobal" || ref.name === "dynamicKey",
      ),
    );
    expect(unresolved).toHaveLength(2);
    expect(unresolved.every((ref) => ref.binding === null)).toBe(true);
    expect(fn.references.find((ref) => ref.name === "obj")!.binding).toBe(
      analysis.root.bindings.get("obj"),
    );
    expect(fn.references.find((ref) => ref.name === "nested")!.binding).toBe(
      fn.bindings.get("nested"),
    );
  });

  it("using / await using 声明保留独立声明种类并作为块级词法绑定", () => {
    const analysis = analyze(`
      using resource = acquire();
      async function f() {
        using local = get();
        {
          await using scoped = open();
          return scoped;
        }
      }
      resource;
    `);

    const resource = analysis.root.bindings.get("resource")!;
    expect(resource.declarations[0]!.kind).toBe("using");
    expect(resource.declarations[0]!.variable).toMatchObject({
      declarationKind: "using",
      simple: true,
      topLevel: true,
    });
    expect(
      analysis.root.references.find((ref) => ref.name === "resource")!.binding,
    ).toBe(resource);

    const fn = childScope(analysis.root, "function");
    const local = fn.bindings.get("local")!;
    expect(local.declarations[0]!.kind).toBe("using");
    expect(local.declarations[0]!.variable!.declarationKind).toBe("using");
    // await using 留在自己的块作用域内，不提升到函数作用域。
    expect(fn.bindings.has("scoped")).toBe(false);
    const block = childScope(fn, "block");
    const scoped = block.bindings.get("scoped")!;
    expect(scoped.declarations[0]!.kind).toBe("await using");
    expect(scoped.declarations[0]!.variable!.declarationKind).toBe(
      "await using",
    );
    expect(block.references.find((ref) => ref.name === "scoped")!.binding).toBe(
      scoped,
    );
  });

  it("resolve 跨多层作用域查找并受内层遮蔽影响", () => {
    const analysis = analyze(`
      const rootVar = 1;
      function outer(a) {
        let mid = a;
        function inner(mid) {
          const leaf = mid + rootVar;
          return () => leaf;
        }
        return inner;
      }
    `);

    const [root, outerFn, innerFn, arrowFn] = analysis.scopes as [
      ScopeNode,
      ScopeNode,
      ScopeNode,
      ScopeNode,
    ];
    expect(root.kind).toBe("module");
    expect(outerFn.kind).toBe("function");
    expect(innerFn.kind).toBe("function");
    expect(arrowFn.kind).toBe("function");

    expect(analysis.resolve(arrowFn, "leaf")).toBe(
      innerFn.bindings.get("leaf"),
    );
    // 内层参数 mid 遮蔽外层 let mid。
    expect(analysis.resolve(arrowFn, "mid")).toBe(innerFn.bindings.get("mid"));
    expect(analysis.resolve(arrowFn, "mid")).not.toBe(
      outerFn.bindings.get("mid"),
    );
    expect(analysis.resolve(arrowFn, "rootVar")).toBe(
      root.bindings.get("rootVar"),
    );
    expect(analysis.resolve(arrowFn, "missing")).toBeNull();
    expect(arrowFn.references.find((ref) => ref.name === "leaf")!.binding).toBe(
      innerFn.bindings.get("leaf"),
    );
    expect(
      innerFn.references.find((ref) => ref.name === "rootVar")!.binding,
    ).toBe(root.bindings.get("rootVar"));
  });
});
